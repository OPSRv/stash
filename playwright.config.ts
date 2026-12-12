import { defineConfig, devices } from '@playwright/test';

/**
 * Minimal Playwright config that drives the Vite dev server. This covers
 * UI interactions that don't hit Tauri's IPC (component layout, keyboard
 * nav, overlays). True end-to-end runs against the packaged app via
 * tauri-driver are intentionally out of scope for this scaffold.
 */
// `E2E_PORT` runs the suite against its own Vite when 1420 is taken (e.g. a
// `tauri dev` in another terminal).
const port = Number(process.env.E2E_PORT ?? 1420);

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  expect: { timeout: 5_000 },
  fullyParallel: true,
  reporter: [['list']],
  // CI machines are slower than dev laptops and the dev server boot
  // race occasionally drops one frame on the first try. Two retries
  // there keeps the suite reliable; locally we still want zero so
  // a failing assertion gets noticed instead of papered over.
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: `http://localhost:${port}`,
    // Keep the trace artifact whenever a test fails so the CI run
    // bundles the timeline + DOM snapshots — much faster to triage
    // than re-running the suite locally.
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
  projects: [
    {
      name: 'chromium',
      // Never audible: the editor plays media through Web Audio.
      use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] } },
    },
    {
      // The take editor runs in WKWebView in the app — WebKit is the engine
      // that matters there. Only the editor spec runs here.
      name: 'webkit',
      testMatch: /editor\.spec\.ts/,
      use: { ...devices['Desktop Safari'] },
    },
  ],
});
