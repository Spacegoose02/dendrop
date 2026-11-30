import { expect, test } from "@playwright/test";
import { befriend, message, openConversation, openDm, PASSWORD, send, signUp } from "./helpers.ts";

test("a new device is added by code from one that's unlocked, without the passphrase", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);
  await openDm(ben, ana);
  const secret = "Meet at the old oak at noon";
  await send(ben.page, secret);
  await expect(message(ben.page, secret)).toBeVisible();

  // Ana signs in on a new device and asks to be added by another one.
  const phone = await (await browser.newContext()).newPage();
  await phone.goto("/");
  await phone.getByLabel("Username").fill(ana.username);
  await phone.getByLabel("Password").fill(PASSWORD);
  await phone.getByRole("button", { name: "Sign in", exact: true }).click();
  await phone.getByRole("button", { name: "Use another device" }).click();
  await expect(phone.getByRole("img", { name: "Code to add this device" })).toBeVisible();
  const code = (await phone.getByLabel("Code to type").textContent())!.trim();
  expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);

  // A wrong code is refused before anything is sent.
  const pc = ana.page;
  await pc.getByRole("button", { name: "Settings", exact: true }).click();
  await pc.getByRole("button", { name: "Encryption" }).click();
  await pc.getByRole("button", { name: "Add a device" }).click();
  const wrong = code.slice(0, 5) + (code[5] === "A" ? "B" : "A") + code.slice(6);
  await pc.getByLabel("Or type its code").fill(wrong);
  await pc.getByRole("button", { name: "Add this device" }).click();
  await expect(pc.getByText("That code doesn't match the device asking")).toBeVisible();

  await pc.getByLabel("Or type its code").fill(code.toLowerCase());
  await pc.getByRole("button", { name: "Add this device" }).click();
  await expect(pc.getByText("Your other device can read your encrypted messages now")).toBeVisible();

  // The phone unlocks by itself and reads the history.
  await expect(phone.getByRole("img", { name: "Code to add this device" })).toBeHidden({ timeout: 15_000 });
  await openConversation({ page: phone, username: ana.username }, ben.username);
  await expect(message(phone, secret)).toBeVisible();
});
