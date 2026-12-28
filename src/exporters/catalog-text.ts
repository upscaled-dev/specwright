import { Lexer, type MarkedToken, type Token } from "marked";
import { escapeHtml } from "./html-escape";

/** Fixed locale, so a committed catalog keeps its order on every machine. */
export const compareText = new Intl.Collator("en").compare;

export function tableCell(text: string): string {
  return escapeMarkdownProse(text.replaceAll(/[\\|]/g, String.raw`\$&`));
}

/** Escape HTML before lexing so Markdown sees the same link titles and prose as the preview. */
export function escapeMarkdownProse(text: string): string {
  const escaped = escapeHtml(text);
  if (escaped === text || !text.includes("`")) {return escaped;}
  try {
    return restoreCodeSpans(escaped, Lexer.lexInline(escaped));
  } catch {
    return escaped;
  }
}

function restoreCodeSpans(source: string, tokens: readonly Token[]): string {
  const parts: string[] = [];
  let offset = 0;
  for (const token of tokens) {
    if (!source.startsWith(token.raw, offset)) {return source;}
    parts.push(restoreTokenCode(token as MarkedToken));
    offset += token.raw.length;
  }
  return offset === source.length ? parts.join("") : source;
}

function restoreTokenCode(token: MarkedToken): string {
  let start: number;
  switch (token.type) {
    case "codespan":
      return token.raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    case "link":
      if (token.autolink) {return token.raw;}
      start = 1;
      break;
    case "image":
      start = 2;
      break;
    case "em":
    case "strong":
    case "del":
      start = (token.raw.length - token.text.length) / 2;
      break;
    default:
      return token.raw;
  }
  let body = token.text;
  let children = token.tokens;
  if (!token.raw.startsWith(body, start)) {
    if (token.type !== "link" && token.type !== "image") {return token.raw;}
    // Link tokens can normalize escaped brackets in the label. Lex the original label so
    // its token positions still refer to the Markdown we will return.
    const label = Lexer.rules.inline.gfm.link.exec(token.raw)?.[1];
    if (label === undefined || !token.raw.startsWith(label, start)) {return token.raw;}
    const lexer = new Lexer();
    lexer.state.inLink = true;
    body = label;
    children = lexer.inlineTokens(label);
  }
  const end = start + body.length;
  return token.raw.slice(0, start) + restoreCodeSpans(body, children) + token.raw.slice(end);
}

export function codeSpan(text: string): string {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
  const fence = "`".repeat(longestRun + 1);
  // Markdown strips one space from each side, which keeps an outer backtick apart from the fence.
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

export function portableSource(file: string): string {
  return file.replaceAll("\\", "/");
}
