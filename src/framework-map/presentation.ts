import { isUtf8 } from "node:buffer";
import { JWT_PLACEHOLDER, scrubJwtLike, truncate } from "../utils/text";
import type { MapGraph } from "../webview/framework-map-protocol";

export const MAX_NODES = 50_000;
export const MAX_EDGES = 100_000;
export const MAX_DEFINITIONS = 50_000;
export const MAX_STEP_TEXT = 4096;
const MAX_TITLE = 300;
export const REDACTED = "[redacted]";
export const PLACEHOLDERS = [REDACTED, JWT_PLACEHOLDER];
const SECRET_KEY = String.raw`(?:authorization|(?:client[ _-]?)?secret|(?:aws[ _-]?)?secret[ _-]?access[ _-]?key|pass(?:word|wd|phrase)|pwd|(?:(?:access|auth|bearer|id|refresh|session)[ _-]?)?token|(?:x[_-])?api[ _-]?key|private[ _-]?key|cookie)`;
export const SECRET_HEADER = new RegExp(`^${SECRET_KEY}$`, "i");
const QUOTED_SECRET = String.raw`"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)`;
const LINE_BREAK = String.raw`(?:\r\n?|\n)`;
const HEADER_START = String.raw`${LINE_BREAK}[^\S\r\n]*`;
const HEADER_CONTINUATION = String.raw`${LINE_BREAK}[^\S\r\n]+`;
const HEADER_LINE = String.raw`[^\s][^\r\n]*`;
const HTTP_CREDENTIAL = new RegExp(String.raw`\b(Bearer|Basic)(?:[^\S\r\n]+|[^\S\r\n]*${HEADER_START})[A-Za-z0-9+/_=.-]+(?=([^\S\r\n]+[^\s"'“”]+)?)`, "gi");
// HTTP_CREDENTIAL takes one word, which would leave the later groups of a key in place.
const BASIC_CAPITAL_GROUPS = /\b(?:[Bb]asic|BASIC)(?:[^\S\r\n]+[A-Z]+(?![\w+/=-])){2,}/g;
const AUTHORIZATION = new RegExp(
  String.raw`(\bauthorization["']?[^\S\r\n]*[:=][^\S\r\n]*)(?:(?:${HEADER_START})?(?:(?:Bearer|Basic|Token)[^\S\r\n]*${HEADER_START})?(?:${QUOTED_SECRET}|${HEADER_LINE}(?:${HEADER_CONTINUATION}${HEADER_LINE})*))?`, "gi",
);
// AUTHORIZATION already decided every authorization header on one line.
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(\b(?!authorization["']?[^\S\r\n]*[:=])${SECRET_KEY}(?:(?:["'])?\s*[:=]\s*|\s+(?=["'])))(?:${QUOTED_SECRET}|[^\s"'<,;&]+)`, "gi",
);

const NAME = String.raw`(?:\p{Lu}?[\p{Ll}\p{M}]{1,24}|(?:\p{Lu}[\p{Ll}\p{M}]{2,12}){2,3})`;
const PROSE_WORD = new RegExp(String.raw`^${NAME}(?:['’-]${NAME})*$`, "u");
const ACRONYM = /^\p{Lu}{1,5}$/u;
const AMOUNT = /^[$€£¥]?\d{1,3}(?:,\d{3}){0,2}(?:\.\d{1,2})?%?$/;
const AUTHORIZATION_SCHEME = /^(?:Basic|Bearer|Digest|DPoP|HOBA|Mutual|Negotiate|NTLM|OAuth|PrivateToken|Token|Api-?Key|vapid)(?![\p{L}\p{N}])/iu;

function encodesUserAndPassword(word: string): boolean {
  if (word.length % 4 === 1) {return false;}
  const bytes = Buffer.from(word, "base64");
  // btoa writes Latin-1, and echo adds a line break.
  const utf8 = isUtf8(bytes);
  const text = bytes.toString(utf8 ? "utf8" : "latin1").replace(/[\r\n]+$/, "");
  // Short words such as "Only" decode to a leading colon. A token sent with no user is longer.
  return !/\p{Cc}/u.test(text) && (text.indexOf(":") > 0 || (utf8 && text.startsWith(":") && bytes.length >= 8));
}

// When unsure, redact. Prose is one line of words with a lowercase letter, at most one acronym of up to five letters, at most one short number or amount, and no word that decodes to user:password.
function isProse(value: string, minimumWords: number): boolean {
  if (/[\r\n]/.test(value)) {return false;}
  const tokens = value.trim().split(/\s+/).map((token) => token.replace(/^\(/, "").replace(/\)?[.,;!?]?$/, ""));
  const words = tokens.filter((token) => PROSE_WORD.test(token));
  const acronyms = tokens.filter((token) => ACRONYM.test(token));
  const amounts = tokens.filter((token) => AMOUNT.test(token));
  return words.length > 0 && acronyms.length <= 1 && amounts.length <= 1
    && words.length + acronyms.length >= minimumWords && words.length + acronyms.length + amounts.length === tokens.length
    && !tokens.some(encodesUserAndPassword);
}

export function redactFrameworkMapText(text: string): string {
  return scrubJwtLike(text
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[redacted]")
    .replace(BASIC_CAPITAL_GROUPS, "[redacted]")
    .replace(HTTP_CREDENTIAL, (match, scheme: string, next = "") => {
      // An acronym alone could be a key, so read the word after it too.
      const value = match.slice(scheme.length) + (/\s[A-Z]{1,5}$/.test(match) ? next : "");
      return scheme.toLowerCase() === "basic" && isProse(value, 1) ? match : "[redacted]";
    })
    .replace(AUTHORIZATION, (match, header: string) => {
      const value = match.slice(header.length);
      return isProse(value, 3) && !AUTHORIZATION_SCHEME.test(value) ? match : `${header}[redacted]`;
    })
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|svcacct-)?|sk_(?:live|test)_|xox[baprs]-)[A-Za-z\d_-]{16,}\b/g, "[redacted]")
    .replace(/(\b(?:https?|wss?):\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(/[\s\x00-\x1f\x7f]+/g, " ").trim());
}

