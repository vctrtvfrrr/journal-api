import type { z } from "zod";
import type { FieldError } from "./problem";
import { problem } from "./problem";

export async function readBody<T extends z.ZodType>(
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

  const result = schema.safeParse(body);
  if (result.success) return result.data;

  return problem(400, "The request body is invalid.", {
    errors: result.error.issues.flatMap((issue) => toFieldErrors(issue, body)),
  });
}

function toFieldErrors(issue: z.core.$ZodIssue, body: unknown): FieldError[] {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({
      pointer: fieldPointer([...issue.path, key]),
      detail: "Unknown or read-only field.",
    }));
  }
  const pointer = fieldPointer(issue.path);
  if (valueAt(body, issue.path) === null) {
    return [{ pointer, detail: "Must not be null." }];
  }
  return [{ pointer, detail: issue.message }];
}

function fieldPointer(path: PropertyKey[]) {
  return (
    "#" +
    path
      .map((key) => {
        const segment = String(key).replaceAll("~", "~0").replaceAll("/", "~1");
        return "/" + encodeURIComponent(segment.toWellFormed());
      })
      .join("")
  );
}

function valueAt(body: unknown, path: PropertyKey[]) {
  return path.reduce<unknown>(
    (value, key) => (value as Record<PropertyKey, unknown> | null | undefined)?.[key],
    body,
  );
}

function isJson(request: Request) {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}
