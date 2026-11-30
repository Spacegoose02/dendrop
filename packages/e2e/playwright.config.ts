import { defineConfig } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 18555);
export const baseURL = `http://127.0.0.1:${port}`;

/**
 * Browser tests: Google Chrome against a fresh server (start-server.mjs). 127.0.0.1 counts as a
 * secure origin, so encryption and calls work over plain HTTP here. Each test makes its own
 * people, so tests don't depend on each other.
 */
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : undefined,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  globalSetup: "./global-setup.ts",
  use: {
    baseURL,
    channel: "chrome",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    permissions: ["microphone", "camera"],
    launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] },
  },
  webServer: {
    command: "node start-server.mjs",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
