import { expect, test } from "@playwright/test";
import { befriend, message, openConversation, openDm, send, signUp } from "./helpers.ts";

// Calls need a LiveKit server: CI downloads one and sets DENDROP_LIVEKIT_BIN (see README.md).
test.skip(!process.env.DENDROP_LIVEKIT_BIN, "Set DENDROP_LIVEKIT_BIN to a livekit-server binary to run the call tests");

test("an encrypted voice call rings, is answered, connects and hangs up", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);
  await openDm(ana, ben);
  // The call's key comes from the conversation's, which the first message makes.
  await send(ana.page, "Calling you now");
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Calling you now")).toBeVisible();

  await ana.page.getByRole("button", { name: "Voice call" }).click();
  await expect(ana.page.locator(".call-panel")).toBeVisible();

  await ben.page.getByRole("button", { name: "Answer", exact: true }).click();

  for (const p of [ana.page, ben.page]) {
    const panel = p.locator(".call-panel");
    await expect(panel.locator(".call-tiles > *")).toHaveCount(2);
    await expect(panel.getByText("🔒 End-to-end encrypted")).toBeVisible();
    await expect(panel.getByText(/Connecting…|Ringing…/)).toBeHidden();
  }

  await ana.page.getByRole("button", { name: "Hang up" }).click();
  await expect(ana.page.locator(".call-panel")).toBeHidden();
});

test("a call before anyone has written is still end-to-end encrypted", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);
  await openDm(ana, ben);

  await ana.page.getByRole("button", { name: "Voice call" }).click();
  await ben.page.getByRole("button", { name: "Answer", exact: true }).click();

  for (const p of [ana.page, ben.page]) {
    const panel = p.locator(".call-panel");
    await expect(panel.locator(".call-tiles > *")).toHaveCount(2);
    await expect(panel.getByText("🔒 End-to-end encrypted")).toBeVisible();
  }
  await ana.page.getByRole("button", { name: "Hang up" }).click();
});
