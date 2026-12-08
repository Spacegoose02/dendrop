import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { ClientEvent, Message } from "@dendrop/shared";
import { AuditLog, recordAudit } from "./audit.js";
import { TwoFactorService } from "./auth/twofactor.js";
import { AutomodService } from "./automod.js";
import { BackupService } from "./backup.js";
import { BotService, type BotFetch } from "./bots.js";
import { CouplesService } from "./couples.js";
import { OidcService } from "./auth/oidc.js";
import { SignInService } from "./signin.js";
import { SESSION_COOKIE, SessionService } from "./auth/sessions.js";
import type { ServerConfig } from "./config.js";
import { openDb, type Db } from "./db.js";
import { HttpError } from "./errors.js";
import { FamilyService, type WebhookPost } from "./family.js";
import { Gateway } from "./gateway.js";
import { WatchSettingsStore } from "./watch.js";
import { GifService, type GifFetch } from "./gifs.js";
import { LinkPreviewService, type PreviewFetch } from "./link-previews.js";
import { NotificationService } from "./notifications.js";
import { searchRoutes } from "./routes/search.js";
import { safetyRoutes } from "./routes/safety.js";
import { inboxRoutes } from "./routes/inbox.js";
import { DendutyLink, type DendutyFetch } from "./denduty.js";
import { DownloadsService, type DownloadsFetch } from "./downloads.js";
import { EventService } from "./events.js";
import type { LevelService } from "./levels.js";
import { builtinLivekit } from "./livekit.js";
import { LootdenLink, type LootdenFetch } from "./lootden.js";
import { PushService } from "./push.js";
import { ProfileService } from "./profiles.js";
import { profileRoutes } from "./routes/profiles.js";
import { pushRoutes } from "./routes/push.js";
import { authRoutes, setSessionCookie } from "./routes/auth.js";
import { adminToolRoutes } from "./routes/admin-tools.js";
import { twoFactorRoutes } from "./routes/twofactor.js";
import { signInRoutes } from "./routes/signin.js";
import { botRoutes } from "./routes/bots.js";
import { couplesRoutes } from "./routes/couples.js";
import { dmRoutes } from "./routes/dms.js";
import { guardSpam, SpamGuard } from "./spam.js";
import { expressionRoutes } from "./routes/expressions.js";
import { funRoutes } from "./routes/fun.js";
import { scheduledRoutes } from "./routes/scheduled.js";
import { familyRoutes, guardKids } from "./routes/family.js";
import { dendutyRoutes } from "./routes/denduty.js";
import { eventRoutes } from "./routes/events.js";
import { lootdenRoutes } from "./routes/lootden.js";
import { guardChannelConversations, serverRoutes } from "./routes/servers.js";
import { threadRoutes } from "./routes/threads.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { toMe, UserRepo, type UserRecord } from "./users.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: UserRecord;
  }
}

/** Everything the routes share. */
export interface Context {
  config: ServerConfig;
  db: Db;
  users: UserRepo;
  sessions: SessionService;
  /** TinyAuth (or another OpenID Connect provider). */
  oidc: OidcService;
  /** Sign in with Google. */
  google: OidcService;
  /** The super admin's sign-in switches. */
  signin: SignInService;
  /** Authenticator-app codes, recovery codes and passkeys. */
  twofactor: TwoFactorService;
  /** Who did what: servers' moderators and the instance's super admins. */
  audit: AuditLog;
  /** Backups of the database and uploads. */
  backups: BackupService;
  gateway: Gateway;
  push: PushService;
  /** Kid accounts, parents, rules and alerts. */
  family: FamilyService;
  /** Server channel rules: blocked words, spam, links, new accounts; and timeouts. */
  automod: AutomodService;
  /** The link to LootDen: who's playing what. */
  lootden: LootdenLink;
  /** The link to Den Duty: kids' chores, and its events posted into channels. */
  denduty: DendutyLink;
  /** Bot accounts, the bot API's tokens and events, and buttons on bots' messages. */
  bots: BotService;
  /** GIF search through GIPHY, off until a super admin sets it up. */
  gifs: GifService;
  /** Who hears about which messages (per conversation and server), and delivering new ones. */
  notifications: NotificationService;
  /** Preview cards under links, off until a super admin turns them on. */
  linkPreviews: LinkPreviewService;
  /** Spam limits on messages, uploads and friend requests, per account. */
  spam: SpamGuard;
  /** Set by the server routes: whether someone may ping @everyone in a channel (always yes in DMs). */
  canMentionEveryone?: (conversationId: number, userId: number) => boolean;
  /** Scheduled events in servers: RSVPs, reminders, starting and ending them. */
  events: EventService;
  /** Couples kits: private extras for 1:1 DMs between two adults. */
  couples: CouplesService;
  /** Profiles: pictures, banners, bios and custom statuses, and who can see them. */
  profiles: ProfileService;
  /** Watch together's server-wide settings (YouTube on or off). */
  watch: WatchSettingsStore;
  /** The app downloads on the latest GitHub release, for the sign-in page's download buttons. */
  downloads: DownloadsService;
  /** Set by the server routes: sends a server's members its new state (and prunes voice). */
  serverChanged?: (serverId: number) => void;
  /** Set by the DM routes: deletes messages whose disappearing timer ran out (every 15 seconds, and from tests). */
  sweepDisappearing?: (at?: string) => number;
  /** Set by the server routes: XP and raccoon ranks. */
  levels?: LevelService;
  /** Set by the server routes: how many people are in a voice channel. */
  voiceCount?: (channelId: number) => number;
  /** Set by the server routes: who is in a voice channel. */
  voiceMembers?: (channelId: number) => number[];
  /** Hooks for the gateway, so features can react to events from clients. */
  onClientEvent: ((user: UserRecord, event: ClientEvent) => void)[];
  onPresence: ((userId: number, online: boolean) => void)[];
  /** Runs after someone posts a message through the conversation API (threads keep their counts). */
  onMessageCreated: ((message: Message) => void)[];
  /** Set by the fun routes: sends out reminders due by `at` (runs by itself every few seconds). */
  fireReminders?: (at?: Date) => void;
  /** Set by the scheduled routes: sends scheduled messages due by `at` (runs by itself every few seconds). */
  fireScheduled?: (at?: Date) => void;
  /** Set by the channel guard: why someone can't post in a channel or thread right now (read-only, slowmode, locked), or null. */
  postBlocked?: (conversationId: number, userId: number) => string | null;
  /** How long calls ring before they count as missed; shorter in tests. */
  callRingMs?: number;
}

