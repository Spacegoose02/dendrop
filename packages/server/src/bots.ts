import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  BOT_EVENT_TYPES,
  BOT_LIMITS,
  findBlockedWords,
  isUsername,
  LIMITS,
  type Bot,
  type BotInvite,
  type BotSettings,
  type BotInteraction,
  type InteractionResponse,
  type Message,
  type MessageButton,
  type MessageInPlace,
  type NewBotToken,
  type Reaction,
  type ServerEvent,
  type Thread,
} from "@dendrop/shared";
import type { AutomodService } from "./automod.js";
import { ConversationRepo, cleanBody } from "./conversations.js";
import { now, tx, type Db } from "./db.js";
import { HttpError } from "./errors.js";
import { ExpressionRepo } from "./expressions.js";
import type { FamilyService } from "./family.js";
import { FriendRepo } from "./friends.js";
import type { Gateway } from "./gateway.js";
import type { LootdenFetch } from "./lootden.js";
import type { NotificationService } from "./notifications.js";
import type { PushService } from "./push.js";
import { BlockedError, checkUrl, safePost } from "./safe-fetch.js";
import { ServerRepo } from "./servers.js";
import { ThreadRepo } from "./threads.js";
import { pictureUrl, toPublic, type UserRecord, type UserRepo } from "./users.js";

/** Same shape as LootDen's: just enough of fetch, swapped out in tests. */
export type BotFetch = LootdenFetch;

/** A message as a bot gets it in history: with who wrote it, so it needn't look people up. */
export type BotMessage = Message & { author: { id: number; username: string; displayName: string } | null };

/** Where a bot is posting: a channel, or a thread off one. */
interface Place {
  conversationId: number;
  serverId: number;
  channelId: number;
  threadId: number | null;
}

interface BotRow {
  user_id: number;
  owner_id: number;
  description: string;
  token_hash: string;
  signing_secret: string;
  events_url: string | null;
  is_public: number;
  reads_messages: number;
  created_at: string;
  last_seen_at: string | null;
  suspended_at: string | null;
}

const SETTINGS_KEY = "bots";
const DEFAULT_SETTINGS: BotSettings = { publicBots: true, localAddresses: false };

interface InteractionRow {
  id: number;
  bot_id: number;
  message_id: number;
  user_id: number;
  button_id: string;
  created_at: string;
  replied_at: string | null;
}

const BOT_EVENTS = new Set<string>(BOT_EVENT_TYPES);
const STYLES = new Set(["primary", "secondary", "success", "danger"]);
const BUTTON_ID = /^[\w.:-]+$/;

/** The most a bot's events address may answer with. */
const MAX_ANSWER_BYTES = 256 * 1024;

/**
 * POSTs to a bot's events address through safePost: no redirects, and nothing on this server's
 * own network unless a super admin allows local addresses.
 */
function guardedFetch(allowPrivate: () => boolean): BotFetch {
  return async (url, init) => {
    const res = await safePost(url, { headers: init.headers, body: init.body ?? "", maxBytes: MAX_ANSWER_BYTES, allowPrivate: allowPrivate(), signal: init.signal });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? res.contentType : null) },
      json: async () => JSON.parse(res.body.toString("utf8")) as unknown,
      arrayBuffer: async () => res.body.buffer.slice(res.body.byteOffset, res.body.byteOffset + res.body.byteLength) as ArrayBuffer,
    };
  };
}
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const clean = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "");

/** Signs an event POSTed to a bot: HMAC-SHA256 of "<timestamp>.<body>" with its signing secret. */
export function signEvent(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** An http(s) address, or null to clear it. */
function cleanUrl(v: unknown, what: string): string | null {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 500) throw new HttpError(400, `${what} has to be an http:// or https:// address`);
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw new HttpError(400, `${what} has to be an http:// or https:// address`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, `${what} has to be an http:// or https:// address`);
  return u.toString();
}

/** Checks the buttons a bot sends with a message. undefined: leave them; null or []: none. */
export function cleanButtons(v: unknown): MessageButton[] | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!Array.isArray(v)) throw new HttpError(400, "buttons is a list of { id, label, style } or { url, label }");
  if (v.length > BOT_LIMITS.buttons) throw new HttpError(400, `Up to ${BOT_LIMITS.buttons} buttons per message`);
  const seen = new Set<string>();
  return v.map((raw): MessageButton => {
    const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const label = clean(b.label);
    if (!label || label.length > BOT_LIMITS.buttonLabel) throw new HttpError(400, `Each button needs a label of up to ${BOT_LIMITS.buttonLabel} characters`);
    const style = b.style === undefined ? "secondary" : b.style;
    if (typeof style !== "string" || !STYLES.has(style)) throw new HttpError(400, "A button's style is primary, secondary, success or danger");
    const out: MessageButton = { label, style: style as MessageButton["style"] };
    if (b.url !== undefined) {
      if (b.id !== undefined) throw new HttpError(400, "A button has an id or a url, not both");
      out.url = cleanUrl(b.url, "A button's url") ?? undefined;
      if (!out.url) throw new HttpError(400, "A button's url has to be an http:// or https:// address");
    } else {
      if (typeof b.id !== "string" || !b.id || b.id.length > BOT_LIMITS.buttonId || !BUTTON_ID.test(b.id)) {
        throw new HttpError(400, `A button's id is up to ${BOT_LIMITS.buttonId} letters, numbers, dots, colons, dashes or underscores`);
      }
      if (seen.has(b.id)) throw new HttpError(400, "Two buttons have the same id");
      seen.add(b.id);
      out.id = b.id;
    }
    if (b.disabled === true) out.disabled = true;
    return out;
  });
}

