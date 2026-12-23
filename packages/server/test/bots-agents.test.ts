import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import type { ChatServer, Message, MessageInPlace, NewBotToken, Reaction, ServerEvent, ServerInvite, Thread } from "@dendrop/shared";
import { account, listen, startServer, type TestServer } from "./helpers.js";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** What lets AI agents use Dendrop through a bot: mentions, replies, reactions, threads and catching up. */
describe("bots for agents", () => {
  let s: TestServer;
  let owner: string, bob: string;
  let bobId: number;
  let serverId: number;
  let general: { id: number; conversationId: number };
  let botId: number;
  let token: string;

  const call = async (cookie: string, method: Method, url: string, payload?: object) => {
    const res = await s.app.inject({ method, url, headers: { cookie }, payload });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const asBot = async (method: Method, url: string, payload?: object) => {
    const res = await s.app.inject({ method, url: `/api/bot/v1${url}`, headers: { authorization: `Bot ${token}` }, payload });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const say = async (cookie: string, conversationId: number, body: string, extra: object = {}) =>
    (await call(cookie, "POST", `/api/conversations/${conversationId}/messages`, { body, ...extra })).body as Message;
  const botGateway = async (query = "") => {
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/bot/v1/gateway${query}`, { headers: { authorization: `Bot ${token}` } });
    await new Promise<void>((resolve, reject) => {
      ws.on("message", (d) => {
        const e = JSON.parse(String(d)) as ServerEvent;
        events.push(e);
        if (e.type === "ready") resolve();
      });
      ws.once("error", reject);
    });
    const messages = () => events.flatMap((e) => (e.type === "message.created" ? [e.message.body] : []));
    return { ws, events, messages };
  };
  const settle = () => new Promise((r) => setTimeout(r, 100));

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" });
    owner = await account(s, "owner");
    bob = await account(s, "bob");
    bobId = s.ctx.users.byUsername("bob")!.id;
    const sv = (await call(owner, "POST", "/api/servers", { name: "Den" })).body as ChatServer;
    serverId = sv.id;
    general = sv.channels[0]!;
    const inv = (await call(owner, "POST", `/api/servers/${serverId}/invites`, {})).body as ServerInvite;
    await call(bob, "POST", `/api/invites/${inv.code}/accept`);
    const made = (await call(owner, "POST", "/api/bots", { username: "claude", displayName: "Claude" })).body as NewBotToken;
    botId = made.bot.id;
    token = made.token;
    // Added without reading messages.
    assert.equal((await call(owner, "POST", `/api/servers/${serverId}/bots`, { botId, readsMessages: false })).status, 200);
  });
  after(() => s.close());

  it("hears messages that @mention it or reply to it, even where it doesn't read messages", async () => {
    const gw = await botGateway();
    await say(bob, general.conversationId, "just chatting");
    const asked = await say(bob, general.conversationId, `<@${botId}> what's for dinner?`);
    assert.deepEqual(asked.mentions, [botId]);
    await settle();
    assert.deepEqual(gw.messages(), [`<@${botId}> what's for dinner?`]);

    // A reply to the bot reaches it even when the reply doesn't ping.
    const mine = (await asBot("POST", `/channels/${general.id}/messages`, { content: "Tacos" })).body as Message;
    await say(bob, general.conversationId, "yum", { replyToId: mine.id, replyPing: false });
    await settle();
    assert.ok(gw.messages().includes("yum"));
    gw.ws.close();

    // It can open one that speaks to it, but not the rest.
    assert.equal((await asBot("GET", `/messages/${asked.id}`)).body.author.username, "bob");
    const other = (await call(owner, "GET", `/api/conversations/${general.conversationId}/messages`)).body as Message[];
    const chatting = other.find((m) => m.body === "just chatting")!;
    assert.equal((await asBot("GET", `/messages/${chatting.id}`)).status, 403);
  });

  it("lists its mentions across servers, and catches up with ?after=", async () => {
    const all = (await asBot("GET", "/mentions")).body as MessageInPlace[];
    assert.deepEqual(
      all.map((x) => x.message.body),
      ["yum", `<@${botId}> what's for dinner?`],
    );
    assert.equal(all[1]!.place.kind, "channel");
    assert.equal(all[1]!.place.channelId, general.id);
    assert.equal(all[1]!.author?.username, "bob");
    const newer = (await asBot("GET", `/mentions?after=${all[1]!.message.id}`)).body as MessageInPlace[];
    assert.deepEqual(
      newer.map((x) => x.message.body),
      ["yum"],
    );
    // @everyone isn't talking to the bot.
    await say(owner, general.conversationId, "@everyone dinner time");
    assert.equal(((await asBot("GET", "/mentions")).body as MessageInPlace[]).length, 2);
  });

  it("only gets mentions on a gateway opened with ?messages=mentions, even where it reads", async () => {
    await call(owner, "PATCH", `/api/bots/${botId}`, { readsMessages: true });
    await call(owner, "PATCH", `/api/servers/${serverId}/bots/${botId}`, { readsMessages: true });
    const everything = await botGateway();
    const mentions = await botGateway("?messages=mentions");
    await say(bob, general.conversationId, "noise");
    await say(bob, general.conversationId, `hey <@${botId}>`);
    await settle();
    assert.deepEqual(everything.messages(), ["noise", `hey <@${botId}>`]);
    assert.deepEqual(mentions.messages(), [`hey <@${botId}>`]);
    everything.ws.close();
    mentions.ws.close();
  });

  it("pages history forward with ?after=", async () => {
    const page = (await asBot("GET", `/channels/${general.id}/messages?limit=100`)).body as Message[];
    const first = (await asBot("GET", `/channels/${general.id}/messages?after=0&limit=2`)).body as Message[];
    assert.deepEqual(
      first.map((m) => m.id),
      page.slice(0, 2).map((m) => m.id),
    );
    const next = (await asBot("GET", `/channels/${general.id}/messages?after=${first[1]!.id}&limit=2`)).body as Message[];
    assert.deepEqual(
      next.map((m) => m.id),
      page.slice(2, 4).map((m) => m.id),
    );
    assert.equal((await asBot("GET", `/channels/${general.id}/messages?after=-1`)).status, 400);
    // People can catch up the same way.
    const forPeople = (await call(bob, "GET", `/api/conversations/${general.conversationId}/messages?after=${first[1]!.id}&limit=2`)).body as Message[];
    assert.deepEqual(
      forPeople.map((m) => m.id),
      next.map((m) => m.id),
    );
  });

  it("replies to messages, pinging their author unless told not to", async () => {
    const q = await say(bob, general.conversationId, `<@${botId}> ping me`);
    const r = await asBot("POST", `/messages/${q.id}/reply`, { content: "Pong" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const reply = r.body as Message;
    assert.equal(reply.replyTo?.id, q.id);
    assert.deepEqual(reply.mentions, [bobId]);
    const quiet = (await asBot("POST", `/messages/${q.id}/reply`, { content: "Shh", ping: false })).body as Message;
    assert.deepEqual(quiet.mentions, []);
    // replyTo on a channel post works too, but only for a message in that channel.
    const viaChannel = (await asBot("POST", `/channels/${general.id}/messages`, { content: "Also", replyTo: q.id })).body as Message;
    assert.equal(viaChannel.replyTo?.id, q.id);
    assert.equal((await asBot("POST", `/channels/${general.id}/messages`, { content: "x", replyTo: 999999 })).status, 404);
  });

  it("reacts to messages and takes reactions back", async () => {
    const m = await say(bob, general.conversationId, "react to this");
    const bobLive = await listen(s, bob);
    const r = await asBot("PUT", `/messages/${m.id}/reactions/${encodeURIComponent("👍")}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body as Reaction[], [{ emoji: "👍", count: 1, userIds: [botId] }]);
    const live = await bobLive.waitFor("message.reactions");
    assert.equal((live as Extract<ServerEvent, { type: "message.reactions" }>).messageId, m.id);
    bobLive.ws.close();
    assert.equal((await asBot("PUT", `/messages/${m.id}/reactions/nope`)).status, 400);
    assert.deepEqual((await asBot("DELETE", `/messages/${m.id}/reactions/${encodeURIComponent("👍")}`)).body, []);
  });

  it("starts threads, reads them and posts in them", async () => {
    const m = await say(bob, general.conversationId, `<@${botId}> plan the trip`);
    const started = await asBot("POST", `/messages/${m.id}/thread`, { title: "Trip plan" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const thread = started.body as Thread;
    assert.equal(thread.title, "Trip plan");
    // Asking again gives the same thread.
    assert.equal(((await asBot("POST", `/messages/${m.id}/thread`, {})).body as Thread).id, thread.id);

    const posted = await asBot("POST", `/threads/${thread.id}/messages`, { content: "Day 1: beach" });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal((posted.body as Message).conversationId, thread.conversationId);
    await say(bob, thread.conversationId, "sounds good");
    const history = (await asBot("GET", `/threads/${thread.id}/messages`)).body as (Message & { author: { username: string } })[];
    assert.deepEqual(
      history.map((x) => [x.author.username, x.body]),
      [
        ["claude", "Day 1: beach"],
        ["bob", "sounds good"],
      ],
    );
    // The thread's count moved with the bot's message too.
    assert.equal(((await asBot("GET", `/threads/${thread.id}`)).body as Thread).messageCount, 2);
    const listed = (await asBot("GET", `/channels/${general.id}/threads`)).body as Thread[];
    assert.deepEqual(
      listed.map((t) => t.id),
      [thread.id],
    );

    // Replying to a message in a thread answers in the thread.
    const inThread = history[1]!;
    const answer = (await asBot("POST", `/messages/${inThread.id}/reply`, { content: "Great" })).body as Message;
    assert.equal(answer.conversationId, thread.conversationId);
    assert.equal((await asBot("POST", `/threads/${thread.id}/typing`)).status, 200);

    // Closed threads are read only.
    await call(owner, "PATCH", `/api/threads/${thread.id}`, { closed: true });
    assert.equal((await asBot("POST", `/threads/${thread.id}/messages`, { content: "late" })).status, 403);
  });

  it("hides thread previews and history where it doesn't read", async () => {
    await call(owner, "PATCH", `/api/servers/${serverId}/bots/${botId}`, { readsMessages: false });
    const listed = (await asBot("GET", `/channels/${general.id}/threads?closed=true`)).body as Thread[];
    assert.equal(listed[0]!.preview, "");
    assert.equal((await asBot("GET", `/threads/${listed[0]!.id}/messages`)).status, 403);
  });

  it("shows itself typing to the others in a channel", async () => {
    const bobLive = await listen(s, bob);
    assert.equal((await asBot("POST", `/channels/${general.id}/typing`)).status, 200);
    const e = (await bobLive.waitFor("typing")) as Extract<ServerEvent, { type: "typing" }>;
    assert.equal(e.userId, botId);
    bobLive.ws.close();
  });
});
