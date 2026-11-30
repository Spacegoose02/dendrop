import { expect, test } from "@playwright/test";
import { befriend, message, openConversation, openDm, reload, send, signUp } from "./helpers.ts";

test("friends chat in a DM, live both ways", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);

  await openDm(ana, ben);
  await send(ana.page, "Hi Ben, dinner at 6?");
  await expect(message(ana.page, "Hi Ben, dinner at 6?")).toBeVisible();

  // The chat shows up in Ben's list as it arrives, and opens with the message in it.
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Hi Ben, dinner at 6?")).toBeVisible();

  await send(ben.page, "Sounds good 🦝");
  await expect(message(ana.page, "Sounds good 🦝")).toBeVisible();
});

test("history is there after a reload", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await send(ana.page, "Remember the trash bins");

  await reload(ben);
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Remember the trash bins")).toBeVisible();
});
