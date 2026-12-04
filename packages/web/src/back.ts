import { useEffect, useRef, useState } from "react";

/**
 * Android's Back button (or back gesture). Dialogs, popovers, Settings and the phone layout's
 * chat pane say what Back does while they're showing, and Back undoes the one that opened last.
 * The Android app asks the page first (window.dendropBack) and only goes back a page, or sends
 * the app to the background, when nothing here took it.
 */

const stack: { current: () => void }[] = [];

/** Runs the newest Back handler. True when there was one. */
export function handleBack(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  top.current();
  return true;
}

/** While `active`, Back calls `onBack` (unless something opened later takes it first). */
export function useBack(active: boolean, onBack: () => void): void {
  const handler = useRef(onBack);
  handler.current = onBack;
  useEffect(() => {
    if (!active) return;
    const entry = handler;
    stack.push(entry);
    return () => {
      const i = stack.lastIndexOf(entry);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}

(window as { dendropBack?: () => boolean }).dendropBack = handleBack;

/** Phones show one column at a time (the 720px breakpoint in styles.css). */
export function usePhoneLayout(): boolean {
  const query = "(max-width: 720px)";
  const [phone, setPhone] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}
