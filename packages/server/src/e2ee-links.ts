import { randomInt } from "node:crypto";
import type { DeviceLink, SealedAccountKey } from "@dendrop/shared";
import { now, tx, type Db } from "./db.js";
import { HttpError } from "./errors.js";

/** How long a new device's request to be added stays open. */
export const LINK_TTL_MS = 10 * 60_000;
/** Open requests per account, so nobody piles them up. */
const MAX_OPEN = 5;
/** Letters that can't be misread for each other (no I, L, O, U). Shared with the client's codes. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

interface LinkRow {
  id: string;
  user_id: number;
  public_key: string;
  sealed: string | null;
  created_at: string;
  expires_at: string;
}

const isP256 = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{87}$/.test(s) && s.startsWith("B");
const isB64 = (s: unknown, min: number, max: number): s is string => typeof s === "string" && s.length >= min && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s);

/**
 * Adding a device by QR code (docs/ENCRYPTION.md). Only the account's own sessions can see or
 * answer its requests; the server never sees the account key, only a copy sealed to the new
 * device's one-time key.
 */
export class DeviceLinkRepo {
  constructor(private readonly db: Db) {}

  private prune(): void {
    this.db.prepare("DELETE FROM e2ee_links WHERE expires_at <= ?").run(now());
  }

  private row(userId: number, id: string): LinkRow {
    this.prune();
    const r = this.db.prepare("SELECT * FROM e2ee_links WHERE user_id = ? AND id = ?").get(userId, String(id).toUpperCase()) as LinkRow | undefined;
    if (!r) throw new HttpError(404, "That code has expired or was already used. Start again on the new device.");
    return r;
  }

  private view(r: LinkRow): DeviceLink {
    return { id: r.id, publicKey: r.public_key, sealed: r.sealed ? (JSON.parse(r.sealed) as SealedAccountKey) : null, expiresAt: r.expires_at };
  }

  /** A new device asks to be added: its one-time public key, and a short id for its code. */
  create(userId: number, publicKey: unknown): DeviceLink {
    if (!isP256(publicKey)) throw new HttpError(400, "That isn't a P-256 public key");
    this.prune();
    return tx(this.db, () => {
      const open = Number((this.db.prepare("SELECT COUNT(*) AS n FROM e2ee_links WHERE user_id = ?").get(userId) as { n: number }).n);
      if (open >= MAX_OPEN) throw new HttpError(429, "Too many devices are waiting to be added. Wait 10 minutes, or finish one first.");
      let id = "";
      do id = Array.from({ length: 4 }, () => ALPHABET.charAt(randomInt(ALPHABET.length))).join("");
      while (this.db.prepare("SELECT 1 FROM e2ee_links WHERE user_id = ? AND id = ?").get(userId, id));
      const created = now();
      const expires = new Date(Date.parse(created) + LINK_TTL_MS).toISOString();
      this.db.prepare("INSERT INTO e2ee_links (id, user_id, public_key, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(id, userId, publicKey, created, expires);
      return this.view(this.row(userId, id));
    });
  }

  get(userId: number, id: string): DeviceLink {
    return this.view(this.row(userId, id));
  }

  /** A device that's already unlocked answers with the account key sealed to the new device. */
  approve(userId: number, id: string, sealed: unknown): DeviceLink {
    const s = (sealed ?? {}) as Partial<SealedAccountKey>;
    if (!isP256(s.epk) || !isB64(s.iv, 16, 16) || !isB64(s.ciphertext, 100, 400)) throw new HttpError(400, "That isn't a sealed key");
    const r = this.row(userId, id);
    if (r.sealed) throw new HttpError(409, "That device was already added");
    this.db
      .prepare("UPDATE e2ee_links SET sealed = ? WHERE user_id = ? AND id = ?")
      .run(JSON.stringify({ epk: s.epk, iv: s.iv, ciphertext: s.ciphertext } satisfies SealedAccountKey), userId, r.id);
    return this.view(this.row(userId, r.id));
  }

  /** Done (collected) or given up on. */
  remove(userId: number, id: string): void {
    this.db.prepare("DELETE FROM e2ee_links WHERE user_id = ? AND id = ?").run(userId, String(id).toUpperCase());
  }

  /** Resetting encryption cancels any adds in flight: they'd carry the old key. */
  removeAll(userId: number): void {
    this.db.prepare("DELETE FROM e2ee_links WHERE user_id = ?").run(userId);
  }
}
