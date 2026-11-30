import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import qrcode from "qrcode-generator";
import type { Me } from "@dendrop/shared";
import { approveLink, canAddDevices, requestLink, type Identity, type PendingLink } from "./e2ee.ts";

/** A QR code drawn as an SVG, dark on white so any camera reads it whatever the theme. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const path = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    return { d, size: n + 8 };
  }, [text]);
  return (
    <svg className="qr-code" viewBox={`0 0 ${path.size} ${path.size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={path.size} height={path.size} fill="#fff" />
      <path d={path.d} fill="#000" />
    </svg>
  );
}

/** On a new device: shows a code for one of your unlocked devices to approve, then waits for the key. */
export function LinkRequest({ me, onDone, onBack }: { me: Me; onDone: (identity: Identity) => void; onBack: () => void }) {
  const [pending, setPending] = useState<PendingLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    const stop = new AbortController();
    setPending(null);
    setError(null);
    void (async () => {
      try {
        const p = await requestLink(me.id);
        if (stop.signal.aborted) return;
        setPending(p);
        const expiry = setTimeout(() => stop.abort(), Math.max(0, new Date(p.expiresAt).getTime() - Date.now()));
        try {
          const identity = await p.wait(stop.signal);
          done.current(identity);
        } finally {
          clearTimeout(expiry);
        }
      } catch (err) {
        const message = (err as Error).message;
        setError(message === "Stopped" ? "That code ran out. Make a new one." : message);
      }
    })();
    return () => stop.abort();
  }, [me.id, attempt]);

  return (
    <div className="encryption-form device-link">
      <p>
        On a phone or PC where your messages are already unlocked, open <b>Settings, Encryption, Add a device</b>, then scan this code or
        type the letters under it.
      </p>
      {pending && !error && (
        <>
          <QrCode text={pending.qr} label="Code to add this device" />
          <p className="link-code" aria-label="Code to type">
            <code>{pending.code}</code>
          </p>
          <p className="muted small">Waiting for your other device… The code works for 10 minutes.</p>
        </>
      )}
      {!pending && !error && <p className="muted small">Making a code…</p>}
      {error && (
        <>
          <p className="error">{error}</p>
          <button type="button" className="primary wide" onClick={() => setAttempt((n) => n + 1)}>
            Make a new code
          </button>
        </>
      )}
      <div className="encryption-links">
        <button type="button" className="link" onClick={onBack}>
          Use my passphrase instead
        </button>
      </div>
    </div>
  );
}

/** On an unlocked device: approves a new one by scanning its QR code or typing its code. */
export function AddDevice({ me, onClose }: { me: Me; onClose: () => void }) {
  const [able, setAble] = useState<boolean | null>(null);
  const [code, setCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);

  useEffect(() => {
    void canAddDevices(me.id).then(setAble);
  }, [me.id]);

  const approve = async (input: string) => {
    setError(null);
    setBusy(true);
    try {
      await approveLink(me.id, input);
      setAdded(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void approve(code);
  };

  if (added) {
    return (
      <div className="encryption-form">
        <p>Done. Your other device can read your encrypted messages now.</p>
        <button className="primary wide" onClick={onClose}>
          Close
        </button>
      </div>
    );
  }

  if (able === false) {
    return (
      <div className="encryption-form">
        <p>This device was unlocked before adding devices existed. Unlock it once more with your chat passphrase (Reset is not needed), then it can add others.</p>
        <button className="primary wide" onClick={onClose}>
          OK
        </button>
      </div>
    );
  }

  return (
    <form className="encryption-form device-link" onSubmit={submit}>
      <p className="warning">Only add a device you're holding right now. It will be able to read all your encrypted messages.</p>
      <p>On the new device, sign in and pick <b>Use another device</b> when it asks for your passphrase. Then scan its code here, or type it.</p>
      {scanning ? (
        <Scanner
          onCode={(text) => {
            setScanning(false);
            setCode(text.replace(/^DENDROP-LINK:/, ""));
            void approve(text);
          }}
          onError={(message) => {
            setScanning(false);
            setError(message);
          }}
        />
      ) : (
        <button type="button" className="wide" onClick={() => setScanning(true)}>
          Scan its QR code
        </button>
      )}
      <label>
        Or type its code
        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="4K7Q-M2XR-9PDA" autoComplete="off" spellCheck={false} />
      </label>
      {error && <p className="error">{error}</p>}
      <button className="primary wide" disabled={busy || able === null || !code.trim()}>
        {busy ? "Adding…" : "Add this device"}
      </button>
    </form>
  );
}

/** Reads QR codes from the camera until it finds a Dendrop one. */
function Scanner({ onCode, onError }: { onCode: (text: string) => void; onError: (message: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const handlers = useRef({ onCode, onError });
  handlers.current = { onCode, onError };

  useEffect(() => {
    let stream: MediaStream | null = null;
    let frame = 0;
    let stopped = false;
    void (async () => {
      try {
        const [{ default: jsQR }, media] = await Promise.all([import("jsqr"), navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } })]);
        stream = media;
        if (stopped) return media.getTracks().forEach((t) => t.stop());
        const v = video.current!;
        v.srcObject = media;
        await v.play();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        const look = () => {
          if (stopped) return;
          if (v.videoWidth) {
            canvas.width = v.videoWidth;
            canvas.height = v.videoHeight;
            ctx.drawImage(v, 0, 0);
            const found = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" });
            if (found?.data.startsWith("DENDROP-LINK:")) return handlers.current.onCode(found.data);
          }
          frame = requestAnimationFrame(look);
        };
        look();
      } catch {
        if (!stopped) handlers.current.onError("The camera didn't start. Type the code instead.");
      }
    })();
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return <video ref={video} className="qr-scanner" muted playsInline aria-label="Camera view for scanning" />;
}
