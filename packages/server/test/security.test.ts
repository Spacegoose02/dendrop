import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Conversation } from "@dendrop/shared";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { canonicalUrl } from "../src/app.js";
import { safeReturn } from "../src/auth/oidc.js";
import { frameAncestors, trustProxy } from "../src/config.js";
import { LOGIN_TRIES_PER_IP } from "../src/routes/auth.js";
import { BlockedError, safePost } from "../src/safe-fetch.js";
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

describe("bots' events addresses", () => {
  let s: TestServer;
  let admin: string;
  before(async () => {
    s = await startServer();
    admin = await account(s, "admin");
  });
  after(() => s.close());

  it("refuses addresses on the server's own network until a super admin allows them", async () => {
    const call = (method: "POST" | "PATCH" | "PUT", url: string, payload: object) => s.app.inject({ method, url, headers: { cookie: admin }, payload });
    const bot = (await call("POST", "/api/bots", { username: "helper" })).json<{ bot: { id: number } }>().bot;
    for (const url of ["http://127.0.0.1:3000/events", "http://192.168.1.1/", "http://mybot:3000/events", "http://[::1]/x", "http://router.local/"]) {
      const r = await call("PATCH", `/api/bots/${bot.id}`, { eventsUrl: url });
      assert.equal(r.statusCode, 400, url);
    }
    assert.equal((await call("PATCH", `/api/bots/${bot.id}`, { eventsUrl: "https://bot.example.com:8443/events" })).statusCode, 200);
    assert.equal((await call("PUT", "/api/admin/bots", { localAddresses: true })).statusCode, 200);
    assert.equal((await call("PATCH", `/api/bots/${bot.id}`, { eventsUrl: "http://mybot:3000/events" })).statusCode, 200);
  });

  it("posts with safePost: private names refused unless allowed, redirects not followed", async () => {
    const seen: string[] = [];
    const local = http.createServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/moved") {
        res.writeHead(302, { location: "/events" }).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    const port = (local.address() as AddressInfo).port;
    try {
      const o = { headers: { "content-type": "application/json" }, body: "{}", maxBytes: 1024 };
      await assert.rejects(safePost(`http://127.0.0.1:${port}/events`, o), BlockedError);
      await assert.rejects(safePost(`http://localhost:${port}/events`, o), BlockedError);
      const ok = await safePost(`http://127.0.0.1:${port}/events`, { ...o, allowPrivate: true });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.toString(), '{"ok":true}');
      const moved = await safePost(`http://127.0.0.1:${port}/moved`, { ...o, allowPrivate: true });
      assert.equal(moved.status, 302);
      assert.deepEqual(seen, ["/events", "/moved"]);
    } finally {
      local.close();
    }
  });
});

describe("framing", () => {
  it("only lets Dendrop's own pages frame it by default", async () => {
    const s = await startServer();
    try {
      const r = await s.app.inject({ method: "GET", url: "/api/health" });
      assert.equal(r.headers["x-frame-options"], "SAMEORIGIN");
      assert.equal(r.headers["content-security-policy"], "frame-ancestors 'self'");
    } finally {
      await s.close();
    }
  });

  it("lets the sites in DENDROP_FRAME_ANCESTORS frame it", async () => {
    const s = await startServer({ DENDROP_FRAME_ANCESTORS: "https://ha.example.com, http://unraid.lan:8080" });
    try {
      const r = await s.app.inject({ method: "GET", url: "/api/health" });
      assert.equal(r.headers["x-frame-options"], undefined);
      assert.equal(r.headers["content-security-policy"], "frame-ancestors 'self' https://ha.example.com http://unraid.lan:8080");
    } finally {
      await s.close();
    }
    assert.throws(() => frameAncestors("ha.example.com"), /isn't an origin/);
    assert.throws(() => frameAncestors("https://x.com; script-src *"), /isn't an origin/);
  });
});

describe("trusted proxies", () => {
  it("reads DENDROP_TRUST_PROXY", () => {
    assert.equal(trustProxy(undefined), true);
    assert.equal(trustProxy("false"), false);
    assert.deepEqual(trustProxy("172.18.0.0/16, 10.0.0.2"), ["172.18.0.0/16", "10.0.0.2"]);
  });

  it("ignores X-Forwarded-For when it's off, so the per-address sign-in limit can't be dodged", async () => {
    for (const [env, otherAddress] of [
      [{}, 401],
      [{ DENDROP_TRUST_PROXY: "false" }, 429],
    ] as const) {
      const s = await startServer(env);
      try {
        const login = (i: number, from: string) =>
          s.app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-forwarded-for": from }, payload: { username: `nobody${i}`, password: "wrong password" } });
        for (let i = 0; i < LOGIN_TRIES_PER_IP; i++) assert.equal((await login(i, "203.0.113.9")).statusCode, 401);
        assert.equal((await login(999, "203.0.113.9")).statusCode, 429);
        // A made-up address only gets a fresh count when forwarded addresses are believed.
        assert.equal((await login(1000, "198.51.100.7")).statusCode, otherAddress);
      } finally {
        await s.close();
      }
    }
  });
});

describe("TinyAuth sign-in round trips", () => {
  let idp: http.Server;
  let issuer = "";
  before(async () => {
    idp = http.createServer((req, res) => {
      if (req.url === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"] }),
        );
        return;
      }
      res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid_grant"}');
    });
    await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  });
  after(() => idp.close());

  it("refuses a callback that comes back to a different browser", async () => {
    const s = await startServer({ DENDROP_PUBLIC_URL: "https://chat.example.com", DENDROP_OIDC_ISSUER: issuer, DENDROP_OIDC_CLIENT_ID: "dendrop" });
    try {
      const host = { host: "chat.example.com" };
      const begin = async () => {
        const r = await s.app.inject({ method: "GET", url: "/api/auth/oidc/start", headers: host });
        assert.equal(r.statusCode, 302, r.body);
        const state = new URL(String(r.headers.location)).searchParams.get("state")!;
        const cookie = r.cookies.find((c) => c.name === "dendrop_signin");
        assert.ok(cookie?.httpOnly);
        return { state, cookie: `dendrop_signin=${cookie!.value}` };
      };
      // Someone else's callback link (their state, no cookie here): refused before any token exchange.
      const theirs = await begin();
      const stolen = await s.app.inject({ method: "GET", url: `/api/auth/oidc/callback?code=abc&state=${theirs.state}`, headers: host });
      assert.match(decodeURIComponent(String(stolen.headers.location)), /started in another browser/);
      // The same browser gets past that check (and on to the token exchange, which this IdP refuses).
      const mine = await begin();
      const back = await s.app.inject({ method: "GET", url: `/api/auth/oidc/callback?code=abc&state=${mine.state}`, headers: { ...host, cookie: mine.cookie } });
      assert.doesNotMatch(decodeURIComponent(String(back.headers.location)), /another browser/);
      // Started on another address (the LAN IP): no cookie can come back, so it isn't tied.
      const lan = await s.app.inject({ method: "GET", url: "/api/auth/oidc/start", headers: { host: "192.168.1.20:3000" } });
      assert.equal(lan.statusCode, 302);
      assert.equal(lan.cookies.find((c) => c.name === "dendrop_signin"), undefined);
    } finally {
      await s.close();
    }
  });
});
