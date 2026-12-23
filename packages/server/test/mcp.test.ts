import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChatServer, Message, NewBotToken, ServerInvite } from "@dendrop/shared";
import { account, startServer, type TestServer } from "./helpers.js";

// dist/test/mcp.test.js → packages/mcp/dendrop-mcp.mjs
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../mcp/dendrop-mcp.mjs");

type Rpc = { id?: number; result?: { content?: { type: string; text: string }[]; isError?: boolean; [k: string]: unknown }; error?: { code: number; message: string } };

/** The MCP server, run the way Claude Code runs it: a child process speaking JSON-RPC on stdio, against a real Dendrop. */
describe("the Dendrop MCP server", () => {
  let s: TestServer;
  let owner: string, bob: string;
  let general: { id: number; conversationId: number };
  let botId: number;
  let mcp: ChildProcessWithoutNullStreams;
  let nextId = 1;
  const waiting = new Map<number, (r: Rpc) => void>();

  const rpc = (method: string, params?: object) =>
    new Promise<Rpc>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  const tool = async (name: string, args: object = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return { text: r.result!.content![0]!.text, isError: !!r.result!.isError };
  };
  const call = async (cookie: string, method: "GET" | "POST" | "PATCH", url: string, payload?: object) => {
    const res = await s.app.inject({ method, url, headers: { cookie }, payload });
    return res.json();
  };

  before(async () => {
    s = await startServer({ DENDROP_SIGNUP: "true" });
    owner = await account(s, "owner");
    bob = await account(s, "bob");
    const sv = (await call(owner, "POST", "/api/servers", { name: "Den" })) as ChatServer;
    general = sv.channels[0]!;
    const inv = (await call(owner, "POST", `/api/servers/${sv.id}/invites`, {})) as ServerInvite;
    await call(bob, "POST", `/api/invites/${inv.code}/accept`);
    const made = (await call(owner, "POST", "/api/bots", { username: "claude", displayName: "Claude" })) as NewBotToken;
    botId = made.bot.id;
    await call(owner, "POST", `/api/servers/${sv.id}/bots`, { botId, readsMessages: false });

    const env: NodeJS.ProcessEnv = { ...process.env, DENDROP_URL: s.url, DENDROP_BOT_TOKEN: made.token };
    delete env.HTTPS_PROXY;
    delete env.https_proxy;
    delete env.HTTP_PROXY;
    delete env.http_proxy;
    mcp = spawn(process.execPath, [SCRIPT], { env });
    createInterface({ input: mcp.stdout }).on("line", (line) => {
      const r = JSON.parse(line) as Rpc;
      waiting.get(r.id!)?.(r);
      waiting.delete(r.id!);
    });
  });
  after(async () => {
    mcp?.kill();
    await s.close();
  });

  it("starts up and lists its tools", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result!.protocolVersion, "2025-06-18");
    assert.equal((init.result!.serverInfo as { name: string }).name, "dendrop");
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const list = await rpc("tools/list");
    const names = (list.result!.tools as { name: string; inputSchema: { type: string } }[]).map((t) => t.name);
    for (const n of ["list_servers", "read_messages", "get_mentions", "wait_for_mention", "send_message", "reply", "react", "start_thread"]) assert.ok(names.includes(n), n);
    assert.equal((await rpc("nope")).error?.code, -32601);
  });

  it("lists servers and channels, and says what the bot may read", async () => {
    const r = await tool("list_servers");
    assert.match(r.text, /Den \(server_id \d+, 3 members; can't read messages here/);
    assert.match(r.text, new RegExp(`#general \\(channel_id ${general.id}, text`));
    assert.match((await tool("whoami")).text, /@claude \(Claude\), bot id/);
  });

  it("finds mentions, answers them and reacts", async () => {
    const asked = (await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: `<@${botId}> what's 2+2?` })) as Message;
    const mentions = await tool("get_mentions");
    assert.match(mentions.text, new RegExp(`Den › #general \\(channel_id ${general.id}\\)`));
    assert.match(mentions.text, new RegExp(`\\[${asked.id}\\] .* @bob \\(bob\\): @claude what's 2\\+2\\?`));
    assert.match(mentions.text, new RegExp(`Newest message id: ${asked.id}`));

    const sent = await tool("reply", { message_id: asked.id, content: "4, @bob" });
    assert.match(sent.text, new RegExp(`Sent message \\d+ \\(replying to ${asked.id}\\)`));
    assert.match((await tool("react", { message_id: asked.id, emoji: "👍" })).text, /Reacted. Reactions now: 👍 1/);
    const history = (await call(bob, "GET", `/api/conversations/${general.conversationId}/messages`)) as Message[];
    assert.equal(history.at(-1)!.replyTo?.id, asked.id);
    assert.equal(history.at(-1)!.body, `4, <@${s.ctx.users.byUsername("bob")!.id}>`);
  });

  it("waits for the next mention", async () => {
    const waited = tool("wait_for_mention", { timeout_seconds: 10 });
    await new Promise((r) => setTimeout(r, 300));
    await call(bob, "POST", `/api/conversations/${general.conversationId}/messages`, { body: `<@${botId}> you there?` });
    assert.match((await waited).text, /you there\?/);
    // Nothing new: it gives up and says how to keep waiting.
    assert.match((await tool("wait_for_mention", { timeout_seconds: 1 })).text, /No new mentions yet/);
  });

  it("turns Dendrop's refusals into errors the model can read", async () => {
    const r = await tool("read_messages", { channel_id: general.id });
    assert.equal(r.isError, true);
    assert.match(r.text, /Dendrop said no \(403\): This bot doesn't read messages/);
    assert.match((await tool("send_message", { content: "hi" })).text, /Give channel_id or thread_id/);
  });

  it("reads history and works in threads once the server lets it read", async () => {
    await call(owner, "PATCH", `/api/bots/${botId}`, { readsMessages: true });
    const sv = ((await call(owner, "GET", "/api/servers")) as ChatServer[])[0]!;
    await call(owner, "PATCH", `/api/servers/${sv.id}/bots/${botId}`, { readsMessages: true });
    const read = await tool("read_messages", { channel_id: general.id, limit: 3 });
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, /@bob \(bob\): @claude you there\?/);

    const first = ((await call(bob, "GET", `/api/conversations/${general.conversationId}/messages`)) as Message[])[0]!;
    const started = await tool("start_thread", { message_id: first.id, title: "Maths" });
    const threadId = Number(/thread_id (\d+)/.exec(started.text)![1]);
    assert.match((await tool("send_message", { thread_id: threadId, content: "Let's talk here" })).text, /Sent message/);
    assert.match((await tool("list_threads", { channel_id: general.id })).text, /"Maths" \(thread_id \d+, channel_id \d+, 1 messages/);
    assert.match((await tool("read_messages", { thread_id: threadId })).text, /@claude \(Claude\): Let's talk here/);
  });
});
