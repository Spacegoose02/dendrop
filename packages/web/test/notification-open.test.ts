import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatServer, Conversation, Thread } from "@dendrop/shared";
import { cleanTarget, viewForTarget } from "../src/notificationOpen.ts";

const dm = { id: 7 } as Conversation;
const server = { id: 3, channels: [{ id: 11, conversationId: 40 }, { id: 12, conversationId: 41 }] } as unknown as ChatServer;
const thread = { id: 5, serverId: 3, channelId: 12, conversationId: 90 } as Thread;
const lists = { conversations: [dm], servers: [server], threads: { 5: thread } };

test("a DM or group chat notification opens that chat", () => {
  assert.deepEqual(viewForTarget({ conversationId: 7 }, lists), { kind: "conversation", id: 7 });
});

test("a server channel notification opens the channel", () => {
  assert.deepEqual(viewForTarget({ conversationId: 41 }, lists), { kind: "channel", serverId: 3, channelId: 12 });
});

test("a thread notification opens the thread beside its channel", () => {
  assert.deepEqual(viewForTarget({ conversationId: 90 }, lists), { kind: "channel", serverId: 3, channelId: 12, threadId: 5 });
});

test("a friend request notification opens Friends", () => {
  assert.deepEqual(viewForTarget({ friends: true }, lists), { kind: "friends" });
});

test("an unknown conversation opens nothing (the app just comes to the front)", () => {
  assert.equal(viewForTarget({ conversationId: 999 }, lists), null);
  // A thread in a server you've left.
  assert.equal(viewForTarget({ conversationId: 90 }, { ...lists, servers: [] }), null);
});

test("only well-formed targets are taken", () => {
  assert.deepEqual(cleanTarget({ conversationId: 7 }), { conversationId: 7 });
  assert.deepEqual(cleanTarget({ friends: true }), { friends: true });
  for (const bad of [null, undefined, "7", {}, { conversationId: "7" }, { conversationId: -1 }, { conversationId: 1.5 }, { friends: "yes" }]) {
    assert.equal(cleanTarget(bad), null);
  }
});
