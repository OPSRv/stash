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
# /Applications/Stash.app and relaunches it. Re-signs the bundle with the
# local self-signed identity (see sign-local.sh) when there is one, so macOS
# permissions survive reinstalls; otherwise it stays ad-hoc like the CI build.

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

# Tauri signs the bundle ad-hoc; the stable signature is applied below.
export APPLE_SIGNING_IDENTITY="-"

# Stable local identity (see sign-local.sh). An ad-hoc signature pins the
# app to its cdhash, which changes on every build, so macOS (TCC) treats
# each install as a new app: Camera / Microphone / Accessibility show as
# allowed in System Settings yet are denied. Signing with the same
# certificate keeps the designated requirement — and the grants — stable.
# The cert is addressed by SHA-1 so a duplicate or not-yet-trusted entry
# with the same name still works. With duplicates the lowest hash wins:
# `find-identity` lists them in no fixed order, and switching certificate
# between installs would invalidate the grants just like ad-hoc does.
SIGN_CN="${STASH_SIGN_CN:-Stash Self-Signed}"
SIGN_HASH="$(security find-identity -p codesigning |
  awk -v cn="\"$SIGN_CN\"" 'index($0, cn) { print $2 }' | sort -u | head -n 1)"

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

# The plugin host sidecar (track FX / FX rack) isn't part of the bundle: the
# app runs `<app data>/fxhost/bin/stash-fxhost`, normally downloaded from the
# latest GitHub release. Install this checkout's build over it so the app
# gets the matching host (e.g. `--render` for track FX before a release has
# it). Only when the app has run here before (its data dir exists);
# STASH_SKIP_FXHOST=1 skips it.
APP_DATA="${HOME}/Library/Application Support/com.opsrv.stash"
FXHOST_BUILT="${REPO_ROOT}/src-tauri/target/release/stash-fxhost"
FXHOST_DEST="${APP_DATA}/fxhost/bin/stash-fxhost"
FXHOST_READY=""
if [[ "${STASH_SKIP_FXHOST:-0}" != "1" && -d "${APP_DATA}" ]]; then
  log "Building stash-fxhost (release)…"
  cargo build --release -p stash-fxhost --manifest-path "${REPO_ROOT}/src-tauri/Cargo.toml"
  [[ -f "${FXHOST_BUILT}" ]] || { echo "build produced no ${FXHOST_BUILT}" >&2; exit 1; }
  FXHOST_READY="1"
fi

if [[ -n "$SIGN_HASH" ]]; then
  log "Signing with \"${SIGN_CN}\" (${SIGN_HASH})"
  # Inside out: the bundled CLI first, then the app that seals it.
  codesign --force --sign "$SIGN_HASH" "$BUILT/Contents/Resources/bin/stash"
  codesign --force --sign "$SIGN_HASH" "$BUILT"
  codesign --verify --strict "$BUILT"
else
  log "No \"${SIGN_CN}\" identity (run scripts/sign-local.sh) — keeping the ad-hoc signature; macOS will re-ask for permissions"
fi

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

if [[ -n "${FXHOST_READY}" ]]; then
  log "Installing stash-fxhost into ${FXHOST_DEST}…"
  mkdir -p "$(dirname -- "${FXHOST_DEST}")"
  FXHOST_STAGED="${FXHOST_DEST}.installing"
  cp -f "${FXHOST_BUILT}" "${FXHOST_STAGED}"
  chmod 755 "${FXHOST_STAGED}"
  if [[ -n "${SIGN_HASH}" ]]; then
    codesign --force --sign "${SIGN_HASH}" "${FXHOST_STAGED}"
  fi
  mv -f "${FXHOST_STAGED}" "${FXHOST_DEST}"
fi

log "Launching…"
open "$DEST"
VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$DEST/Contents/Info.plist")"
printf '\033[1;32m✓\033[0m Installed Stash %s\n' "$VERSION"
