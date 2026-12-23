import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { requireUser, type Context } from "../app.js";
import { HttpError } from "../errors.js";
import { ServerRepo } from "../servers.js";
import { toMe, type UserRecord } from "../users.js";
import { savePicture } from "./profiles.js";

const id = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, "Bad id");
  return n;
};

/** ?before=&after=&limit= for history. `after=0` means from the very start. */
const page = (q: { before?: string; after?: string; limit?: string }) => {
  let after: number | undefined;
  if (q.after !== undefined && q.after !== "") {
    after = Number(q.after);
    if (!Number.isInteger(after) || after < 0) throw new HttpError(400, "Bad after");
  }
  return { before: q.before ? id(q.before) : undefined, after, limit: q.limit ? Number(q.limit) : undefined };
};
type Page = { before?: string; after?: string; limit?: string };
type Post = { content?: unknown; buttons?: unknown; replyTo?: unknown };

/**
 * Bots, from both sides.
 *
 * People (signed in): make and manage their bots (/api/bots), add them to servers they run
 * (/api/servers/:id/bots), and click bots' buttons (/api/messages/:id/buttons/:buttonId).
 *
 * Bots (Authorization: Bot <token>): the bot API under /api/bot/v1. A session cookie never
 * counts there, and a bot token counts nowhere else.
 */
