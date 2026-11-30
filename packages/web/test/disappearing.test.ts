import assert from "node:assert/strict";
import { test } from "node:test";
import { disappearLabel, hasDisappeared } from "../src/disappear.ts";

test("timers are named, and anything else is off", () => {
  assert.equal(disappearLabel(3600), "1 hour");
  assert.equal(disappearLabel(86400), "1 day");
  assert.equal(disappearLabel(null), "Off");
  assert.equal(disappearLabel(123), "Off");
});

test("a message is hidden once its timer runs out, or once it's been deleted that way", () => {
  const at = Date.parse("2026-12-01T10:00:00Z");
  assert.equal(hasDisappeared({ expiresAt: null, deleted: false }, at), false);
  assert.equal(hasDisappeared({ expiresAt: null, deleted: true }, at), false, "a plain deleted message still shows as deleted");
  assert.equal(hasDisappeared({ expiresAt: "2026-12-01T10:00:01Z", deleted: false }, at), false);
  assert.equal(hasDisappeared({ expiresAt: "2026-12-01T10:00:00Z", deleted: false }, at), true);
  assert.equal(hasDisappeared({ expiresAt: "2026-12-02T10:00:00Z", deleted: true }, at), true);
});
