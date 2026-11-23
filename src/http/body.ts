import type { z } from "zod";
import type { FieldError } from "./problem";
import { problem } from "./problem";

export async function readBody<T extends z.ZodObject>(
  request: Request,
  schema: T,
): Promise<z.output<T> | Response> {
  if (!isJson(request)) {
    return problem(415, "The request body must have the application/json content type.");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return problem(400, "The request body must be valid JSON.");
  }

  const result = schema.safeParse(withoutNullFields(body, Object.keys(schema.shape)));
  if (result.success) return result.data;

  return problem(400, "The request body is invalid.", {
    errors: result.error.issues.flatMap(toFieldErrors),
  });
}

function withoutNullFields(body: unknown, fields: string[]) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  return Object.fromEntries(
    Object.entries(body).filter(([key, value]) => value !== null || !fields.includes(key)),
  );
}

function toFieldErrors(issue: z.core.$ZodIssue): FieldError[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      pointer: `#/${key}`,
      detail: "Unknown or read-only field.",
    }));
  }
  return [{ pointer: `#/${issue.path.join("/")}`, detail: issue.message }];
}

function isJson(request: Request) {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}