export function botRoutes(app: FastifyInstance, ctx: Context): void {
  const { bots, gateway } = ctx;
  const servers = new ServerRepo(ctx.db, ctx.users);
  /** Open bot gateway connections, to close when a token is reset or the bot deleted. */
  const sockets = new Map<number, Set<WebSocket>>();
  const disconnect = (botId: number, why = "The bot's token changed") => {
    for (const ws of sockets.get(botId) ?? []) ws.close(4401, why);
    sockets.delete(botId);
  };

  // A bot's messages in a thread move its count and last activity, like anyone's.
  bots.onMessageCreated = (m) => {
    for (const fn of ctx.onMessageCreated) fn(m);
  };
  bots.start();
  app.addHook("onClose", async () => {
    bots.stop();
    for (const set of sockets.values()) for (const ws of set) ws.close(1001, "Server shutting down");
  });

  // ---- For people -------------------------------------------------------------------

  app.get("/api/bots", async (req) => {
    const me = requireUser(req);
    return { bots: bots.list(me), canMake: bots.canMake(me) };
  });

  app.post<{ Body: { username?: unknown; displayName?: unknown; description?: unknown } }>("/api/bots", async (req) => bots.create(requireUser(req), req.body ?? {}));

  app.patch<{ Params: { id: string }; Body: { displayName?: unknown; description?: unknown; eventsUrl?: unknown; isPublic?: unknown; readsMessages?: unknown } }>(
    "/api/bots/:id",
    async (req) => {
      const botId = id(req.params.id);
      const bot = bots.update(requireUser(req), botId, req.body ?? {});
      // Its name shows in member lists.
      for (const sid of serversOf(botId)) ctx.serverChanged?.(sid);
      return bot;
    },
  );

  // ---- For super admins -----------------------------------------------------------

  const superAdmin = (req: FastifyRequest): UserRecord => {
    const me = requireUser(req);
    if (!me.isSuperAdmin) throw new HttpError(403, "Only a super admin can do that");
    return me;
  };
  const adminView = (me: UserRecord) => ({ settings: bots.settings(), bots: bots.list(me) });

  /** Every bot on this Dendrop, and the switches for them. */
  app.get("/api/admin/bots", async (req) => adminView(superAdmin(req)));

  /** { publicBots }: whether public bots can be added by anyone who runs a server. */
  app.put<{ Body: Record<string, unknown> }>("/api/admin/bots", async (req) => {
    const me = superAdmin(req);
    bots.saveSettings(req.body ?? {});
    return adminView(me);
  });

  /** { on }: suspends a bot on this Dendrop (its token stops working at once), or lets it back. */
  app.put<{ Params: { id: string }; Body: { on?: unknown } }>("/api/admin/bots/:id/suspended", async (req) => {
    const me = superAdmin(req);
    const botId = id(req.params.id);
    if (typeof req.body?.on !== "boolean") throw new HttpError(400, "on is true or false");
    bots.setSuspended(botId, req.body.on);
    if (req.body.on) disconnect(botId, "This bot was suspended");
    return adminView(me);
  });

  /** A bot's invite link: the bot, and the servers you could add it to. */
  app.get<{ Params: { id: string } }>("/api/bots/:id/invite", async (req) => bots.invite(requireUser(req), id(req.params.id)));

  /** A new token; the old one stops working and its gateway connections close. */
  app.post<{ Params: { id: string } }>("/api/bots/:id/token", async (req) => {
    const botId = id(req.params.id);
    const out = bots.resetToken(requireUser(req), botId);
    disconnect(botId);
    return out;
  });

  app.delete<{ Params: { id: string } }>("/api/bots/:id", async (req) => {
    const botId = id(req.params.id);
    const left = bots.delete(requireUser(req), botId);
    disconnect(botId);
    for (const sid of left) ctx.serverChanged?.(sid);
    return { ok: true };
  });

  /** The bot's profile picture: shown next to its messages and in member lists. Its owner only. */
  app.put<{ Params: { id: string } }>("/api/bots/:id/avatar", async (req) => {
    const botId = id(req.params.id);
    const me = requireUser(req);
    bots.owned(me, botId);
    const { file, type } = await savePicture(req, path.join(ctx.config.dataDir, "uploads"));
    return setBotAvatar(me, botId, file, type);
  });

  app.delete<{ Params: { id: string } }>("/api/bots/:id/avatar", async (req) => {
    const botId = id(req.params.id);
    const me = requireUser(req);
    bots.owned(me, botId);
    return setBotAvatar(me, botId, null, null);
  });

  const setBotAvatar = (me: UserRecord, botId: number, file: string | null, type: string | null) => {
    ctx.profiles.removeFile(ctx.users.setPicture(botId, "avatar", file, type));
    ctx.profiles.announce(botId);
    for (const sid of serversOf(botId)) ctx.serverChanged?.(sid);
    return bots.view(bots.owned(me, botId), true);
  };

  const serversOf = (userId: number) =>
    (ctx.db.prepare("SELECT server_id FROM server_members WHERE user_id = ?").all(userId) as { server_id: number }[]).map((r) => r.server_id);

  /** The bots in a server, and the ones you could add. Owner and admins only. */
  app.get<{ Params: { id: string } }>("/api/servers/:id/bots", async (req) => {
    const me = requireUser(req);
    const sid = id(req.params.id);
    bots.assertModerator(sid, me);
    return { bots: bots.inServer(sid, me), addable: bots.addable(me, sid), canMake: bots.canMake(me) };
  });

  /** { botId, readsMessages? }: adds a bot. readsMessages is whether it may read messages here (left out: if it asks). */
  app.post<{ Params: { id: string }; Body: { botId?: unknown; readsMessages?: unknown } }>("/api/servers/:id/bots", async (req) => {
    const me = requireUser(req);
    const sid = id(req.params.id);
    bots.assertModerator(sid, me);
    bots.addToServer(me, sid, id(req.body?.botId), req.body?.readsMessages as boolean | undefined);
    ctx.serverChanged?.(sid);
    return { bots: bots.inServer(sid, me), addable: bots.addable(me, sid), canMake: bots.canMake(me) };
  });

  /** { readsMessages }: what this server lets the bot do. The bot hears it as server.updated (botAccess). */
  app.patch<{ Params: { id: string; botId: string }; Body: { readsMessages?: unknown } }>("/api/servers/:id/bots/:botId", async (req) => {
    const me = requireUser(req);
    const sid = id(req.params.id);
    const botId = id(req.params.botId);
    bots.assertModerator(sid, me);
    bots.setAccess(sid, botId, req.body ?? {});
    ctx.serverChanged?.(sid);
    return { bots: bots.inServer(sid, me), addable: bots.addable(me, sid), canMake: bots.canMake(me) };
  });

  app.delete<{ Params: { id: string; botId: string } }>("/api/servers/:id/bots/:botId", async (req) => {
    const me = requireUser(req);
    const sid = id(req.params.id);
    const botId = id(req.params.botId);
    bots.assertModerator(sid, me);
    if (!ctx.users.byId(botId)?.isBot || !servers.role(sid, botId)) throw new HttpError(404, "That bot isn't in this server");
    servers.removeMember(sid, botId);
    gateway.send([botId], { type: "server.removed", serverId: sid });
    ctx.serverChanged?.(sid);
    return { bots: bots.inServer(sid, me), addable: bots.addable(me, sid), canMake: bots.canMake(me) };
  });

  /** Clicks a button on a bot's message. Answers with the bot's reply, which only you see. */
  app.post<{ Params: { id: string; buttonId: string } }>("/api/messages/:id/buttons/:buttonId", async (req) => {
    const mid = id(req.params.id);
    // Den Duty's own buttons (approve a chore) are handled by the Den Duty link, not a bot.
    if (ctx.denduty.handles(mid, req.params.buttonId)) return ctx.denduty.click(requireUser(req), mid, req.params.buttonId);
    return bots.click(requireUser(req), mid, req.params.buttonId);
  });

  // ---- For bots ---------------------------------------------------------------------

  const requireBot = (req: FastifyRequest): UserRecord => {
    const bot = bots.resolve(req.headers.authorization);
    if (!bot) throw new HttpError(401, "Send the bot's token as: Authorization: Bot <token>");
    return bot;
  };

  app.get("/api/bot/v1/me", async (req) => {
    return bots.me(requireBot(req).id);
  });

  /** The servers the bot is in, each with the channels it can see. */
  app.get("/api/bot/v1/servers", async (req) => servers.list(requireBot(req).id));

  /** History (needs reads messages). ?before= pages back; ?after= catches up, oldest first. */
  app.get<{ Params: { channelId: string }; Querystring: Page }>("/api/bot/v1/channels/:channelId/messages", async (req) => {
    const bot = requireBot(req);
    const p = page(req.query);
    return bots.messages(bot, id(req.params.channelId), p.before, p.limit, p.after);
  });

  /** { content, buttons?, replyTo? }: posts in a text channel the bot is in, optionally as a reply. */
  app.post<{ Params: { channelId: string }; Body: Post }>("/api/bot/v1/channels/:channelId/messages", async (req) =>
    bots.send(requireBot(req), id(req.params.channelId), req.body ?? {}),
  );

  /** Shows the bot typing in a channel for a few seconds. */
  app.post<{ Params: { channelId: string } }>("/api/bot/v1/channels/:channelId/typing", async (req) => {
    const bot = requireBot(req);
    bots.typing(bot, bots.channel(bot, id(req.params.channelId)).conversationId);
    return { ok: true };
  });

  /** A channel's threads, most recently active first. ?closed=true includes closed ones. */
  app.get<{ Params: { channelId: string }; Querystring: { closed?: string } }>("/api/bot/v1/channels/:channelId/threads", async (req) =>
    bots.channelThreads(requireBot(req), id(req.params.channelId), req.query.closed === "true"),
  );

  app.get<{ Params: { id: string } }>("/api/bot/v1/threads/:id", async (req) => {
    const bot = requireBot(req);
    return bots.threadView(bot, bots.thread(bot, id(req.params.id)));
  });

  /** A thread's history, like a channel's. */
  app.get<{ Params: { id: string }; Querystring: Page }>("/api/bot/v1/threads/:id/messages", async (req) => {
    const p = page(req.query);
    return bots.threadMessages(requireBot(req), id(req.params.id), p.before, p.limit, p.after);
  });

  /** { content, buttons?, replyTo? }: posts in a thread. */
  app.post<{ Params: { id: string }; Body: Post }>("/api/bot/v1/threads/:id/messages", async (req) =>
    bots.sendInThread(requireBot(req), id(req.params.id), req.body ?? {}),
  );

  app.post<{ Params: { id: string } }>("/api/bot/v1/threads/:id/typing", async (req) => {
    const bot = requireBot(req);
    bots.typing(bot, bots.thread(bot, id(req.params.id)).conversationId);
    return { ok: true };
  });

  /** Messages that @mention the bot or reply to it, newest first, with where each is. ?after= catches up. */
  app.get<{ Querystring: Page }>("/api/bot/v1/mentions", async (req) => bots.mentions(requireBot(req), page(req.query)));

  /** One message: its own, one that speaks to it, or any where it reads messages. */
  app.get<{ Params: { id: string } }>("/api/bot/v1/messages/:id", async (req) => bots.message(requireBot(req), id(req.params.id)));

  /** { content, buttons?, ping? }: replies to a message where it is (channel or thread). ping: false doesn't ping its author. */
  app.post<{ Params: { id: string }; Body: { content?: unknown; buttons?: unknown; ping?: unknown } }>("/api/bot/v1/messages/:id/reply", async (req) =>
    bots.replyToMessage(requireBot(req), id(req.params.id), req.body ?? {}),
  );

  /** { title? }: starts a thread off a message, or gives the one it has. */
  app.post<{ Params: { id: string }; Body: { title?: unknown } }>("/api/bot/v1/messages/:id/thread", async (req) =>
    bots.startThread(requireBot(req), id(req.params.id), req.body?.title).thread,
  );

  /** Reacts with an emoji ("👍", URL-encoded) or a custom emoji's token, or takes it back. */
  app.put<{ Params: { id: string; emoji: string } }>("/api/bot/v1/messages/:id/reactions/:emoji", async (req) =>
    bots.react(requireBot(req), id(req.params.id), req.params.emoji, true),
  );
  app.delete<{ Params: { id: string; emoji: string } }>("/api/bot/v1/messages/:id/reactions/:emoji", async (req) =>
    bots.react(requireBot(req), id(req.params.id), req.params.emoji, false),
  );

  /** { content?, buttons? }: changes one of the bot's messages. buttons null or [] takes them away. */
  app.patch<{ Params: { id: string }; Body: { content?: unknown; buttons?: unknown } }>("/api/bot/v1/messages/:id", async (req) =>
    bots.edit(requireBot(req), id(req.params.id), req.body ?? {}),
  );

  app.delete<{ Params: { id: string } }>("/api/bot/v1/messages/:id", async (req) => {
    bots.remove(requireBot(req), id(req.params.id));
    return { ok: true };
  });

  /** { content }: answers a click; only the person who clicked sees it. */
  app.post<{ Params: { id: string }; Body: { content?: unknown } }>("/api/bot/v1/interactions/:id/reply", async (req) => {
    bots.reply(requireBot(req), id(req.params.id), req.body?.content);
    return { ok: true };
  });

  /**
   * The bot gateway: the bot's events over a WebSocket. Only "ping" is listened to.
   * ?messages=mentions sends only messages that @mention the bot or reply to it.
   */
  app.get<{ Querystring: { messages?: string } }>("/api/bot/v1/gateway", { websocket: true }, (socket, req) => {
    const bot = bots.resolve(req.headers.authorization);
    // Browsers can't set this header on a WebSocket, so a page can't open one with someone's cookie.
    if (!bot) {
      socket.close(4401, "Send the bot's token as: Authorization: Bot <token>");
      return;
    }
    let set = sockets.get(bot.id);
    if (!set) sockets.set(bot.id, (set = new Set()));
    set.add(socket);
    const off = bots.connect(
      bot.id,
      (e) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(e));
      },
      { mentionsOnly: req.query.messages === "mentions" },
    );
    socket.send(JSON.stringify({ type: "ready", user: toMe(bot) }));
    socket.on("message", (raw) => {
      try {
        if ((JSON.parse(String(raw)) as { type?: string })?.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
      } catch {
        // Not JSON; ignored.
      }
    });
    socket.on("close", () => {
      off();
      sockets.get(bot.id)?.delete(socket);
    });
  });
}
