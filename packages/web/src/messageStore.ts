import type { Message, WrappedKey } from "@dendrop/shared";
import { inInstalledApp } from "./appPlatform.ts";

/**
 * Recent messages kept on this device, so chats open at once and can be read offline.
 *
 * Messages are kept exactly as the server sent them: end-to-end encrypted ones stay encrypted
 * with their conversation key. On top of that, every record is sealed with a device key, an
 * AES-GCM key made here that can't be exported, so the files on disk don't hold readable text.
 * The newest {@link KEEP_PER_CHAT} messages of each chat are kept. Signing out, or turning
 * "Keep messages on this device" off, deletes all of it.
 *
 * On by default in the PC and phone apps; off by default in a browser, which is often a shared
 * computer.
 */

/** How many of the newest messages are kept per chat. */
export const KEEP_PER_CHAT = 300;

const DB_NAME = "dendrop-messages";
const PREF = "dendrop.keepMessages";

/** Whether this device keeps messages: the person's choice, else on in the apps and off in browsers. */
export function keepingMessages(): boolean {
  try {
    const v = localStorage.getItem(PREF);
    if (v === "on") return true;
    if (v === "off") return false;
  } catch {
    /* storage off: fall through to the default */
  }
  return inInstalledApp() && typeof indexedDB !== "undefined";
}

/** Turns keeping messages on this device on or off; off deletes what was kept. */
export async function setKeepingMessages(on: boolean): Promise<void> {
  try {
    localStorage.setItem(PREF, on ? "on" : "off");
  } catch {
    /* can't remember the choice */
  }
  if (!on) await clearMessages();
}

interface SealedRecord {
  id: number;
  conversationId: number;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

interface DeviceKey {
  /** Whose messages these are: another account signing in here starts afresh. */
  userId: number;
  key: CryptoKey;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let deviceKey: Promise<CryptoKey | null> | null = null;
let ownerId: number | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore("device");
      db.createObjectStore("messages", { keyPath: "id" }).createIndex("byChat", ["conversationId", "id"]);
      // Each chat's conversation keys, as the server sent them: wrapped to your own key, so only
      // your unlocked identity opens them. Kept so encrypted messages open offline too.
      db.createObjectStore("keys");
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab deleting the database (signing out) closes it here too.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
        deviceKey = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Saved messages are busy in another window"));
  }).catch((err: unknown) => {
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Aborted"));
  });

const result = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

/** Says whose messages are kept here; call once signed in. Another account's are deleted. */
export function setMessageStoreOwner(userId: number): void {
  if (ownerId === userId) return;
  ownerId = userId;
  deviceKey = null;
}

/** The device key for the signed-in account, made the first time. Null when keeping is off or impossible. */
function key(): Promise<CryptoKey | null> {
  if (!keepingMessages() || ownerId === null || typeof crypto?.subtle === "undefined") return Promise.resolve(null);
  const userId = ownerId;
  deviceKey ??= (async () => {
    const db = await openDb();
    const found = await result(db.transaction("device").objectStore("device").get("key") as IDBRequest<DeviceKey | undefined>);
    if (found?.userId === userId) return found.key;
    // A different account, or nothing yet: start afresh.
    const fresh: DeviceKey = { userId, key: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) };
    const tx = db.transaction(["device", "messages", "keys"], "readwrite");
    tx.objectStore("messages").clear();
    tx.objectStore("keys").clear();
    tx.objectStore("device").put(fresh, "key");
    await done(tx);
    return fresh.key;
  })().catch(() => {
    deviceKey = null;
    return null;
  });
  return deviceKey;
}

const aad = (id: number, conversationId: number) => new TextEncoder().encode(`dendrop:kept:${conversationId}:${id}`);

/** Keeps messages from the server (a page of history, or one that just arrived or changed). */
export async function keepMessages(messages: Message[]): Promise<void> {
  if (messages.length === 0) return;
  try {
    const k = await key();
    if (!k) return;
    const sealed: SealedRecord[] = [];
    for (const m of messages) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(m.id, m.conversationId) }, k, new TextEncoder().encode(JSON.stringify(m)));
      sealed.push({ id: m.id, conversationId: m.conversationId, iv, data });
    }
    const db = await openDb();
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    for (const r of sealed) store.put(r);
    for (const cid of new Set(sealed.map((r) => r.conversationId))) trim(store, cid);
    await done(tx);
  } catch {
    // Keeping is a convenience: the chat still works from the server.
  }
}

/** Drops all but the newest KEEP_PER_CHAT messages of a chat. */
function trim(store: IDBObjectStore, conversationId: number): void {
  let seen = 0;
  const req = store.index("byChat").openKeyCursor(chatRange(conversationId), "prev");
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    seen += 1;
    if (seen > KEEP_PER_CHAT) store.delete(cursor.primaryKey);
    cursor.continue();
  };
}

const chatRange = (conversationId: number) => IDBKeyRange.bound([conversationId, -Infinity], [conversationId, Infinity]);

/** The newest kept messages of a chat, oldest first, as the server sent them. Empty when none. */
export async function keptMessages(conversationId: number, limit: number): Promise<Message[]> {
  try {
    const k = await key();
    if (!k) return [];
    const db = await openDb();
    const store = db.transaction("messages").objectStore("messages");
    const records: SealedRecord[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = store.index("byChat").openCursor(chatRange(conversationId), "prev");
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || records.length >= limit) return resolve();
        records.push(cursor.value as SealedRecord);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    const out: Message[] = [];
    for (const r of records.reverse()) {
      try {
        const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv, additionalData: aad(r.id, r.conversationId) }, k, r.data);
        out.push(JSON.parse(new TextDecoder().decode(plain)) as Message);
      } catch {
        /* a record that doesn't open is skipped */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Keeps a chat's wrapped conversation keys (from GET /api/conversations/:id/keys). */
export async function keepKeys(conversationId: number, wrapped: WrappedKey[]): Promise<void> {
  try {
    if (!(await key())) return;
    const tx = (await openDb()).transaction("keys", "readwrite");
    tx.objectStore("keys").put(wrapped, conversationId);
    await done(tx);
  } catch {
    /* only needed offline */
  }
}

/** A chat's kept wrapped keys, or null when none are kept. */
export async function keptKeys(conversationId: number): Promise<WrappedKey[] | null> {
  try {
    if (!(await key())) return null;
    const found = await result((await openDb()).transaction("keys").objectStore("keys").get(conversationId) as IDBRequest<WrappedKey[] | undefined>);
    return Array.isArray(found) ? found : null;
  } catch {
    return null;
  }
}

/** Deletes everything kept on this device (signing out, or turning keeping off). */
export async function clearMessages(): Promise<void> {
  deviceKey = null;
  if (typeof indexedDB === "undefined") return;
  const db = await dbPromise?.catch(() => null);
  db?.close();
  dbPromise = null;
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}
