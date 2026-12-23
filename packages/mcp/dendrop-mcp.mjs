#!/usr/bin/env node
// A Model Context Protocol (MCP) server for Dendrop, so Claude and other AI agents can read and
// post in a Dendrop server as a bot. It speaks MCP over stdio and calls the bot API
// (docs/BOTS.md); it needs nothing but Node 22. See docs/MCP.md for setting it up.
//
//   DENDROP_URL=https://chat.example.com DENDROP_BOT_TOKEN=12.abc… node packages/mcp/dendrop-mcp.mjs
//
// Claude Code:
//   claude mcp add dendrop -e DENDROP_URL=https://chat.example.com -e DENDROP_BOT_TOKEN=12.abc… \
//     -- node /path/to/dendrop/packages/mcp/dendrop-mcp.mjs
//
// The agent is the bot: it sees what the bot sees, and Dendrop's rules for bots (servers decide
// whether it reads messages, automod, posting limits) all still apply.

import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
/** MCP protocol versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** How long wait_for_mention waits at most, and how often it looks. */
const MAX_WAIT_SECONDS = 300;
const POLL_MS = 2000;

const INSTRUCTIONS = `You are a bot in Dendrop, a private chat app for family and friends. Start with list_servers to see the servers and channels you're in (with their ids).
People talk to you by @mentioning you or replying to your messages: get_mentions lists those, and wait_for_mention waits for the next one. Answer with reply so your answer lands in the same channel or thread.
read_messages only works in servers that let you read messages; mentions and replies to you always reach you.
Write @username to ping someone. Keep messages short and friendly: real people, sometimes kids, read them.`;

// ---- The bot API -----------------------------------------------------------------------

export class DendropError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** A small client for /api/bot/v1. `fetchImpl` is swapped out in tests. */
export class DendropClient {
  constructor(baseUrl, token, fetchImpl = globalThis.fetch) {
    if (!baseUrl) throw new Error("Set DENDROP_URL to your Dendrop's address, e.g. https://chat.example.com");
    if (!token) throw new Error("Set DENDROP_BOT_TOKEN to the bot's token (Server settings → Bots → Make a bot)");
    this.base = `${baseUrl.replace(/\/+$/, "")}/api/bot/v1`;
    this.token = token;
    this.fetch = fetchImpl;
  }

