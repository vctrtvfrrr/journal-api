const TOKEN_COOKIE = "__Host-journal_token";
const ATTRIBUTES = "HttpOnly; Secure; SameSite=Strict";
const BROWSER_MAX_AGE_LIMIT_SECONDS = 400 * 24 * 60 * 60;

export function tokenCookie(token: string) {
  return `${TOKEN_COOKIE}=${token}; Path=/; Max-Age=${BROWSER_MAX_AGE_LIMIT_SECONDS}; ${ATTRIBUTES}`;
}

export function expiredTokenCookie() {
  return `${TOKEN_COOKIE}=; Path=/; Max-Age=0; ${ATTRIBUTES}`;
}

export function readTokenCookie(request: Request) {
  return new Bun.CookieMap(request.headers.get("cookie") ?? "").get(TOKEN_COOKIE) ?? undefined;
}
