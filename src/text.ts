// PostgreSQL's [:space:] (used by the not-blank checks) also matches U+0085, which String.trim() keeps.
const EDGE_WHITESPACE = /^[\s\u0085]+|[\s\u0085]+$/g;

export function trimWhitespace(text: string) {
  return text.replace(EDGE_WHITESPACE, "");
}
