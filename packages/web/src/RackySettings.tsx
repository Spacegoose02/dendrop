import { useState, useSyncExternalStore } from "react";
import type { Me } from "@dendrop/shared";
import { rackyAddress, sendToRacky, setRackyAddress, subscribeRacky, validRackyAddress } from "./racky.ts";

/** The saved Racky address on this device, kept up to date (null when none). */
export function useRackyAddress(): string | null {
  return useSyncExternalStore(subscribeRacky, rackyAddress);
}

/** Settings → Racky: paste your Racky chat address, test it, or forget it. */
export function RackySection({ me }: { me: Me }) {
  const saved = useRackyAddress();
  const [draft, setDraft] = useState(saved ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const trimmed = draft.trim();
  const valid = validRackyAddress(trimmed);

  const save = () => {
    setError(null);
    if (!valid) {
      setError("That doesn't look like a Racky chat address. It starts with https:// and has /api/capture/chat/ in it.");
      return;
    }
    setRackyAddress(trimmed);
    setStatus("Saved on this device.");
  };

  const test = async () => {
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      const reply = await sendToRacky(trimmed, { text: "Test from Dendrop", author: me.displayName });
      setStatus(`Racky says: ${reply.text || reply.title || "saved"}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3>Racky</h3>
      <p className="muted small">
        Send any message to your Racky notes with <strong>Save to Racky</strong> in the bar that shows when you hover a message (or tap it on a phone). It works in
        encrypted chats too: this device sends the text and files straight to Racky, so your Dendrop server never sees them.
      </p>
      <p className="muted small">
        In Racky, open Settings → Capture → Chat apps → <strong>New chat address</strong> and paste the address here. Treat it like a password: anyone with it can add notes.
        It's kept only on this device and never shared with anyone in Dendrop, so add it on each device you use.
      </p>
      <label>
        Racky chat address
        <input
          type="url"
          value={draft}
          placeholder="https://notes.example.com/api/capture/chat/rkc_..."
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setDraft(e.target.value);
            setStatus(null);
            setError(null);
          }}
        />
      </label>
      {error && <p className="error small">{error}</p>}
      <div className="account-save">
        <button className="primary" disabled={!trimmed || trimmed === saved} onClick={save}>
          Save
        </button>
        <button disabled={!valid || busy} onClick={() => void test()}>
          {busy ? "Testing…" : "Test"}
        </button>
        {saved && (
          <button
            className="ghost danger"
            onClick={() => {
              setRackyAddress(null);
              setDraft("");
              setStatus("Forgotten on this device.");
            }}
          >
            Remove
          </button>
        )}
        {status && <span className="muted small">{status}</span>}
      </div>
    </section>
  );
}
