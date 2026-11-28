import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { Me } from "@dendrop/shared";

// A stand-in for the browser's localStorage.
const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const { clearBoot, loadBoot, saveBoot, unreadList } = await import("../src/boot.ts");

const me = { id: 7, username: "rocky" } as unknown as Me;
beforeEach(() => store.clear());

test("nothing saved yet means nothing to show", () => {
  assert.equal(loadBoot(), null);
});

test("what was saved comes back for the next start", () => {
  const unread = unreadList(new Map([[3, { count: 2, mentions: 1 }]]));
  saveBoot({ me, friends: [], conversations: [], servers: [], server: null, rail: [], unread });
  const b = loadBoot();
  assert.equal(b?.me.id, 7);
  assert.deepEqual(b?.unread, [{ conversationId: 3, count: 2, mentions: 1 }]);
  assert.ok(b && b.savedAt > 0);
});

test("signing out clears it", () => {
  saveBoot({ me, friends: [], conversations: [], servers: [], server: null, rail: [], unread: [] });
  clearBoot();
  assert.equal(loadBoot(), null);
});

test("a damaged or old save is ignored", () => {
  store.set("dendrop.boot", "{not json");
  assert.equal(loadBoot(), null);
  store.set("dendrop.boot", JSON.stringify({ version: 0, me }));
  assert.equal(loadBoot(), null);
  store.set("dendrop.boot", JSON.stringify({ version: 1, me, friends: "x" }));
  assert.deepEqual(loadBoot()?.friends, []);
});
