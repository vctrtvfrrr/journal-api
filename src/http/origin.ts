import { problem } from "./problem";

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

  return { isTrusted, comesFromTrustedOrigin };
}

export function untrustedOrigin() {
  return problem(403, "The request did not come from a trusted origin.");
}
