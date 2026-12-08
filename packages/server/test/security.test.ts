import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Conversation } from "@dendrop/shared";
import { canonicalUrl } from "../src/app.js";
import { safeReturn } from "../src/auth/oidc.js";
import { account, startServer, type TestServer } from "./helpers.js";

describe("canonical request addresses", () => {
  it("undoes needless %-escapes in the path only", () => {
    assert.equal(canonicalUrl({ url: "/api/conversations/1/%6Dessages" }), "/api/conversations/1/messages");
    assert.equal(canonicalUrl({ url: "/api/conversations/%31/messages?x=%6D" }), "/api/conversations/1/messages?x=%6D");
    // Escapes that mean something stay escaped, and dots stay escaped so no ".." appears.
    assert.equal(canonicalUrl({ url: "/api/attachments/ab/a%2fb%20c.txt" }), "/api/attachments/ab/a%2Fb%20c.txt");
    assert.equal(canonicalUrl({ url: "/%2e%2e/etc" }), "/%2E%2E/etc");
    assert.equal(canonicalUrl({ url: "/api/me" }), "/api/me");
  });
});

describe("return addresses after signing in", () => {
  it("keeps paths on this server and refuses other sites", () => {
    assert.equal(safeReturn("/servers/1?x=2"), "/servers/1?x=2");
    for (const bad of ["//evil.com", "/\\evil.com", "/\\/evil.com", "/\t/evil.com", "https://evil.com", "evil.com", "/%0a/x\n"]) {
      assert.equal(safeReturn(bad), "/", JSON.stringify(bad));
    }
  });
});

describe("kids' rules can't be stepped around", () => {
  let s: TestServer;
  let kit: string;
  let group: number;
  const req = (cookie: string, method: "GET" | "POST", url: string, payload?: object) => s.app.inject({ method, url, headers: { cookie }, payload });

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" });
    const admin = await account(s, "admin");
    const mom = await account(s, "mom");
    // A parent needs end-to-end encryption turned on before a kid can be linked.
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const b64 = (n: number) => randomBytes(n).toString("base64url");
    const backup = { salt: b64(16), iterations: 600_000, iv: b64(12), ciphertext: b64(150) };
    assert.equal((await s.app.inject({ method: "PUT", url: "/api/e2ee", headers: { cookie: mom }, payload: { publicKey: ecdh.getPublicKey().toString("base64url"), backup } })).statusCode, 200);
    kit = await account(s, "kit");
    const max = await account(s, "max");
    const [kitId, maxId] = ["kit", "max"].map((u) => s.ctx.users.byUsername(u)!.id) as [number, number];
    await req(max, "POST", "/api/friends", { username: "kit" });
    assert.equal((await req(kit, "POST", `/api/friends/${maxId}/accept`)).statusCode, 200);
    assert.equal((await req(admin, "POST", "/api/admin/family", { parent: "mom", kid: "kit" })).statusCode, 200);
    assert.ok(s.ctx.users.byId(kitId)!.isKid);
    group = (await req(kit, "POST", "/api/conversations", { userIds: [maxId], name: "plain" })).json<Conversation>().id;
  });
  after(() => s.close());

  it("filters words in a message sent to an address with %-escapes", async () => {
    assert.equal((await req(kit, "POST", `/api/conversations/${group}/messages`, { body: "this is sh1t" })).statusCode, 400);
    const r = await req(kit, "POST", `/api/conversations/${group}/%6Dessages`, { body: "this is sh1t" });
    assert.equal(r.statusCode, 400, r.body);
  });

  it("filters words in a message sent with files", async () => {
    const boundary = "----dendroptest";
    const multipart = (text: string) =>
      [`--${boundary}`, 'Content-Disposition: form-data; name="body"', "", text, `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="a.txt"', "Content-Type: text/plain", "", "hello", `--${boundary}--`, ""].join("\r\n");
    const send = (text: string) =>
      s.app.inject({ method: "POST", url: `/api/conversations/${group}/messages`, headers: { cookie: kit, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: multipart(text) });
    const bad = await send("this is sh1t");
    assert.equal(bad.statusCode, 400, bad.body);
    assert.equal((await send("this is fine")).statusCode, 200);
  });
});
