/**
 * The sound for a new message while Dendrop is open. Notifications (the PC app's toasts, Web
 * Push, the phone apps' pushes) only come while Dendrop is in the background, so without this a
 * message in another chat arrives in silence while you're using the app.
 *
 * Whether a message should sound at all comes from the server's `notify` (your 🔔 setting for
 * that chat or server, and Do Not Disturb), so this only decides whether the open app should
 * make it, and keeps bursts from turning into a drum roll.
 */
import type { Me } from "@dendrop/shared";
import { loadAudio, playSound } from "./audio.ts";

/** Your Do Not Disturb is on right now (it may have an end time). */
export function dndOn(me: Pick<Me, "presence" | "dndUntil">, now = Date.now()): boolean {
  return me.presence === "dnd" && (!me.dndUntil || Date.parse(me.dndUntil) > now);
}

export interface MessageSoundCheck {
  /** Settings > Notifications > "Play a sound for new messages" on this device. */
  enabled: boolean;
  /** Your own message (from any of your devices). */
  own: boolean;
  /** The server says your settings want a notification for it. */
  notify: boolean;
  /** You're looking at the chat it was sent in. */
  viewingChat: boolean;
  /** The page is on screen (not a background tab, minimized, or a phone app in the background). */
  visible: boolean;
  /** The window has focus. */
  focused: boolean;
  /** Inside the PC app, which shows a notification with the system's sound when its window isn't in front. */
  desktopApp: boolean;
}

/** Whether the open app should play a sound for a new message. */
export function shouldPlayMessageSound(c: MessageSoundCheck): boolean {
  if (!c.enabled || c.own || !c.notify) return false;
  // In the background a notification (with its own sound) takes over.
  if (!c.visible) return false;
  if (c.desktopApp && !c.focused) return false;
  // The chat in front of you shows the message already.
  if (c.viewingChat && c.focused) return false;
  return true;
}

/**
 * Lets a sound through at most once every `gapMs` overall and once every `perChatMs` per chat,
 * so a busy channel or a pasted wall of messages plays once instead of for every message.
 */
export class SoundGate {
  private lastAny = -Infinity;
  private readonly lastChat = new Map<number, number>();
  private readonly gapMs: number;
  private readonly perChatMs: number;
  constructor(gapMs = 1000, perChatMs = 4000) {
    this.gapMs = gapMs;
    this.perChatMs = perChatMs;
  }

  allow(conversationId: number, now = Date.now()): boolean {
    const prev = this.lastChat.get(conversationId) ?? -Infinity;
    if (now - this.lastAny < this.gapMs || now - prev < this.perChatMs) return false;
    this.lastAny = now;
    this.lastChat.set(conversationId, now);
    return true;
  }
}

const gate = new SoundGate();
const inDesktopApp = () => typeof window !== "undefined" && !!(window as { dendrop?: unknown }).dendrop;

/**
 * Plays the message sound (or the brighter mention sound) if it should play. `check` leaves out
 * what's read from the page and device here.
 */
export function messageSound(conversationId: number, check: Pick<MessageSoundCheck, "own" | "notify" | "viewingChat">, mentioned: boolean): void {
  const prefs = loadAudio();
  const play = shouldPlayMessageSound({
    ...check,
    enabled: prefs.messageSounds,
    visible: document.visibilityState === "visible",
    focused: document.hasFocus(),
    desktopApp: inDesktopApp(),
  });
  if (play && gate.allow(conversationId)) playSound(mentioned ? "mention" : "message", prefs);
}
