import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Conversation, Message } from "@dendrop/shared";
import { account, listen, startServer, type TestServer } from "./helpers.js";

const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

describe("disappearing messages", () => {
  let s: TestServer;
  let ana: string, ben: string, kid: string;
  let anaId: number, benId: number, kidId: number, parentId: number;
  let dm: number, kidDm: number;

  const call = async <T = Conversation>(cookie: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => {
    const res = await s.app.inject({ method, url, headers: { cookie }, payload });
    return { status: res.statusCode, body: res.json<T & { error?: string }>() };
  };
  const befriend = async (a: string, b: string, bId: number, aId: number) => {
    await call(a, "POST", "/api/friends", { username: s.ctx.users.byId(bId)!.username });
    await call(b, "POST", `/api/friends/${aId}/accept`);
  };
  const send = async (cookie: string, cid: number, body: string) => (await call<Message>(cookie, "POST", `/api/conversations/${cid}/messages`, { body })).body;
  const messages = async (cookie: string, cid: number) => (await call<Message[]>(cookie, "GET", `/api/conversations/${cid}/messages`)).body;

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" });
    ana = await account(s, "ana");
    ben = await account(s, "ben");
    kid = await account(s, "kid");
    await account(s, "parent");
    [anaId, benId, kidId, parentId] = ["ana", "ben", "kid", "parent"].map((n) => s.ctx.users.byUsername(n)!.id) as [number, number, number, number];
    await befriend(ana, ben, benId, anaId);
    await befriend(ana, kid, kidId, anaId);
    dm = (await call(ana, "POST", "/api/conversations", { userId: benId })).body.id;
    kidDm = (await call(ana, "POST", "/api/conversations", { userId: kidId })).body.id;
  });
  after(() => s.close());

  it("only takes the listed timers, from members", async () => {
    for (const bad of [{ seconds: 30 }, { seconds: "3600" }, { seconds: -1 }]) {
      assert.equal((await call(ana, "PUT", `/api/conversations/${dm}/disappearing`, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call(kid, "PUT", `/api/conversations/${dm}/disappearing`, { seconds: 3600 })).status, 404, "not in that chat");
  });

  it("stamps new messages with when they disappear, tells both people, and deletes them on time", async () => {
    const benWs = await listen(s, ben);
    try {
      const before = await send(ana, dm, "sent before the timer");
      assert.equal(before.expiresAt, null);

      const r = await call(ben, "PUT", `/api/conversations/${dm}/disappearing`, { seconds: 3600 });
      assert.equal(r.status, 200);
      assert.equal(r.body.disappearAfter, 3600);
      assert.equal((await benWs.waitFor("conversation.updated")).conversation.disappearAfter, 3600);

      const m = await send(ana, dm, "gone in an hour");
      assert.ok(m.expiresAt);
      const lag = Date.parse(m.expiresAt) - Date.parse(m.createdAt);
      assert.equal(lag, 3600_000);

      // Not yet.
      assert.equal(s.ctx.sweepDisappearing!(later(60)), 0);
      assert.equal((await messages(ben, dm)).find((x) => x.id === m.id)?.body, "gone in an hour");

      // An hour on: deleted for everyone, and the event says so.
      assert.equal(s.ctx.sweepDisappearing!(later(3601)), 1);
      const ev = await benWs.waitFor("message.updated");
      assert.equal(ev.message.id, m.id);
      assert.equal(ev.message.deleted, true);
      const after = await messages(ben, dm);
      assert.equal(after.find((x) => x.id === m.id)?.body, "");
      assert.equal(after.find((x) => x.id === before.id)?.body, "sent before the timer", "earlier messages stay");
    } finally {
      benWs.ws.close();
    }
  });

  it("can be turned off again", async () => {
    const r = await call(ana, "PUT", `/api/conversations/${dm}/disappearing`, { seconds: null });
    assert.equal(r.body.disappearAfter, null);
    assert.equal((await send(ana, dm, "stays")).expiresAt, null);
  });

  it("isn't allowed in a chat with a kid, and linking a kid turns it off", async () => {
    // Not linked yet: allowed.
    assert.equal((await call(ana, "PUT", `/api/conversations/${kidDm}/disappearing`, { seconds: 86400 })).status, 200);
    // Linking needs the parent to have encryption on; a stand-in key will do here.
    s.ctx.db.prepare("UPDATE users SET public_key = ? WHERE id = ?").run("B".padEnd(87, "A"), parentId);
    s.ctx.family.link(parentId, kidId);
    const chats = (await call<Conversation[]>(ana, "GET", "/api/conversations")).body as unknown as Conversation[];
    assert.equal(chats.find((c) => c.id === kidDm)?.disappearAfter, null);
    assert.equal((await call(ana, "PUT", `/api/conversations/${kidDm}/disappearing`, { seconds: 86400 })).status, 403);
  });
});
