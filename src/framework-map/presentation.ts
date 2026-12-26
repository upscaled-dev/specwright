import { scrubJwtLike, truncate } from "../utils/text";
import type { MapGraph } from "../webview/framework-map-protocol";

const MAX_NODES = 50_000;
const MAX_EDGES = 100_000;
export const MAX_STEP_TEXT = 4096;
const MAX_TITLE = 300;
export const REDACTED = "[redacted]";
const SECRET_KEY = String.raw`(?:authorization|(?:client[ _-]?)?secret|(?:aws[ _-]?)?secret[ _-]?access[ _-]?key|pass(?:word|wd|phrase)|pwd|(?:(?:access|auth|bearer|id|refresh|session)[ _-]?)?token|(?:x[_-])?api[ _-]?key|private[ _-]?key|cookie)`;
export const SECRET_HEADER = new RegExp(`^${SECRET_KEY}$`, "i");
const QUOTED_SECRET = String.raw`"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)`;
const LINE_BREAK = String.raw`(?:\r\n?|\n)`;
const HEADER_START = String.raw`${LINE_BREAK}[^\S\r\n]*`;
const HEADER_CONTINUATION = String.raw`${LINE_BREAK}[^\S\r\n]+`;
const HEADER_LINE = String.raw`[^\s][^\r\n]*`;
const HTTP_CREDENTIAL = new RegExp(String.raw`\b(?:Bearer|Basic)(?:[^\S\r\n]+|[^\S\r\n]*${HEADER_START})[A-Za-z0-9+/_=.-]+`, "gi");
const AUTHORIZATION = new RegExp(
  String.raw`(\bauthorization["']?[^\S\r\n]*[:=][^\S\r\n]*)(?:(?:${HEADER_START})?(?:(?:Bearer|Basic|Token)[^\S\r\n]*${HEADER_START})?(?:${QUOTED_SECRET}|${HEADER_LINE}(?:${HEADER_CONTINUATION}${HEADER_LINE})*))?`, "gi",
);
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b${SECRET_KEY}(?:(?:["'])?\s*[:=]\s*|\s+(?=["'])))(?:${QUOTED_SECRET}|[^\s"'<,;&]+)`, "gi",
);

export function redactFrameworkMapText(text: string): string {
  return scrubJwtLike(text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[redacted]")
    .replace(HTTP_CREDENTIAL, "[redacted]")
    .replace(AUTHORIZATION, "$1[redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|svcacct-)?|sk_(?:live|test)_|xox[baprs]-)[A-Za-z\d_-]{16,}\b/g, "[redacted]")
    .replace(/(\b(?:https?|wss?):\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(/[\s\x00-\x1f\x7f]+/g, " ").trim());
}

export function frameworkMapLabel(text: string): string {
  if (text.length > MAX_STEP_TEXT) {return "[long label]";}
  return truncate(redactFrameworkMapText(text), MAX_TITLE);
}

export function ensureFrameworkGraphRoom(graph: MapGraph, nodes: number, edges: number): void {
  if (graph.nodes.length + nodes > MAX_NODES || graph.edges.length + edges > MAX_EDGES) {
    throw new Error("Framework Map exceeds the node or connection limit.");
  }
}
