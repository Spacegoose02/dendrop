import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { describe, it } from "node:test";
import { CODE_ALPHABET, fingerprint, linkCode, linkQr, parseLinkCode } from "../src/linkCode.ts";

const publicKey = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return ecdh.getPublicKey().toString("base64url");
};

describe("device link codes", () => {
  it("fingerprints a key in 8 unambiguous letters, the same each time", async () => {
    const pk = publicKey();
    const fp = await fingerprint(pk);
    assert.match(fp, /^[0-9A-Z]{8}$/);
    assert.ok([...fp].every((c) => CODE_ALPHABET.includes(c)));
    assert.equal(await fingerprint(pk), fp);
    assert.notEqual(await fingerprint(publicKey()), fp);
  });

  it("reads back what it shows, typed or scanned", () => {
    const code = linkCode("4K7Q", "M2XR9PDA");
    assert.equal(code, "4K7Q-M2XR-9PDA");
    const want = { id: "4K7Q", fp: "M2XR9PDA" };
    assert.deepEqual(parseLinkCode(code), want);
    assert.deepEqual(parseLinkCode(linkQr("4K7Q", "M2XR9PDA")), want);
    assert.deepEqual(parseLinkCode(" 4k7q m2xr 9pda "), want);
  });

  it("forgives look-alike letters", () => {
    assert.deepEqual(parseLinkCode("O0IL-ABCD-EFGH"), { id: "0011", fp: "ABCDEFGH" });
    assert.deepEqual(parseLinkCode("UUUU-0000-0000"), { id: "VVVV", fp: "00000000" });
  });

  it("refuses codes of the wrong length", () => {
    assert.equal(parseLinkCode(""), null);
    assert.equal(parseLinkCode("4K7Q-M2XR-9PD"), null);
    assert.equal(parseLinkCode("4K7Q-M2XR-9PDA-X"), null);
  });
});
