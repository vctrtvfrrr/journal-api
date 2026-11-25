import contract from "../../spec/openapi.yaml";
import { problem } from "./problem";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export const CONTRACT_VERSION: string = contract.info.version;
export const MINIMUM_CONTRACT_VERSION = minimumVersion(CONTRACT_VERSION);

export function minimumVersion(apiVersion: string) {
  return `${parseVersion(apiVersion)![0]}.0.0`;
}

export function isSupported(clientVersion: string, apiVersion: string) {
  const client = parseVersion(clientVersion);
  const minimum = parseVersion(minimumVersion(apiVersion))!;
  return client !== undefined && compareVersions(client, minimum) >= 0;
}

export function checkContractVersion(request: Request): Response | undefined {
  if (isCorsPreflight(request)) return;

  const version = request.headers.get("contract-version");
  if (version === null) return unsupported("The request requires the Contract-Version header.");
  if (!parseVersion(version)) {
    return unsupported("Contract-Version must be a MAJOR.MINOR.PATCH version.");
  }
  if (!isSupported(version, CONTRACT_VERSION)) {
    return unsupported(
      `Contract-Version ${version} is below the minimum supported version ${MINIMUM_CONTRACT_VERSION}.`,
    );
  }
}

export function withContractVersion(response: Response) {
  response.headers.set("contract-version", CONTRACT_VERSION);
  return response;
}

function unsupported(detail: string) {
  return problem(400, detail, {
    type: "tag:journal,2026:contract-version-unsupported",
    minimum_version: MINIMUM_CONTRACT_VERSION,
  });
}

function isCorsPreflight(request: Request) {
  return (
    request.method === "OPTIONS" &&
    request.headers.has("origin") &&
    request.headers.has("access-control-request-method")
  );
}

function parseVersion(version: string) {
  const match = SEMVER.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

function compareVersions(a: number[], b: number[]) {
  for (const [index, part] of a.entries()) {
    if (part !== b[index]) return part - b[index]!;
  }
  return 0;
}