  async request(method, path, body) {
    const res = await this.fetch(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bot ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), "user-agent": `dendrop-mcp/${VERSION}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) throw new DendropError(res.status, json?.error ?? json?.message ?? `Dendrop answered ${res.status}`);
    return json;
  }

  get = (path) => this.request("GET", path);
  post = (path, body = {}) => this.request("POST", path, body);
  patch = (path, body) => this.request("PATCH", path, body);
  put = (path) => this.request("PUT", path);
  delete = (path) => this.request("DELETE", path);
}

const qs = (params) => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};

// ---- Showing things to a model ---------------------------------------------------------

/** Who's who, from the servers the bot is in, so <@123> can be shown as @name. */
function directory(servers) {
  const names = new Map();
  for (const sv of servers ?? []) for (const m of sv.members ?? []) if (m.user) names.set(m.user.id, m.user.username);
  return names;
}

/** <@123> → @name, and custom emoji <:name:12> → :name:. */
export function readable(body, names) {
  return String(body ?? "")
    .replace(/<@(\d+)>/g, (whole, id) => (names?.has(Number(id)) ? `@${names.get(Number(id))}` : whole))
    .replace(/<a?:([\w-]+):\d+>/g, ":$1:");
}

/** One message as a line (or a few) of text a model can read and refer back to by id. */
export function formatMessage(m, names, author) {
  const who = m.webhook ? `${m.webhook.name} (webhook)` : author ? `@${author.username} (${author.displayName})` : names?.has(m.authorId) ? `@${names.get(m.authorId)}` : `user ${m.authorId}`;
  const bits = [`[${m.id}] ${m.createdAt} ${who}`];
  if (m.replyTo) bits.push(`↩ replying to [${m.replyTo.id}]`);
  if (m.editedAt) bits.push("(edited)");
  let text = m.deleted ? "(deleted)" : m.keyVersion ? "(encrypted)" : readable(m.body, names);
  if (m.attachments?.length) text += ` ${m.attachments.map((a) => `[file: ${a.name}]`).join(" ")}`;
  if (m.poll) text += ` [poll]`;
  if (m.buttons?.length) text += ` [buttons: ${m.buttons.map((b) => b.label).join(", ")}]`;
  if (m.reactions?.length) text += ` [reactions: ${m.reactions.map((r) => `${readable(r.emoji)} ${r.count}`).join(", ")}]`;
  if (m.thread) text += ` [thread_id ${m.thread.id} "${m.thread.title}", ${m.thread.messageCount} messages]`;
  return `${bits.join(" ")}: ${text}`;
}

function formatPlace(p) {
  if (!p) return "";
  if (p.kind === "thread") return `${p.serverName} › thread "${p.name}" (thread_id ${p.threadId}, in channel_id ${p.channelId})`;
  if (p.kind === "channel") return `${p.serverName} › #${p.name} (channel_id ${p.channelId})`;
  return p.name;
}

function formatServers(servers) {
  if (!servers.length) return "This bot isn't in any server yet. A server's owner or admins add it in Server settings → Bots.";
  return servers
    .map((sv) => {
      const reads = sv.botAccess?.readsMessages ? "can read messages" : "can't read messages here (only mentions and replies to you)";
      const channels = (sv.channels ?? [])
        .slice()
        .sort((a, b) => a.position - b.position)
        .map((c) => `  - #${c.name} (channel_id ${c.id}, ${c.kind}${c.topic ? `, topic: ${c.topic}` : ""})`);
      return [`${sv.name} (server_id ${sv.id}, ${sv.members?.length ?? "?"} members; ${reads})`, ...channels].join("\n");
    })
    .join("\n\n");
}

function formatThread(t) {
  return `"${t.title}" (thread_id ${t.id}, channel_id ${t.channelId}, ${t.messageCount} messages${t.closed ? ", closed" : ""}${t.lastMessageAt ? `, last ${t.lastMessageAt}` : ""})${t.preview ? `: ${t.preview.replace(/\s+/g, " ").slice(0, 120)}` : ""}`;
}

// ---- Tools -----------------------------------------------------------------------------

const int = (description) => ({ type: "integer", minimum: 1, description });
const content = { type: "string", description: "The message text (Markdown). Write @username to ping someone in the channel.", minLength: 1, maxLength: 4000 };
const emoji = { type: "string", description: 'An emoji such as "👍", or a custom emoji token like "<:raccoon:12>".' };

/** Every tool: its MCP description and what it does. */
export const TOOLS = [
  {
    name: "whoami",
    description: "Shows which Dendrop bot you are: its id, username and display name.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, title: "Who am I" },
    run: async (api) => {
      const me = await api.get("/me");
      return `You are @${me.username} (${me.displayName}), bot id ${me.id}. ${me.readsMessages ? "Your owner turned on reading messages; each server still decides." : "You don't read messages; you hear mentions and replies to you."}`;
    },
  },
  {
    name: "list_servers",
    description: "Lists the Dendrop servers you're in, the channels you can see in each (with channel_id), and whether each server lets you read messages.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, title: "List servers and channels" },
    run: async (api) => formatServers(await api.get("/servers")),
  },
  {
    name: "read_messages",
    description:
      "Reads a channel's or thread's messages, oldest to newest. Give channel_id or thread_id. By default gives the newest page; use before to page back, or after to get what came after a message (to catch up). Needs the server to let you read messages.",
    inputSchema: {
      type: "object",
      properties: {
        channel_id: int("The channel to read."),
        thread_id: int("The thread to read, instead of a channel."),
        before: int("Only messages before this message id."),
        after: { type: "integer", minimum: 0, description: "Only messages after this message id, oldest first." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 50)." },
      },
    },
    annotations: { readOnlyHint: true, title: "Read messages" },
    run: async (api, a) => {
      const where = target(a);
      const [messages, servers] = await Promise.all([api.get(`${where}/messages${qs({ before: a.before, after: a.after, limit: a.limit })}`), api.get("/servers")]);
      if (!messages.length) return "No messages there.";
      const names = directory(servers);
      return messages.map((m) => formatMessage(m, names, m.author)).join("\n");
    },
  },
  {
    name: "get_message",
    description: "Gets one message by id: yours, one that mentions or replies to you, or any in a server that lets you read messages.",
    inputSchema: { type: "object", properties: { message_id: int("The message.") }, required: ["message_id"] },
    annotations: { readOnlyHint: true, title: "Get a message" },
    run: async (api, a) => {
      const [m, servers] = await Promise.all([api.get(`/messages/${need(a, "message_id")}`), api.get("/servers")]);
      return formatMessage(m, directory(servers), m.author);
    },
  },
  {
    name: "get_mentions",
    description:
      "Lists messages that @mention you or reply to your messages, newest first, in every server, with where each one is. Use after (a message id) to get only newer ones. These are the messages people sent to you.",
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 0, description: "Only mentions after this message id." },
        before: int("Only mentions before this message id."),
        limit: { type: "integer", minimum: 1, maximum: 50, description: "How many (default 25)." },
      },
    },
    annotations: { readOnlyHint: true, title: "Get mentions" },
    run: async (api, a) => formatMentions(await api.get(`/mentions${qs({ after: a.after, before: a.before, limit: a.limit })}`), await api.get("/servers")),
  },
  {
    name: "wait_for_mention",
    description: `Waits for someone to @mention you or reply to you, and gives those messages. after is the newest message id you've already seen (from get_mentions); left out, it waits for anything new from now. Gives up after timeout_seconds (default 60, at most ${MAX_WAIT_SECONDS}).`,
    inputSchema: {
      type: "object",
      properties: {
        after: { type: "integer", minimum: 0, description: "Wait for mentions after this message id." },
        timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_WAIT_SECONDS, description: "How long to wait (default 60)." },
      },
    },
    annotations: { readOnlyHint: true, title: "Wait for a mention" },
    run: async (api, a, opts = {}) => {
      let after = a.after;
      if (after === undefined) after = (await api.get("/mentions?limit=1"))[0]?.message.id ?? 0;
      const deadline = Date.now() + Math.min(a.timeout_seconds ?? 60, MAX_WAIT_SECONDS) * 1000;
      const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
      for (;;) {
        const found = await api.get(`/mentions${qs({ after, limit: 50 })}`);
        if (found.length) return formatMentions(found, await api.get("/servers"));
        if (Date.now() >= deadline || opts.signal?.aborted) return `No new mentions yet (still after message ${after}). Call wait_for_mention again with after=${after} to keep waiting.`;
        await sleep(POLL_MS);
      }
    },
  },
  {
    name: "send_message",
    description: "Posts a message in a text channel or a thread. Give channel_id or thread_id. reply_to makes it a reply to a message there.",
    inputSchema: {
      type: "object",
      properties: { channel_id: int("The channel to post in."), thread_id: int("The thread to post in, instead of a channel."), content, reply_to: int("A message id in the same channel or thread to reply to.") },
      required: ["content"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, title: "Send a message" },
    run: async (api, a) => sent(await api.post(`${target(a)}/messages`, { content: a.content, ...(a.reply_to ? { replyTo: a.reply_to } : {}) })),
  },
  {
    name: "reply",
    description: "Replies to a message where it is (its channel or thread), pinging its author unless ping is false. The usual way to answer someone who mentioned you.",
    inputSchema: {
      type: "object",
      properties: { message_id: int("The message to answer."), content, ping: { type: "boolean", description: "Ping its author (default true)." } },
      required: ["message_id", "content"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, title: "Reply to a message" },
    run: async (api, a) => sent(await api.post(`/messages/${need(a, "message_id")}/reply`, { content: a.content, ...(a.ping === false ? { ping: false } : {}) })),
  },
  {
    name: "edit_message",
    description: "Changes the text of one of your own messages.",
    inputSchema: { type: "object", properties: { message_id: int("Your message."), content }, required: ["message_id", "content"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, title: "Edit your message" },
    run: async (api, a) => sent(await api.patch(`/messages/${need(a, "message_id")}`, { content: a.content }), "Edited"),
  },
  {
    name: "delete_message",
    description: "Deletes one of your own messages.",
    inputSchema: { type: "object", properties: { message_id: int("Your message.") }, required: ["message_id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, title: "Delete your message" },
    run: async (api, a) => {
      await api.delete(`/messages/${need(a, "message_id")}`);
      return `Deleted message ${a.message_id}.`;
    },
  },
  {
    name: "react",
    description: "Adds an emoji reaction to a message, or takes yours back with remove: true.",
    inputSchema: { type: "object", properties: { message_id: int("The message."), emoji, remove: { type: "boolean", description: "Take your reaction back." } }, required: ["message_id", "emoji"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, title: "React to a message" },
    run: async (api, a) => {
      if (typeof a.emoji !== "string" || !a.emoji) throw new DendropError(400, "emoji is required");
      const path = `/messages/${need(a, "message_id")}/reactions/${encodeURIComponent(a.emoji)}`;
      const reactions = a.remove ? await api.delete(path) : await api.put(path);
      return `${a.remove ? "Removed" : "Reacted"}. Reactions now: ${reactions.length ? reactions.map((r) => `${readable(r.emoji)} ${r.count}`).join(", ") : "none"}.`;
    },
  },
  {
    name: "list_threads",
    description: "Lists a channel's threads (or a forum's posts), most recently active first, with their thread_id.",
    inputSchema: { type: "object", properties: { channel_id: int("The channel."), include_closed: { type: "boolean", description: "Include closed threads." } }, required: ["channel_id"] },
    annotations: { readOnlyHint: true, title: "List threads" },
    run: async (api, a) => {
      const threads = await api.get(`/channels/${need(a, "channel_id")}/threads${a.include_closed ? "?closed=true" : ""}`);
      return threads.length ? threads.map(formatThread).join("\n") : "No threads in that channel.";
    },
  },
  {
    name: "start_thread",
    description: "Starts a thread off a channel message (or gives the one it already has), so a longer conversation doesn't fill the channel. Post in it with send_message and thread_id.",
    inputSchema: { type: "object", properties: { message_id: int("The channel message to start from."), title: { type: "string", maxLength: 100, description: "The thread's title (default: the start of the message)." } }, required: ["message_id"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, title: "Start a thread" },
    run: async (api, a) => `Thread ${formatThread(await api.post(`/messages/${need(a, "message_id")}/thread`, a.title ? { title: a.title } : {}))}`,
  },
  {
    name: "show_typing",
    description: "Shows you as typing in a channel or thread for a few seconds, while you work on an answer.",
    inputSchema: { type: "object", properties: { channel_id: int("The channel."), thread_id: int("The thread, instead of a channel.") } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, title: "Show typing" },
    run: async (api, a) => {
      await api.post(`${target(a)}/typing`);
      return "Showing you as typing.";
    },
  },
];

function need(a, key) {
  const v = a?.[key];
  if (!Number.isInteger(v) || v <= 0) throw new DendropError(400, `${key} is required (a number)`);
  return v;
}

/** /channels/:id or /threads/:id, from channel_id or thread_id. */
function target(a) {
  if (a?.thread_id !== undefined) return `/threads/${need(a, "thread_id")}`;
  if (a?.channel_id !== undefined) return `/channels/${need(a, "channel_id")}`;
  throw new DendropError(400, "Give channel_id or thread_id (list_servers shows channel ids, list_threads thread ids)");
}

function sent(m, verb = "Sent") {
  return `${verb} message ${m.id}${m.replyTo ? ` (replying to ${m.replyTo.id})` : ""}.`;
}

function formatMentions(found, servers) {
  if (!found.length) return "No mentions.";
  const names = directory(servers);
  const lines = found.map((x) => `${formatPlace(x.place)}\n  ${formatMessage(x.message, names, x.author)}`);
  return `${lines.join("\n")}\n\nNewest message id: ${Math.max(...found.map((x) => x.message.id))}`;
}

// ---- MCP over stdio (JSON-RPC 2.0, one message per line) -------------------------------

/** Handles one JSON-RPC message. Returns the response, or undefined for a notification. */
export async function handle(msg, api, opts = {}) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return msg?.id !== undefined ? fail(-32600, "Invalid request") : undefined;
  const isRequest = msg.id !== undefined && msg.id !== null;
  if (!isRequest) return undefined; // notifications/initialized, notifications/cancelled, …
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "dendrop", title: "Dendrop", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, title: annotations.title, description, inputSchema, annotations })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      try {
        const text = await tool.run(api, msg.params?.arguments ?? {}, opts);
        return reply({ content: [{ type: "text", text }] });
      } catch (err) {
        // Tool errors go back to the model as text it can act on, not as protocol errors.
        const text = err instanceof DendropError ? `Dendrop said no (${err.status}): ${err.message}` : `Couldn't reach Dendrop: ${err?.message ?? err}`;
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

/** Serves MCP on stdin/stdout until stdin closes. Logs go to stderr (stdout is the protocol). */
export function serve(api, input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const write = (obj) => output.write(`${JSON.stringify(obj)}\n`);
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // Each request is answered when it's done, so a long wait_for_mention doesn't hold up the rest.
    for (const one of Array.isArray(msg) ? msg : [msg]) {
      void handle(one, api).then((res) => res && write(res), (err) => process.stderr.write(`dendrop-mcp: ${err?.stack ?? err}\n`));
    }
  });
  return rl;
}

/**
 * Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set. Runs this again with it on
 * when there's a proxy, before anything else (stdin and stdout pass straight through).
 */
function withProxy() {
  if (!(process.env.HTTPS_PROXY || process.env.https_proxy) || process.env.NODE_USE_ENV_PROXY) return;
  const r = spawnSync(process.execPath, ["--disable-warning=UNDICI-EHPA", ...process.argv.slice(1)], { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } });
  process.exit(r.status ?? 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  withProxy();
  let api;
  try {
    api = new DendropClient(process.env.DENDROP_URL, process.env.DENDROP_BOT_TOKEN);
  } catch (err) {
    process.stderr.write(`dendrop-mcp: ${err.message}\n`);
    process.exit(1);
  }
  serve(api);
}
