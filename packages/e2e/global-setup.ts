import { request } from "@playwright/test";
import { ADMIN, PASSWORD } from "./tests/helpers.ts";
import { baseURL } from "./playwright.config.ts";

/** The first account becomes the super admin; making it here leaves sign-up open for the tests. */
export default async function globalSetup(): Promise<void> {
  const api = await request.newContext({ baseURL });
  const res = await api.post("/api/auth/setup", { data: { username: ADMIN, password: PASSWORD } });
  if (!res.ok()) throw new Error(`Couldn't make the admin account: ${res.status()} ${await res.text()}`);
  await api.dispose();
}
