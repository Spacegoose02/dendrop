import { expect, type Browser, type Page } from "@playwright/test";

/** The super admin made in global-setup.ts. */
export const ADMIN = "den_admin";
/** Everyone's password in the tests. */
export const PASSWORD = "raccoons-wash-their-food";

/** A username nobody else in this run has: tests run in parallel on one server. */
export const uniqueName = (prefix: string) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export interface Person {
  page: Page;
  username: string;
}

/**
 * Makes an account on the sign-in page, in its own browser profile, and answers the
 * "Lock your messages" prompt: turns encryption on with `passphrase`, or picks "Not now".
 */
export async function signUp(browser: Browser, prefix: string, passphrase?: string): Promise<Person> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const username = uniqueName(prefix);
  await page.goto("/");
  await page.getByRole("button", { name: "Make an account" }).click();
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await answerEncryption(page, passphrase, true);
  return { page, username };
}

/** Signs in on the sign-in page (in a new browser profile unless a page is given). */
export async function signIn(browser: Browser, username: string, passphrase?: string): Promise<Person> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await answerEncryption(page, passphrase, false);
  return { page, username };
}

async function answerEncryption(page: Page, passphrase: string | undefined, first: boolean): Promise<void> {
  const phrase = page.getByLabel("Chat passphrase");
  await expect(phrase).toBeVisible();
  if (passphrase === undefined) {
    await page.getByRole("button", { name: "Not now" }).click();
  } else {
    await phrase.fill(passphrase);
    if (first) {
      await page.getByLabel("Type it again").fill(passphrase);
      await page.getByRole("button", { name: "Turn on encryption" }).click();
    } else {
      await page.getByRole("button", { name: "Unlock" }).click();
    }
  }
  await expect(phrase).toBeHidden();
}

/** `a` sends a friend request, `b` accepts it on their Friends page. */
export async function befriend(a: Person, b: Person): Promise<void> {
  await a.page.getByLabel("Add a friend by username").fill(b.username);
  await a.page.getByRole("button", { name: "Send request" }).click();
  const request = b.page.locator(".person", { hasText: a.username });
  await request.getByRole("button", { name: "Accept" }).click();
  await expect(a.page.locator(".person", { hasText: b.username }).getByRole("button", { name: "Message" })).toBeVisible();
}

/** `a` opens a DM with friend `b` from the Friends page. */
export async function openDm(a: Person, b: Person): Promise<void> {
  await a.page.locator(".person", { hasText: b.username }).getByRole("button", { name: "Message" }).click();
  await expect(composer(a.page)).toBeVisible();
}

/** Opens a conversation from the sidebar list by the other person's name. */
export async function openConversation(p: Person, name: string): Promise<void> {
  await p.page.locator(".sidebar").getByRole("button", { name: new RegExp(`^${name}\\b`) }).click();
  await expect(composer(p.page)).toBeVisible();
}

/** After a reload, people without encryption are asked again: say "Not now". */
export async function reload(p: Person): Promise<void> {
  await p.page.reload();
  await answerEncryption(p.page, undefined, true);
}

export const composer = (page: Page) => page.getByPlaceholder(/^Message /);

export async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer(page)).toHaveValue("");
}

/** A message's text in the open chat. */
export const message = (page: Page, text: string) => page.locator(".msg-body", { hasText: text });