/**
 * Bots: accounts with no password, made by grown-ups who can run servers, that post into
 * server channels through the bot API with a secret token. A server's owner or admins add a bot
 * the way they'd add a member, and kick it the same way.
 *
 * Bots never get into DMs, group chats or calls (they can't be friends), so nothing end-to-end
 * encrypted ever reaches one. A bot only gets the text of other people's messages in a server when
 * its owner turns on "reads messages" (it asks) and that server's owner or admins allow it there;
 * otherwise it hears only clicks on its own buttons.
 *
 * Events go to the bot's gateway connection (/api/bot/v1/gateway) and, when it has one, are
 * POSTed to its events address, signed with its signing secret.
 */
export class BotService {
  private readonly servers: ServerRepo;
  private readonly fetchImpl: BotFetch;
  private readonly convos: ConversationRepo;
  private readonly threads: ThreadRepo;
  private readonly expressions: ExpressionRepo;
  /** Runs after the bot posts a message, before it's delivered (thread counts; set by the routes). */
  onMessageCreated: (m: Message) => void = () => {};
  /** Recent posts per bot, for the per-minute limits: all of them, and per server ("botId:serverId"). */
  private readonly posts = new Map<number, number[]>();
  private readonly serverPosts = new Map<string, number[]>();
  /** Recent clicks per person. */
  private readonly clicks = new Map<number, number[]>();
  /** Stops each bot's events-address listener. */
  private readonly httpSinks = new Map<number, () => void>();
  /** Open bot gateway connections, per bot. */
  private readonly connections = new Map<number, number>();

  constructor(
    private readonly db: Db,
    private readonly users: UserRepo,
    private readonly gateway: Gateway,
    private readonly automod: AutomodService,
    private readonly family: FamilyService,
    private readonly push: PushService,
    fetchImpl: BotFetch | undefined = undefined,
    private readonly log: (msg: string, err?: unknown) => void = () => {},
    private readonly notifications?: NotificationService,
  ) {
    this.servers = new ServerRepo(db, users);
    this.convos = new ConversationRepo(db, users, new FriendRepo(db, users));
    this.threads = new ThreadRepo(db, this.servers, this.convos);
    this.expressions = new ExpressionRepo(db);
    this.fetchImpl = fetchImpl ?? guardedFetch(() => this.settings().localAddresses);
  }

  /** Starts sending events to bots that have an events address. */
  start(): void {
    for (const r of this.db.prepare("SELECT * FROM bots WHERE events_url IS NOT NULL AND suspended_at IS NULL").all() as unknown as BotRow[]) this.listen(r);
  }

  stop(): void {
    for (const off of this.httpSinks.values()) off();
    this.httpSinks.clear();
  }

  // ---- Bots ---------------------------------------------------------------------------

  private row(botId: number): BotRow | undefined {
    return this.db.prepare("SELECT * FROM bots WHERE user_id = ?").get(botId) as BotRow | undefined;
  }

  /** A live bot (not deleted), or a 404. */
  private must(botId: number): BotRow {
    const r = this.row(botId);
    if (!r) throw new HttpError(404, "No such bot");
    return r;
  }

  isBot(userId: number): boolean {
    return !!this.row(userId);
  }

  online(botId: number): boolean {
    const r = this.row(botId);
    if (!r || r.suspended_at) return false;
    return (this.connections.get(botId) ?? 0) > 0 || !!r.events_url;
  }

  // ---- This Dendrop's switches (super admins) ------------------------------------------

