import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";
import type { AdminBots, Bot, BotInvite, ChatServer, Message, MessageInPlace, NewBotToken, ServerEvent, ServerInvite } from "@dendrop/shared";
import { BOT_LIMITS } from "@dendrop/shared";
import { signEvent } from "../src/bots.js";
import { now } from "../src/db.js";
import { ServerRepo } from "../src/servers.js";
import { account, listen, startServer, type TestServer } from "./helpers.js";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

describe("bots", () => {
  let s: TestServer;
  let owner: string, bob: string, kid: string;
  let bobId: number;
  let serverId: number;
  let general: { id: number; conversationId: number };
  let secret: { id: number; conversationId: number };
  let bot: Bot;
  let token: string;
  /** What the events address got, and what it answers to clicks. */
  const posted: { url: string; headers: Record<string, string>; body: string }[] = [];
  let answer: unknown = undefined;

  const call = async (cookie: string, method: Method, url: string, payload?: object) => {
    const res = await s.app.inject({ method, url, headers: { cookie }, payload });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const asBot = async (method: Method, url: string, payload?: object, t = token) => {
    const res = await s.app.inject({ method, url: `/api/bot/v1${url}`, headers: { authorization: `Bot ${t}` }, payload });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const botGateway = async (t = token) => {
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`${s.url.replace("http", "ws")}/api/bot/v1/gateway`, { headers: { authorization: `Bot ${t}` } });
    await new Promise<void>((resolve, reject) => {
      ws.on("message", (d) => {
        const e = JSON.parse(String(d)) as ServerEvent;
        events.push(e);
        if (e.type === "ready") resolve();
      });
      ws.once("close", () => reject(new Error("closed")));
      ws.once("error", reject);
    });
    const waitFor = async <T extends ServerEvent["type"]>(type: T, timeout = 2000): Promise<Extract<ServerEvent, { type: T }>> => {
      const start = Date.now();
      for (;;) {
        const i = events.findIndex((e) => e.type === type);
        if (i >= 0) return events.splice(i, 1)[0] as Extract<ServerEvent, { type: T }>;
        if (Date.now() - start > timeout) throw new Error(`no ${type} event`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    return { ws, events, waitFor };
  };

  before(async () => {
    s = await startServer(
      { DENDROP_SIGNUP: "true" },
      {
        botFetch: async (url, init) => {
          posted.push({ url, headers: init.headers, body: init.body ?? "" });
          const event = JSON.parse(init.body ?? "{}") as ServerEvent;
          const json = event.type === "interaction.created" ? answer : undefined;
          return {
            ok: true,
            status: 200,
            json: async () => json,
            arrayBuffer: async () => new ArrayBuffer(0),
            headers: { get: (n: string) => (n === "content-type" && json !== undefined ? "application/json" : null) },
          };
        },
      },
    );
    owner = await account(s, "owner");
    bob = await account(s, "bob");
    kid = await account(s, "kid");
    bobId = s.ctx.users.byUsername("bob")!.id;
    const kidId = s.ctx.users.byUsername("kid")!.id;
    s.ctx.db.prepare("INSERT INTO family_links (kid_id, parent_id, created_at) VALUES (?, ?, ?)").run(kidId, s.ctx.users.byUsername("owner")!.id, now());

    const sv = (await call(owner, "POST", "/api/servers", { name: "Den" })).body as ChatServer;
    serverId = sv.id;
    general = sv.channels[0]!;
    secret = (await call(owner, "POST", `/api/servers/${serverId}/channels`, { name: "grown-ups", locked: true })).body;
    const inv = (await call(owner, "POST", `/api/servers/${serverId}/invites`, {})).body as ServerInvite;
    assert.equal((await call(bob, "POST", `/api/invites/${inv.code}/accept`)).status, 200);
  });
  after(() => s.close());

  it("lets grown-ups who run a server make bots, and shows the token once", async () => {
    assert.equal((await call(bob, "POST", "/api/bots", { username: "nope" })).status, 403);
    assert.equal((await call(kid, "POST", "/api/bots", { username: "nope" })).status, 403);
    assert.equal((await call(kid, "GET", "/api/bots")).body.canMake, false);
    assert.equal((await call(owner, "POST", "/api/bots", { username: "bob" })).status, 409);

    const r = await call(owner, "POST", "/api/bots", { username: "denduty", displayName: "Den Duty", description: "Chores" });
    assert.equal(r.status, 200);
    ({ bot, token } = r.body as NewBotToken);
    assert.equal(bot.displayName, "Den Duty");
    assert.equal(bot.readsMessages, false);
    assert.ok(bot.signingSecret);
    assert.match(token, new RegExp(`^${bot.id}\\.`));

    // The token works on the bot API only; a session cookie doesn't count there.
    assert.equal((await asBot("GET", "/me")).body.username, "denduty");
    assert.equal((await asBot("GET", "/me", undefined, `${bot.id}.wrongwrongwrongwrongwrong`)).status, 401);
    assert.equal((await call(owner, "GET", "/api/bot/v1/me")).status, 401);
    const asUser = await s.app.inject({ method: "GET", url: "/api/me", headers: { authorization: `Bot ${token}` } });
    assert.equal(asUser.statusCode, 401);
    // Bots can't sign in or be friends, so they're never in DMs or encrypted chats.
    assert.equal((await call(bob, "POST", "/api/friends", { username: "denduty" })).status, 400);
    const login = await s.app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "denduty", password: "" } });
    assert.notEqual(login.statusCode, 200);
    // Other people don't see it.
    assert.deepEqual((await call(bob, "GET", "/api/bots")).body.bots, []);
  });

  it("joins a server when its owner or an admin adds it, as a member", async () => {
    assert.equal((await call(bob, "POST", `/api/servers/${serverId}/bots`, { botId: bot.id })).status, 403);
    const r = await call(owner, "GET", `/api/servers/${serverId}/bots`);
    assert.deepEqual(r.body.addable.map((b: Bot) => b.id), [bot.id]);
    const added = await call(owner, "POST", `/api/servers/${serverId}/bots`, { botId: bot.id });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.bots.map((b: Bot) => b.id), [bot.id]);
    const sv = (await call(bob, "GET", `/api/servers/${serverId}`)).body as ChatServer;
    const member = sv.members.find((m) => m.user.id === bot.id)!;
    assert.equal(member.role, "member");
    assert.equal(member.user.isBot, true);
    // Never an admin or owner.
    assert.equal((await call(owner, "PATCH", `/api/servers/${serverId}/members/${bot.id}`, { role: "admin" })).status, 400);
    assert.equal((await call(owner, "POST", `/api/servers/${serverId}/transfer`, { userId: bot.id })).status, 400);
    // It sees open channels, not locked ones it wasn't picked for.
    const seen = (await asBot("GET", "/servers")).body as ChatServer[];
    assert.deepEqual(seen[0]!.channels.map((c) => c.id), [general.id]);
    assert.equal((await asBot("POST", `/channels/${secret.id}/messages`, { content: "hi" })).status, 404);
    // A role can open a locked channel to it, but never gives it moderator permissions.
    const role = (await call(owner, "POST", `/api/servers/${serverId}/roles`, { name: "Helpers", permissions: ["kickMembers", "deleteMessages"] })).body as { id: number };
    await call(owner, "PATCH", `/api/servers/${serverId}/channels/${secret.id}`, { roleIds: [role.id] });
    assert.equal((await call(owner, "PUT", `/api/servers/${serverId}/members/${bot.id}/roles`, { roleIds: [role.id] })).status, 200);
    assert.deepEqual(new ServerRepo(s.ctx.db, s.ctx.users).permissions(serverId, bot.id), []);
    const withRole = (await asBot("GET", "/servers")).body as ChatServer[];
    assert.deepEqual(withRole[0]!.channels.map((c) => c.id).sort(), [general.id, secret.id].sort());
    await call(owner, "PUT", `/api/servers/${serverId}/members/${bot.id}/roles`, { roleIds: [] });
  });

  it("lets its owner give it a profile picture that shows on its messages", async () => {
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6300010000000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    const boundary = "----dendrop";
    const upload = (cookie: string) =>
      s.app.inject({
        method: "PUT",
        url: `/api/bots/${bot.id}/avatar`,
        headers: { cookie, "content-type": `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.concat([
          Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="p.png"\r\ncontent-type: image/png\r\n\r\n`),
          png,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]),
      });
    // Only its owner.
    assert.equal((await upload(bob)).statusCode, 404);
    const r = await upload(owner);
    assert.equal(r.statusCode, 200);
    const avatar = (r.json() as Bot).avatar!;
    assert.match(avatar, new RegExp(`^/api/users/${bot.id}/pictures/[0-9a-f]{32}$`));
    // Its owner and people in its servers see it; strangers don't.
    assert.equal((await s.app.inject({ method: "GET", url: avatar, headers: { cookie: owner } })).statusCode, 200);
    assert.equal((await s.app.inject({ method: "GET", url: avatar, headers: { cookie: bob } })).statusCode, 200);
    assert.equal((await s.app.inject({ method: "GET", url: avatar, headers: { cookie: kid } })).statusCode, 404);
    const sv = (await call(bob, "GET", `/api/servers/${serverId}`)).body as ChatServer;
    assert.equal(sv.members.find((m) => m.user.id === bot.id)!.user.avatar, avatar);
    // Taking it off.
    assert.equal((await call(bob, "DELETE", `/api/bots/${bot.id}/avatar`)).status, 404);
    const off = await call(owner, "DELETE", `/api/bots/${bot.id}/avatar`);
    assert.equal(off.body.avatar, null);
    assert.equal((await s.app.inject({ method: "GET", url: avatar, headers: { cookie: bob } })).statusCode, 404);
  });

  it("posts messages with buttons, and checks them", async () => {
    const bobLive = await listen(s, bob);
    const r = await asBot("POST", `/channels/${general.id}/messages`, {
      content: "⏳ Kid finished Dishes",
      buttons: [
        { id: "approve:7", label: "Approve", style: "success" },
        { id: "reject:7", label: "Send back", style: "danger" },
        { url: "https://denduty.example/chores/7", label: "Open" },
      ],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = r.body as Message;
    assert.equal(m.authorId, bot.id);
    assert.equal(m.buttons?.length, 3);
    assert.equal(m.buttons?.[1]?.style, "danger");
    assert.equal((await bobLive.waitFor("message.created")).message.buttons?.[0]?.id, "approve:7");
    bobLive.ws.close();

    for (const buttons of [
      [{ label: "No id" }],
      [{ id: "a", label: "" }],
      [{ id: "a", label: "x", style: "rainbow" }],
      [{ id: "a b", label: "x" }],
      [{ id: "a", label: "x" }, { id: "a", label: "y" }],
      [{ url: "javascript:alert(1)", label: "x" }],
      Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, label: "x" })),
    ]) {
      assert.equal((await asBot("POST", `/channels/${general.id}/messages`, { content: "x", buttons })).status, 400, JSON.stringify(buttons));
    }
    // Edits change text and buttons; null takes the buttons away.
    const e = await asBot("PATCH", `/messages/${m.id}`, { content: "✅ Approved", buttons: null });
    assert.equal(e.body.body, "✅ Approved");
    assert.equal(e.body.buttons, null);
    // Not someone else's message.
    const bobs = (await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: "mine" })).body as Message;
    assert.equal((await asBot("PATCH", `/messages/${bobs.id}`, { content: "hacked" })).status, 404);
    assert.equal((await asBot("DELETE", `/messages/${bobs.id}`)).status, 404);
  });

  it("pings people it @mentions, like anyone else's message", async () => {
    const bobLive = await listen(s, bob);
    const r = await asBot("POST", `/channels/${general.id}/messages`, { content: "Hey @Bob. Also @nobody, @everyone and mail@bob.example" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = r.body as Message;
    // A known username becomes a real mention; unknown names, @everyone and emails stay text.
    assert.equal(m.body, `Hey <@${bobId}>. Also @nobody, @everyone and mail@bob.example`);
    assert.deepEqual(m.mentions, [bobId]);
    assert.equal(m.mentionsEveryone, false);
    const live = (await bobLive.waitFor("message.created")) as Extract<ServerEvent, { type: "message.created" }> & { notify?: boolean; mentioned?: boolean };
    assert.equal(live.notify, true);
    assert.equal(live.mentioned, true);
    bobLive.ws.close();
    // It shows in Bob's mentions inbox.
    const inbox = (await call(bob, "GET", "/api/mentions")).body as MessageInPlace[];
    assert.ok(inbox.some((x) => x.message.id === m.id));
    // An edit can add a mention too.
    const plain = (await asBot("POST", `/channels/${general.id}/messages`, { content: "later" })).body as Message;
    assert.deepEqual(plain.mentions, []);
    assert.deepEqual((await asBot("PATCH", `/messages/${plain.id}`, { content: "later @bob" })).body.mentions, [bobId]);
  });

  it("only reads other people's messages when its owner turns that on", async () => {
    const gw = await botGateway();
    await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: "private-ish" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gw.events.filter((e) => e.type === "message.created").length, 0);
    assert.equal((await asBot("GET", `/channels/${general.id}/messages`)).status, 403);

    assert.equal((await call(bob, "PATCH", `/api/bots/${bot.id}`, { readsMessages: true })).status, 404);
    assert.equal((await call(owner, "PATCH", `/api/bots/${bot.id}`, { readsMessages: true })).body.readsMessages, true);
    // Asking isn't enough: it was added before it asked, so this server hasn't allowed it yet.
    await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: "not yet" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(gw.events.filter((e) => e.type === "message.created").length, 0);
    assert.equal((await asBot("GET", `/channels/${general.id}/messages`)).status, 403);
    assert.equal(((await asBot("GET", "/servers")).body as ChatServer[])[0]!.botAccess?.readsMessages, false);
    const listed = (await call(owner, "GET", `/api/servers/${serverId}/bots`)).body.bots as Bot[];
    assert.equal(listed[0]!.readsHere, false);

    // Only someone who manages the server's bots can allow it, and the bot hears about it.
    assert.equal((await call(bob, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: true })).status, 403);
    assert.equal((await call(owner, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: "yes" })).status, 400);
    const allowed = await call(owner, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: true });
    assert.equal(allowed.status, 200);
    assert.equal((allowed.body.bots as Bot[])[0]!.readsHere, true);
    for (;;) {
      const e = await gw.waitFor("server.updated");
      if (e.server.botAccess?.readsMessages) break;
    }
    await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: "hello bot" });
    assert.equal((await gw.waitFor("message.created")).message.body, "hello bot");
    const history = (await asBot("GET", `/channels/${general.id}/messages`)).body as Message[];
    assert.equal(history.at(-1)!.body, "hello bot");
    assert.equal((history.at(-1) as Message & { author: { username: string } }).author.username, "bob");
    // Typing and presence aren't for bots.
    assert.ok(gw.events.every((e) => ["ready", "message.created", "message.updated", "server.updated", "server.removed", "interaction.created"].includes(e.type)));
    gw.ws.close();
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { readsMessages: false });
    // The server's say stays, but a bot that stops asking stops reading.
    assert.equal((await asBot("GET", `/channels/${general.id}/messages`)).status, 403);
    await call(owner, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: false });
  });

  it("lets each server decide whether a bot reads messages there", async () => {
    // A second server run by Bob, who adds the owner's bot once it's public.
    s.ctx.db.prepare("UPDATE users SET can_create_servers = 1 WHERE id = ?").run(bobId);
    const other = (await call(bob, "POST", "/api/servers", { name: "Bob's place" })).body as ChatServer;
    const otherGeneral = other.channels[0]!;
    assert.equal((await call(bob, "POST", `/api/servers/${other.id}/bots`, { botId: bot.id })).status, 404);
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: true, readsMessages: true });
    await call(owner, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: true });
    // Bob adds it without letting it read.
    const added = await call(bob, "POST", `/api/servers/${other.id}/bots`, { botId: bot.id, readsMessages: false });
    assert.equal(added.status, 200);
    assert.equal((added.body.bots as Bot[])[0]!.readsHere, false);

    const gw = await botGateway();
    await call(bob, "POST", `/api/conversations/${otherGeneral.conversationId}/messages`, { body: "bob's secret" });
    await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: "in the den" });
    const e = await gw.waitFor("message.created");
    assert.equal(e.message.body, "in the den");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!gw.events.some((x) => x.type === "message.created" && x.message.body === "bob's secret"));
    assert.equal((await asBot("GET", `/channels/${otherGeneral.id}/messages`)).status, 403);
    assert.equal((await asBot("GET", `/channels/${general.id}/messages`)).status, 200);
    const mine = ((await asBot("GET", "/servers")).body as ChatServer[]).map((sv) => [sv.id, sv.botAccess?.readsMessages]);
    assert.deepEqual(mine, [
      [serverId, true],
      [other.id, false],
    ]);
    // People don't get botAccess on their own view.
    assert.equal(((await call(bob, "GET", `/api/servers/${other.id}`)).body as ChatServer).botAccess, undefined);
    gw.ws.close();

    // Left out, a bot that asks is allowed on joining.
    await call(bob, "DELETE", `/api/servers/${other.id}/bots/${bot.id}`);
    assert.equal(((await call(bob, "POST", `/api/servers/${other.id}/bots`, { botId: bot.id })).body.bots as Bot[])[0]!.readsHere, true);
    await call(bob, "DELETE", `/api/servers/${other.id}/bots/${bot.id}`);
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: false, readsMessages: false });
    await call(owner, "PATCH", `/api/servers/${serverId}/bots/${bot.id}`, { readsMessages: false });
  });

  it("has an invite link that shows the bot and the servers you could add it to", async () => {
    // Private: only its owner sees it, and only servers it isn't in yet.
    assert.equal((await call(bob, "GET", `/api/bots/${bot.id}/invite`)).status, 404);
    const own = (await call(owner, "GET", `/api/bots/${bot.id}/invite`)).body as BotInvite;
    assert.equal(own.bot.id, bot.id);
    assert.equal(own.bot.signingSecret, undefined);
    assert.ok(!own.servers.some((sv) => sv.id === serverId));

    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: true, readsMessages: true });
    const other = (await call(bob, "GET", "/api/servers")).body as ChatServer[];
    const bobs = other.find((sv) => sv.ownerId === bobId)!;
    const inv = (await call(bob, "GET", `/api/bots/${bot.id}/invite`)).body as BotInvite;
    // Bob can add it to the server he runs, not to the owner's, where he's a plain member.
    assert.deepEqual(inv.servers.map((sv) => sv.id), [bobs.id]);
    assert.equal(inv.bot.readsMessages, true);
    assert.deepEqual((await call(kid, "GET", `/api/bots/${bot.id}/invite`)).body.servers, []);

    // Adding it is logged in that server's audit log, with what it was allowed.
    assert.equal((await call(bob, "POST", `/api/servers/${bobs.id}/bots`, { botId: bot.id, readsMessages: true })).status, 200);
    await call(bob, "PATCH", `/api/servers/${bobs.id}/bots/${bot.id}`, { readsMessages: false });
    const log = (await call(bob, "GET", `/api/servers/${bobs.id}/audit`)).body as { action: string; details: string }[];
    assert.deepEqual(
      log.filter((e) => e.action.startsWith("bot.")).slice(0, 2).map((e) => [e.action, e.details]),
      [
        ["bot.access", "can't read messages"],
        ["bot.add", "can read messages"],
      ],
    );
    assert.deepEqual((await call(bob, "GET", `/api/bots/${bot.id}/invite`)).body.servers, []);
    await call(bob, "DELETE", `/api/servers/${bobs.id}/bots/${bot.id}`);
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: false, readsMessages: false });
  });

  it("tells the bot about clicks over its gateway, and sends its reply to the clicker only", async () => {
    const m = (await asBot("POST", `/channels/${general.id}/messages`, { content: "Pick", buttons: [{ id: "yes", label: "Yes" }, { id: "off", label: "Off", disabled: true }] }))
      .body as Message;
    // Nobody's listening yet (once the last test's connection has closed).
    for (let i = 0; i < 100 && s.ctx.bots.online(bot.id); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await call(bob, "POST", `/api/messages/${m.id}/buttons/yes`)).status, 503);

    const gw = await botGateway();
    const bobLive = await listen(s, bob);
    const ownerLive = await listen(s, owner);
    assert.equal((await call(bob, "POST", `/api/messages/${m.id}/buttons/nope`)).status, 404);
    assert.equal((await call(bob, "POST", `/api/messages/${m.id}/buttons/off`)).status, 409);
    const click = await call(bob, "POST", `/api/messages/${m.id}/buttons/yes`);
    assert.equal(click.status, 200);
    assert.equal(click.body.reply, null);
    const { interaction } = await gw.waitFor("interaction.created");
    assert.equal(interaction.user.id, bobId);
    assert.equal(interaction.role, "member");
    assert.equal(interaction.buttonId, "yes");
    assert.equal(interaction.channelId, general.id);

    assert.equal((await asBot("POST", `/interactions/${interaction.id}/reply`, { content: "Got it, Bob" })).status, 200);
    assert.equal((await bobLive.waitFor("interaction.reply")).content, "Got it, Bob");
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(!ownerLive.events.some((e) => e.type === "interaction.reply"));
    assert.equal((await asBot("POST", `/interactions/${interaction.id}/reply`, { content: "again" })).status, 409);
    gw.ws.close();
    bobLive.ws.close();
    ownerLive.ws.close();
  });

  it("POSTs signed events to its events address and uses the answer to a click", async () => {
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { eventsUrl: "https://bot.example/events" });
    const secretKey = (await call(owner, "GET", "/api/bots")).body.bots[0].signingSecret as string;
    posted.length = 0;
    const m = (await asBot("POST", `/channels/${general.id}/messages`, { content: "Approve?", buttons: [{ id: "approve", label: "Approve", style: "success" }] }))
      .body as Message;
    await new Promise((r) => setTimeout(r, 50));
    const created = posted.find((p) => p.headers["x-dendrop-event"] === "message.created")!;
    assert.ok(created);
    assert.equal(created.headers["x-dendrop-signature"], signEvent(secretKey, created.headers["x-dendrop-timestamp"]!, created.body));

    answer = { reply: "Approved ✅", update: { content: "✅ Approved by Bob", buttons: [] } };
    const bobLive = await listen(s, bob);
    const click = await call(bob, "POST", `/api/messages/${m.id}/buttons/approve`);
    assert.equal(click.status, 200);
    assert.equal(click.body.reply, "Approved ✅");
    const updated = (await bobLive.waitFor("message.updated")).message;
    assert.equal(updated.body, "✅ Approved by Bob");
    assert.equal(updated.buttons, null);
    bobLive.ws.close();
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { eventsUrl: null });
  });

  it("goes through automod like everyone else", async () => {
    await call(owner, "PATCH", `/api/servers/${serverId}/automod`, { words: { enabled: true, words: ["pineapple"], actions: ["block"], exemptRoles: [] } });
    assert.equal((await asBot("POST", `/channels/${general.id}/messages`, { content: "pineapple pizza" })).status, 400);
    await call(owner, "PATCH", `/api/servers/${serverId}/automod`, { words: { enabled: false } });
  });

  it("lets a super admin turn off public bots, and suspend a bot", async () => {
    s.ctx.db.prepare("UPDATE users SET is_super_admin = 1 WHERE username = 'owner'").run();
    s.ctx.db.prepare("UPDATE users SET can_create_servers = 1 WHERE id = ?").run(bobId);
    const bobs = ((await call(bob, "GET", "/api/servers")).body as ChatServer[]).find((sv) => sv.ownerId === bobId)!;
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: true });
    assert.equal((await call(bob, "GET", "/api/admin/bots")).status, 403);
    const view = (await call(owner, "GET", "/api/admin/bots")).body as AdminBots;
    assert.equal(view.settings.publicBots, true);
    assert.ok(view.bots.some((b) => b.id === bot.id));

    // Public bots off: Bob can't find or add it; its maker still can in their own servers.
    assert.equal((await call(owner, "PUT", "/api/admin/bots", { publicBots: "no" })).status, 400);
    assert.equal(((await call(owner, "PUT", "/api/admin/bots", { publicBots: false })).body as AdminBots).settings.publicBots, false);
    assert.ok(!((await call(bob, "GET", `/api/servers/${bobs.id}/bots`)).body.addable as Bot[]).some((b) => b.id === bot.id));
    assert.equal((await call(bob, "GET", `/api/bots/${bot.id}/invite`)).status, 404);
    assert.equal((await call(bob, "POST", `/api/servers/${bobs.id}/bots`, { botId: bot.id })).status, 404);
    await call(owner, "PUT", "/api/admin/bots", { publicBots: true });
    assert.equal((await call(bob, "GET", `/api/bots/${bot.id}/invite`)).status, 200);

    // Suspended: the token stops working at once and it can't be added; letting it back undoes it.
    const gw = await botGateway();
    const closed = new Promise<number>((r) => gw.ws.once("close", (code) => r(code)));
    assert.equal((await call(bob, "PUT", `/api/admin/bots/${bot.id}/suspended`, { on: true })).status, 403);
    const suspended = (await call(owner, "PUT", `/api/admin/bots/${bot.id}/suspended`, { on: true })).body as AdminBots;
    assert.equal(suspended.bots.find((b) => b.id === bot.id)!.suspended, true);
    assert.equal(await closed, 4401);
    assert.equal((await asBot("GET", "/me")).status, 401);
    assert.equal((await call(bob, "GET", `/api/bots/${bot.id}/invite`)).status, 403);
    assert.equal((await call(bob, "POST", `/api/servers/${bobs.id}/bots`, { botId: bot.id })).status, 403);
    // It stays in its servers, so letting it back is a real undo.
    assert.ok(((await call(owner, "GET", `/api/servers/${serverId}/bots`)).body.bots as Bot[]).some((b) => b.id === bot.id && b.suspended));
    const log = (await call(owner, "GET", "/api/admin/audit")).body as { action: string }[];
    assert.ok(log.some((e) => e.action === "bot.suspend"));
    assert.ok(log.some((e) => e.action === "bots.update"));
    await call(owner, "PUT", `/api/admin/bots/${bot.id}/suspended`, { on: false });
    assert.equal((await asBot("GET", "/me")).status, 200);
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: false });
    s.ctx.db.prepare("UPDATE users SET is_super_admin = 0 WHERE username = 'owner'").run();
  });

  it("counts its posting limit per server", async () => {
    s.ctx.db.prepare("UPDATE users SET can_create_servers = 1 WHERE id = ?").run(bobId);
    const bobs = ((await call(bob, "GET", "/api/servers")).body as ChatServer[]).find((sv) => sv.ownerId === bobId)!;
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: true });
    assert.equal((await call(bob, "POST", `/api/servers/${bobs.id}/bots`, { botId: bot.id })).status, 200);
    // Fill up its minute in the owner's server (earlier tests already used some of it).
    let status = 200;
    for (let i = 0; i <= BOT_LIMITS.perMinute && status === 200; i++) status = (await asBot("POST", `/channels/${general.id}/messages`, { content: `tick ${i}` })).status;
    assert.equal(status, 429);
    // Bob's server has its own minute.
    assert.equal((await asBot("POST", `/channels/${bobs.channels[0]!.id}/messages`, { content: "hi Bob" })).status, 200);
    await call(bob, "DELETE", `/api/servers/${bobs.id}/bots/${bot.id}`);
    await call(owner, "PATCH", `/api/bots/${bot.id}`, { isPublic: false });
    // A fresh minute for the tests after this one.
    const limits = s.ctx.bots as unknown as { posts: Map<number, number[]>; serverPosts: Map<string, number[]> };
    limits.posts.clear();
    limits.serverPosts.clear();
  });

  it("stops working with an old token, and leaves every server when deleted", async () => {
    const old = token;
    const gw = await botGateway();
    const closed = new Promise<number>((r) => gw.ws.once("close", (code) => r(code)));
    token = ((await call(owner, "POST", `/api/bots/${bot.id}/token`)).body as NewBotToken).token;
    assert.equal(await closed, 4401);
    assert.equal((await asBot("GET", "/me", undefined, old)).status, 401);
    assert.equal((await asBot("GET", "/me")).status, 200);

    const before = (await asBot("POST", `/channels/${general.id}/messages`, { content: "bye" })).body as Message;
    assert.equal((await call(owner, "DELETE", `/api/bots/${bot.id}`)).status, 200);
    assert.equal((await asBot("GET", "/me")).status, 401);
    const sv = (await call(owner, "GET", `/api/servers/${serverId}`)).body as ChatServer;
    assert.ok(!sv.members.some((m) => m.user.id === bot.id));
    // Its messages stay.
    const history = (await call(owner, "GET", `/api/conversations/${general.conversationId}/messages`)).body as Message[];
    assert.equal(history.find((x) => x.id === before.id)?.body, "bye");
  });
});
