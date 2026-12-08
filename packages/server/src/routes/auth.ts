import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isHexColor, isReservedUsername, isUsername, LIMITS, usernameProblem, type AuthInfo, type UsernameCheck, type ServerInfo, type TwoFactorChallenge } from "@dendrop/shared";
import { requireUser, type Context } from "../app.js";
import { hashPassword, verifyPassword } from "../auth/crypto.js";
import { FailureLimiter } from "../auth/limiter.js";
import { safeReturn } from "../auth/oidc.js";
import { SESSION_COOKIE } from "../auth/sessions.js";
import { callsEnabled } from "../config.js";
import { HttpError } from "../errors.js";
import { toMe, type UserRecord } from "../users.js";

interface Credentials {
  username?: unknown;
  password?: unknown;
  displayName?: unknown;
}

export const MIN_PASSWORD = 10;

/** Wrong passwords allowed per username, and per address, in LOGIN_WINDOW_MS. */
export const LOGIN_TRIES_PER_NAME = 10;
export const LOGIN_TRIES_PER_IP = 50;
export const LOGIN_WINDOW_MS = 15 * 60_000;

const waitText = (ms: number) => {
  const mins = Math.ceil(ms / 60_000);
  return `Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`;
};

export function checkNew(ctx: Context, body: Credentials): { username: string; password: string; displayName: string } {
  const { username, password } = body;
  if (!isUsername(username)) throw new HttpError(400, "Usernames are 2 to 32 letters, numbers, dots, dashes or underscores");
  if (typeof password !== "string" || password.length < MIN_PASSWORD) throw new HttpError(400, `Passwords need at least ${MIN_PASSWORD} characters`);
  if (isReservedUsername(username)) throw new HttpError(400, usernameProblem(username)!);
  if (ctx.users.byUsername(username)) throw new HttpError(409, "That username is taken");
  const displayName = typeof body.displayName === "string" && body.displayName.trim() ? body.displayName.trim().slice(0, LIMITS.displayNameLength) : username;
  return { username, password, displayName };
}

/** Sets the session cookie. Also used when a session is extended, so the phone keeps it as long. */
export function setSessionCookie(ctx: Context, reply: FastifyReply, token: string, maxAgeSeconds: number): void {
  const secure = ctx.config.publicUrl.startsWith("https://") || !!ctx.config.tls;
  void reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "lax", secure, maxAge: maxAgeSeconds });
}

/** The cookie that ties a TinyAuth or Google round trip to the browser that started it. */
export const SIGNIN_COOKIE = "dendrop_signin";
const SIGNIN_PATH = "/api/auth/";

/**
 * Starts tying a sign-in round trip to this browser: sets a short-lived cookie and returns its
 * value, for OidcService.start. Only when the request came in on DENDROP_PUBLIC_URL's address,
 * because the callback lands there and a cookie set on another address (the LAN IP) wouldn't
 * come back with it; those sign-ins carry on unbound, as before.
 */
export function bindSignIn(ctx: Context, req: FastifyRequest, reply: FastifyReply): string | undefined {
  if (!ctx.config.publicUrl) return undefined;
  const pub = new URL(ctx.config.publicUrl);
  if (req.host !== pub.host) {
    req.log.warn({ host: req.host, publicUrl: ctx.config.publicUrl }, "sign-in started on another address than DENDROP_PUBLIC_URL, so it can't be tied to this browser");
    return undefined;
  }
  const key = randomBytes(24).toString("base64url");
  void reply.setCookie(SIGNIN_COOKIE, key, { path: SIGNIN_PATH, httpOnly: true, sameSite: "lax", secure: pub.protocol === "https:", maxAge: 600 });
  return key;
}

/** Starts a session for `user` and sets its cookie. */
export function startSession(ctx: Context, req: FastifyRequest, reply: FastifyReply, user: UserRecord): void {
  const { token, maxAgeSeconds } = ctx.sessions.create(user.id, req.headers["user-agent"]);
  setSessionCookie(ctx, reply, token, maxAgeSeconds);
}

