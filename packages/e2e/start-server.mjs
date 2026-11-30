// Starts a fresh Dendrop server for the browser tests: the built server and web client, a new
// empty data folder each run, password sign-up on, and calls when a LiveKit binary is given.
// Run by playwright.config.ts; `npm run build` first.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const server = path.join(root, "packages/server/dist/src/index.js");
const web = path.join(root, "packages/web/dist");
for (const p of [server, web]) {
  if (!existsSync(p)) {
    console.error(`${p} is missing: run \`npm run build\` first.`);
    process.exit(1);
  }
}

const data = mkdtempSync(path.join(tmpdir(), "dendrop-e2e-"));
const livekit = process.env.DENDROP_LIVEKIT_BIN ?? "";
const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", server], {
  stdio: ["ignore", "inherit", "inherit"],
  env: {
    ...process.env,
    DENDROP_DATA_DIR: data,
    DENDROP_HOST: "127.0.0.1",
    DENDROP_PORT: process.env.E2E_PORT ?? "18555",
    DENDROP_WEB_DIR: web,
    DENDROP_SIGNUP: "true",
    // Calls only when a LiveKit binary was given (CI downloads one); the call tests skip otherwise.
    DENDROP_CALLS: livekit && existsSync(livekit) ? "true" : "false",
    DENDROP_LIVEKIT_BIN: livekit,
    DENDROP_CALLS_IP: "127.0.0.1",
    DENDROP_CALLS_SIGNAL_PORT: "17880",
    DENDROP_CALLS_TCP_PORT: "17881",
    DENDROP_CALLS_UDP_PORT: "17882",
  },
});

const stop = () => {
  child.kill("SIGTERM");
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
child.on("exit", (code) => {
  rmSync(data, { recursive: true, force: true });
  process.exit(code ?? 0);
});
