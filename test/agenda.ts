import { expect } from "bun:test";
import type { GoogleIdentity } from "../src/modules/agenda/google-calendar";
import type { TestServer } from "./api";
import { expectContractResponse } from "./contract";

export async function connectGoogle(
  server: TestServer,
  identity: GoogleIdentity = { sub: "sub-owner", email: "owner@example.com" },
) {
  server.google.account(identity);
  const { data, response } = await server.api.POST("/calendar/connection/authorization");
  expect(response.status).toBe(200);
  const authorization = new URL(data!.authorization_url);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const callback = server.url("/calendar/connection/callback");
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "google-consent-code");
  const redirect = await fetch(callback, { redirect: "manual", headers: { cookie } });
  await expectContractResponse("GET", "/calendar/connection/callback", redirect.clone());
  expect(redirect.headers.get("location")).toBe("/agenda/settings?google=connected");
}
