import type { FastifyInstance } from "fastify";
import { requireUser, type Context } from "../app.js";
import { SESSION_COOKIE } from "../auth/sessions.js";
import { streamEndpoint, type PushKind, type PushSubscriptionInput } from "../push.js";

/**
 * Phone notification sign-up, for the Android app (its own connection, or UnifiedPush), the
 * iPhone app (APNs) and browsers (Web Push).
 */
export function pushRoutes(app: FastifyInstance, ctx: Context): void {
  app.get("/api/push/config", async () => ({ vapidPublicKey: ctx.push.vapidPublicKey, apns: ctx.push.apnsInfo, stream: true }));

  app.post<{ Body: PushSubscriptionInput }>("/api/push/subscriptions", async (req, reply) => {
    const me = requireUser(req);
    ctx.push.subscribe(me.id, req.body ?? {});
    return reply.code(204).send();
  });

  app.delete<{ Body: { endpoint?: unknown } }>("/api/push/subscriptions", async (req, reply) => {
    const me = requireUser(req);
    ctx.push.unsubscribe(me.id, req.body?.endpoint);
    return reply.code(204).send();
  });

  /**
   * The Android app's built-in notifications: a long-lived Server-Sent Events stream. Each event
   * is only {"type":"message"|"mention"|"call"|"event"}, the same as any other push. 404 means
   * this phone isn't subscribed (as this person), so the app signs up again.
   */
  app.get<{ Querystring: { device?: string } }>("/api/push/stream", async (req, reply) => {
    const me = requireUser(req);
    const endpoint = streamEndpoint(String(req.query.device ?? ""));
    if (!endpoint) return reply.code(400).send({ error: "device must be 16 to 64 letters, digits, - or _" });
    if (ctx.push.ownerOf(endpoint) !== me.id) return reply.code(404).send({ error: "This phone isn't signed up for notifications" });
    const token = req.cookies[SESSION_COOKIE];

    reply.hijack();
    const res = reply.raw;
    const headers: Record<string, string | string[] | number> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) headers[k] = v as string | string[] | number;
    res.writeHead(200, {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      // Reverse proxies (nginx, Unraid's SWAG) must pass each event on at once, not buffer them.
      "x-accel-buffering": "no",
      connection: "keep-alive",
    });
    res.socket?.setKeepAlive(true, 60_000);
    res.socket?.setNoDelay(true);
    res.write(`retry: 10000\n: connected\n\n`);

    let open = true;
    const end = () => {
      if (!open) return;
      open = false;
      clearInterval(beat);
      detach();
      res.end();
    };
    const detach = ctx.push.attachStream(endpoint, {
      write: (kind: PushKind) => {
        if (open) res.write(`data: ${JSON.stringify({ type: kind })}\n\n`);
      },
      end,
    });
    const beat = setInterval(() => {
      // Signed out elsewhere, or the phone was taken off: stop listening.
      if (!ctx.sessions.resolve(token) || ctx.push.ownerOf(endpoint) !== me.id) return end();
      res.write(": ping\n\n");
    }, ctx.push.streamHeartbeatMs);
    req.raw.on("close", end);
    res.on("error", end);
  });
}
