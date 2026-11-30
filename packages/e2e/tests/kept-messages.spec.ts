import { expect, test, type Page } from "@playwright/test";
import { befriend, message, openConversation, openDm, reload, send, signUp } from "./helpers.ts";

/** Makes the server's message history unreachable, as when the phone is offline. */
const cutOffHistory = (page: Page) => page.route(/\/api\/conversations\/\d+\/(messages|keys)/, (route) => route.abort("internetdisconnected"));

async function keepMessages(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Your data" }).click();
  const toggle = page.getByLabel("Keep messages on this device");
  await expect(toggle).not.toBeChecked(); // Off by default in a browser.
  await toggle.check();
  await page.getByRole("button", { name: "Close settings" }).last().click();
}

test("kept messages open without the server, and signing out deletes them", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await send(ana.page, "Pick up milk on the way home");

  await keepMessages(ben.page);
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Pick up milk on the way home")).toBeVisible();

  // What's on disk is sealed with the device key: no readable text.
  const onDisk = await ben.page.evaluate(
    () =>
      new Promise<string>((resolve) => {
        const req = indexedDB.open("dendrop-messages");
        req.onsuccess = () => {
          const all = req.result.transaction("messages").objectStore("messages").getAll();
          all.onsuccess = () => resolve(all.result.map((r: { data: ArrayBuffer }) => new TextDecoder().decode(r.data)).join("\n"));
        };
      }),
  );
  expect(onDisk.length).toBeGreaterThan(0);
  expect(onDisk).not.toContain("milk");

  await cutOffHistory(ben.page);
  await reload(ben);
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Pick up milk on the way home")).toBeVisible();

  await ben.page.getByRole("button", { name: "Sign out" }).click();
  await expect(ben.page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  const dbs = await ben.page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  expect(dbs).not.toContain("dendrop-messages");
});

test("a browser keeps nothing unless it's turned on", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await send(ana.page, "Not kept anywhere but the server");
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Not kept anywhere but the server")).toBeVisible();

  await cutOffHistory(ben.page);
  await reload(ben);
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "Not kept anywhere but the server")).toBeHidden();
});

test("encrypted chats are kept encrypted, and still open offline", async ({ browser }) => {
  const ana = await signUp(browser, "ana", "ana's chat passphrase");
  const ben = await signUp(browser, "ben", "ben's chat passphrase");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await send(ana.page, "The wifi password is raccoon42");

  await keepMessages(ben.page);
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "The wifi password is raccoon42")).toBeVisible();

  await cutOffHistory(ben.page);
  await ben.page.reload();
  await openConversation(ben, ana.username);
  await expect(message(ben.page, "The wifi password is raccoon42")).toBeVisible();
});