export interface BuiltApp {
  app: FastifyInstance;
  ctx: Context;
}

export async function buildApp(
  config: ServerConfig,
  db: Db = openDb(path.join(config.dataDir, "dendrop.db")),
  options: { callRingMs?: number; pushPost?: ConstructorParameters<typeof PushService>[2]; apnsSend?: ConstructorParameters<typeof PushService>[3]; webhookPost?: WebhookPost; lootdenFetch?: LootdenFetch; dendutyFetch?: DendutyFetch; botFetch?: BotFetch; gifFetch?: GifFetch; previewFetch?: PreviewFetch; downloadsFetch?: DownloadsFetch; spam?: SpamGuard } = {},
): Promise<BuiltApp> {
  const logger = process.env.NODE_ENV === "test" ? false : { level: process.env.DENDROP_LOG_LEVEL ?? "info" };
  // Built-in HTTPS (config.tls) is the same app on an https server; the types are the plain one's.
  const app = (
    config.tls
      ? Fastify({ logger, trustProxy: config.trustProxy, rewriteUrl: canonicalUrl, https: readTls(config.tls) })
      : Fastify({ logger, trustProxy: config.trustProxy, rewriteUrl: canonicalUrl })
  ) as unknown as FastifyInstance;
  const users = new UserRepo(db);
  const signin = new SignInService(db, config);
  const gateway = new Gateway();
  const family = new FamilyService(db, users, gateway, { publicUrl: config.publicUrl }, options.webhookPost);
  const push = new PushService(db, { publicUrl: config.publicUrl, allowHttp: config.pushAllowHttp, apns: config.apns }, options.pushPost, options.apnsSend);
  const automod = new AutomodService(db, users, gateway, { publicUrl: config.publicUrl });
  const notifications = new NotificationService(db, gateway, push);
  const ctx: Context = {
    config,
    db,
    users,
    sessions: new SessionService(db, users),
    oidc: new OidcService(config, users, signin, "tinyauth"),
    google: new OidcService(config, users, signin, "google"),
    signin,
    twofactor: new TwoFactorService(db, config),
    audit: new AuditLog(db),
    backups: new BackupService(db, config.dataDir, config.backupDir, (msg, err) => (err ? app.log.error({ err }, msg) : app.log.info(msg))),
    gateway,
    push,
    family,
    automod,
    lootden: new LootdenLink(db, users, gateway, options.lootdenFetch),
    denduty: new DendutyLink(db, users, gateway, family, push, options.dendutyFetch),
    bots: new BotService(db, users, gateway, automod, family, push, options.botFetch, (msg, err) => app.log.warn({ err }, msg), notifications),
    gifs: new GifService(db, family, config.dataDir, options.gifFetch),
    notifications,
    linkPreviews: new LinkPreviewService(db, family, config.dataDir, options.previewFetch),
    spam: options.spam ?? new SpamGuard(),
    events: new EventService(db, users, gateway, push),
    watch: new WatchSettingsStore(db),
    downloads: new DownloadsService(options.downloadsFetch),
    couples: new CouplesService(db, users, gateway, path.join(config.dataDir, "uploads"), (ids) => void push.notify(ids, "message")),
    profiles: new ProfileService(db, users, gateway, path.join(config.dataDir, "uploads")),
    onClientEvent: [],
    onPresence: [],
    onMessageCreated: [],
    callRingMs: options.callRingMs,
  };
  // LootDen's play limits feed kids' time rules, when a parent turns that on.
  family.playLimits = (kidId, at) => ctx.lootden.kidLimits(kidId, at);
  // Linking an account to a parent deletes every couples kit it's in, before any key is shared.
  // A kid account never has the couples kit, so its switch is turned off as well.
  family.onLinked.push((kidId) => {
    ctx.couples.wipeFor(kidId);
    users.setCouplesKit(kidId, false);
  });
  // GIF links pass automod's link rule while GIFs are on.
  automod.extraAllowedHosts = () => ctx.gifs.linkHosts();

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes } });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const status = err instanceof HttpError ? err.statusCode : (err.statusCode ?? 500);
    if (status >= 500) req.log.error(err);
    void reply.code(status).send({ error: status >= 500 ? "Something went wrong on the server" : err.message });
  });

  app.addHook("onRequest", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    const session = ctx.sessions.resolveAndRenew(token);
    req.user = session?.user;
    // Using Dendrop keeps you signed in: the cookie's end moves forward with the session's.
    if (token && session?.renewedMaxAgeSeconds && !req.headers.upgrade) setSessionCookie(ctx, reply, token, session.renewedMaxAgeSeconds);
  });

  // Only Dendrop's own pages (and DENDROP_FRAME_ANCESTORS) may show it in a frame: no clickjacking.
  const frameRule = `frame-ancestors 'self'${config.frameAncestors.map((o) => ` ${o}`).join("")}`;
  app.addHook("onSend", async (_req, reply, payload) => {
    const csp = reply.getHeader("content-security-policy");
    void reply.header("content-security-policy", csp ? `${String(csp)}; ${frameRule}` : frameRule);
    // Older browsers only know X-Frame-Options, which can't list other sites.
    if (!config.frameAncestors.length) void reply.header("x-frame-options", "SAMEORIGIN");
    return payload;
  });

  // Open notification streams would keep the server from closing.
  app.addHook("preClose", async () => ctx.push.closeAll());
  app.addHook("onClose", async () => {
    ctx.gateway.closeAll();
    ctx.gifs.close();
    ctx.events.stop();
    ctx.couples.stop();
    ctx.backups.stop();
    await ctx.backups.waitForRunning();
    db.close();
  });

  guardChannelConversations(app, ctx);
  guardSpam(app, ctx.spam);
  guardKids(app, ctx);
  recordAudit(app, ctx.audit, db);

  app.get("/api/health", async () => ({ status: "ok" }));
  // No sign-in needed: the sign-in page offers the apps too.
  app.get("/api/downloads", async (_req, reply) => {
    void reply.header("cache-control", "public, max-age=300");
    return ctx.downloads.latest();
  });

  await app.register(async (api) => authRoutes(api, ctx));
  await app.register(async (api) => signInRoutes(api, ctx));
  await app.register(async (api) => twoFactorRoutes(api, ctx));
  await app.register(async (api) => adminToolRoutes(api, ctx));
  await app.register(async (api) => dmRoutes(api, ctx));
  await app.register(async (api) => expressionRoutes(api, ctx));
  await app.register(async (api) => funRoutes(api, ctx));
  await app.register(async (api) => scheduledRoutes(api, ctx));
  await app.register(async (api) => pushRoutes(api, ctx));
  await app.register(async (api) => serverRoutes(api, ctx));
  await app.register(async (api) => threadRoutes(api, ctx));
  await app.register(async (api) => eventRoutes(api, ctx));
  await app.register(async (api) => familyRoutes(api, ctx));
  await app.register(async (api) => webhookRoutes(api, ctx));
  await app.register(async (api) => lootdenRoutes(api, ctx));
  await app.register(async (api) => dendutyRoutes(api, ctx));
  await app.register(async (api) => botRoutes(api, ctx));
  await app.register(async (api) => couplesRoutes(api, ctx));
  await app.register(async (api) => profileRoutes(api, ctx));
  await app.register(async (api) => searchRoutes(api, ctx));
  await app.register(async (api) => safetyRoutes(api, ctx));
  await app.register(async (api) => inboxRoutes(api, ctx));
  await app.register(async (api) => gatewayRoute(api, ctx));
  builtinLivekit(app, config);
  ctx.events.start();
  if (process.env.NODE_ENV !== "test") ctx.backups.start();

  serveWeb(app, config);
  return { app, ctx };
}

