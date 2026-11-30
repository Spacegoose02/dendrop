import { expect, test } from "@playwright/test";
import { PASSWORD, signIn, signUp } from "./helpers.ts";

test("make an account, sign out and sign back in", async ({ browser }) => {
  const sam = await signUp(browser, "sam");
  await expect(sam.page.getByText(`@${sam.username}`)).toBeVisible();

  await sam.page.getByRole("button", { name: "Sign out" }).click();
  await expect(sam.page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();

  const again = await signIn(browser, sam.username);
  await expect(again.page.getByText(`@${sam.username}`)).toBeVisible();
});

test("a wrong password is turned away", async ({ browser }) => {
  const sam = await signUp(browser, "sam");
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await page.getByLabel("Username").fill(sam.username);
  await page.getByLabel("Password").fill(`${PASSWORD}-nope`);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Wrong username or password")).toBeVisible();
  await expect(page.getByText(`@${sam.username}`)).toBeHidden();
});

test("a taken username can't be used again", async ({ browser }) => {
  const sam = await signUp(browser, "sam");
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await page.getByRole("button", { name: "Make an account" }).click();
  await page.getByLabel("Username").fill(sam.username);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("That username is taken")).toBeVisible();
});
