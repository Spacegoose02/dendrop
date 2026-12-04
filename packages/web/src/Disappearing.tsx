import { useEffect, useRef, useState } from "react";
import { DISAPPEAR_AFTER, type Conversation } from "@dendrop/shared";
import { api } from "./api.ts";
import { useBack } from "./back.ts";
import { disappearLabel } from "./disappear.ts";

/** The ⏳ menu in a DM's header: pick how long new messages last, for everyone in the chat. */
export function DisappearingMenu({ conversation }: { conversation: Conversation }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useBack(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    addEventListener("mousedown", close);
    addEventListener("keydown", esc);
    return () => {
      removeEventListener("mousedown", close);
      removeEventListener("keydown", esc);
    };
  }, [open]);

  const current = conversation.disappearAfter ?? null;
  const pick = async (seconds: number | null) => {
    setError(null);
    try {
      // The chat's new state arrives over the gateway for everyone in it.
      await api(`/api/conversations/${conversation.id}/disappearing`, { method: "PUT", body: { seconds } });
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const choices: { seconds: number | null; label: string }[] = [{ seconds: null, label: "Off" }, ...DISAPPEAR_AFTER];

  return (
    <div className="notify-menu-wrap" ref={ref}>
      <button
        className={`ghost icon ${current ? "active" : ""}`}
        onClick={() => setOpen(!open)}
        title={current ? `Disappearing messages: ${disappearLabel(current)}` : "Disappearing messages"}
        aria-label="Disappearing messages"
        aria-expanded={open}
      >
        ⏳
      </button>
      {open && (
        <div className="notify-menu" role="menu">
          <div className="section-label">Disappearing messages</div>
          <p className="muted small disappear-note">New messages are deleted for everyone this long after they're sent. Anyone in the chat can change it.</p>
          {choices.map((c) => (
            <button key={c.label} role="menuitemradio" aria-checked={current === c.seconds} className={`ghost ${current === c.seconds ? "active" : ""}`} onClick={() => void pick(c.seconds)}>
              <strong>{c.label}</strong>
            </button>
          ))}
          {error && <p className="error small">{error}</p>}
        </div>
      )}
    </div>
  );
}