export function redactSharedEvidenceText(text: string): string {
  return redactFrameworkMapText(text.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/?#]+@/giu, "$1[redacted]@"));
}

export function scenarioNodeId(file: string, line: number): string {
  return `scenario:${file}:${line}`;
}

export function fixtureLabel(name: string, automatic = false, possible = false): string {
  if (possible) {return frameworkMapLabel(`${name} (${automatic ? "auto, " : ""}possible)`);}
  return frameworkMapLabel(automatic ? `${name} (auto)` : name);
}

export function frameworkMapLabel(text: string, redact?: (text: string) => string): string {
  if (text.length > MAX_STEP_TEXT) {return "[long label]";}
  const safe = redactFrameworkMapText(text);
  if (!redact) {return truncate(safe, MAX_TITLE);}
  const masked = redact(safe);
  if (safe !== text) {
    const before = redact(text);
    if (before !== text && before !== masked) {return REDACTED;}
  }
  return truncate(masked, MAX_TITLE);
}

// Keep references to existing IDs. Concatenating them duplicates long paths for every edge.
export function addEdgeOnce(links: Map<string, Set<string>>, from: string, to: string): boolean {
  const children = links.get(from);
  if (!children) {links.set(from, new Set([to]));}
  else if (children.has(to)) {return false;}
  else {children.add(to);}
  return true;
}

export function ensureFrameworkGraphRoom(graph: Pick<MapGraph, "nodes" | "edges">, nodes: number, edges: number): void {
  if (graph.nodes.length + nodes > MAX_NODES || graph.edges.length + edges > MAX_EDGES) {
    throw new Error(frameworkGraphLimit);
  }
}

export const frameworkGraphLimit = "Framework Map exceeds the node or connection limit.";
