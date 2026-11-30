import { useEffect, useState } from "react";
import { DISAPPEAR_AFTER, type Message } from "@dendrop/shared";

/** What a timer is called: "1 day", or "Off". */
export const disappearLabel = (seconds: number | null | undefined): string =>
  (seconds && DISAPPEAR_AFTER.find((o) => o.seconds === seconds)?.label) || "Off";

/**
 * Whether a message should be out of sight: its disappearing timer ran out (the server deletes it
 * within seconds, and this hides it straight away), or it's already been deleted that way.
 */
export const hasDisappeared = (m: Pick<Message, "expiresAt" | "deleted">, now: number): boolean =>
  !!m.expiresAt && (m.deleted || Date.parse(m.expiresAt) <= now);

/** The time, ticking every few seconds while any message in the list has a timer. */
export function useDisappearClock(messages: Pick<Message, "expiresAt">[]): number {
  const [now, setNow] = useState(() => Date.now());
  const timed = messages.some((m) => m.expiresAt);
  useEffect(() => {
    if (!timed) return;
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, [timed]);
  return now;
}
