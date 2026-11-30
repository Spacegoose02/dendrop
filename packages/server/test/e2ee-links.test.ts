import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { DeviceLink } from "@dendrop/shared";
import { account, startServer, type TestServer } from "./helpers.js";

const b64 = (n: number) => randomBytes(n).toString("base64url");
const publicKey = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString("base64url");
};
const backup = () => ({ salt: b64(16), iterations: 600_000, iv: b64(12), ciphertext: b64(150) });
/** A stand-in for what the web client seals; the server only checks its shape. */
const sealed = () => ({ epk: publicKey(), iv: b64(12), ciphertext: b64(150) });

describe("adding a device by QR code", () => {
  let s: TestServer;
  let ann: string, bob: string;

  const req = (cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    s.app.inject({ method, url, headers: { cookie }, payload });

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" });
    ann = await account(s, "ann");
    bob = await account(s, "bob");
  });
  after(() => s.close());

  it("needs encryption to be on first", async () => {
    assert.equal((await req(ann, "POST", "/api/e2ee/links", { publicKey: publicKey() })).statusCode, 409);
    await req(ann, "PUT", "/api/e2ee", { publicKey: publicKey(), backup: backup() });
    assert.equal((await req(ann, "POST", "/api/e2ee/links", { publicKey: "nope" })).statusCode, 400);
  });

  it("hands the sealed key from one device to the other, once", async () => {
    const pk = publicKey();
    const made = await req(ann, "POST", "/api/e2ee/links", { publicKey: pk });
    assert.equal(made.statusCode, 200);
    const link = made.json<DeviceLink>();
    assert.match(link.id, /^[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(link.publicKey, pk);
    assert.equal(link.sealed, null);
    assert.ok(Date.parse(link.expiresAt) > Date.now());

    // Lower case works too: the code is typed by hand.
    const seen = (await req(ann, "GET", `/api/e2ee/links/${link.id.toLowerCase()}`)).json<DeviceLink>();
    assert.equal(seen.publicKey, pk);

    assert.equal((await req(ann, "POST", `/api/e2ee/links/${link.id}/approve`, { sealed: { ...sealed(), iv: "short" } })).statusCode, 400);
    const box = sealed();
    const approved = await req(ann, "POST", `/api/e2ee/links/${link.id}/approve`, { sealed: box });
    assert.equal(approved.statusCode, 200);
    assert.deepEqual((await req(ann, "GET", `/api/e2ee/links/${link.id}`)).json<DeviceLink>().sealed, box);
    assert.equal((await req(ann, "POST", `/api/e2ee/links/${link.id}/approve`, { sealed: sealed() })).statusCode, 409, "only answered once");

    assert.equal((await req(ann, "DELETE", `/api/e2ee/links/${link.id}`)).statusCode, 200);
    assert.equal((await req(ann, "GET", `/api/e2ee/links/${link.id}`)).statusCode, 404);
  });

  it("keeps each account's requests to itself", async () => {
    await req(bob, "PUT", "/api/e2ee", { publicKey: publicKey(), backup: backup() });
    const link = (await req(ann, "POST", "/api/e2ee/links", { publicKey: publicKey() })).json<DeviceLink>();
    assert.equal((await req(bob, "GET", `/api/e2ee/links/${link.id}`)).statusCode, 404);
    assert.equal((await req(bob, "POST", `/api/e2ee/links/${link.id}/approve`, { sealed: sealed() })).statusCode, 404);
    await req(bob, "DELETE", `/api/e2ee/links/${link.id}`);
    assert.equal((await req(ann, "GET", `/api/e2ee/links/${link.id}`)).statusCode, 200, "bob can't delete it either");
    await req(ann, "DELETE", `/api/e2ee/links/${link.id}`);
  });

  it("limits open requests, and drops them all when the key changes", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await req(ann, "POST", "/api/e2ee/links", { publicKey: publicKey() })).json<DeviceLink>().id);
    assert.equal((await req(ann, "POST", "/api/e2ee/links", { publicKey: publicKey() })).statusCode, 429);
    await req(ann, "PUT", "/api/e2ee", { publicKey: publicKey(), backup: backup(), reset: true });
    for (const id of ids) assert.equal((await req(ann, "GET", `/api/e2ee/links/${id}`)).statusCode, 404);
  });

  it("forgets requests after ten minutes", async () => {
    const link = (await req(ann, "POST", "/api/e2ee/links", { publicKey: publicKey() })).json<DeviceLink>();
    s.ctx.db.prepare("UPDATE e2ee_links SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), link.id);
    assert.equal((await req(ann, "GET", `/api/e2ee/links/${link.id}`)).statusCode, 404);
  });
});