export function authRoutes(app: FastifyInstance, ctx: Context): void {
  const { config, users, sessions, signin } = ctx;
  const signIn = (req: FastifyRequest, reply: FastifyReply, user: UserRecord) => startSession(ctx, req, reply, user);

  app.get("/api/auth/info", async (req): Promise<AuthInfo> => {
    const s = signin.settings();
    const live = signin.live(s);
    return {
      needsSetup: users.count() === 0,
      oidc: { enabled: live.tinyauth, name: config.oidc.name },
      google: { enabled: live.google },
      localLogin: live.password,
      signup: live.password && s.signup,
      passkeys: !!ctx.twofactor.relyingParty(req.headers.host, req.protocol),
    };
  });

  /** Makes the first account, the super admin. Only works while there are no accounts. */
  app.post<{ Body: Credentials }>("/api/auth/setup", async (req, reply) => {
    if (users.count() > 0) throw new HttpError(409, "Dendrop is already set up");
    if (!signin.settings().passwordLogin) throw new HttpError(403, "Password sign-in is off; sign in with single sign-on to become the admin");
    const n = checkNew(ctx, req.body ?? {});
    const user = users.create({ username: n.username, displayName: n.displayName, passwordHash: await hashPassword(n.password), isSuperAdmin: true });
    signIn(req, reply, user);
    return toMe(user);
  });

  app.post<{ Body: Credentials }>("/api/auth/signup", async (req, reply) => {
    const s = signin.settings();
    if (!s.passwordLogin || !s.signup) throw new HttpError(403, "Sign-up is off; ask the admin for an account");
    const n = checkNew(ctx, req.body ?? {});
    const user = users.create({ username: n.username, displayName: n.displayName, passwordHash: await hashPassword(n.password) });
    signIn(req, reply, user);
    return toMe(user);
  });

  // Slows down password guessing: per username (wherever the guesses come from) and per address.
  const byName = new FailureLimiter(LOGIN_TRIES_PER_NAME, LOGIN_WINDOW_MS);
  const byIp = new FailureLimiter(LOGIN_TRIES_PER_IP, LOGIN_WINDOW_MS);

  app.post<{ Body: Credentials }>("/api/auth/login", async (req, reply) => {
    if (!signin.settings().passwordLogin) throw new HttpError(403, "Password sign-in is off");
    const { username, password } = req.body ?? {};
    const nameKey = typeof username === "string" ? username.trim().toLowerCase().slice(0, 64) : "";
    const wait = Math.max(byName.waitMs(nameKey), byIp.waitMs(req.ip));
    if (wait > 0) {
      void reply.header("retry-after", Math.ceil(wait / 1000));
      throw new HttpError(429, waitText(wait));
    }
    const user = typeof username === "string" ? users.byUsername(username) : undefined;
    // Always run a hash, so a wrong username takes as long as a wrong password.
    const ok = await verifyPassword(typeof password === "string" ? password : "", user?.passwordHash ?? "scrypt$16384$8$1$AAAA$AAAA");
    if (!user || !ok) {
      byName.fail(nameKey);
      byIp.fail(req.ip);
      throw new HttpError(401, "Wrong username or password");
    }
    byName.clear(nameKey);
    // With an authenticator app on, the password alone isn't enough: send a ticket for the second step.
    if (ctx.twofactor.required(user.id)) {
      const challenge: TwoFactorChallenge = { twoFactor: { ticket: ctx.twofactor.loginTicket(user.id), totp: true, passkey: ctx.twofactor.passkeys(user.id).length > 0 } };
      return challenge;
    }
    signIn(req, reply, user);
    return toMe(user);
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) sessions.end(token);
    void reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  // TinyAuth keeps its /api/auth/oidc/... paths, so redirect URIs already set up still work.
  for (const [path, service] of [
    ["oidc", ctx.oidc],
    ["google", ctx.google],
  ] as const) {
    app.get<{ Querystring: { returnTo?: string } }>(`/api/auth/${path}/start`, async (req, reply) => {
      if (!service.enabled) throw new HttpError(404, `Sign-in with ${service.name} isn't set up`);
      return reply.redirect(await service.start(req.query.returnTo ?? "/", undefined, bindSignIn(ctx, req, reply)));
    });

    app.get(`/api/auth/${path}/callback`, async (req, reply) => {
      if (!service.enabled) throw new HttpError(404, `Sign-in with ${service.name} isn't set up`);
      try {
        const browserKey = req.cookies[SIGNIN_COOKIE];
        void reply.clearCookie(SIGNIN_COOKIE, { path: SIGNIN_PATH });
        const { user, returnTo, linked, moveOffer } = await service.finish(new URL(req.url, config.publicUrl), browserKey);
        const to = safeReturn(returnTo);
        const join = to.includes("?") ? "&" : "?";
        // The login is on another account: back to the app, which offers to move it here.
        if (moveOffer) return reply.redirect(`${to}${join}signin_move=${service.provider}.${moveOffer}`);
        if (!linked) signIn(req, reply, user);
        return reply.redirect(linked ? `${to}${join}linked=${service.provider}` : to);
      } catch (err) {
        req.log.warn({ err }, `${service.name} sign-in failed`);
        const message = encodeURIComponent(err instanceof Error ? err.message : "Sign-in failed");
        // Someone already signed in was linking; tell them in the app, not on the sign-in page.
        return reply.redirect(req.user ? `/?signin_error=${message}` : `/login?error=${message}`);
      }
    });
  }

  app.get("/api/me", async (req) => toMe(requireUser(req)));

  app.patch<{ Body: { displayName?: unknown; readReceipts?: unknown; shareActivity?: unknown; nameColor?: unknown; textColor?: unknown } }>("/api/me", async (req) => {
    const user = requireUser(req);
    const { displayName: name, readReceipts, shareActivity, nameColor, textColor } = req.body ?? {};
    if (nameColor !== undefined && nameColor !== null && !isHexColor(nameColor)) throw new HttpError(400, "nameColor is a #rrggbb color or null");
    if (textColor !== undefined && textColor !== null && !isHexColor(textColor)) throw new HttpError(400, "textColor is a #rrggbb color or null");
    if (name !== undefined && (typeof name !== "string" || !name.trim())) throw new HttpError(400, "A display name can't be empty");
    if (readReceipts !== undefined && typeof readReceipts !== "boolean") throw new HttpError(400, "readReceipts is true or false");
    if (shareActivity !== undefined && typeof shareActivity !== "boolean") throw new HttpError(400, "shareActivity is true or false");
    const updated = toMe(
      users.update(user.id, {
        displayName: typeof name === "string" ? name.trim().slice(0, LIMITS.displayNameLength) : undefined,
        readReceipts: readReceipts as boolean | undefined,
        shareActivity: shareActivity as boolean | undefined,
        nameColor: nameColor as string | null | undefined,
        textColor: textColor as string | null | undefined,
      }),
    );
    if (shareActivity !== undefined && shareActivity !== user.shareActivity) ctx.lootden.shareChanged(user.id);
    // Names and colors show everywhere, so tell everyone who can see them.
    if (name !== undefined || nameColor !== undefined || textColor !== undefined) ctx.profiles.announce(user.id);
    return updated;
  });

  /** Whether a username is free for you: as you type in Settings, or on the first-sign-in prompt. */
  app.get<{ Querystring: { name?: string } }>("/api/usernames/available", async (req): Promise<UsernameCheck> => {
    const me = requireUser(req);
    const name = String(req.query.name ?? "").trim();
    const problem = usernameProblem(name);
    if (problem) return { available: false, reason: problem };
    const owner = users.byUsername(name);
    if (owner && owner.id !== me.id) return { available: false, reason: "That username is taken" };
    return { available: true };
  });

  /**
   * Changes your username. Friends, DMs, servers and mentions all point at your account by id,
   * so they carry on; people just see the new @name. Sending the name you have already (or the
   * same name in other capitals) keeps it, which also answers the first-sign-in prompt.
   * Kid accounts under a parent can't: the username is how they sign in, which their parent
   * looks after.
   */
  app.put<{ Body: { username?: unknown } }>("/api/me/username", async (req) => {
    const me = requireUser(req);
    if (me.isKid && me.managedBy !== null) throw new HttpError(403, "Your parent looks after how this account signs in");
    const raw = req.body?.username;
    const name = typeof raw === "string" ? raw.trim() : "";
    const problem = usernameProblem(name);
    if (problem) throw new HttpError(400, problem);
    let updated: UserRecord;
    try {
      updated = users.setUsername(me.id, name);
    } catch (err) {
      if ((err as Error).message === "taken") throw new HttpError(409, "That username is taken");
      throw err;
    }
    if (updated.username !== me.username) {
      req.log.info({ userId: me.id, from: me.username, to: updated.username }, "username changed");
      ctx.profiles.announce(me.id);
    }
    // Their other devices: the new name, and no more asking them to pick one.
    ctx.gateway.send([me.id], { type: "me.updated", user: toMe(updated) });
    return toMe(updated);
  });

  app.get("/api/server", async (req): Promise<ServerInfo> => {
    requireUser(req);
    return { maxUploadBytes: config.maxUploadBytes, calls: callsEnabled(config), lootdenUrl: ctx.lootden.settings().url || null, gifs: ctx.gifs.settings().enabled, watchYoutube: ctx.watch.get().youtube };
  });

  /** The server's clock, so watch together plays at the same point on every device. */
  app.get("/api/time", async () => ({ now: Date.now() }));
}
