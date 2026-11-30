import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { expect } from "bun:test";
import createClient from "openapi-fetch";
import contract from "../spec/openapi.yaml";
import { CONTRACT_VERSION } from "../src/http/contract-version";
import type { paths } from "../src/http/contract.gen";

type Method = "get" | "put" | "post" | "delete" | "patch";

interface Reference {
  $ref: string;
}

type ContractObject = Record<string, any>;

type ReceivedResponse = Pick<Response, "status" | "text"> & {
  headers: Pick<Headers, "get">;
};

/** The client sends Contract-Version on every request, so the calls don't repeat it. */
type WithoutContractVersion<P> = {
  [Path in keyof P]: {
    [Key in keyof P[Path]]: P[Path][Key] extends { parameters: { header: infer Header } }
      ? Omit<P[Path][Key], "parameters"> & {
          parameters: Omit<P[Path][Key]["parameters"], "header"> & {
            header?: Omit<Header, "Contract-Version">;
          };
        }
      : P[Path][Key];
  };
};

export type ContractClient = ReturnType<typeof contractClient>;

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ ...contract, $id: "contract" });

const exercised = new Set<string>();

export function contractClient(baseUrl: string, headers: Record<string, string> = {}) {
  const client = createClient<WithoutContractVersion<paths>>({
    baseUrl,
    headers: { "contract-version": CONTRACT_VERSION, ...headers },
  });
  client.use({
    async onResponse({ request, response, schemaPath }) {
      await expectContractResponse(request.method, schemaPath, response.clone());
    },
  });
  return client;
}

function operations() {
  return Object.entries(contract.paths as Record<string, ContractObject>).flatMap(([path, item]) =>
    Object.keys(item)
      .filter((key): key is Method => ["get", "put", "post", "delete", "patch"].includes(key))
      .map((method) => ({ path, method, operation: item[method] as ContractObject })),
  );
}

const PENDING_AGENDA_OPERATIONS = new Set([
  "GET /calendar/connection",
  "DELETE /calendar/connection",
  "POST /calendar/connection/authorization",
  "GET /calendar/connection/callback",
  "POST /calendar/sync",
  "GET /calendars",
  "GET /calendar/occurrences",
  "POST /calendar/events",
  "GET /calendar/events/{id}",
  "PATCH /calendar/events/{id}",
  "DELETE /calendar/events/{id}",
]);

export function implementedOperations() {
  return operations().filter(
    ({ method, path }) => !PENDING_AGENDA_OPERATIONS.has(`${method.toUpperCase()} ${path}`),
  );
}

export function exercisedResponses() {
  return exercised;
}

export function responseKey(method: string, path: string, status: number | string) {
  return `${method.toUpperCase()} ${path} ${status}`;
}

export async function expectContractResponse(
  method: string,
  path: string,
  response: ReceivedResponse,
) {
  if (!resolve(pointer("paths", path, method.toLowerCase())))
    throw new Error(`The contract has no operation ${method} ${path}.`);

  const declared = resolve<ContractObject>(
    pointer("paths", path, method.toLowerCase(), "responses", String(response.status)),
  );
  expect(declared, `${method} ${path} does not declare a ${response.status}.`).toBeDefined();
  exercised.add(responseKey(method, path, response.status));

  for (const name of Object.keys(declared!.headers ?? {})) {
    const header = resolve(`${declared!.pointer}${pointer("headers", name)}`)!;
    const value = response.headers.get(name);
    if (value === null) {
      expect(header.required, `${method} ${path} ${response.status} must send ${name}.`).not.toBe(
        true,
      );
      continue;
    }
    const schema = resolve(`${header.pointer}/schema`)!;
    const typed = ["integer", "number"].includes(schema.type) ? Number(value) : value;
    expectValid(schema.pointer, typed, `${name} header`);
  }

  const body = await response.text();
  const content = declared!.content as ContractObject | undefined;
  if (!content) {
    expect(body, `${method} ${path} ${response.status} must not have a body.`).toBe("");
    return;
  }

  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  expect(Object.keys(content)).toContain(mediaType);
  expectValid(
    `${declared!.pointer}${pointer("content", mediaType, "schema")}`,
    JSON.parse(body),
    "body",
  );
}

function expectValid(schemaPointer: string, value: unknown, what: string) {
  const validate = ajv.getSchema(`contract#${encodeURI(schemaPointer)}`);
  if (!validate) throw new Error(`The contract has no schema at ${schemaPointer}.`);
  validate(value);
  expect(validate.errors ?? [], `The ${what} does not match the contract.`).toEqual([]);
}

function resolve<T extends ContractObject>(at: string): (T & { pointer: string }) | undefined {
  let current: unknown = contract;
  for (const segment of at.split("/").slice(1)) {
    current = (current as ContractObject | undefined)?.[unescape(segment)];
  }
  if (current === undefined) return;
  if (isReference(current)) return resolve<T>(current.$ref.slice(1));
  return { ...(current as T), pointer: at };
}

function isReference(value: unknown): value is Reference {
  return typeof value === "object" && value !== null && "$ref" in value;
}

function pointer(...segments: string[]) {
  return segments
    .map((segment) => `/${segment.replaceAll("~", "~0").replaceAll("/", "~1")}`)
    .join("");
}

function unescape(segment: string) {
  return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}
