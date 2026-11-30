import { expect, test } from "@playwright/test";
import { befriend, message, openConversation, openDm, send, signIn, signUp } from "./helpers.ts";

test("encrypted DMs: readable by both, only ciphertext on the server, readable on a new device", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);

  await openDm(ana, ben);
  const secret = "The spare key is under the blue pot";
  await send(ana.page, secret);
  await expect(message(ana.page, secret)).toBeVisible();
  await expect(ana.page.locator(".lock-badge")).toBeVisible();

  await openConversation(ben, ana.username);
  await expect(message(ben.page, secret)).toBeVisible();

  // What the server hands out is ciphertext: ask the API directly, as Ben.
  const raw = await ben.page.evaluate(async () => {
    const list = (await (await fetch("/api/conversations")).json()) as { id: number; isNotes: boolean }[];
    const dm = list.find((c) => !c.isNotes)!;
    return await (await fetch(`/api/conversations/${dm.id}/messages`)).text();
  });
  expect(raw).not.toContain(secret);
  expect(raw).toMatch(/"keyVersion":\d+/);

  // Ben on a new device: locked until he types his passphrase, then the history reads.
  const benPhone = await signIn(browser, ben.username, "ben's chat passphrase");
  await openConversation(benPhone, ana.username);
  await expect(message(benPhone.page, secret)).toBeVisible();
});

test("a wrong passphrase doesn't unlock messages", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "the right passphrase");
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await page.getByLabel("Username").fill(ana.username);
  await page.getByLabel("Password").fill("raccoons-wash-their-food");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Chat passphrase").fill("the wrong passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.locator(".error").first()).toBeVisible();
  await expect(page.getByLabel("Chat passphrase")).toBeVisible();
});
