import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { account, startServer, type TestServer } from "./helpers.js";

/** Reads a Server-Sent Events stream the way the Android app does: data lines and keep-alives. */
async function openStream(s: TestServer, cookie: string, device: string) {
  const ac = new AbortController();
  const res = await fetch(`${s.url}/api/push/stream?device=${device}`, { headers: { cookie }, signal: ac.signal });
  const data: string[] = [];
  let pings = 0;
  let ended = false;
  if (res.ok && res.body) {
    void (async () => {
      const dec = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.startsWith("data: ")) data.push(line.slice(6));
            else if (line === ": ping") pings++;
          }
        }
      } catch {
        // Aborted.
      }
      ended = true;
    })();
  }
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { res, data, pings: () => pings, ended: () => ended, until, close: () => ac.abort() };
}

describe("built-in Android notifications (no push app)", () => {
  let s: TestServer;
  const sent: string[] = [];
  let dad: string, mom: string;
  let dm: number;
  const device = "pixel8-abcdefghijklmnop";

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" }, { pushPost: async (url) => (sent.push(url), 201) });
    s.ctx.push.streamHeartbeatMs = 40;
    dad = await account(s, "dad");
    mom = await account(s, "mom");
    const dadId = s.ctx.users.byUsername("dad")!.id;
    const momId = s.ctx.users.byUsername("mom")!.id;
    await s.app.inject({ method: "POST", url: "/api/friends", headers: { cookie: dad }, payload: { username: "mom" } });
    await s.app.inject({ method: "POST", url: `/api/friends/${dadId}/accept`, headers: { cookie: mom } });
    dm = (await s.app.inject({ method: "POST", url: "/api/conversations", headers: { cookie: dad }, payload: { userId: momId } })).json().id;
  });
  after(() => s.close());

  const say = (body: string) => s.app.inject({ method: "POST", url: `/api/conversations/${dm}/messages`, headers: { cookie: dad }, payload: { body } });

  it("says it supports the built-in connection and checks device ids", async () => {
    assert.equal((await s.app.inject("/api/push/config")).json().stream, true);
    const bad = await s.app.inject({ method: "POST", url: "/api/push/subscriptions", headers: { cookie: mom }, payload: { endpoint: "dendrop://stream/short" } });
    assert.equal(bad.statusCode, 400);
    const anon = await s.app.inject({ method: "GET", url: `/api/push/stream?device=${device}` });
    assert.equal(anon.statusCode, 401);
    const unknown = await s.app.inject({ method: "GET", url: `/api/push/stream?device=${device}`, headers: { cookie: mom } });
    assert.equal(unknown.statusCode, 404, "not signed up yet, so the app signs up again");
    const ok = await s.app.inject({
      method: "POST",
      url: "/api/push/subscriptions",
      headers: { cookie: mom },
      payload: { endpoint: `dendrop://stream/${device}`, provider: "builtin", deviceName: "Pixel 8" },
    });
    assert.equal(ok.statusCode, 204);
    const notMine = await s.app.inject({ method: "GET", url: `/api/push/stream?device=${device}`, headers: { cookie: dad } });
    assert.equal(notMine.statusCode, 404);
  });

  it("writes content-free wake-ups down the open connection, and keeps it alive", async () => {
    const st = await openStream(s, mom, device);
    assert.equal(st.res.status, 200);
    assert.match(st.res.headers.get("content-type")!, /^text\/event-stream/);
    await st.until(() => s.ctx.push.streamCount === 1);
    await say("secret dinner plans");
    await st.until(() => st.data.length >= 1);
    assert.deepEqual(st.data, ['{"type":"message"}']);
    assert.equal(sent.length, 0, "nothing goes to an outside push service");
    await st.until(() => st.pings() >= 2);
    assert.ok(st.pings() >= 2);
    st.close();
    await st.until(() => s.ctx.push.streamCount === 0);
    assert.equal(s.ctx.push.streamCount, 0);
  });

  it("keeps what arrived while the phone was offline, once per kind, until it reconnects", async () => {
    await say("one");
    await say("two");
    await s.app.inject({ method: "POST", url: `/api/conversations/${dm}/messages`, headers: { cookie: dad }, payload: { body: "three" } });
    const st = await openStream(s, mom, device);
    await st.until(() => st.data.length >= 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(st.data, ['{"type":"message"}']);
    st.close();
    await st.until(() => s.ctx.push.streamCount === 0);
  });

  it("closes the connection when the phone is taken off or its owner signs out", async () => {
    const st = await openStream(s, mom, device);
    await st.until(() => s.ctx.push.streamCount === 1);
    await s.app.inject({ method: "DELETE", url: "/api/push/subscriptions", headers: { cookie: mom }, payload: { endpoint: `dendrop://stream/${device}` } });
    await st.until(st.ended);
    assert.ok(st.ended());

    await s.app.inject({ method: "POST", url: "/api/push/subscriptions", headers: { cookie: mom }, payload: { endpoint: `dendrop://stream/${device}` } });
    const st2 = await openStream(s, mom, device);
    await st2.until(() => s.ctx.push.streamCount === 1);
    await s.app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: mom } });
    await st2.until(st2.ended);
    assert.ok(st2.ended(), "a signed-out session stops getting wake-ups at the next keep-alive");
  });
});
