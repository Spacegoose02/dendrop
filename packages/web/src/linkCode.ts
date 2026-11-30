// The short code a new device shows so one of yours can add it (docs/ENCRYPTION.md).
// Kept free of browser-only imports so it can be tested in Node.

/** Letters that can't be misread for each other; the server's link ids use the same ones. */
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const fromB64url = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/** 8 letters (40 bits) of a public key's SHA-256: in the code, so the server can't swap in its own key. */
export async function fingerprint(publicKey: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64url(publicKey)));
  let bits = 0n;
  for (const b of h.slice(0, 5)) bits = (bits << 8n) | BigInt(b);
  return Array.from({ length: 8 }, (_, i) => CODE_ALPHABET.charAt(Number((bits >> BigInt(35 - 5 * i)) & 31n))).join("");
}

/** The code a new device shows ("4K7Q-M2XR-9PDA"), from its request id and key fingerprint. */
export const linkCode = (id: string, fp: string) => `${id}-${fp.slice(0, 4)}-${fp.slice(4)}`;

/** What its QR code holds. */
export const linkQr = (id: string, fp: string) => `DENDROP-LINK:${id}${fp}`;

/** Reads a typed or scanned code back into its id and fingerprint, or null. Forgives case, spaces and look-alikes. */
export function parseLinkCode(input: string): { id: string; fp: string } | null {
  const clean = input
    .toUpperCase()
    .replace(/^\s*DENDROP-LINK:/, "")
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/U/g, "V");
  if (clean.length !== 12 || [...clean].some((c) => !CODE_ALPHABET.includes(c))) return null;
  return { id: clean.slice(0, 4), fp: clean.slice(4) };
}
