import type { ChatServer, Conversation, Friend, Me, RailItem, ServerInfo, UnreadCount } from "@dendrop/shared";

/**
 * What the app showed last time, kept on this device so the next start can show it straight away
 * and load what's new in the background, instead of waiting on the server before showing anything.
 *
 * It holds the lists the server sends at start-up (friends, conversations, servers, the rail and
 * unread counts), exactly as the server sent them: messages that are end-to-end encrypted stay
 * encrypted here too. It's cleared on sign-out and whenever the server says the session is over.
 */
export interface BootCache {
  version: 1;
  me: Me;
  friends: Friend[];
  conversations: Conversation[];
  servers: ChatServer[];
  server: ServerInfo | null;
  rail: RailItem[];
  unread: UnreadCount[];
  savedAt: number;
}

const KEY = "dendrop.boot";

/** The saved start-up data, or null when there is none (or it can't be read). */
export function loadBoot(): BootCache | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<BootCache>;
    if (c.version !== 1 || !c.me || typeof c.me.id !== "number") return null;
    return {
      version: 1,
      me: c.me,
      friends: Array.isArray(c.friends) ? c.friends : [],
      conversations: Array.isArray(c.conversations) ? c.conversations : [],
      servers: Array.isArray(c.servers) ? c.servers : [],
      server: c.server ?? null,
      rail: Array.isArray(c.rail) ? c.rail : [],
      unread: Array.isArray(c.unread) ? c.unread : [],
      savedAt: typeof c.savedAt === "number" ? c.savedAt : 0,
    };
  } catch {
    return null;
  }
}

export function saveBoot(c: Omit<BootCache, "version" | "savedAt">): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ version: 1, ...c, savedAt: Date.now() }));
  } catch {
    // Storage full or turned off: the next start just loads from the server, as before.
  }
}

export function clearBoot(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing saved */
  }
}

/** The unread map Shell keeps, as the list the server sends. */
export const unreadList = (u: Map<number, { count: number; mentions: number }>): UnreadCount[] =>
  [...u].map(([conversationId, v]) => ({ conversationId, count: v.count, mentions: v.mentions }));
