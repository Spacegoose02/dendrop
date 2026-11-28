import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startServer, type TestServer } from "./helpers.js";

// The phone apps and browsers keep the web client's files, so opening Dendrop doesn't wait on
// downloading (or re-checking) the whole app each time.
describe("web client caching", () => {
  let s: TestServer;
  let web: string;
  before(async () => {
    web = mkdtempSync(path.join(tmpdir(), "dendrop-web-"));
    mkdirSync(path.join(web, "assets"));
    writeFileSync(path.join(web, "index.html"), "<!doctype html><title>Dendrop</title>");
    writeFileSync(path.join(web, "sw.js"), "// sw");
    writeFileSync(path.join(web, "favicon.svg"), "<svg/>");
    writeFileSync(path.join(web, "assets", "index-abc123.js"), "console.log(1)");
    s = await startServer({ DENDROP_WEB_DIR: web });
  });
  after(async () => {
    await s.close();
    rmSync(web, { recursive: true, force: true });
  });

  const cacheControl = async (p: string) => (await fetch(s.url + p)).headers.get("cache-control");

  it("keeps hashed assets for a year", async () => {
    assert.equal(await cacheControl("/assets/index-abc123.js"), "public, max-age=31536000, immutable");
  });

  it("checks index.html and the service worker on every load", async () => {
    assert.equal(await cacheControl("/"), "no-cache");
    assert.equal(await cacheControl("/index.html"), "no-cache");
    assert.equal(await cacheControl("/sw.js"), "no-cache");
    // An app route gets index.html too, with the same header.
    assert.equal(await cacheControl("/invite/abcdefgh"), "no-cache");
  });

  it("leaves other files on the default", async () => {
    assert.equal(await cacheControl("/favicon.svg"), "public, max-age=0");
  });
});
