#!/usr/bin/env bash
#
# install-local.sh — build the release bundle on this Mac and swap it into
# /Applications, so a change can be used right away instead of waiting for
# the GitHub release run + in-app updater.
#
#   npm run install:local
#
# Builds only the `.app` (no DMG, no updater artefacts — those need the
# release signing key that lives in CI), quits the running Stash, replaces
# /Applications/Stash.app and relaunches it. Signs with the local
# self-signed identity from `.env.signing` when it is usable (see
# sign-local.sh), otherwise ad-hoc, like the CI build.

set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

APP_NAME="Stash.app"
DEST="/Applications/$APP_NAME"
BUILT="$REPO_ROOT/src-tauri/target/release/bundle/macos/$APP_NAME"

log() { printf '\033[1;36m▸\033[0m %s\n' "$*"; }

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "macOS only." >&2
  exit 1
fi

# Signing identity: the self-signed one if codesign can actually use it.
if [[ -f .env.signing ]]; then
  set -a; . ./.env.signing; set +a
fi
if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]] ||
  ! security find-identity -v -p codesigning | grep -qF "\"$APPLE_SIGNING_IDENTITY\""; then
  export APPLE_SIGNING_IDENTITY="-"
fi
log "Signing identity: ${APPLE_SIGNING_IDENTITY}"

# Half-installed Command Line Tools ship an empty libc++ include dir; fall
# back to the SDK copy so C++ deps (whisper, ggml) compile.
SDK_CXX="/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk/usr/include/c++/v1"
if ! echo '#include <mutex>' | clang++ -x c++ -fsyntax-only - >/dev/null 2>&1 && [[ -d "$SDK_CXX" ]]; then
  export CXXFLAGS="${CXXFLAGS:-} -isystem $SDK_CXX"
fi

log "Building ${APP_NAME} (release)…"
npm run tauri build -- --bundles app \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'

[[ -d "$BUILT" ]] || { echo "build produced no $BUILT" >&2; exit 1; }

log "Quitting the running Stash…"
osascript -e 'tell application id "com.opsrv.stash" to quit' >/dev/null 2>&1 || true
for _ in $(seq 1 20); do
  pgrep -f "$DEST/Contents/MacOS/" >/dev/null || break
  sleep 0.5
done
pkill -f "$DEST/Contents/MacOS/" 2>/dev/null || true

log "Installing into ${DEST}…"
STAGED="/Applications/.Stash.app.installing"
rm -rf "$STAGED"
ditto "$BUILT" "$STAGED"
rm -rf "$DEST"
mv "$STAGED" "$DEST"

log "Launching…"
open "$DEST"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DEST/Contents/Info.plist")"
printf '\033[1;32m✓\033[0m Installed Stash %s\n' "$VERSION"
