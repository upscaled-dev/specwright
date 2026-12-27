import { escapeHtml } from "./html-escape";

/** Fixed locale, so a committed catalog keeps its order on every machine. */
export const compareText = new Intl.Collator("en").compare;

export function tableCell(text: string): string {
  return escapeHtml(text).replaceAll(/[\\|]/g, String.raw`\$&`);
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
