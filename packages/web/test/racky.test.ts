import assert from "node:assert/strict";
import { test } from "node:test";
import { RACKY_MAX_FILE, rackyFiles, sendToRacky, toBase64, validRackyAddress, type RackySource } from "../src/racky.ts";

test("validRackyAddress takes only http(s) Racky chat addresses", () => {
  assert.equal(validRackyAddress("https://notes.example.com/api/capture/chat/rkc_abc123"), true);
  assert.equal(validRackyAddress("  http://192.168.1.5:8080/api/capture/chat/rkc_abc  "), true);
  assert.equal(validRackyAddress("https://notes.example.com/api/capture/chat/"), false);
  assert.equal(validRackyAddress("https://notes.example.com/api/notes"), false);
  assert.equal(validRackyAddress("javascript:alert(1)//api/capture/chat/x"), false);
  assert.equal(validRackyAddress("ftp://notes.example.com/api/capture/chat/rkc_x"), false);
  assert.equal(validRackyAddress("not a url"), false);
});

test("toBase64 matches Buffer for large inputs", () => {
  const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString("base64"));
});

test("rackyFiles skips files over 25 MB and sends at most 20", async () => {
  const file = (name: string, size: number): RackySource => ({ name, type: "text/plain", size, load: async () => new Blob(["hi"], { type: "text/plain" }) });
  const big = file("big.bin", RACKY_MAX_FILE + 1);
  const { files, skipped } = await rackyFiles([big, ...Array.from({ length: 22 }, (_, i) => file(`f${i}.txt`, 2))]);
  assert.equal(files.length, 20);
  assert.equal(skipped, 3);
  assert.deepEqual(files[0], { filename: "f0.txt", contentType: "text/plain", content: Buffer.from("hi").toString("base64") });
});

test("sendToRacky posts JSON without credentials and reports Racky's errors", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const ok = (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({ ok: true, id: "n1", url: "https://notes.example.com/n/n1", text: "Saved" }), { status: 201 });
  }) as unknown as typeof fetch;
  const reply = await sendToRacky("https://r.example/api/capture/chat/rkc_1", { text: "hello", author: "Sam" }, ok);
  assert.equal(reply.text, "Saved");
  assert.equal(seen!.init.credentials, "omit");
  assert.deepEqual(JSON.parse(seen!.init.body as string), { text: "hello", author: "Sam" });

  const no = (async () => new Response(JSON.stringify({ error: "not_found", message: "unknown chat address" }), { status: 404 })) as unknown as typeof fetch;
  await assert.rejects(sendToRacky("https://r.example/api/capture/chat/rkc_1", { text: "x", author: "y" }, no), /unknown chat address/);

  const down = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  await assert.rejects(sendToRacky("https://r.example/api/capture/chat/rkc_1", { text: "x", author: "y" }, down), /Couldn't reach Racky/);
});
