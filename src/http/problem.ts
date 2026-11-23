export interface FieldError {
  pointer: string;
  detail: string;
}

export function problem(status: number, detail: string, extensions?: { errors?: FieldError[] }) {
  return Response.json(
    { type: "about:blank", title: STATUS_TITLES[status], status, detail, ...extensions },
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

const STATUS_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  415: "Unsupported Media Type",
  429: "Too Many Requests",
  500: "Internal Server Error",
};
