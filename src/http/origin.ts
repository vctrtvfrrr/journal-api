import { problem } from "./problem";

// Chrome caps how long it caches a preflight at two hours.
const PREFLIGHT_CACHE_SECONDS = 7200;

export type OriginPolicy = ReturnType<typeof originPolicy>;

export function originPolicy(trustedOrigins: readonly string[]) {
  const trusted = new Set(trustedOrigins);

  function isTrusted(request: Request) {
    const origin = request.headers.get("origin");
    return origin !== null && trusted.has(origin);
  }

  function comesFromTrustedOrigin(request: Request) {
    switch (request.headers.get("sec-fetch-site")) {
      case "same-origin":
        return true;
      case "same-site":
        return isTrusted(request);
      default:
        return false;
    }
  }

  function preflight(request: Request) {
    if (!isCorsPreflight(request)) return;

    const response = new Response(null, { status: 204 });
    if (isTrusted(request)) {
      response.headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE");
      response.headers.set(
        "access-control-allow-headers",
        "Authorization, Content-Type, Contract-Version",
      );
      response.headers.set("access-control-max-age", String(PREFLIGHT_CACHE_SECONDS));
    }
    return response;
  }

  function withCors(request: Request, response: Response) {
    response.headers.set("vary", "Origin");
    if (isTrusted(request)) {
      response.headers.set("access-control-allow-origin", request.headers.get("origin")!);
      response.headers.set("access-control-allow-credentials", "true");
      response.headers.set(
        "access-control-expose-headers",
        "Contract-Version, Location, Retry-After, WWW-Authenticate",
      );
    }
    return response;
  }

  return { comesFromTrustedOrigin, preflight, withCors };
}

export function isCorsPreflight(request: Request) {
  return (
    request.method === "OPTIONS" &&
    request.headers.has("origin") &&
    request.headers.has("access-control-request-method")
  );
}

export function untrustedOrigin() {
  return problem(403, "The request did not come from a trusted origin.");
}
