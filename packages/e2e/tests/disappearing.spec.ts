import { expect, test } from "@playwright/test";
import { befriend, message, openConversation, openDm, send, signUp } from "./helpers.ts";

test("turning on disappearing messages shows for both people, and new messages carry the timer", async ({ browser }) => {
  const ana = await signUp(browser, "ana");
  const ben = await signUp(browser, "ben");
  await befriend(ana, ben);
  await openDm(ana, ben);
  await send(ana.page, "Before the timer");
  await openConversation(ben, ana.username);

  await ana.page.getByRole("button", { name: "Disappearing messages" }).click();
  await ana.page.getByRole("menuitemradio", { name: "1 day" }).click();

  for (const p of [ana.page, ben.page]) {
    await expect(p.getByText("Disappearing messages are on: new messages are deleted for everyone 1 day after they're sent.")).toBeVisible();
  }

  await send(ben.page, "This one disappears tomorrow");
  await expect(message(ana.page, "This one disappears tomorrow")).toBeVisible();
  const timers = await ana.page.evaluate(async () => {
    const list = (await (await fetch("/api/conversations")).json()) as { id: number; isNotes: boolean }[];
    const dm = list.find((c) => !c.isNotes)!;
    const msgs = (await (await fetch(`/api/conversations/${dm.id}/messages`)).json()) as { body: string; createdAt: string; expiresAt: string | null }[];
    return msgs.map((m) => ({ body: m.body, ms: m.expiresAt ? Date.parse(m.expiresAt) - Date.parse(m.createdAt) : null }));
  });
  expect(timers).toEqual([
    { body: "Before the timer", ms: null },
    { body: "This one disappears tomorrow", ms: 24 * 3600 * 1000 },
  ]);

  // Turning it off again.
  await ben.page.getByRole("button", { name: "Disappearing messages" }).click();
  await ben.page.getByRole("menuitemradio", { name: "Off" }).click();
  await expect(ana.page.getByText(/Disappearing messages are on/)).toBeHidden();
});
