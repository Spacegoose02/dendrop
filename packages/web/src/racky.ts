/**
 * Save to Racky: sends a message (and its files) to the person's own Racky notes app.
 *
 * The person pastes their Racky chat address (`https://notes.example.com/api/capture/chat/rkc_...`)
 * in Settings → Racky. That address is a secret, so it's kept only on this device (Dendrop has no
 * per-person settings store on the server, and it never needs to see it). The request goes
 * straight from this device to Racky, which answers CORS for any origin, without cookies.
 */

const KEY = "dendrop.rackyAddress";
const listeners = new Set<() => void>();

/** Files bigger than this are left out, and at most this many are sent (Racky's own limits). */
export const RACKY_MAX_FILE = 25 * 1024 * 1024;
export const RACKY_MAX_FILES = 20;

/** Whether this looks like a Racky chat address: http(s), with /api/capture/chat/ and a token after it. */
export function validRackyAddress(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  return (u.protocol === "https:" || u.protocol === "http:") && /\/api\/capture\/chat\/[^/]+\/?$/.test(u.pathname);
}

export function rackyAddress(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

/** Saves (or with null, forgets) the address on this device. */
export function setRackyAddress(address: string | null): void {
  try {
    if (address) localStorage.setItem(KEY, address.trim());
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the button just stays hidden */
  }
  for (const fn of listeners) fn();
}

export function subscribeRacky(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = (e: StorageEvent) => e.key === KEY && fn();
  addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    removeEventListener("storage", onStorage);
  };
}

export interface RackyFile {
  filename: string;
  contentType: string;
  /** Base64. */
  content: string;
}

export interface RackyPayload {
  text: string;
  author: string;
  channel?: string;
  url?: string;
  attachments?: RackyFile[];
}

export interface RackyReply {
  ok?: boolean;
  id?: string;
  title?: string;
  url?: string;
  text?: string;
}

/** A file to send: its name, type and size, and how to get its (decrypted) bytes. */
export interface RackySource {
  name: string;
  type: string;
  size: number;
  load: () => Promise<Blob>;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Loads the files that fit Racky's limits. Returns them and how many were left out. */
export async function rackyFiles(sources: RackySource[]): Promise<{ files: RackyFile[]; skipped: number }> {
  const fit = sources.filter((f) => f.size <= RACKY_MAX_FILE).slice(0, RACKY_MAX_FILES);
  const files: RackyFile[] = [];
  for (const f of fit) {
    const blob = await f.load();
    if (blob.size > RACKY_MAX_FILE) continue;
    files.push({ filename: f.name, contentType: f.type || blob.type || "application/octet-stream", content: toBase64(new Uint8Array(await blob.arrayBuffer())) });
  }
  return { files, skipped: sources.length - files.length };
}

/** Posts to the Racky address. Throws with Racky's own message when it says no. */
export async function sendToRacky(address: string, payload: RackyPayload, fetcher: typeof fetch = fetch): Promise<RackyReply> {
  let res: Response;
  try {
    res = await fetcher(address, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      credentials: "omit",
      mode: "cors",
    });
  } catch {
    throw new Error("Couldn't reach Racky. Check the address in Settings → Racky.");
  }
  const body = (await res.json().catch(() => null)) as (RackyReply & { message?: string }) | null;
  if (!res.ok) throw new Error(`Racky said no: ${body?.message ?? `error ${res.status}`}`);
  return body ?? {};
}
