import { expect, test, type Page } from "@playwright/test";
import { befriend, composer, openConversation, openDm, signUp } from "./helpers.ts";

// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");

async function sendPicture(page: Page, name: string): Promise<void> {
  await page.locator('input[type="file"]').first().setInputFiles({ name, mimeType: "image/png", buffer: PNG });
  await composer(page).press("Enter");
}

/** Clicking a picture someone sent opens it full size in the app, not in a new window. */
async function opensInApp(page: Page, name: string): Promise<void> {
  const popups: Page[] = [];
  page.context().on("page", (p) => popups.push(p));
  await page.locator(".attachment-image", { has: page.getByAltText(name) }).click();
  const viewer = page.getByRole("dialog", { name });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByAltText(name)).toBeVisible();
  await expect(viewer.getByRole("link", { name: "Download" })).toBeVisible();
  expect(popups).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
}

test("a picture someone sends opens full size in the app", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await sendPicture(ana.page, "raccoon.png");

  await openConversation(ben, ana.username);
  await opensInApp(ben.page, "raccoon.png");
});

test("an encrypted picture opens full size in the app", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await sendPicture(ana.page, "secret-raccoon.png");

  await openConversation(ben, ana.username);
  await opensInApp(ben.page, "secret-raccoon.png");
});
