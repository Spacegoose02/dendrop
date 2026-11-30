import { randomBytes } from "node:crypto";
import {
  findBlockedWords,
  isHexColor,
  LIMITS,
  MODERATION_PERMISSIONS,
  SERVER_PERMISSIONS,
  type AdminServer,
  type Channel,
  type ChannelKind,
  type ChatServer,
  type ChatServerSummary,
  type CustomRole,
  type InvitePreview,
  type ServerCreatorRequest,
  type ServerInvite,
  type ServerMember,
  type ServerPermission,
  type ServerRole,
  type ServerWelcome,
  type WelcomeRole,
  WELCOME_LIMITS,
  MAX_SLOWMODE,
  type ChannelCategory,
  SERVER_TEMPLATES,
} from "@dendrop/shared";
import { now, tx, type Db } from "./db.js";
import { HttpError } from "./errors.js";
import { ExpressionRepo } from "./expressions.js";
import { toPublic, type UserRecord, type UserRepo } from "./users.js";

interface ServerRow {
  id: number;
  name: string;
  description: string;
  owner_id: number;
  is_public: number;
  member_invites: number;
  play_together: number;
  levels: number;
  icon_file: string | null;
  icon_type: string | null;
  banner_file: string | null;
  banner_type: string | null;
  created_at: string;
}

interface ChannelRow {
  id: number;
  server_id: number;
  conversation_id: number;
  kind: ChannelKind;
  name: string;
  topic: string;
  position: number;
  locked: number;
  tags: string;
  category_id: number | null;
  slowmode: number;
  read_only: number;
  created_at: string;
}

interface RoleRow {
  id: number;
  server_id: number;
  name: string;
  color: string | null;
  position: number;
  permissions: string;
  created_at: string;
}

interface InviteRow {
  code: string;
  server_id: number;
  created_by: number;
  for_user_id: number | null;
  max_uses: number | null;
  uses: number;
  expires_at: string | null;
  created_at: string;
}

interface RequestRow {
  user_id: number;
  reason: string;
  status: "pending" | "approved" | "denied";
  created_at: string;
  decided_at: string | null;
}

export type ImageKind = "icon" | "banner";

/**
 * What a new server starts with, from a template or a copy of another server. Channels and the
 * welcome screen point at roles and categories by their index in these lists.
 */
interface Layout {
  /** Highest first. */
  roles: { name: string; color: string | null; permissions: ServerPermission[] }[];
  categories: string[];
  channels: {
    name: string;
    kind: ChannelKind;
    topic: string;
    category: number | null;
    locked: boolean;
    roles: number[];
    readOnly: boolean;
    postRoles: number[];
    slowmode: number;
    tags: string[];
  }[];
  welcome?: { enabled: boolean; message: string; rules: string[]; requireAgree: boolean; roles: { role: number; description: string; emoji: string }[] };
  settings?: { memberInvites: boolean; playTogether: boolean; levels: boolean };
}

const MODERATORS: ServerRole[] = ["owner", "admin"];
export const isModerator = (role: ServerRole | undefined): boolean => !!role && MODERATORS.includes(role);

function cleanText(v: unknown, max: number, what: string, allowEmpty: boolean): string {
  if (typeof v !== "string") throw new HttpError(400, `${what} needs to be text`);
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (!s && !allowEmpty) throw new HttpError(400, `${what} can't be empty`);
  if (s.length > max) throw new HttpError(400, `${what} can be up to ${max} characters`);
  return s;
}

