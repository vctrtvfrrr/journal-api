import type { components } from "./contract.gen";

export type Schema<Name extends keyof components["schemas"]> = components["schemas"][Name];

export type JsonBody<T> = T extends string
  ? T | Date
  : T extends (infer Item)[]
    ? JsonBody<Item>[]
    : T extends object
      ? { [Key in keyof T]: JsonBody<T[Key]> }
      : T;

export function json<T>(body: JsonBody<T>, init?: ResponseInit) {
  return Response.json(body, init);
}
