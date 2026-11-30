import type { ChatServer, Conversation, Thread } from "@dendrop/shared";

/** What clicking a PC app notification asks to open. */
export type NotificationTarget = { conversationId: number } | { friends: true };

/** Where a notification's click should land, using the same view shapes as the shell. */
export type NotificationView =
  | { kind: "friends" }
  | { kind: "conversation"; id: number }
  | { kind: "channel"; serverId: number; channelId: number; threadId?: number };

/** Only well-formed targets from the PC app are acted on. */
export function cleanTarget(raw: unknown): NotificationTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { conversationId?: unknown; friends?: unknown };
  if (typeof r.conversationId === "number" && Number.isSafeInteger(r.conversationId) && r.conversationId > 0) return { conversationId: r.conversationId };
  if (r.friends === true) return { friends: true };
  return null;
}

/**
 * Finds the view for a notification: a DM or group chat, a server channel, or a thread in one.
 * Null when this device doesn't know the conversation (it was left, or the lists are stale):
 * the app just comes to the front then.
 */
export function viewForTarget(
  target: NotificationTarget,
  lists: { conversations: Conversation[]; servers: ChatServer[]; threads: Record<number, Thread> },
): NotificationView | null {
  if ("friends" in target) return { kind: "friends" };
  const cid = target.conversationId;
  if (lists.conversations.some((c) => c.id === cid)) return { kind: "conversation", id: cid };
  for (const s of lists.servers) {
    const ch = s.channels.find((c) => c.conversationId === cid);
    if (ch) return { kind: "channel", serverId: s.id, channelId: ch.id };
  }
  const t = Object.values(lists.threads).find((x) => x.conversationId === cid);
  if (t && lists.servers.some((s) => s.id === t.serverId)) return { kind: "channel", serverId: t.serverId, channelId: t.channelId, threadId: t.id };
  return null;
}

interface DesktopNotifications {
  onNotificationOpen?: (cb: () => void) => () => void;
  takeNotificationOpen?: () => Promise<unknown>;
}
const desktop = (): DesktopNotifications | undefined => (window as unknown as { dendrop?: DesktopNotifications }).dendrop;

/**
 * In the PC app, calls `open` with what a clicked notification is about: once when the page
 * starts (the click may have opened the window), and on each click after that.
 */
export function watchNotificationClicks(open: (target: NotificationTarget) => void): () => void {
  const d = desktop();
  if (!d?.takeNotificationOpen || !d.onNotificationOpen) return () => {};
  const take = () =>
    void d.takeNotificationOpen!().then(
      (raw) => {
        const t = cleanTarget(raw);
        if (t) open(t);
      },
      () => {},
    );
  take();
  return d.onNotificationOpen(take);
}