  settings(): BotSettings {
    const r = this.db.prepare("SELECT value FROM server_settings WHERE key = ?").get(SETTINGS_KEY) as { value: string } | undefined;
    try {
      return { ...DEFAULT_SETTINGS, ...(r ? (JSON.parse(r.value) as Partial<BotSettings>) : {}) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  saveSettings(patch: Record<string, unknown>): BotSettings {
    const next = this.settings();
    for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof BotSettings)[]) {
      const v = patch[key];
      if (v === undefined) continue;
      if (typeof v !== "boolean") throw new HttpError(400, `${key} is true or false`);
      next[key] = v;
    }
    this.db
      .prepare("INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  /**
   * Suspends a bot on this Dendrop, or lets it back. Suspended, its token stops working, it
   * gets no events and can't be added anywhere; it stays in its servers so this can be undone.
   * The caller closes its gateway connections.
   */
  setSuspended(botId: number, on: boolean): Bot {
    this.must(botId);
    this.db.prepare("UPDATE bots SET suspended_at = ? WHERE user_id = ?").run(on ? now() : null, botId);
    const fresh = this.row(botId)!;
    this.listen(fresh);
    return this.view(fresh, true);
  }

  /** Whether `user` may add this bot to servers they run: their own, public ones (while public bots are on), or any for a super admin. */
  private mayAdd(user: UserRecord, r: BotRow): boolean {
    if (r.suspended_at) return false;
    return r.owner_id === user.id || user.isSuperAdmin || (!!r.is_public && this.settings().publicBots);
  }

  view(r: BotRow, withSecret: boolean): Bot {
    const u = this.users.byId(r.user_id)!;
    const owner = this.users.byId(r.owner_id);
    const serverCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM server_members WHERE user_id = ?").get(r.user_id) as { n: number }).n);
    return {
      id: u.id,
      username: u.username,
      displayName: u.displayName,
      avatar: pictureUrl(u.id, u.avatarFile),
      description: r.description,
      owner: owner ? toPublic(owner) : null,
      isPublic: !!r.is_public,
      readsMessages: !!r.reads_messages,
      eventsUrl: r.events_url,
      ...(withSecret ? { signingSecret: r.signing_secret } : {}),
      online: (this.connections.get(r.user_id) ?? 0) > 0 || !!r.events_url,
      serverCount,
      suspended: !!r.suspended_at,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
    };
  }

  /** The bot as it sees itself (without its signing secret). */
  me(botId: number): Bot {
    return this.view(this.must(botId), false);
  }

  /** Who may make bots: grown-ups who can make servers or already run one. */
  canMake(user: UserRecord): boolean {
    if (user.isKid || user.isBot) return false;
    if (user.isSuperAdmin || user.canCreateServers) return true;
    return !!this.db.prepare("SELECT 1 FROM server_members WHERE user_id = ? AND role IN ('owner', 'admin')").get(user.id);
  }

  /** The bot, if `user` owns it or is a super admin. */
  owned(user: UserRecord, botId: number): BotRow {
    const r = this.must(botId);
    if (r.owner_id !== user.id && !user.isSuperAdmin) throw new HttpError(404, "No such bot");
    return r;
  }

  /** Bots `user` owns (every bot, for a super admin). */
  list(user: UserRecord): Bot[] {
    const rows = (
      user.isSuperAdmin
        ? this.db.prepare("SELECT * FROM bots ORDER BY created_at").all()
        : this.db.prepare("SELECT * FROM bots WHERE owner_id = ? ORDER BY created_at").all(user.id)
    ) as unknown as BotRow[];
    return rows.map((r) => this.view(r, true));
  }

  /** Bots a server's owner or admin can add: their own, and public ones (all, for a super admin). */
  addable(user: UserRecord, serverId: number): Bot[] {
    const rows = this.db
      .prepare(
        `SELECT b.* FROM bots b WHERE (b.owner_id = ? OR (b.is_public = 1 AND ?) OR ?) AND b.suspended_at IS NULL AND NOT EXISTS
         (SELECT 1 FROM server_members m WHERE m.server_id = ? AND m.user_id = b.user_id) ORDER BY b.created_at`,
      )
      .all(user.id, this.settings().publicBots ? 1 : 0, user.isSuperAdmin ? 1 : 0, serverId) as unknown as BotRow[];
    return rows.map((r) => this.view(r, false));
  }

  /**
   * A bot's invite link: the bot, and the servers `user` could add it to. Only public bots, the
   * user's own, or (super admins) any; anything else looks like it doesn't exist.
   */
  invite(user: UserRecord, botId: number): BotInvite {
    const r = this.must(botId);
    if (r.suspended_at) throw new HttpError(403, "This bot is suspended on this Dendrop");
    if (!this.mayAdd(user, r)) throw new HttpError(404, "No such bot");
    const ids = this.db
      .prepare("SELECT server_id FROM server_members WHERE user_id = ? ORDER BY joined_at, server_id")
      .all(user.id) as { server_id: number }[];
    const servers = user.isKid
      ? []
      : ids
          .filter(({ server_id: sid }) => this.servers.can(sid, user.id, "manageWebhooks") && !this.servers.role(sid, botId) && !this.servers.isBanned(sid, botId))
          .flatMap(({ server_id: sid }) => this.servers.summary(sid) ?? []);
    return { bot: this.view(r, false), servers };
  }

  /** The bots in a server, each with whether this server lets it read messages. */
  inServer(serverId: number, viewer: UserRecord): Bot[] {
    const rows = this.db
      .prepare("SELECT b.*, m.bot_reads FROM bots b JOIN server_members m ON m.user_id = b.user_id WHERE m.server_id = ? ORDER BY m.joined_at")
      .all(serverId) as unknown as (BotRow & { bot_reads: number })[];
    return rows.map((r) => ({ ...this.view(r, r.owner_id === viewer.id || viewer.isSuperAdmin), readsHere: !!r.bot_reads }));
  }

  create(owner: UserRecord, input: { username?: unknown; displayName?: unknown; description?: unknown }): NewBotToken {
    if (!this.canMake(owner)) throw new HttpError(403, "Only grown-ups who run a server can make bots");
    const count = Number((this.db.prepare("SELECT COUNT(*) AS n FROM bots WHERE owner_id = ?").get(owner.id) as { n: number }).n);
    if (count >= BOT_LIMITS.botsPerOwner) throw new HttpError(400, `You can have up to ${BOT_LIMITS.botsPerOwner} bots`);
    const username = input.username;
    if (!isUsername(username)) throw new HttpError(400, "A bot's username is 2 to 32 letters, numbers, dots, dashes or underscores");
    if (this.users.byUsername(username)) throw new HttpError(409, "That username is taken");
    const displayName = clean(input.displayName).slice(0, LIMITS.displayNameLength) || username;
    const description = clean(input.description).slice(0, BOT_LIMITS.description);
    const id = tx(this.db, () => {
      const u = this.users.create({ username, displayName, isBot: true });
      this.db
        .prepare("INSERT INTO bots (user_id, owner_id, description, token_hash, signing_secret, created_at) VALUES (?, ?, ?, '', ?, ?)")
        .run(u.id, owner.id, description, randomBytes(24).toString("base64url"), now());
      return u.id;
    });
    const token = this.issue(id);
    return { bot: this.view(this.row(id)!, true), token };
  }

  update(user: UserRecord, botId: number, patch: { displayName?: unknown; description?: unknown; eventsUrl?: unknown; isPublic?: unknown; readsMessages?: unknown }): Bot {
    const r = this.owned(user, botId);
    if (patch.displayName !== undefined) {
      const name = clean(patch.displayName).slice(0, LIMITS.displayNameLength);
      if (!name) throw new HttpError(400, "Give the bot a name");
      this.users.update(botId, { displayName: name });
    }
    if (patch.description !== undefined) this.db.prepare("UPDATE bots SET description = ? WHERE user_id = ?").run(clean(patch.description).slice(0, BOT_LIMITS.description), botId);
    if (patch.eventsUrl !== undefined) {
      const url = cleanUrl(patch.eventsUrl, "The events address");
      if (url && !this.settings().localAddresses) {
        try {
          checkUrl(url, false, true);
        } catch (err) {
          if (!(err instanceof BlockedError)) throw err;
          throw new HttpError(400, "That events address is on this server's own network. A super admin can allow local addresses in Instance admin, Bots");
        }
      }
      this.db.prepare("UPDATE bots SET events_url = ? WHERE user_id = ?").run(url, botId);
    }
    if (patch.isPublic !== undefined) this.db.prepare("UPDATE bots SET is_public = ? WHERE user_id = ?").run(patch.isPublic ? 1 : 0, botId);
    if (patch.readsMessages !== undefined) this.db.prepare("UPDATE bots SET reads_messages = ? WHERE user_id = ?").run(patch.readsMessages ? 1 : 0, botId);
    const fresh = this.row(r.user_id)!;
    this.listen(fresh);
    return this.view(fresh, true);
  }

  /** A new token; the old one stops working (and its gateway connections are closed by the caller). */
  resetToken(user: UserRecord, botId: number): NewBotToken {
    this.owned(user, botId);
    const token = this.issue(botId);
    return { bot: this.view(this.row(botId)!, true), token };
  }

  /** Deletes a bot: it leaves every server and its token stops working. Its messages stay. Returns the servers it left. */
  delete(user: UserRecord, botId: number): number[] {
    this.owned(user, botId);
    const serverIds = (this.db.prepare("SELECT server_id FROM server_members WHERE user_id = ?").all(botId) as { server_id: number }[]).map((r) => r.server_id);
    for (const sid of serverIds) this.servers.removeMember(sid, botId);
    this.db.prepare("DELETE FROM bots WHERE user_id = ?").run(botId);
    this.httpSinks.get(botId)?.();
    this.httpSinks.delete(botId);
    this.posts.delete(botId);
    for (const key of [...this.serverPosts.keys()]) if (key.startsWith(`${botId}:`)) this.serverPosts.delete(key);
    return serverIds;
  }

  /**
   * Adds a bot to a server. The caller checks `user` is its owner or an admin. `readsMessages` is
   * whether this server lets it read messages; left out, it's allowed when the bot asks for it.
   */
  addToServer(user: UserRecord, serverId: number, botId: number, readsMessages?: boolean): void {
    const r = this.must(botId);
    if (r.suspended_at) throw new HttpError(403, "This bot is suspended on this Dendrop");
    if (!this.mayAdd(user, r)) throw new HttpError(404, "No such bot");
    if (readsMessages !== undefined && typeof readsMessages !== "boolean") throw new HttpError(400, "readsMessages is true or false");
    this.servers.addMember(serverId, botId);
    this.setAccess(serverId, botId, { readsMessages: readsMessages ?? !!r.reads_messages });
  }

  /** What a server lets a bot in it do. The caller checks `user` may manage the server's bots. */
  setAccess(serverId: number, botId: number, access: { readsMessages?: unknown }): void {
    this.must(botId);
    if (!this.servers.role(serverId, botId)) throw new HttpError(404, "That bot isn't in this server");
    if (access.readsMessages === undefined) return;
    if (typeof access.readsMessages !== "boolean") throw new HttpError(400, "readsMessages is true or false");
    this.db.prepare("UPDATE server_members SET bot_reads = ? WHERE server_id = ? AND user_id = ?").run(access.readsMessages ? 1 : 0, serverId, botId);
  }

  /** Whether a bot gets other people's messages in a conversation: it asks, and that channel's server allows it. */
  private readsIn(botId: number, conversationId: number): boolean {
    const channel = this.servers.channelOrThreadChannel(conversationId);
    return !!channel && this.servers.botReads(channel.serverId, botId);
  }

  private issue(botId: number): string {
    const token = `${botId}.${randomBytes(32).toString("base64url")}`;
    this.db.prepare("UPDATE bots SET token_hash = ? WHERE user_id = ?").run(hash(token), botId);
    return token;
  }

  /** The bot a token belongs to ("Bot <token>" or "Bearer <token>"), or undefined. */
  resolve(header: string | undefined): UserRecord | undefined {
    const m = /^(?:Bot|Bearer) (\d+)\.([A-Za-z0-9_-]{20,})$/.exec(header?.trim() ?? "");
    if (!m) return undefined;
    const r = this.row(Number(m[1]));
    if (!r || r.suspended_at) return undefined;
    const given = Buffer.from(hash(`${m[1]}.${m[2]}`));
    const stored = Buffer.from(r.token_hash);
    if (stored.length !== given.length || !timingSafeEqual(given, stored)) return undefined;
    this.db.prepare("UPDATE bots SET last_seen_at = ? WHERE user_id = ?").run(now(), r.user_id);
    return this.users.byId(r.user_id);
  }

  // ---- Events -------------------------------------------------------------------------

  /**
   * Whether a message speaks to the bot: it @mentions it, or replies to one of its messages.
   * @everyone doesn't count. Someone who does this is talking to the bot, so it hears these even
   * where it doesn't read messages, the way a person hears their name.
   */
  private addressedTo(botId: number, m: Message): boolean {
    if (m.deleted || m.authorId === botId) return false;
    return !!m.mentions?.includes(botId) || m.replyTo?.authorId === botId;
  }

  /**
   * Whether a bot should get this event: its kinds only, and other people's messages only when
   * it reads messages there or they speak to it. `mentionsOnly` narrows messages to the ones
   * that speak to it (an agent that only answers when asked).
   */
  private wants(botId: number, event: ServerEvent, mentionsOnly = false): boolean {
    if (!BOT_EVENTS.has(event.type)) return false;
    if (event.type === "message.created" || event.type === "message.updated") {
      const m = event.message;
      if (this.addressedTo(botId, m)) return true;
      if (mentionsOnly) return false;
      return m.authorId === botId || this.readsIn(botId, m.conversationId);
    }
    return true;
  }

  /** Sends a bot's events to a gateway connection. Returns a function that stops it. */
  connect(botId: number, send: (event: ServerEvent) => void, opts: { mentionsOnly?: boolean } = {}): () => void {
    this.connections.set(botId, (this.connections.get(botId) ?? 0) + 1);
    const off = this.gateway.addSink(botId, (e) => {
      if (this.wants(botId, e, opts.mentionsOnly)) send(e);
    });
    return () => {
      off();
      const n = (this.connections.get(botId) ?? 1) - 1;
      if (n > 0) this.connections.set(botId, n);
      else this.connections.delete(botId);
    };
  }

  /** (Re)starts POSTing a bot's events to its events address. Clicks are POSTed by click(), which waits for the answer. */
  private listen(r: BotRow): void {
    this.httpSinks.get(r.user_id)?.();
    this.httpSinks.delete(r.user_id);
    if (!r.events_url || r.suspended_at) return;
    const off = this.gateway.addSink(r.user_id, (e) => {
      if (e.type !== "interaction.created" && this.wants(r.user_id, e)) void this.post(r.user_id, e).catch(() => {});
    });
    this.httpSinks.set(r.user_id, off);
  }

  /** POSTs an event to a bot's events address, signed. Returns the answer's JSON, if any. */
  private async post(botId: number, event: ServerEvent, timeoutMs = 10_000): Promise<unknown> {
    const r = this.row(botId);
    if (!r?.events_url) return undefined;
    const body = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const res = await this.fetchImpl(r.events_url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "Dendrop-Bot-Events",
          "x-dendrop-event": event.type,
          "x-dendrop-timestamp": timestamp,
          "x-dendrop-signature": signEvent(r.signing_secret, timestamp, body),
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        this.log(`bot ${botId}'s events address answered ${res.status}`);
        return undefined;
      }
      if (!(res.headers.get("content-type") ?? "").includes("json")) return undefined;
      return await res.json();
    } catch (err) {
      this.log(`bot ${botId}'s events address failed`, err);
      throw err;
    }
  }

  // ---- Messages -----------------------------------------------------------------------

  /**
   * The per-minute limits on what a bot posts: BOT_LIMITS.perMinute in each server, and
   * BOT_LIMITS.perMinuteTotal in all of them, so a bot in many servers isn't held to one budget.
   */
  private ratelimit(botId: number, conversationId: number): void {
    const t = Date.now();
    const serverId = this.servers.channelOrThreadChannel(conversationId)?.serverId ?? 0;
    const key = `${botId}:${serverId}`;
    const here = (this.serverPosts.get(key) ?? []).filter((x) => t - x < 60_000);
    const all = (this.posts.get(botId) ?? []).filter((x) => t - x < 60_000);
    if (here.length >= BOT_LIMITS.perMinute) throw new HttpError(429, `A bot can post ${BOT_LIMITS.perMinute} times a minute in each server`);
    if (all.length >= BOT_LIMITS.perMinuteTotal) throw new HttpError(429, `A bot can post ${BOT_LIMITS.perMinuteTotal} times a minute in all its servers together`);
    here.push(t);
    all.push(t);
    this.serverPosts.set(key, here);
    this.posts.set(botId, all);
  }

  /** A text channel the bot can see, or a 404. */
  channel(bot: UserRecord, channelId: number) {
    const c = this.servers.channelById(channelId);
    if (!c || !this.convos.isMember(c.conversationId, bot.id)) throw new HttpError(404, "No such channel");
    return c;
  }

  /** A thread off a channel the bot can see, or a 404. */
  thread(bot: UserRecord, threadId: number): Thread {
    return this.threads.get(threadId, bot.id);
  }

  /** Where a conversation the bot is in lives: a channel or a thread off one, or a 404. */
  private place(bot: UserRecord, conversationId: number): Place {
    if (!this.convos.isMember(conversationId, bot.id)) throw new HttpError(404, "No such channel");
    const channel = this.servers.channelForConversation(conversationId);
    if (channel) return { conversationId, serverId: channel.serverId, channelId: channel.id, threadId: null };
    const thread = this.threads.forConversation(conversationId);
    if (thread) return { conversationId, serverId: thread.serverId, channelId: thread.channelId, threadId: thread.id };
    throw new HttpError(404, "No such channel");
  }

  /** Throws unless the bot reads messages in this server: it asks, and the server allows it. */
  private assertReads(bot: UserRecord, serverId: number): void {
    if (!this.row(bot.id)?.reads_messages) throw new HttpError(403, "This bot doesn't read messages; its owner can turn that on");
    if (!this.servers.botReads(serverId, bot.id)) throw new HttpError(403, "This server doesn't let the bot read messages; its owner or admins can allow it in Server settings, Bots");
  }

  /** Who wrote a message, so a bot can show history without looking people up. */
  private withAuthor(m: Message): BotMessage {
    const u = m.webhook ? undefined : this.users.byId(m.authorId);
    return { ...m, author: u ? { id: u.id, username: u.username, displayName: u.displayName } : null };
  }

  private history(bot: UserRecord, place: Place, page: { before?: number; after?: number; limit?: number }): BotMessage[] {
    this.assertReads(bot, place.serverId);
    return this.convos.messages(place.conversationId, page.before, page.limit, page.after).map((m) => this.withAuthor(m));
  }

  /** A channel's history (needs reads messages). `after` catches up from a message, oldest first. */
  messages(bot: UserRecord, channelId: number, before?: number, limit?: number, after?: number): BotMessage[] {
    const c = this.channel(bot, channelId);
    return this.history(bot, { conversationId: c.conversationId, serverId: c.serverId, channelId: c.id, threadId: null }, { before, after, limit });
  }

  /** A thread's history (needs reads messages, like its channel's). */
  threadMessages(bot: UserRecord, threadId: number, before?: number, limit?: number, after?: number): BotMessage[] {
    const t = this.thread(bot, threadId);
    return this.history(bot, { conversationId: t.conversationId, serverId: t.serverId, channelId: t.channelId, threadId: t.id }, { before, after, limit });
  }

  /** One message: the bot's own, one that speaks to it, or any where it reads messages. */
  message(bot: UserRecord, messageId: number): BotMessage {
    const m = this.convos.message(messageId);
    if (!m || !this.convos.isMember(m.conversationId, bot.id)) throw new HttpError(404, "No such message");
    const place = this.place(bot, m.conversationId);
    if (m.authorId !== bot.id && !this.addressedTo(bot.id, m)) this.assertReads(bot, place.serverId);
    return this.withAuthor(m);
  }

  /**
   * Messages that speak to the bot (an @mention, or a reply to it), newest first, in every
   * server it's in, with where each one is. `after` gives only newer ones, to catch up on what
   * it missed while offline. These need no reads messages: people sent them to the bot.
   */
  mentions(bot: UserRecord, page: { before?: number; after?: number; limit?: number } = {}): MessageInPlace[] {
    const n = Number.isFinite(page.limit) ? Math.max(1, Math.min(Math.floor(page.limit!), 50)) : 25;
    const rows = this.db
      .prepare(
        `SELECT m.id FROM messages m
         JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
         WHERE m.deleted_at IS NULL AND m.author_id != ? AND m.id < ? AND m.id > ?
           AND (EXISTS (SELECT 1 FROM message_mentions x WHERE x.message_id = m.id AND x.user_id = ?)
             OR EXISTS (SELECT 1 FROM messages r WHERE r.id = m.reply_to_id AND r.author_id = ? AND r.webhook_name IS NULL))
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(bot.id, bot.id, page.before ?? Number.MAX_SAFE_INTEGER, page.after ?? 0, bot.id, bot.id, n) as { id: number }[];
    return rows.flatMap(({ id }) => {
      const m = this.convos.message(id);
      if (!m) return [];
      const u = m.webhook ? undefined : this.users.byId(m.authorId);
      return [{ message: m, place: this.convos.place(m.conversationId, bot.id), author: u ? toPublic(u) : null }];
    });
  }

  /** A channel's threads, open ones only unless `closed`. Previews need reads messages. */
  channelThreads(bot: UserRecord, channelId: number, closed = false): Thread[] {
    const c = this.channel(bot, channelId);
    return this.threads.list(c.serverId, c.id, bot.id, closed).map((t) => this.threadView(bot, t));
  }

  /** A thread as the bot may see it: without the preview of its first message unless it reads there. */
  threadView(bot: UserRecord, t: Thread): Thread {
    return this.servers.botReads(t.serverId, bot.id) ? t : { ...t, preview: "" };
  }

  /**
   * Starts a thread off a message (or gives the one it has), with an optional title. The title
   * goes through automod like a message.
   */
  startThread(bot: UserRecord, messageId: number, title: unknown): { thread: Thread; created: boolean } {
    const m = this.convos.message(messageId);
    if (!m || !this.convos.isMember(m.conversationId, bot.id)) throw new HttpError(404, "No such message");
    if (!m.thread) {
      if (title !== undefined && title !== null && typeof title !== "string") throw new HttpError(400, "title is text");
      this.ratelimit(bot.id, m.conversationId);
      this.automod.checkMessage(m.conversationId, bot, typeof title === "string" ? title : "", true);
    }
    const out = this.threads.startFromMessage(m.id, bot.id, title);
    if (out.created) {
      this.gateway.send(this.threads.memberIds(out.thread), { type: "thread.updated", thread: out.thread });
      const parent = this.convos.message(m.id);
      if (parent) this.gateway.send(this.convos.memberIds(parent.conversationId), { type: "message.updated", message: parent });
    }
    return { thread: this.threadView(bot, out.thread), created: out.created };
  }

  /** Posts a message as the bot, through automod like anyone else's. */
  send(bot: UserRecord, channelId: number, input: { content?: unknown; buttons?: unknown; replyTo?: unknown }): Message {
    const c = this.channel(bot, channelId);
    if (c.kind !== "text") throw new HttpError(400, "Bots can only post in text channels");
    return this.postAt(bot, { conversationId: c.conversationId, serverId: c.serverId, channelId: c.id, threadId: null }, input);
  }

  /** Posts in a thread, like in its channel. Closed threads are read only. */
  sendInThread(bot: UserRecord, threadId: number, input: { content?: unknown; buttons?: unknown; replyTo?: unknown }): Message {
    const t = this.thread(bot, threadId);
    return this.postAt(bot, { conversationId: t.conversationId, serverId: t.serverId, channelId: t.channelId, threadId: t.id }, input);
  }

  /** Replies to a message where it is: in its channel or thread. */
  replyToMessage(bot: UserRecord, messageId: number, input: { content?: unknown; buttons?: unknown; ping?: unknown }): Message {
    const m = this.convos.message(messageId);
    if (!m || !this.convos.isMember(m.conversationId, bot.id)) throw new HttpError(404, "No such message");
    const place = this.place(bot, m.conversationId);
    if (place.threadId === null && this.servers.channelById(place.channelId)?.kind !== "text") throw new HttpError(400, "Bots can only post in text channels");
    return this.postAt(bot, place, { ...input, replyTo: m.id });
  }

  private postAt(bot: UserRecord, place: Place, input: { content?: unknown; buttons?: unknown; replyTo?: unknown; ping?: unknown }): Message {
    const blocked = this.threads.postBlocked(place.conversationId, bot.id);
    if (blocked) throw new HttpError(403, blocked);
    const buttons = cleanButtons(input.buttons) ?? null;
    const text = this.withMentions(place.conversationId, cleanBody(input.content));
    if (input.ping !== undefined && typeof input.ping !== "boolean") throw new HttpError(400, "ping is true or false");
    this.ratelimit(bot.id, place.conversationId);
    this.automod.checkMessage(place.conversationId, bot, text);
    const m = this.convos.send(place.conversationId, bot.id, text, [], null, null, buttons, { replyToId: input.replyTo, replyPing: input.ping });
    this.announce(place.conversationId, m, "message.created");
    return m;
  }

  /**
   * Reacts to a message the bot can see, or takes its reaction back. Counts toward its posting
   * limit. Returns the message's reactions now.
   */
  react(bot: UserRecord, messageId: number, emoji: unknown, on: boolean): Reaction[] {
    const m = this.convos.message(messageId);
    if (!m || !this.convos.isMember(m.conversationId, bot.id)) throw new HttpError(404, "No such message");
    const place = this.place(bot, m.conversationId);
    if (m.deleted) throw new HttpError(409, "That message was deleted");
    this.automod.assertNotTimedOut(place.serverId, bot.id);
    this.ratelimit(bot.id, m.conversationId);
    if (on) this.expressions.react(m.id, bot.id, emoji);
    else this.expressions.unreact(m.id, bot.id, emoji);
    const reactions = this.expressions.reactions([m.id]).get(m.id) ?? [];
    this.gateway.send(this.convos.memberIds(m.conversationId), { type: "message.reactions", conversationId: m.conversationId, messageId: m.id, reactions });
    return reactions;
  }

  /** Shows "<bot> is typing…" in a channel or thread for a few seconds, like a person's. */
  typing(bot: UserRecord, conversationId: number): void {
    this.place(bot, conversationId);
    this.gateway.send(
      this.convos.memberIds(conversationId).filter((u) => u !== bot.id),
      { type: "typing", conversationId, userId: bot.id },
    );
  }

  /** The bot's own message, or a 404. */
  private own(bot: UserRecord, messageId: number): Message {
    const m = this.convos.message(messageId);
    if (!m || m.authorId !== bot.id || m.webhook || !this.convos.isMember(m.conversationId, bot.id)) throw new HttpError(404, "No such message");
    if (m.deleted) throw new HttpError(409, "That message was deleted");
    return m;
  }

  /** Changes a bot's message: its text, its buttons, or both. */
  edit(bot: UserRecord, messageId: number, input: { content?: unknown; buttons?: unknown }): Message {
    const m = this.own(bot, messageId);
    const buttons = cleanButtons(input.buttons);
    if (input.content === undefined && buttons === undefined) throw new HttpError(400, "Send content, buttons or both");
    this.ratelimit(bot.id, m.conversationId);
    let out = m;
    if (input.content !== undefined) {
      const text = this.withMentions(m.conversationId, cleanBody(input.content));
      this.automod.checkMessage(m.conversationId, bot, text, true);
      out = this.convos.edit(messageId, bot.id, text);
    }
    if (buttons !== undefined) out = this.convos.setButtons(messageId, buttons);
    this.announce(m.conversationId, out, "message.updated");
    return out;
  }

  remove(bot: UserRecord, messageId: number): void {
    this.own(bot, messageId);
    const { message } = this.convos.delete(messageId, bot.id);
    this.announce(message.conversationId, message, "message.updated");
  }

  /**
   * Turns a plain `@username` into a real mention (`<@id>`) when that person is in the channel,
   * so a bot can ping someone without looking up their id. Unknown names are left as text, and
   * `@everyone` is never a ping from a bot.
   */
  private withMentions(conversationId: number, text: string): string {
    if (!text.includes("@")) return text;
    const byName = new Map<string, number>();
    for (const uid of this.convos.memberIds(conversationId)) {
      const u = this.users.byId(uid);
      if (u) byName.set(u.username.toLowerCase(), u.id);
    }
    return text.replace(/(?<![\w@<.])@([A-Za-z0-9_.-]{2,32})/g, (whole, name: string) => {
      // A name can't end in a dot, so "@dropden." is dropden at the end of a sentence.
      const trimmed = name.replace(/\.+$/, "");
      const uid = byName.get(trimmed.toLowerCase());
      return uid === undefined ? whole : `<@${uid}>${name.slice(trimmed.length)}`;
    });
  }

  private announce(conversationId: number, m: Message, type: "message.created" | "message.updated"): void {
    const memberIds = this.convos.memberIds(conversationId);
    // New messages go through notifications like anyone else's, so @mentions ping people and
    // their notification settings (all, mentions only, nothing, Do Not Disturb) are kept.
    if (type === "message.created") this.onMessageCreated(m);
    if (type === "message.created" && this.notifications) {
      this.notifications.deliver(m, memberIds, m.authorId);
      return;
    }
    this.gateway.send(memberIds, { type, message: m });
    if (type === "message.created") {
      void this.push.notify(
        memberIds.filter((u) => u !== m.authorId && !this.gateway.isActive(u) && !this.isBot(u)),
        "message",
      );
    }
  }

  // ---- Buttons ------------------------------------------------------------------------

  /**
   * Someone clicked a button on a bot's message. The bot hears about it over its gateway and,
   * if it has an events address, that's asked too; its answer can reply to the clicker (only
   * they see it) and change the message, for example to take the buttons away once a chore is
   * approved. Clicking counts as chatting: kids outside their hours and people timed out can't.
   */
  async click(user: UserRecord, messageId: number, buttonId: string): Promise<{ reply: string | null }> {
    const m = this.convos.message(messageId);
    if (!m || m.deleted || !this.convos.isMember(m.conversationId, user.id)) throw new HttpError(404, "No such message");
    const bot = this.row(m.authorId);
    const button = m.buttons?.find((b) => b.id === buttonId);
    if (!bot || !button || button.url) throw new HttpError(404, "No such button");
    if (button.disabled) throw new HttpError(409, "That button is turned off");
    const channel = this.servers.channelForConversation(m.conversationId);
    if (!channel) throw new HttpError(404, "No such message");
    const role = this.servers.role(channel.serverId, user.id);
    if (!role) throw new HttpError(404, "No such message");
    if (user.isKid) this.family.assertCanChat(user.id);
    this.automod.assertNotTimedOut(channel.serverId, user.id);

    const t = Date.now();
    const times = (this.clicks.get(user.id) ?? []).filter((x) => t - x < 60_000);
    if (times.length >= BOT_LIMITS.clicksPerMinute) throw new HttpError(429, "Slow down a little");
    times.push(t);
    this.clicks.set(user.id, times);

    if (!this.online(bot.user_id)) throw new HttpError(503, "That bot isn't running right now");
    const createdAt = now();
    const res = this.db
      .prepare("INSERT INTO bot_interactions (bot_id, message_id, user_id, button_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(bot.user_id, m.id, user.id, buttonId, createdAt);
    const interaction: BotInteraction = {
      id: Number(res.lastInsertRowid),
      botId: bot.user_id,
      messageId: m.id,
      conversationId: m.conversationId,
      serverId: channel.serverId,
      channelId: channel.id,
      buttonId,
      user: toPublic(user),
      role,
      createdAt,
    };
    const event: ServerEvent = { type: "interaction.created", interaction };
    // Gateway connections get it like any event; the events address is asked and waited for.
    this.gateway.send([bot.user_id], event);
    if (!bot.events_url) return { reply: null };
    let answer: unknown;
    try {
      answer = await this.post(bot.user_id, event, BOT_LIMITS.callbackMs);
    } catch {
      throw new HttpError(504, "That bot didn't answer in time");
    }
    return this.respond(interaction, answer as InteractionResponse | undefined);
  }

  /** Applies a bot's answer to a click: the update to its message, and the reply (returned for the clicker). */
  private respond(interaction: BotInteraction, answer: InteractionResponse | undefined): { reply: string | null } {
    if (!answer || typeof answer !== "object") return { reply: null };
    const bot = this.users.byId(interaction.botId)!;
    if (answer.update && typeof answer.update === "object") {
      try {
        this.edit(bot, interaction.messageId, answer.update);
      } catch (err) {
        this.log(`bot ${bot.id}'s update after a click was refused`, err);
      }
    }
    return { reply: answer.reply === undefined ? null : this.replyText(interaction, answer.reply) };
  }

  /** A reply only the clicker sees: checked against a kid's family filter, and marked as given. */
  private replyText(interaction: BotInteraction, content: unknown): string | null {
    const text = cleanBody(content);
    const clicker = this.users.byId(interaction.user.id);
    if (clicker?.isKid) {
      const rules = this.family.rules(clicker.id);
      if (rules.profanityFilter && findBlockedWords(text, rules.blockedWords).length) return null;
    }
    this.db.prepare("UPDATE bot_interactions SET replied_at = ? WHERE id = ?").run(now(), interaction.id);
    return text;
  }

  /** A bot answering a click later, over the API: once per click, within BOT_LIMITS.replyMinutes. */
  reply(bot: UserRecord, interactionId: number, content: unknown): void {
    const r = this.db.prepare("SELECT * FROM bot_interactions WHERE id = ? AND bot_id = ?").get(interactionId, bot.id) as InteractionRow | undefined;
    if (!r) throw new HttpError(404, "No such interaction");
    if (r.replied_at) throw new HttpError(409, "That click already has a reply");
    if (Date.now() - new Date(r.created_at).getTime() > BOT_LIMITS.replyMinutes * 60_000) throw new HttpError(410, "Too late to reply to that click");
    const m = this.convos.message(r.message_id);
    if (!m) throw new HttpError(404, "No such interaction");
    const user = this.users.byId(r.user_id);
    const text = user && this.replyText({ id: r.id, user: toPublic(user) } as BotInteraction, content);
    if (!text) return;
    this.gateway.send([r.user_id], { type: "interaction.reply", interactionId: r.id, messageId: m.id, conversationId: m.conversationId, botId: bot.id, content: text });
  }

  /** Who may add or remove bots in a server. */
  assertModerator(serverId: number, user: UserRecord): void {
    const role = this.servers.role(serverId, user.id);
    if (!role) throw new HttpError(404, "No such server");
    if (!this.servers.can(serverId, user.id, "manageWebhooks", role)) throw new HttpError(403, "You need Manage webhooks & bots to do that");
  }
}