/** Channel names are lowercase words joined with dashes, like "game-night". */
/** "30 seconds", "2 minutes", "1 hour". */
export function slowText(seconds: number): string {
  const [n, unit] = seconds >= 3600 && seconds % 3600 === 0 ? [seconds / 3600, "hour"] : seconds >= 60 && seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

export function cleanChannelName(v: unknown): string {
  if (typeof v !== "string") throw new HttpError(400, "A channel needs a name");
  const s = v
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  if (!s) throw new HttpError(400, "A channel needs a name");
  if (s.length > LIMITS.channelName) throw new HttpError(400, `Channel names can be up to ${LIMITS.channelName} characters`);
  return s;
}

const CHANNEL_KINDS: ChannelKind[] = ["text", "voice", "stage", "forum"];

/** A forum channel's tag list: short, unique names, in order. */
export function cleanTags(v: unknown): string[] {
  if (!Array.isArray(v)) throw new HttpError(400, "tags is a list of names");
  const out: string[] = [];
  for (const t of v) {
    const name = cleanText(t, LIMITS.forumTagName, "A tag", false);
    if (findBlockedWords(name, [], { builtin: true }).length) throw new HttpError(400, "Pick tags without rude words");
    if (!out.some((x) => x.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  if (out.length > LIMITS.forumTags) throw new HttpError(400, `A forum can have up to ${LIMITS.forumTags} tags`);
  return out;
}

/**
 * Chat servers, their members, channels and invites, and who may make servers.
 *
 * Each channel's messages live in a conversation of kind 'channel'. Its conversation_members rows
 * are exactly the people allowed to see the channel, kept in step by syncChannel, so the message,
 * file, typing and read-marker code written for DMs also guards channels.
 */
export class ServerRepo {
  constructor(
    private readonly db: Db,
    private readonly users: UserRepo,
  ) {}

  private depth = 0;

  /** A transaction that can be nested: inner calls join the outer one. */
  private atomic<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.depth++;
    try {
      return tx(this.db, fn);
    } finally {
      this.depth--;
    }
  }

  // ---- Reading ------------------------------------------------------------------

  private row(serverId: number): ServerRow | undefined {
    return this.db.prepare("SELECT * FROM servers WHERE id = ?").get(serverId) as ServerRow | undefined;
  }

  exists(serverId: number): boolean {
    return !!this.row(serverId);
  }

  role(serverId: number, userId: number): ServerRole | undefined {
    const r = this.db.prepare("SELECT role FROM server_members WHERE server_id = ? AND user_id = ?").get(serverId, userId) as
      | { role: ServerRole }
      | undefined;
    return r?.role;
  }

  memberIds(serverId: number): number[] {
    return (this.db.prepare("SELECT user_id FROM server_members WHERE server_id = ? ORDER BY user_id").all(serverId) as { user_id: number }[]).map(
      (r) => r.user_id,
    );
  }

  isPublic(serverId: number): boolean {
    return !!this.row(serverId)?.is_public;
  }

  private memberCount(serverId: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM server_members WHERE server_id = ?").get(serverId) as { n: number }).n);
  }

  private summaryOf(r: ServerRow): ChatServerSummary {
    const image = (file: string | null) => (file ? `/api/servers/${r.id}/images/${file}` : null);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      iconUrl: image(r.icon_file),
      bannerUrl: image(r.banner_file),
      isPublic: !!r.is_public,
      memberCount: this.memberCount(r.id),
    };
  }

  summary(serverId: number): ChatServerSummary | undefined {
    const r = this.row(serverId);
    return r && this.summaryOf(r);
  }

  private channelRows(serverId: number): ChannelRow[] {
    return this.db.prepare("SELECT * FROM server_channels WHERE server_id = ? ORDER BY position, id").all(serverId) as unknown as ChannelRow[];
  }

  private channelRow(channelId: number): ChannelRow | undefined {
    return this.db.prepare("SELECT * FROM server_channels WHERE id = ?").get(channelId) as ChannelRow | undefined;
  }

  private access(channelId: number): number[] {
    return (this.db.prepare("SELECT user_id FROM channel_access WHERE channel_id = ? ORDER BY user_id").all(channelId) as { user_id: number }[]).map(
      (r) => r.user_id,
    );
  }

  private roleAccess(channelId: number): number[] {
    return (
      this.db
        .prepare("SELECT a.role_id FROM channel_role_access a JOIN server_roles r ON r.id = a.role_id WHERE a.channel_id = ? ORDER BY r.position, r.id")
        .all(channelId) as { role_id: number }[]
    ).map((r) => r.role_id);
  }

  /**
   * Whether someone can see a channel: any member for an open one. A locked one: the people
   * picked for it, members of the roles picked for it, and anyone who can manage channels.
   */
  private canSee(c: ChannelRow, userId: number, role = this.role(c.server_id, userId)): boolean {
    if (!role) return false;
    if (!c.locked || this.can(c.server_id, userId, "manageChannels", role)) return true;
    if (this.db.prepare("SELECT 1 FROM channel_access WHERE channel_id = ? AND user_id = ?").get(c.id, userId)) return true;
    return !!this.db
      .prepare("SELECT 1 FROM channel_role_access a JOIN server_member_roles m ON m.role_id = a.role_id WHERE a.channel_id = ? AND m.user_id = ? AND m.server_id = ?")
      .get(c.id, userId, c.server_id);
  }

  private postRoles(channelId: number): number[] {
    return (
      this.db
        .prepare("SELECT a.role_id FROM channel_post_roles a JOIN server_roles r ON r.id = a.role_id WHERE a.channel_id = ? ORDER BY r.position, r.id")
        .all(channelId) as { role_id: number }[]
    ).map((r) => r.role_id);
  }

  /** Whether someone may post in a channel: anyone unless it's read-only. */
  private canPostIn(c: ChannelRow, userId: number): boolean {
    if (!c.read_only || this.can(c.server_id, userId, "manageChannels")) return true;
    return !!this.db
      .prepare("SELECT 1 FROM channel_post_roles a JOIN server_member_roles m ON m.role_id = a.role_id WHERE a.channel_id = ? AND m.user_id = ? AND m.server_id = ?")
      .get(c.id, userId, c.server_id);
  }

  /**
   * Why someone can't post in a channel's conversation right now (read-only, or slowmode), or
   * null. Threads in a channel follow neither: they're for replies.
   */
  postRule(conversationId: number, userId: number, at = Date.now()): string | null {
    const c = this.db.prepare("SELECT * FROM server_channels WHERE conversation_id = ?").get(conversationId) as ChannelRow | undefined;
    if (!c) return null;
    if (!this.canPostIn(c, userId)) return "Only some people can post in this channel";
    if (c.slowmode > 0 && !this.can(c.server_id, userId, "manageChannels") && !this.can(c.server_id, userId, "deleteMessages")) {
      const last = this.db.prepare("SELECT created_at FROM messages WHERE conversation_id = ? AND author_id = ? ORDER BY id DESC LIMIT 1").get(conversationId, userId) as
        | { created_at: string }
        | undefined;
      const wait = last ? Date.parse(last.created_at) + c.slowmode * 1000 - at : 0;
      if (wait > 0) return `Slowmode is on: you can post again in ${slowText(Math.ceil(wait / 1000))}`;
    }
    return null;
  }

  private toChannel(c: ChannelRow, showAccess: boolean, viewerId?: number): Channel {
    return {
      id: c.id,
      serverId: c.server_id,
      kind: CHANNEL_KINDS.includes(c.kind) ? c.kind : "text",
      conversationId: c.conversation_id,
      name: c.name,
      topic: c.topic,
      position: c.position,
      locked: !!c.locked,
      memberIds: c.locked && showAccess ? this.access(c.id) : [],
      roleIds: c.locked && showAccess ? this.roleAccess(c.id) : [],
      tags: c.kind === "forum" ? (JSON.parse(c.tags) as string[]) : [],
      categoryId: c.category_id,
      slowmode: c.slowmode,
      readOnly: !!c.read_only,
      postRoleIds: c.read_only && showAccess ? this.postRoles(c.id) : [],
      canPost: viewerId === undefined ? !c.read_only : this.canPostIn(c, viewerId),
    };
  }

  /** The channel a conversation belongs to, if it's a channel. */
  channelForConversation(conversationId: number): Channel | undefined {
    const c = this.db.prepare("SELECT * FROM server_channels WHERE conversation_id = ?").get(conversationId) as ChannelRow | undefined;
    return c && this.toChannel(c, false);
  }

  /** The channel a conversation belongs to: the channel itself, or the channel of a thread in it. */
  channelOrThreadChannel(conversationId: number): Channel | undefined {
    const r = this.db.prepare("SELECT channel_id FROM channel_conversations WHERE conversation_id = ?").get(conversationId) as { channel_id: number } | undefined;
    return r && this.channelById(r.channel_id);
  }

  /** A channel by id, wherever it is, or undefined. */
  channelById(channelId: number): Channel | undefined {
    const c = this.channelRow(channelId);
    return c && this.toChannel(c, false);
  }

  isChannelConversation(conversationId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM conversations WHERE id = ? AND kind = 'channel'").get(conversationId);
  }

  members(serverId: number): ServerMember[] {
    const rows = this.db
      .prepare("SELECT user_id, role, nickname, joined_at FROM server_members WHERE server_id = ? ORDER BY joined_at, user_id")
      .all(serverId) as { user_id: number; role: ServerRole; nickname: string | null; joined_at: string }[];
    const roles = this.roleRows(serverId);
    const held = this.heldRoles(serverId);
    const levels = !!this.row(serverId)?.levels;
    const xp = new Map(
      levels
        ? (this.db.prepare("SELECT user_id, xp FROM server_xp WHERE server_id = ?").all(serverId) as { user_id: number; xp: number }[]).map((x) => [x.user_id, Number(x.xp)])
        : [],
    );
    return rows.flatMap((r) => {
      const u = this.users.byId(r.user_id);
      if (!u) return [];
      const mine = roles.filter((x) => held.get(r.user_id)?.has(x.id));
      const color = mine.find((x) => x.color)?.color ?? null;
      const myXp = levels && !u.isBot ? (xp.get(r.user_id) ?? 0) : null;
      return [{ user: toPublic(u), role: r.role, roleIds: mine.map((x) => x.id), color, nickname: r.nickname, joinedAt: r.joined_at, xp: myXp }];
    });
  }

  /** A server as one member sees it, or undefined if they aren't in it. */
  view(serverId: number, viewerId: number): ChatServer | undefined {
    const r = this.row(serverId);
    const role = r && this.role(serverId, viewerId);
    if (!r || !role) return undefined;
    const me = this.db.prepare("SELECT nickname, welcomed_at FROM server_members WHERE server_id = ? AND user_id = ?").get(serverId, viewerId) as {
      nickname: string | null;
      welcomed_at: string | null;
    };
    const perms = this.permissions(serverId, viewerId, role);
    const mod = perms.includes("manageChannels");
    return {
      ...this.summaryOf(r),
      ownerId: r.owner_id,
      myRole: role,
      myPermissions: perms,
      roles: this.roles(serverId),
      nickname: me.nickname,
      memberInvites: !!r.member_invites,
      playTogether: !!r.play_together,
      channels: this.channelRows(serverId)
        .filter((c) => this.canSee(c, viewerId, role))
        .map((c) => this.toChannel(c, mod, viewerId)),
      categories: this.categories(serverId),
      members: this.members(serverId),
      createdAt: r.created_at,
      timedOutUntil: this.timedOutUntil(serverId, viewerId),
      emojis: new ExpressionRepo(this.db).emojis(serverId),
      stickers: new ExpressionRepo(this.db).stickers(serverId),
      sounds: new ExpressionRepo(this.db).sounds(serverId),
      levels: !!r.levels,
      welcome: this.welcome(serverId),
      welcomedAt: me.welcomed_at,
      ...(this.users.byId(viewerId)?.isBot ? { botAccess: { readsMessages: this.botReads(serverId, viewerId) } } : {}),
    };
  }

  /** Whether a bot reads messages in a server: it asks to (its owner's switch) and the server allows it. */
  botReads(serverId: number, botId: number): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM server_members m JOIN bots b ON b.user_id = m.user_id WHERE m.server_id = ? AND m.user_id = ? AND m.bot_reads = 1 AND b.reads_messages = 1")
      .get(serverId, botId);
  }

  /** When someone's timeout here ends (automod.ts sets them), or null. */
  timedOutUntil(serverId: number, userId: number): string | null {
    const r = this.db.prepare("SELECT until FROM server_timeouts WHERE server_id = ? AND user_id = ? AND until > ?").get(serverId, userId, now()) as
      | { until: string }
      | undefined;
    return r?.until ?? null;
  }

  /** Servers someone is in, oldest join first. */
  list(userId: number): ChatServer[] {
    const ids = this.db.prepare("SELECT server_id FROM server_members WHERE user_id = ? ORDER BY joined_at, server_id").all(userId) as {
      server_id: number;
    }[];
    return ids.flatMap((r) => this.view(r.server_id, userId) ?? []);
  }

  /** Public servers, biggest first. Private servers are never listed. */
  directory(query: unknown): ChatServerSummary[] {
    const q = typeof query === "string" ? query.trim().slice(0, 64) : "";
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM server_members m WHERE m.server_id = s.id) AS n FROM servers s
         WHERE s.is_public = 1 AND (s.name LIKE ? ESCAPE '\\' OR s.description LIKE ? ESCAPE '\\')
         ORDER BY n DESC, s.id LIMIT 100`,
      )
      .all(like, like) as unknown as ServerRow[];
    return rows.map((r) => this.summaryOf(r));
  }

  /** Every server, for super admins. Names and counts only: never channels' contents. */
  adminList(): AdminServer[] {
    const rows = this.db.prepare("SELECT * FROM servers ORDER BY id").all() as unknown as ServerRow[];
    return rows.map((r) => {
      const owner = this.users.byId(r.owner_id);
      return {
        ...this.summaryOf(r),
        owner: owner ? toPublic(owner) : null,
        channelCount: this.channelRows(r.id).length,
        createdAt: r.created_at,
      };
    });
  }

  image(serverId: number, file: string): { type: string } | undefined {
    const r = this.row(serverId);
    if (!r) return undefined;
    if (r.icon_file === file && r.icon_type) return { type: r.icon_type };
    if (r.banner_file === file && r.banner_type) return { type: r.banner_type };
    return undefined;
  }

  // ---- Making and changing servers -------------------------------------------------

  canCreate(user: UserRecord): boolean {
    return user.isSuperAdmin || user.canCreateServers;
  }

  private checkServerCount(userId: number): void {
    const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM server_members WHERE user_id = ?").get(userId) as { n: number }).n);
    if (n >= LIMITS.serversPerUser) throw new HttpError(400, `You can be in up to ${LIMITS.serversPerUser} servers`);
  }

  /**
   * Makes a server owned by `owner`. It starts with one #general channel, or with the channels,
   * categories and roles of a template ({ template: "family" }, see SERVER_TEMPLATES) or of a
   * server you manage ({ copyFrom: serverId }). A copy brings no members, messages or files.
   */
  create(owner: UserRecord, input: { name?: unknown; description?: unknown; isPublic?: unknown; template?: unknown; copyFrom?: unknown }): number {
    if (!this.canCreate(owner)) throw new HttpError(403, "You need a super admin's approval to make servers");
    const name = cleanText(input.name, LIMITS.serverName, "The server name", false);
    const description = input.description === undefined ? "" : cleanText(input.description, LIMITS.serverDescription, "The description", true);
    const layout = this.startingLayout(owner, input);
    this.checkServerCount(owner.id);
    return this.atomic(() => {
      const t = now();
      const res = this.db
        .prepare("INSERT INTO servers (name, description, owner_id, is_public, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(name, description, owner.id, input.isPublic === true ? 1 : 0, t);
      const sid = Number(res.lastInsertRowid);
      this.db.prepare("INSERT INTO server_members (server_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)").run(sid, owner.id, t);
      if (layout) this.applyLayout(sid, layout);
      else this.insertChannel(sid, "general", "", false, []);
      return sid;
    });
  }

  /** The layout a new server starts with, from { template } or { copyFrom }, or null for a plain one. */
  private startingLayout(owner: UserRecord, input: { template?: unknown; copyFrom?: unknown }): Layout | null {
    const template = input.template ?? null;
    const copyFrom = input.copyFrom ?? null;
    if (template !== null && copyFrom !== null) throw new HttpError(400, "Pick a template or a server to copy, not both");
    if (template !== null) {
      const t = SERVER_TEMPLATES.find((x) => x.id === template);
      if (!t) throw new HttpError(400, "There's no such template");
      return this.templateLayout(t);
    }
    if (copyFrom !== null) {
      const from = Number(copyFrom);
      // Same answer for a server that doesn't exist and one you're not in.
      if (!Number.isInteger(from) || !this.role(from, owner.id)) throw new HttpError(404, "No such server");
      if (!this.can(from, owner.id, "manageServer")) throw new HttpError(403, "You need Manage server there to copy it");
      return this.copyLayout(from, owner.id);
    }
    return null;
  }

  private templateLayout(t: (typeof SERVER_TEMPLATES)[number]): Layout {
    const roleIndex = (name: string) => {
      const i = t.roles.findIndex((r) => r.name === name);
      if (i < 0) throw new Error(`Template ${t.id} has no role ${name}`);
      return i;
    };
    const categories: string[] = [];
    const channels: Layout["channels"] = [];
    for (const cat of t.categories) {
      const category = cat.name === null ? null : categories.push(cat.name) - 1;
      for (const c of cat.channels) {
        const kind = c.kind ?? "text";
        channels.push({
          name: cleanChannelName(c.name),
          kind,
          topic: c.topic ?? "",
          category,
          locked: !!c.locked,
          roles: (c.roles ?? []).map(roleIndex),
          readOnly: !!c.readOnly,
          postRoles: (c.postRoles ?? []).map(roleIndex),
          slowmode: c.slowmode ?? 0,
          tags: kind === "forum" ? cleanTags(c.tags ?? []) : [],
        });
      }
    }
    return { roles: t.roles.map((r) => ({ name: r.name, color: r.color, permissions: [...r.permissions] })), categories, channels };
  }

  /**
   * The layout of a server: its roles, categories, the channels `viewerId` can see (with who can
   * see and post in them, by role), the welcome screen and its settings. People picked one by
   * one for a locked channel aren't copied: the new server has no members yet.
   */
  private copyLayout(serverId: number, viewerId: number): Layout {
    const r = this.row(serverId)!;
    const roles = this.roleRows(serverId);
    const roleAt = new Map(roles.map((x, i) => [x.id, i]));
    const cats = this.categories(serverId);
    const catAt = new Map(cats.map((x, i) => [x.id, i]));
    const toIndexes = (ids: number[]) => ids.flatMap((id) => (roleAt.has(id) ? [roleAt.get(id)!] : []));
    const role = this.role(serverId, viewerId);
    const channels = this.channelRows(serverId)
      .filter((c) => this.canSee(c, viewerId, role))
      .map((c) => ({
        name: c.name,
        kind: CHANNEL_KINDS.includes(c.kind) ? c.kind : ("text" as ChannelKind),
        topic: c.topic,
        category: c.category_id === null ? null : (catAt.get(c.category_id) ?? null),
        locked: !!c.locked,
        roles: toIndexes(this.roleAccess(c.id)),
        readOnly: !!c.read_only,
        postRoles: toIndexes(this.postRoles(c.id)),
        slowmode: c.slowmode,
        tags: c.kind === "forum" ? (JSON.parse(c.tags) as string[]) : [],
      }));
    const w = this.welcome(serverId);
    return {
      roles: roles.map((x) => ({ name: x.name, color: x.color, permissions: this.permsOf(x) })),
      categories: cats.map((c) => c.name),
      channels,
      welcome: {
        enabled: w.enabled,
        message: w.message,
        rules: w.rules,
        requireAgree: w.requireAgree,
        roles: w.roles.flatMap((x) => (roleAt.has(x.roleId) ? [{ role: roleAt.get(x.roleId)!, description: x.description, emoji: x.emoji }] : [])),
      },
      settings: { memberInvites: !!r.member_invites, playTogether: !!r.play_together, levels: !!r.levels },
    };
  }

  /** Fills a brand new server with a layout. Runs inside create's transaction. */
  private applyLayout(serverId: number, l: Layout): void {
    const t = now();
    const roleIds = l.roles.map(
      (r, i) =>
        Number(
          this.db
            .prepare("INSERT INTO server_roles (server_id, name, color, position, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?)")
            .run(serverId, r.name, r.color, i, JSON.stringify(r.permissions), t).lastInsertRowid,
        ),
    );
    const catIds = l.categories.map(
      (name, i) => Number(this.db.prepare("INSERT INTO server_categories (server_id, name, position, created_at) VALUES (?, ?, ?, ?)").run(serverId, name, i, t).lastInsertRowid),
    );
    const ids = (indexes: number[]) => indexes.map((i) => roleIds[i]!);
    for (const c of l.channels) {
      const cid = this.insertChannel(serverId, c.name, c.topic, c.locked, [], c.kind, c.locked ? ids(c.roles) : [], c.tags);
      this.applyChannelExtras(cid, {
        categoryId: c.category === null ? null : catIds[c.category]!,
        slowmode: c.slowmode,
        readOnly: c.readOnly,
        postRoleIds: c.readOnly ? ids(c.postRoles) : [],
      });
    }
    if (l.welcome) {
      const w = l.welcome;
      this.db
        .prepare("INSERT INTO server_welcome (server_id, enabled, message, rules, require_agree, roles, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(
          serverId,
          w.enabled ? 1 : 0,
          w.message,
          JSON.stringify(w.rules),
          w.requireAgree ? 1 : 0,
          JSON.stringify(w.roles.map((x) => ({ roleId: roleIds[x.role]!, description: x.description, emoji: x.emoji }))),
          t,
        );
    }
    if (l.settings) {
      this.db
        .prepare("UPDATE servers SET member_invites = ?, play_together = ?, levels = ? WHERE id = ?")
        .run(l.settings.memberInvites ? 1 : 0, l.settings.playTogether ? 1 : 0, l.settings.levels ? 1 : 0, serverId);
    }
  }

  update(serverId: number, patch: { name?: unknown; description?: unknown; isPublic?: unknown; memberInvites?: unknown; playTogether?: unknown; levels?: unknown }): void {
    if (patch.name !== undefined) {
      this.db.prepare("UPDATE servers SET name = ? WHERE id = ?").run(cleanText(patch.name, LIMITS.serverName, "The server name", false), serverId);
    }
    if (patch.description !== undefined) {
      const d = cleanText(patch.description, LIMITS.serverDescription, "The description", true);
      this.db.prepare("UPDATE servers SET description = ? WHERE id = ?").run(d, serverId);
    }
    if (typeof patch.isPublic === "boolean") this.db.prepare("UPDATE servers SET is_public = ? WHERE id = ?").run(patch.isPublic ? 1 : 0, serverId);
    if (typeof patch.memberInvites === "boolean") {
      this.db.prepare("UPDATE servers SET member_invites = ? WHERE id = ?").run(patch.memberInvites ? 1 : 0, serverId);
    }
    if (typeof patch.playTogether === "boolean") {
      this.db.prepare("UPDATE servers SET play_together = ? WHERE id = ?").run(patch.playTogether ? 1 : 0, serverId);
    }
    if (typeof patch.levels === "boolean") this.db.prepare("UPDATE servers SET levels = ? WHERE id = ?").run(patch.levels ? 1 : 0, serverId);
  }

  /** Whether members earn XP here. */
  levelsOn(serverId: number): boolean {
    return !!this.row(serverId)?.levels;
  }

  /** Sets or clears the icon or banner. Returns the old file, to remove from disk. */
  setImage(serverId: number, kind: ImageKind, file: string | null, type: string | null): string | null {
    const old = this.row(serverId)?.[`${kind}_file`] ?? null;
    this.db.prepare(`UPDATE servers SET ${kind}_file = ?, ${kind}_type = ? WHERE id = ?`).run(file, type, serverId);
    return old;
  }

  /** Deletes a server and all its channels. Returns the files to remove from disk. */
  delete(serverId: number): string[] {
    const r = this.row(serverId);
    if (!r) throw new HttpError(404, "No such server");
    return this.atomic(() => {
      const convs = this.channelRows(serverId).flatMap((c) => [c.conversation_id, ...this.threadConversations(c.id)]);
      const files: string[] = new ExpressionRepo(this.db).files(serverId);
      for (const cid of convs) {
        for (const a of this.db.prepare("SELECT id FROM attachments WHERE conversation_id = ?").all(cid) as { id: string }[]) files.push(a.id);
        this.db.prepare("DELETE FROM conversations WHERE id = ?").run(cid);
      }
      this.db.prepare("DELETE FROM servers WHERE id = ?").run(serverId);
      if (r.icon_file) files.push(r.icon_file);
      if (r.banner_file) files.push(r.banner_file);
      return files;
    });
  }

  // ---- Members -------------------------------------------------------------------

  isBanned(serverId: number, userId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM server_bans WHERE server_id = ? AND user_id = ?").get(serverId, userId);
  }

  /** Adds someone to a server (the caller checks they may join). */
  addMember(serverId: number, userId: number): void {
    if (this.role(serverId, userId)) return;
    if (this.isBanned(serverId, userId)) throw new HttpError(403, "You can't join this server");
    this.checkServerCount(userId);
    this.atomic(() => {
      this.db.prepare("INSERT INTO server_members (server_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)").run(serverId, userId, now());
      this.syncServer(serverId);
    });
  }

  removeMember(serverId: number, userId: number, ban: { by: number } | null = null): void {
    this.atomic(() => {
      this.db.prepare("DELETE FROM server_members WHERE server_id = ? AND user_id = ?").run(serverId, userId);
      this.db
        .prepare("DELETE FROM channel_access WHERE user_id = ? AND channel_id IN (SELECT id FROM server_channels WHERE server_id = ?)")
        .run(userId, serverId);
      // Invites they made stop working when they go.
      this.db.prepare("DELETE FROM server_invites WHERE server_id = ? AND (created_by = ? OR for_user_id = ?)").run(serverId, userId, userId);
      if (ban) this.db.prepare("INSERT OR IGNORE INTO server_bans (server_id, user_id, banned_by, created_at) VALUES (?, ?, ?, ?)").run(serverId, userId, ban.by, now());
      this.syncServer(serverId);
    });
  }

  bans(serverId: number): { user: ReturnType<typeof toPublic>; createdAt: string }[] {
    const rows = this.db.prepare("SELECT user_id, created_at FROM server_bans WHERE server_id = ? ORDER BY created_at").all(serverId) as {
      user_id: number;
      created_at: string;
    }[];
    return rows.flatMap((r) => {
      const u = this.users.byId(r.user_id);
      return u ? [{ user: toPublic(u), createdAt: r.created_at }] : [];
    });
  }

  unban(serverId: number, userId: number): boolean {
    return Number(this.db.prepare("DELETE FROM server_bans WHERE server_id = ? AND user_id = ?").run(serverId, userId).changes) > 0;
  }

  setRole(serverId: number, userId: number, role: unknown): void {
    if (role !== "admin" && role !== "member") throw new HttpError(400, "role is admin or member");
    const current = this.role(serverId, userId);
    if (!current) throw new HttpError(404, "They aren't in this server");
    if (current === "owner") throw new HttpError(400, "Transfer ownership instead");
    if (role === "admin" && this.users.byId(userId)?.isKid) throw new HttpError(400, "Kid accounts can't be admins. Give them a role without moderator permissions instead");
    if (role === "admin" && this.users.byId(userId)?.isBot) throw new HttpError(400, "Bots can't be admins");
    this.atomic(() => {
      this.db.prepare("UPDATE server_members SET role = ? WHERE server_id = ? AND user_id = ?").run(role, serverId, userId);
      this.syncServer(serverId);
    });
  }

  /** Hands the server to another member. The old owner becomes an admin. */
  transfer(serverId: number, from: number, to: number): void {
    if (from === to) return;
    if (!this.role(serverId, to)) throw new HttpError(404, "They aren't in this server");
    if (this.users.byId(to)?.isBot) throw new HttpError(400, "A bot can't own a server");
    this.atomic(() => {
      this.db.prepare("UPDATE server_members SET role = 'admin' WHERE server_id = ? AND user_id = ?").run(serverId, from);
      this.db.prepare("UPDATE server_members SET role = 'owner' WHERE server_id = ? AND user_id = ?").run(serverId, to);
      this.db.prepare("UPDATE servers SET owner_id = ? WHERE id = ?").run(to, serverId);
      this.syncServer(serverId);
    });
  }

  setNickname(serverId: number, userId: number, nickname: unknown): void {
    const nick = nickname === null ? "" : cleanText(nickname, LIMITS.displayNameLength, "The nickname", true);
    this.db.prepare("UPDATE server_members SET nickname = ? WHERE server_id = ? AND user_id = ?").run(nick || null, serverId, userId);
  }

  // ---- Channels ------------------------------------------------------------------

  private cleanAccess(serverId: number, ids: unknown): number[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids)) throw new HttpError(400, "memberIds is a list of user ids");
    const members = new Set(this.memberIds(serverId));
    const out = [...new Set(ids.map(Number))];
    for (const id of out) if (!members.has(id)) throw new HttpError(400, "Only server members can be picked for a channel");
    return out;
  }

  private cleanRoleAccess(serverId: number, ids: unknown): number[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids)) throw new HttpError(400, "roleIds is a list of role ids");
    const roles = new Set(this.roleRows(serverId).map((r) => r.id));
    const out = [...new Set(ids.map(Number))];
    for (const id of out) if (!roles.has(id)) throw new HttpError(400, "Only this server's roles can be picked for a channel");
    return out;
  }

  private setRoleAccess(channelId: number, roleIds: number[]): void {
    this.db.prepare("DELETE FROM channel_role_access WHERE channel_id = ?").run(channelId);
    const add = this.db.prepare("INSERT INTO channel_role_access (channel_id, role_id) VALUES (?, ?)");
    for (const r of roleIds) add.run(channelId, r);
  }

  private insertChannel(
    serverId: number,
    name: string,
    topic: string,
    locked: boolean,
    access: number[],
    kind: ChannelKind = "text",
    roleAccess: number[] = [],
    tags: string[] = [],
  ): number {
    const t = now();
    const conv = this.db.prepare("INSERT INTO conversations (is_group, kind, name, created_at) VALUES (1, 'channel', ?, ?)").run(name, t);
    const pos = this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM server_channels WHERE server_id = ?").get(serverId) as { p: number };
    const res = this.db
      .prepare("INSERT INTO server_channels (server_id, conversation_id, kind, name, topic, position, locked, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(serverId, Number(conv.lastInsertRowid), kind, name, topic, pos.p, locked ? 1 : 0, JSON.stringify(tags), t);
    const id = Number(res.lastInsertRowid);
    const add = this.db.prepare("INSERT INTO channel_access (channel_id, user_id) VALUES (?, ?)");
    for (const u of access) add.run(id, u);
    this.setRoleAccess(id, roleAccess);
    this.syncChannel(id);
    return id;
  }

  createChannel(
    serverId: number,
    input: { name?: unknown; topic?: unknown; locked?: unknown; memberIds?: unknown; roleIds?: unknown; kind?: unknown; tags?: unknown; categoryId?: unknown; slowmode?: unknown; readOnly?: unknown; postRoleIds?: unknown },
  ): Channel {
    if (this.channelRows(serverId).length >= LIMITS.channelsPerServer) {
      throw new HttpError(400, `A server can have up to ${LIMITS.channelsPerServer} channels`);
    }
    const name = cleanChannelName(input.name);
    const topic = input.topic === undefined ? "" : cleanText(input.topic, LIMITS.channelTopic, "The topic", true);
    if (input.kind !== undefined && !CHANNEL_KINDS.includes(input.kind as ChannelRow["kind"])) throw new HttpError(400, "A channel is text, voice, stage or forum");
    const kind = (input.kind ?? "text") as ChannelRow["kind"];
    const tags = kind === "forum" && input.tags !== undefined ? cleanTags(input.tags) : [];
    const access = this.cleanAccess(serverId, input.memberIds);
    const roleAccess = this.cleanRoleAccess(serverId, input.roleIds);
    const extras = this.cleanChannelExtras(serverId, input);
    const id = this.atomic(() => {
      const cid = this.insertChannel(serverId, name, topic, input.locked === true, access, kind, roleAccess, tags);
      this.applyChannelExtras(cid, extras);
      return cid;
    });
    return this.toChannel(this.channelRow(id)!, true);
  }

  /** A channel of this server, or a 404. */
  channel(serverId: number, channelId: number): ChannelRow {
    const c = this.channelRow(channelId);
    if (!c || c.server_id !== serverId) throw new HttpError(404, "No such channel");
    return c;
  }

  updateChannel(
    serverId: number,
    channelId: number,
    patch: { name?: unknown; topic?: unknown; locked?: unknown; memberIds?: unknown; roleIds?: unknown; tags?: unknown; categoryId?: unknown; slowmode?: unknown; readOnly?: unknown; postRoleIds?: unknown },
  ): void {
    const c = this.channel(serverId, channelId);
    const extras = this.cleanChannelExtras(serverId, patch);
    const name = patch.name === undefined ? c.name : cleanChannelName(patch.name);
    const topic = patch.topic === undefined ? c.topic : cleanText(patch.topic, LIMITS.channelTopic, "The topic", true);
    const locked = typeof patch.locked === "boolean" ? patch.locked : !!c.locked;
    const access = patch.memberIds === undefined ? undefined : this.cleanAccess(serverId, patch.memberIds);
    const roleAccess = patch.roleIds === undefined ? undefined : this.cleanRoleAccess(serverId, patch.roleIds);
    if (patch.tags !== undefined && c.kind !== "forum") throw new HttpError(400, "Only forum channels have tags");
    const tags = patch.tags === undefined ? c.tags : JSON.stringify(cleanTags(patch.tags));
    this.atomic(() => {
      this.db.prepare("UPDATE server_channels SET name = ?, topic = ?, locked = ?, tags = ? WHERE id = ?").run(name, topic, locked ? 1 : 0, tags, channelId);
      this.db.prepare("UPDATE conversations SET name = ? WHERE id = ?").run(name, c.conversation_id);
      if (access) {
        this.db.prepare("DELETE FROM channel_access WHERE channel_id = ?").run(channelId);
        const add = this.db.prepare("INSERT INTO channel_access (channel_id, user_id) VALUES (?, ?)");
        for (const u of access) add.run(channelId, u);
      }
      if (roleAccess) this.setRoleAccess(channelId, roleAccess);
      this.applyChannelExtras(channelId, extras);
      this.syncChannel(channelId);
    });
  }

  /** Category, slowmode and who can post, from a create or update; undefined fields stay as they are. */
  private cleanChannelExtras(
    serverId: number,
    input: { categoryId?: unknown; slowmode?: unknown; readOnly?: unknown; postRoleIds?: unknown },
  ): { categoryId?: number | null; slowmode?: number; readOnly?: boolean; postRoleIds?: number[] } {
    const out: { categoryId?: number | null; slowmode?: number; readOnly?: boolean; postRoleIds?: number[] } = {};
    if (input.categoryId !== undefined) {
      if (input.categoryId === null) out.categoryId = null;
      else {
        const cat = Number(input.categoryId);
        if (!this.db.prepare("SELECT 1 FROM server_categories WHERE id = ? AND server_id = ?").get(cat, serverId)) throw new HttpError(400, "No such category");
        out.categoryId = cat;
      }
    }
    if (input.slowmode !== undefined) {
      const n = Number(input.slowmode);
      if (!Number.isInteger(n) || n < 0 || n > MAX_SLOWMODE) throw new HttpError(400, `Slowmode is 0 to ${MAX_SLOWMODE} seconds`);
      out.slowmode = n;
    }
    if (input.readOnly !== undefined) {
      if (typeof input.readOnly !== "boolean") throw new HttpError(400, "readOnly is true or false");
      out.readOnly = input.readOnly;
    }
    if (input.postRoleIds !== undefined) out.postRoleIds = this.cleanRoleAccess(serverId, input.postRoleIds);
    return out;
  }

  private applyChannelExtras(channelId: number, x: { categoryId?: number | null; slowmode?: number; readOnly?: boolean; postRoleIds?: number[] }): void {
    if (x.categoryId !== undefined) this.db.prepare("UPDATE server_channels SET category_id = ? WHERE id = ?").run(x.categoryId, channelId);
    if (x.slowmode !== undefined) this.db.prepare("UPDATE server_channels SET slowmode = ? WHERE id = ?").run(x.slowmode, channelId);
    if (x.readOnly !== undefined) this.db.prepare("UPDATE server_channels SET read_only = ? WHERE id = ?").run(x.readOnly ? 1 : 0, channelId);
    if (x.postRoleIds !== undefined) {
      this.db.prepare("DELETE FROM channel_post_roles WHERE channel_id = ?").run(channelId);
      const add = this.db.prepare("INSERT INTO channel_post_roles (channel_id, role_id) VALUES (?, ?)");
      for (const r of x.postRoleIds) add.run(channelId, r);
    }
  }

  // ---- Categories ------------------------------------------------------------------

  categories(serverId: number): ChannelCategory[] {
    return (this.db.prepare("SELECT id, name, position FROM server_categories WHERE server_id = ? ORDER BY position, id").all(serverId) as unknown as ChannelCategory[]).map((r) => ({
      id: r.id,
      name: r.name,
      position: r.position,
    }));
  }

  private cleanCategoryName(v: unknown): string {
    const name = cleanText(v, LIMITS.categoryName, "The category name", false);
    if (findBlockedWords(name, [], { builtin: true }).length) throw new HttpError(400, "Pick a category name without rude words");
    return name;
  }

  createCategory(serverId: number, name: unknown): ChannelCategory {
    const n = this.cleanCategoryName(name);
    if (this.categories(serverId).length >= LIMITS.categoriesPerServer) throw new HttpError(400, `A server can have up to ${LIMITS.categoriesPerServer} categories`);
    const pos = this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM server_categories WHERE server_id = ?").get(serverId) as { p: number };
    const res = this.db.prepare("INSERT INTO server_categories (server_id, name, position, created_at) VALUES (?, ?, ?, ?)").run(serverId, n, pos.p, now());
    return { id: Number(res.lastInsertRowid), name: n, position: pos.p };
  }

  private category(serverId: number, categoryId: number): void {
    if (!this.db.prepare("SELECT 1 FROM server_categories WHERE id = ? AND server_id = ?").get(categoryId, serverId)) throw new HttpError(404, "No such category");
  }

  renameCategory(serverId: number, categoryId: number, name: unknown): void {
    this.category(serverId, categoryId);
    this.db.prepare("UPDATE server_categories SET name = ? WHERE id = ?").run(this.cleanCategoryName(name), categoryId);
  }

  /** Deletes a category. Its channels stay, without a category. */
  deleteCategory(serverId: number, categoryId: number): void {
    this.category(serverId, categoryId);
    this.db.prepare("DELETE FROM server_categories WHERE id = ?").run(categoryId);
  }

  reorderCategories(serverId: number, ids: unknown): void {
    const current = this.categories(serverId).map((c) => c.id);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids.map(Number)).size !== current.length || !ids.every((i) => current.includes(Number(i)))) {
      throw new HttpError(400, "List every category once, in the new order");
    }
    this.atomic(() => {
      const set = this.db.prepare("UPDATE server_categories SET position = ? WHERE id = ?");
      ids.forEach((id, i) => set.run(i, Number(id)));
    });
  }

  /** Puts the channels in this order. Every channel has to be listed once. */
  reorderChannels(serverId: number, ids: unknown): void {
    const current = this.channelRows(serverId).map((c) => c.id);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids.map(Number)).size !== current.length || !ids.every((i) => current.includes(Number(i)))) {
      throw new HttpError(400, "List every channel once, in the new order");
    }
    this.atomic(() => {
      const set = this.db.prepare("UPDATE server_channels SET position = ? WHERE id = ?");
      ids.forEach((id, i) => set.run(i, Number(id)));
    });
  }

  /** The conversations of a channel's threads. */
  threadConversations(channelId: number): number[] {
    return (this.db.prepare("SELECT conversation_id FROM channel_threads WHERE channel_id = ?").all(channelId) as { conversation_id: number }[]).map(
      (r) => r.conversation_id,
    );
  }

  /** Deletes a channel, its threads and their messages. Returns the files to remove from disk. */
  deleteChannel(serverId: number, channelId: number): string[] {
    const c = this.channel(serverId, channelId);
    return this.atomic(() => {
      const files: string[] = [];
      for (const cid of [...this.threadConversations(c.id), c.conversation_id]) {
        for (const a of this.db.prepare("SELECT id FROM attachments WHERE conversation_id = ?").all(cid) as { id: string }[]) files.push(a.id);
        this.db.prepare("DELETE FROM conversations WHERE id = ?").run(cid);
      }
      return files;
    });
  }

  /** The server a channel or thread message belongs to, for moderation. */
  serverOfMessage(messageId: number): number | undefined {
    const r = this.db
      .prepare("SELECT c.server_id FROM messages m JOIN channel_conversations c ON c.conversation_id = m.conversation_id WHERE m.id = ?")
      .get(messageId) as { server_id: number } | undefined;
    return r?.server_id;
  }

  /**
   * Makes a channel's conversation members, and its threads', match who can see it. Keeps read
   * markers of those who stay.
   */
  private syncChannel(channelId: number): void {
    const c = this.channelRow(channelId)!;
    const want = new Set(this.memberIds(c.server_id).filter((u) => this.canSee(c, u)));
    for (const cid of [c.conversation_id, ...this.threadConversations(c.id)]) this.syncMembers(cid, want);
  }

  /** Sets a conversation's members to exactly `want`. */
  syncMembers(conversationId: number, want: Set<number>): void {
    const have = new Set(
      (this.db.prepare("SELECT user_id FROM conversation_members WHERE conversation_id = ?").all(conversationId) as { user_id: number }[]).map((r) => r.user_id),
    );
    const del = this.db.prepare("DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?");
    for (const u of have) if (!want.has(u)) del.run(conversationId, u);
    const add = this.db.prepare("INSERT INTO conversation_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)");
    const t = now();
    for (const u of want) if (!have.has(u)) add.run(conversationId, u, t);
  }

  private syncServer(serverId: number): void {
    for (const c of this.channelRows(serverId)) this.syncChannel(c.id);
  }

  // ---- Invites -------------------------------------------------------------------

  private toInvite(r: InviteRow): ServerInvite {
    return {
      code: r.code,
      serverId: r.server_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      maxUses: r.max_uses,
      uses: r.uses,
      forUserId: r.for_user_id,
    };
  }

  private inviteRow(code: string): InviteRow | undefined {
    if (!/^[A-Za-z0-9_-]{8,32}$/.test(code)) return undefined;
    return this.db.prepare("SELECT * FROM server_invites WHERE code = ?").get(code) as InviteRow | undefined;
  }

  /** Whether someone may make invites to this server. */
  canInvite(serverId: number, userId: number): boolean {
    const role = this.role(serverId, userId);
    return this.can(serverId, userId, "createInvites", role) || (!!role && !!this.row(serverId)?.member_invites);
  }

  createInvite(serverId: number, by: number, input: { maxUses?: unknown; expiresInHours?: unknown }, forUserId: number | null = null): ServerInvite {
    const maxUses = input.maxUses === undefined || input.maxUses === null ? null : Number(input.maxUses);
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000)) throw new HttpError(400, "maxUses is 1 to 1000, or null");
    const hours = input.expiresInHours === undefined ? 24 * 7 : input.expiresInHours === null ? null : Number(input.expiresInHours);
    if (hours !== null && (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365)) throw new HttpError(400, "expiresInHours is up to a year, or null");
    const code = randomBytes(9).toString("base64url");
    const expires = hours === null ? null : new Date(Date.now() + hours * 3_600_000).toISOString();
    this.db
      .prepare("INSERT INTO server_invites (code, server_id, created_by, for_user_id, max_uses, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(code, serverId, by, forUserId, maxUses, expires, now());
    return this.toInvite(this.inviteRow(code)!);
  }

  /** An invite for one friend. Reuses one that's still waiting. */
  inviteFriend(serverId: number, by: number, userId: number): { invite: ServerInvite; isNew: boolean } {
    if (this.role(serverId, userId)) throw new HttpError(409, "They're already in this server");
    if (this.isBanned(serverId, userId)) throw new HttpError(403, "They're banned from this server");
    const existing = this.db
      .prepare("SELECT * FROM server_invites WHERE server_id = ? AND for_user_id = ? AND (expires_at IS NULL OR expires_at > ?)")
      .get(serverId, userId, now()) as InviteRow | undefined;
    if (existing) return { invite: this.toInvite(existing), isNew: false };
    return { invite: this.createInvite(serverId, by, { maxUses: 1, expiresInHours: 24 * 30 }, userId), isNew: true };
  }

  /** A server's invites: all of them for moderators, your own for everyone else. Friend invites aren't links, so they're left out. */
  invites(serverId: number, viewerId: number): ServerInvite[] {
    this.pruneInvites();
    const mod = this.can(serverId, viewerId, "manageServer");
    const rows = (
      mod
        ? this.db.prepare("SELECT * FROM server_invites WHERE server_id = ? AND for_user_id IS NULL ORDER BY created_at").all(serverId)
        : this.db.prepare("SELECT * FROM server_invites WHERE server_id = ? AND for_user_id IS NULL AND created_by = ? ORDER BY created_at").all(serverId, viewerId)
    ) as unknown as InviteRow[];
    return rows.map((r) => this.toInvite(r));
  }

  private pruneInvites(): void {
    this.db.prepare("DELETE FROM server_invites WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now());
  }

  /** The invite if it can still be used by this person, else undefined (a friend invite is private to its friend). */
  private usable(code: string, userId: number): InviteRow | undefined {
    const r = this.inviteRow(code);
    if (!r) return undefined;
    if (r.expires_at && r.expires_at <= now()) return undefined;
    if (r.max_uses !== null && r.uses >= r.max_uses) return undefined;
    if (r.for_user_id !== null && r.for_user_id !== userId) return undefined;
    return r;
  }

  preview(code: string, viewerId: number): InvitePreview | undefined {
    const r = this.usable(code, viewerId);
    const server = r && this.summary(r.server_id);
    if (!r || !server) return undefined;
    const by = this.users.byId(r.created_by);
    return { code: r.code, server, invitedBy: by ? toPublic(by) : null, expiresAt: r.expires_at, joined: !!this.role(r.server_id, viewerId) };
  }

  /** Joins through an invite. Returns the server id. */
  accept(code: string, userId: number): number {
    return this.atomic(() => {
      const r = this.usable(code, userId);
      if (!r) throw new HttpError(404, "That invite has expired or doesn't exist");
      if (this.role(r.server_id, userId)) return r.server_id;
      this.addMember(r.server_id, userId);
      if (r.for_user_id !== null) this.db.prepare("DELETE FROM server_invites WHERE code = ?").run(code);
      else this.db.prepare("UPDATE server_invites SET uses = uses + 1 WHERE code = ?").run(code);
      return r.server_id;
    });
  }

  /** Friend invites waiting for someone. */
  pendingFor(userId: number): InvitePreview[] {
    this.pruneInvites();
    const codes = this.db.prepare("SELECT code FROM server_invites WHERE for_user_id = ? ORDER BY created_at DESC").all(userId) as { code: string }[];
    return codes.flatMap((c) => this.preview(c.code, userId) ?? []);
  }

  /** Revokes a link (its maker or a moderator), or declines a friend invite (its friend). */
  deleteInvite(code: string, userId: number): number {
    const r = this.inviteRow(code);
    if (!r) throw new HttpError(404, "No such invite");
    const allowed = r.created_by === userId || r.for_user_id === userId || this.can(r.server_id, userId, "manageServer");
    if (!allowed) throw new HttpError(404, "No such invite");
    this.db.prepare("DELETE FROM server_invites WHERE code = ?").run(code);
    return r.server_id;
  }

  // ---- Custom roles and permissions --------------------------------------------------

  private roleRows(serverId: number): RoleRow[] {
    return this.db.prepare("SELECT * FROM server_roles WHERE server_id = ? ORDER BY position, id").all(serverId) as unknown as RoleRow[];
  }

  /** A role of this server, or a 404. */
  private roleOf(serverId: number, roleId: number): RoleRow {
    const r = this.db.prepare("SELECT * FROM server_roles WHERE id = ?").get(roleId) as RoleRow | undefined;
    if (!r || r.server_id !== serverId) throw new HttpError(404, "No such role");
    return r;
  }

  private permsOf(r: RoleRow): ServerPermission[] {
    const saved = JSON.parse(r.permissions) as unknown[];
    return SERVER_PERMISSIONS.filter((p) => saved.includes(p));
  }

  /** Who holds which roles here, by user id. */
  private heldRoles(serverId: number): Map<number, Set<number>> {
    const out = new Map<number, Set<number>>();
    for (const r of this.db.prepare("SELECT user_id, role_id FROM server_member_roles WHERE server_id = ?").all(serverId) as { user_id: number; role_id: number }[]) {
      if (!out.has(r.user_id)) out.set(r.user_id, new Set());
      out.get(r.user_id)!.add(r.role_id);
    }
    return out;
  }

  /** Someone's custom roles here, highest first. */
  private rolesOfMember(serverId: number, userId: number): RoleRow[] {
    return this.db
      .prepare("SELECT r.* FROM server_roles r JOIN server_member_roles m ON m.role_id = r.id WHERE m.server_id = ? AND m.user_id = ? ORDER BY r.position, r.id")
      .all(serverId, userId) as unknown as RoleRow[];
  }

  /** A server's custom roles, highest first. */
  roles(serverId: number): CustomRole[] {
    const counts = new Map(
      (this.db.prepare("SELECT role_id, COUNT(*) AS n FROM server_member_roles WHERE server_id = ? GROUP BY role_id").all(serverId) as { role_id: number; n: number }[]).map(
        (r) => [r.role_id, Number(r.n)],
      ),
    );
    return this.roleRows(serverId).map((r) => ({
      id: r.id,
      serverId: r.server_id,
      name: r.name,
      color: r.color,
      position: r.position,
      permissions: this.permsOf(r),
      memberCount: counts.get(r.id) ?? 0,
    }));
  }

  /**
   * What someone can do here: everything for the owner and admins, otherwise what their custom
   * roles allow together. A kid account never gets moderator permissions, even from a role it
   * held before it was linked to a parent.
   */
  permissions(serverId: number, userId: number, role = this.role(serverId, userId)): ServerPermission[] {
    if (!role) return [];
    if (isModerator(role)) return [...SERVER_PERMISSIONS];
    // Bots can hold roles (for locked channels and a color) but never moderate.
    if (this.users.byId(userId)?.isBot) return [];
    const have = new Set(this.rolesOfMember(serverId, userId).flatMap((r) => this.permsOf(r)));
    const kid = !!this.users.byId(userId)?.isKid;
    return SERVER_PERMISSIONS.filter((p) => have.has(p) && !(kid && MODERATION_PERMISSIONS.includes(p)));
  }

  can(serverId: number, userId: number, perm: ServerPermission, role = this.role(serverId, userId)): boolean {
    if (!role) return false;
    if (isModerator(role)) return true;
    return this.permissions(serverId, userId, role).includes(perm);
  }

  /** How high someone ranks: the owner, then admins, then by their highest custom role. Smaller is higher. */
  rank(serverId: number, userId: number): number {
    const role = this.role(serverId, userId);
    if (role === "owner") return -2;
    if (role === "admin") return -1;
    return this.rolesOfMember(serverId, userId)[0]?.position ?? Infinity;
  }

  /**
   * Whether `actor` may act on `target` (remove, ban, time out, change roles): the owner over
   * everyone, admins over everyone but the owner and other admins, and everyone else only over
   * people whose highest role ranks below theirs.
   */
  outranks(serverId: number, actor: number, target: number): boolean {
    if (actor === target) return false;
    const a = this.role(serverId, actor);
    const t = this.role(serverId, target);
    if (!a || !t || t === "owner") return false;
    if (a === "owner") return true;
    if (t === "admin") return false;
    if (a === "admin") return true;
    return this.rank(serverId, actor) < this.rank(serverId, target);
  }

  /** Whether someone may change a role: owners and admins any, others only roles below their highest. */
  private canManageRole(serverId: number, actor: number, r: RoleRow): boolean {
    if (!this.can(serverId, actor, "manageRoles")) return false;
    return this.rank(serverId, actor) < r.position;
  }

  private cleanRoleName(v: unknown): string {
    const name = cleanText(v, LIMITS.roleName, "The role name", false);
    // Role names show to everyone in the server, kids included.
    if (findBlockedWords(name, [], { builtin: true }).length) throw new HttpError(400, "Pick a role name without rude words");
    return name;
  }

  private cleanRoleColor(v: unknown): string | null {
    if (v === null || v === "") return null;
    if (!isHexColor(v)) throw new HttpError(400, "A role color is #rrggbb, or null for none");
    return v.toLowerCase();
  }

  private cleanPermissions(v: unknown): ServerPermission[] {
    if (!Array.isArray(v)) throw new HttpError(400, "permissions is a list");
    for (const p of v) if (!SERVER_PERMISSIONS.includes(p as ServerPermission)) throw new HttpError(400, `There's no permission called ${String(p)}`);
    return SERVER_PERMISSIONS.filter((p) => v.includes(p));
  }

  /** Stops a role gaining moderator permissions while a kid holds it, or a kid getting such a role. */
  private checkKids(serverId: number, roleName: string, perms: ServerPermission[], userIds: number[]): void {
    if (!perms.some((p) => MODERATION_PERMISSIONS.includes(p))) return;
    const kid = userIds.map((id) => this.users.byId(id)).find((u) => u?.isKid);
    if (kid) throw new HttpError(400, `${kid.displayName} has a kid account, so they can't have "${roleName}": it lets people moderate. Kids can hold roles that only have colors or invites`);
  }

  private holders(roleId: number): number[] {
    return (this.db.prepare("SELECT user_id FROM server_member_roles WHERE role_id = ?").all(roleId) as { user_id: number }[]).map((r) => r.user_id);
  }

  /** Makes a role, ranked lowest. You can only give it permissions you have. */
  createRole(serverId: number, actor: number, input: { name?: unknown; color?: unknown; permissions?: unknown }): CustomRole {
    if (!this.can(serverId, actor, "manageRoles")) throw new HttpError(403, "You need Manage roles to do that");
    if (this.roleRows(serverId).length >= LIMITS.rolesPerServer) throw new HttpError(400, `A server can have up to ${LIMITS.rolesPerServer} roles`);
    const name = this.cleanRoleName(input.name);
    const color = input.color === undefined ? null : this.cleanRoleColor(input.color);
    const perms = input.permissions === undefined ? [] : this.cleanPermissions(input.permissions);
    const mine = this.permissions(serverId, actor);
    const extra = perms.filter((p) => !mine.includes(p));
    if (extra.length) throw new HttpError(403, "You can only give a role permissions you have yourself");
    const id = this.atomic(() => {
      const pos = this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM server_roles WHERE server_id = ?").get(serverId) as { p: number };
      const res = this.db
        .prepare("INSERT INTO server_roles (server_id, name, color, position, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(serverId, name, color, pos.p, JSON.stringify(perms), now());
      return Number(res.lastInsertRowid);
    });
    return this.roles(serverId).find((r) => r.id === id)!;
  }

  /** Renames, recolors, or changes a role's permissions: { name?, color?, permissions? }. */
  updateRole(serverId: number, actor: number, roleId: number, patch: { name?: unknown; color?: unknown; permissions?: unknown }): void {
    const r = this.roleOf(serverId, roleId);
    if (!this.canManageRole(serverId, actor, r)) throw new HttpError(403, "You can only change roles ranked below your own");
    const name = patch.name === undefined ? r.name : this.cleanRoleName(patch.name);
    const color = patch.color === undefined ? r.color : this.cleanRoleColor(patch.color);
    const old = this.permsOf(r);
    const perms = patch.permissions === undefined ? old : this.cleanPermissions(patch.permissions);
    const mine = this.permissions(serverId, actor);
    const changed = SERVER_PERMISSIONS.filter((p) => old.includes(p) !== perms.includes(p));
    if (changed.some((p) => !mine.includes(p))) throw new HttpError(403, "You can only turn on or off permissions you have yourself");
    this.checkKids(serverId, name, perms, this.holders(roleId));
    if (perms.some((p) => MODERATION_PERMISSIONS.includes(p)) && this.welcome(serverId).roles.some((w) => w.roleId === roleId)) {
      throw new HttpError(400, `Members can pick "${name}" for themselves on the welcome screen, so it can't moderate. Take it off the welcome screen first`);
    }
    this.atomic(() => {
      this.db.prepare("UPDATE server_roles SET name = ?, color = ?, permissions = ? WHERE id = ?").run(name, color, JSON.stringify(perms), roleId);
      if (changed.length) this.syncServer(serverId);
    });
  }

  deleteRole(serverId: number, actor: number, roleId: number): void {
    const r = this.roleOf(serverId, roleId);
    if (!this.canManageRole(serverId, actor, r)) throw new HttpError(403, "You can only delete roles ranked below your own");
    this.atomic(() => {
      this.db.prepare("DELETE FROM server_roles WHERE id = ?").run(roleId);
      this.renumberRoles(serverId, this.roleRows(serverId).map((x) => x.id));
      this.syncServer(serverId);
    });
  }

  private renumberRoles(serverId: number, ids: number[]): void {
    const set = this.db.prepare("UPDATE server_roles SET position = ? WHERE id = ? AND server_id = ?");
    ids.forEach((id, i) => set.run(i, id, serverId));
  }

  /** Puts the roles in this order, highest first. Roles at or above your own highest role have to stay where they are. */
  reorderRoles(serverId: number, actor: number, ids: unknown): void {
    if (!this.can(serverId, actor, "manageRoles")) throw new HttpError(403, "You need Manage roles to do that");
    const current = this.roleRows(serverId).map((r) => r.id);
    if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids.map(Number)).size !== current.length || !ids.every((i) => current.includes(Number(i)))) {
      throw new HttpError(400, "List every role once, in the new order");
    }
    const order = ids.map(Number);
    const myRank = this.rank(serverId, actor);
    for (let i = 0; i < current.length && i <= myRank; i++) {
      if (order[i] !== current[i]) throw new HttpError(403, "You can only move roles ranked below your own");
    }
    this.atomic(() => this.renumberRoles(serverId, order));
  }

  /**
   * Sets someone's custom roles. Each role added or taken away has to rank below your own (the
   * owner and admins can hand out any), and the person has to rank below you unless it's you.
   */
  setMemberRoles(serverId: number, actor: number, userId: number, roleIds: unknown): void {
    if (!this.can(serverId, actor, "manageRoles")) throw new HttpError(403, "You need Manage roles to do that");
    if (!this.role(serverId, userId)) throw new HttpError(404, "They aren't in this server");
    if (!Array.isArray(roleIds)) throw new HttpError(400, "roleIds is a list of role ids");
    const want = [...new Set(roleIds.map(Number))];
    const all = new Map(this.roleRows(serverId).map((r) => [r.id, r]));
    for (const id of want) if (!all.has(id)) throw new HttpError(400, "Only this server's roles can be given");
    const have = new Set(this.rolesOfMember(serverId, userId).map((r) => r.id));
    const added = want.filter((id) => !have.has(id));
    const removed = [...have].filter((id) => !want.includes(id));
    if (!added.length && !removed.length) return;
    if (!isModerator(this.role(serverId, actor)) && actor !== userId && !this.outranks(serverId, actor, userId)) {
      throw new HttpError(403, "You can only change roles for people ranked below you");
    }
    for (const id of [...added, ...removed]) {
      if (!this.canManageRole(serverId, actor, all.get(id)!)) throw new HttpError(403, `You can only give or take away roles ranked below your own ("${all.get(id)!.name}" isn't)`);
    }
    for (const id of added) this.checkKids(serverId, all.get(id)!.name, this.permsOf(all.get(id)!), [userId]);
    this.atomic(() => {
      const del = this.db.prepare("DELETE FROM server_member_roles WHERE server_id = ? AND user_id = ? AND role_id = ?");
      const add = this.db.prepare("INSERT INTO server_member_roles (server_id, user_id, role_id) VALUES (?, ?, ?)");
      for (const id of removed) del.run(serverId, userId, id);
      for (const id of added) add.run(serverId, userId, id);
      this.syncServer(serverId);
    });
  }

  // ---- Welcome screen -----------------------------------------------------------------

  /** The welcome screen. Roles that were deleted since are left out. */
  welcome(serverId: number): ServerWelcome {
    const r = this.db.prepare("SELECT * FROM server_welcome WHERE server_id = ?").get(serverId) as
      | { enabled: number; message: string; rules: string; require_agree: number; roles: string }
      | undefined;
    if (!r) return { enabled: false, message: "", rules: [], requireAgree: false, roles: [] };
    const exists = new Set(this.roleRows(serverId).map((x) => x.id));
    return {
      enabled: !!r.enabled,
      message: r.message,
      rules: JSON.parse(r.rules) as string[],
      requireAgree: !!r.require_agree,
      roles: (JSON.parse(r.roles) as WelcomeRole[]).filter((w) => exists.has(w.roleId)),
    };
  }

  /** Welcome text shows to everyone who joins, kids included. */
  private cleanWelcomeText(v: unknown, max: number, what: string): string {
    const s = typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() : v;
    if (typeof s !== "string") throw new HttpError(400, `${what} needs to be text`);
    if (s.length > max) throw new HttpError(400, `${what} can be up to ${max} characters`);
    if (s && findBlockedWords(s, [], { builtin: true }).length) throw new HttpError(400, `Write ${what.toLowerCase()} without rude words`);
    return s;
  }

  /**
   * Changes the welcome screen: { enabled?, message?, rules?, requireAgree?, roles? }. Needs Manage
   * server. Changing which roles members can pick also needs Manage roles, and only for roles
   * ranked below your own. Roles that can moderate can never be picked.
   */
  setWelcome(serverId: number, actor: number, patch: { enabled?: unknown; message?: unknown; rules?: unknown; requireAgree?: unknown; roles?: unknown }): ServerWelcome {
    if (!this.can(serverId, actor, "manageServer")) throw new HttpError(403, "You need Manage server to do that");
    const cur = this.welcome(serverId);
    const bool = (v: unknown, was: boolean, what: string) => {
      if (v === undefined) return was;
      if (typeof v !== "boolean") throw new HttpError(400, `${what} is true or false`);
      return v;
    };
    const enabled = bool(patch.enabled, cur.enabled, "enabled");
    const requireAgree = bool(patch.requireAgree, cur.requireAgree, "requireAgree");
    const message = patch.message === undefined ? cur.message : this.cleanWelcomeText(patch.message, WELCOME_LIMITS.message, "The welcome message");
    let rules = cur.rules;
    if (patch.rules !== undefined) {
      if (!Array.isArray(patch.rules)) throw new HttpError(400, "rules is a list");
      rules = patch.rules.map((x) => this.cleanWelcomeText(x, WELCOME_LIMITS.ruleLength, "A rule")).filter(Boolean);
      if (rules.length > WELCOME_LIMITS.rules) throw new HttpError(400, `Up to ${WELCOME_LIMITS.rules} rules`);
    }
    let roles = cur.roles;
    if (patch.roles !== undefined) {
      if (!Array.isArray(patch.roles)) throw new HttpError(400, "roles is a list of { roleId, description?, emoji? }");
      if (patch.roles.length > WELCOME_LIMITS.roles) throw new HttpError(400, `Up to ${WELCOME_LIMITS.roles} roles`);
      const all = new Map(this.roleRows(serverId).map((r) => [r.id, r]));
      const seen = new Set<number>();
      roles = patch.roles.map((x: unknown) => {
        const o = (x ?? {}) as { roleId?: unknown; description?: unknown; emoji?: unknown };
        const r = all.get(Number(o.roleId));
        if (!r) throw new HttpError(400, "Only this server's roles can be on the welcome screen");
        if (seen.has(r.id)) throw new HttpError(400, `"${r.name}" is listed twice`);
        seen.add(r.id);
        if (this.permsOf(r).some((p) => MODERATION_PERMISSIONS.includes(p))) {
          throw new HttpError(400, `"${r.name}" lets people moderate, so members can't pick it for themselves`);
        }
        const emoji = o.emoji === undefined ? "" : this.cleanWelcomeText(o.emoji, WELCOME_LIMITS.emoji, "The emoji");
        const description = o.description === undefined ? "" : this.cleanWelcomeText(o.description, WELCOME_LIMITS.roleDescription, "The role description");
        return { roleId: r.id, description, emoji };
      });
      const before = new Set(cur.roles.map((w) => w.roleId));
      const changed = [...roles.filter((w) => !before.has(w.roleId)).map((w) => w.roleId), ...cur.roles.filter((w) => !seen.has(w.roleId)).map((w) => w.roleId)];
      for (const id of changed) {
        if (!this.canManageRole(serverId, actor, all.get(id)!)) {
          throw new HttpError(403, `You can only put roles ranked below your own on the welcome screen ("${all.get(id)!.name}" isn't)`);
        }
      }
    }
    this.db
      .prepare(
        `INSERT INTO server_welcome (server_id, enabled, message, rules, require_agree, roles, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(server_id) DO UPDATE SET enabled = excluded.enabled, message = excluded.message, rules = excluded.rules,
           require_agree = excluded.require_agree, roles = excluded.roles, updated_at = excluded.updated_at`,
      )
      .run(serverId, enabled ? 1 : 0, message, JSON.stringify(rules), requireAgree ? 1 : 0, JSON.stringify(roles), now());
    return this.welcome(serverId);
  }

  /** Marks the welcome screen done for someone, which is also agreeing to the rules. */
  finishWelcome(serverId: number, userId: number): void {
    this.db.prepare("UPDATE server_members SET welcomed_at = ? WHERE server_id = ? AND user_id = ? AND welcomed_at IS NULL").run(now(), serverId, userId);
  }

  /** Whether someone still has to agree to the rules before posting or talking here. */
  mustAgree(serverId: number, userId: number): boolean {
    const m = this.db.prepare("SELECT role, welcomed_at FROM server_members WHERE server_id = ? AND user_id = ?").get(serverId, userId) as
      | { role: ServerRole; welcomed_at: string | null }
      | undefined;
    if (!m || m.welcomed_at || isModerator(m.role) || this.users.byId(userId)?.isBot) return false;
    const w = this.welcome(serverId);
    return w.enabled && w.requireAgree && w.rules.length > 0;
  }

  assertAgreed(serverId: number, userId: number): void {
    if (this.mustAgree(serverId, userId)) throw new HttpError(403, "Read and agree to the server rules first");
  }

  /**
   * Sets which welcome-screen roles you hold. Roles that aren't on the welcome screen are left
   * as they are. The welcome screen never lists roles that moderate, so kids can pick any of them.
   */
  pickRoles(serverId: number, userId: number, roleIds: unknown): void {
    if (!this.role(serverId, userId)) throw new HttpError(404, "No such server");
    if (!Array.isArray(roleIds)) throw new HttpError(400, "roleIds is a list of role ids");
    const w = this.welcome(serverId);
    if (!w.enabled) throw new HttpError(400, "This server has no welcome screen");
    const pickable = new Set(w.roles.map((x) => x.roleId));
    const want = new Set(roleIds.map(Number));
    for (const id of want) if (!pickable.has(id)) throw new HttpError(403, "You can only pick roles from the welcome screen");
    const all = new Map(this.roleRows(serverId).map((r) => [r.id, r]));
    for (const id of want) this.checkKids(serverId, all.get(id)!.name, this.permsOf(all.get(id)!), [userId]);
    this.atomic(() => {
      const del = this.db.prepare("DELETE FROM server_member_roles WHERE server_id = ? AND user_id = ? AND role_id = ?");
      const add = this.db.prepare("INSERT OR IGNORE INTO server_member_roles (server_id, user_id, role_id) VALUES (?, ?, ?)");
      for (const id of pickable) {
        if (want.has(id)) add.run(serverId, userId, id);
        else del.run(serverId, userId, id);
      }
      this.syncServer(serverId);
    });
  }

  // ---- Permission to make servers ---------------------------------------------------

  private toRequest(r: RequestRow): ServerCreatorRequest | undefined {
    const u = this.users.byId(r.user_id);
    return u && { user: toPublic(u), reason: r.reason, status: r.status, createdAt: r.created_at, decidedAt: r.decided_at };
  }

  creatorRequest(userId: number): ServerCreatorRequest | null {
    const r = this.db.prepare("SELECT * FROM server_creator_requests WHERE user_id = ?").get(userId) as RequestRow | undefined;
    return (r && this.toRequest(r)) ?? null;
  }

  /** Asks to make servers. Asking again after a denial reopens the request. */
  requestCreator(user: UserRecord, reason: unknown): ServerCreatorRequest {
    if (this.canCreate(user)) throw new HttpError(409, "You can already make servers");
    const text = reason === undefined ? "" : cleanText(reason, 500, "The reason", true);
    this.db
      .prepare(
        `INSERT INTO server_creator_requests (user_id, reason, status, created_at) VALUES (?, ?, 'pending', ?)
         ON CONFLICT(user_id) DO UPDATE SET reason = excluded.reason, status = 'pending', created_at = excluded.created_at, decided_at = NULL, decided_by = NULL`,
      )
      .run(user.id, text, now());
    return this.creatorRequest(user.id)!;
  }

  creatorRequests(): ServerCreatorRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM server_creator_requests ORDER BY status = 'pending' DESC, created_at DESC LIMIT 200")
      .all() as unknown as RequestRow[];
    return rows.flatMap((r) => this.toRequest(r) ?? []);
  }

  /** A super admin allows or stops someone making servers. Works with or without a request. */
  decideCreator(userId: number, allowed: boolean, by: number): ServerCreatorRequest {
    if (!this.users.byId(userId)) throw new HttpError(404, "No such user");
    this.atomic(() => {
      this.users.setCanCreateServers(userId, allowed);
      const t = now();
      this.db
        .prepare(
          `INSERT INTO server_creator_requests (user_id, reason, status, created_at, decided_at, decided_by) VALUES (?, '', ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET status = excluded.status, decided_at = excluded.decided_at, decided_by = excluded.decided_by`,
        )
        .run(userId, allowed ? "approved" : "denied", t, t, by);
    });
    return this.creatorRequest(userId)!;
  }
}
