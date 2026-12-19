import assert from "node:assert/strict";
import { test } from "node:test";
import { dndOn, shouldPlayMessageSound, SoundGate, type MessageSoundCheck } from "../src/messageSound.ts";

const base: MessageSoundCheck = { enabled: true, own: false, notify: true, viewingChat: false, visible: true, focused: true, desktopApp: false };
const plays = (patch: Partial<MessageSoundCheck>) => shouldPlayMessageSound({ ...base, ...patch });

test("a message in another chat sounds while Dendrop is open", () => {
  assert.equal(plays({}), true);
  assert.equal(plays({ desktopApp: true }), true);
});

test("no sound when it's switched off, your own, or your 🔔 setting or Do Not Disturb says no", () => {
  assert.equal(plays({ enabled: false }), false);
  assert.equal(plays({ own: true }), false);
  assert.equal(plays({ notify: false }), false);
});

test("the chat you're looking at doesn't sound, unless the window is behind another", () => {
  assert.equal(plays({ viewingChat: true }), false);
  assert.equal(plays({ viewingChat: true, focused: false }), true);
});

test("in the background the notification's own sound takes over", () => {
  assert.equal(plays({ visible: false }), false);
  // The PC app shows a Windows notification (with its sound) whenever its window isn't focused.
  assert.equal(plays({ desktopApp: true, focused: false }), false);
});

test("bursts play once", () => {
  const gate = new SoundGate(1000, 4000);
  assert.equal(gate.allow(1, 0), true);
  assert.equal(gate.allow(2, 500), false, "too soon after any sound");
  assert.equal(gate.allow(2, 1200), true, "another chat after the gap");
  assert.equal(gate.allow(1, 2000), false, "same chat within 4 seconds");
  assert.equal(gate.allow(1, 4100), true);
});

test("Do Not Disturb with and without an end time", () => {
  assert.equal(dndOn({ presence: "dnd", dndUntil: null }), true);
  assert.equal(dndOn({ presence: "dnd", dndUntil: "2026-01-01T10:00:00Z" }, Date.parse("2026-01-01T09:00:00Z")), true);
  assert.equal(dndOn({ presence: "dnd", dndUntil: "2026-01-01T10:00:00Z" }, Date.parse("2026-01-01T11:00:00Z")), false);
  assert.equal(dndOn({ presence: "online" }), false);
});