/** Rejects the request unless someone is signed in, and returns who. */
export function requireUser(req: FastifyRequest): UserRecord {
  if (!req.user) throw new HttpError(401, "Sign in first");
  return req.user;
}

/** The WebSocket gateway: pushes events to signed-in clients and takes typing pings. */
function readTls(tls: NonNullable<ServerConfig["tls"]>): { cert: Buffer; key: Buffer } {
  try {
    return { cert: readFileSync(tls.cert), key: readFileSync(tls.key) };
  } catch (err) {
    throw new Error(`Can't read the HTTPS certificate (${tls.cert}) or key (${tls.key}): ${(err as Error).message}`);
  }
}

function gatewayRoute(app: FastifyInstance, ctx: Context): void {
  app.get("/api/gateway", { websocket: true }, (socket, req) => {
    const user = req.user;
    // Browsers send cookies with WebSocket requests from any site, so check where it came from.
    if (!user || !originAllowed(req, ctx.config)) {
      socket.close(4401, "Sign in first");
      return;
    }
    const { firstConnection } = ctx.gateway.add(user.id, socket);
    socket.send(JSON.stringify({ type: "ready", user: toMe(user) }));
    if (firstConnection) for (const fn of ctx.onPresence) fn(user.id, true);

    socket.on("message", (raw) => {
      let event: ClientEvent;
      try {
        event = JSON.parse(String(raw)) as ClientEvent;
      } catch {
        return;
      }
      if (event?.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (event?.type === "active") {
        ctx.gateway.setActive(socket, event.active !== false);
        return;
      }
      for (const fn of ctx.onClientEvent) {
        try {
          fn(user, event);
        } catch (err) {
          req.log.warn({ err }, "gateway event failed");
        }
      }
    });
    socket.on("close", () => {
      const { lastConnection } = ctx.gateway.remove(user.id, socket);
      if (lastConnection) for (const fn of ctx.onPresence) fn(user.id, false);
    });
  });
}

/**
 * The request's address with needless %-escapes in its path undone (%6D is "m", %31 is "1").
 * The router decodes those before matching, but the guards that check req.url against patterns
 * (kids' rules, read-only channels, slowmode, spam limits) see what was sent: without this,
 * /api/conversations/1/%6Dessages reaches the messages route and slips past every one of them.
 * Only letters, digits, - _ and ~ are decoded (not ".", so no ".." segments appear), which
 * never changes which route matches or what its params are. The query string is left alone.
 */
export function canonicalUrl(req: { url?: string }): string {
  const url = req.url ?? "/";
  const q = url.indexOf("?");
  const pathPart = q < 0 ? url : url.slice(0, q);
  if (!pathPart.includes("%")) return url;
  const fixed = pathPart.replace(/%([0-9a-fA-F]{2})/g, (esc, hex: string) => {
    const ch = String.fromCharCode(parseInt(hex, 16));
    return /[A-Za-z0-9_~-]/.test(ch) ? ch : esc.toUpperCase();
  });
  return q < 0 ? fixed : fixed + url.slice(q);
}

export function originAllowed(req: FastifyRequest, config: ServerConfig): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // Not a browser (the desktop and Android apps, tests).
  if (config.publicUrl && origin === new URL(config.publicUrl).origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/**
 * How long browsers and phones may keep the web client's files. Vite puts a hash of each file's
 * contents in its name under /assets/, so those never change and are kept for a year without
 * asking again. index.html and sw.js are checked on every load, so a new version shows up at
 * once. Everything else (icons, the manifest) keeps the default of checking each time.
 */
export function webCacheHeaders(reply: FastifyReply, file: string): void {
  const rel = file.split(path.sep).join("/");
  if (/(^|\/)assets\/[^/]+$/.test(rel)) void reply.header("cache-control", "public, max-age=31536000, immutable");
  else if (/(^|\/)(index\.html|sw\.js)$/.test(rel)) void reply.header("cache-control", "no-cache");
}

/** Serves the built web client, with index.html for every app route. */
function serveWeb(app: FastifyInstance, config: ServerConfig): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webDir = config.webDir ?? path.resolve(here, "../../../web/dist");
  const index = path.join(webDir, "index.html");
  if (!existsSync(index)) {
    app.get("/", async (_req, reply) => reply.type("text/plain").send("Dendrop server is running. The web client isn't built (npm run build)."));
    return;
  }
  void app.register(fastifyStatic, { root: webDir, wildcard: false, setHeaders: webCacheHeaders });
  app.setNotFoundHandler((req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== "GET" || req.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
    return reply.sendFile("index.html");
  });
}
