export const markdownFormats = ["heading", "bold", "italic", "bullet-list", "numbered-list", "inline-code", "code-block"] as const;
export type MarkdownFormat = typeof markdownFormats[number];

type Edit = { start: number; end: number; text: string; selectionStart: number; selectionEnd: number };

function paragraph(text: string): { leading: string; content: string; trailing: string } {
  const leading = text.match(/^\s*/)?.[0] ?? "";
  const trailing = text.match(/\s*$/)?.[0] ?? "";
  return { leading, content: text.slice(leading.length, text.length - trailing.length), trailing };
}

function inline(text: string, start: number, end: number, open: string, close = open, placeholder: string): Edit | undefined {
  const selected = text.slice(start, end) || placeholder;
  const paragraphs = selected.split(/(\n[ \t]*\n(?:[ \t]*\n)*)/);
  const formatted = paragraphs.map((part, index) => {
    if (index % 2) {return part;}
    const { leading, content, trailing } = paragraph(part);
    if (!content) {return part;}
    const padding = open.includes("`") && (/^`/.test(content) || /`$/.test(content)) ? " " : "";
    return `${leading}${open}${padding}${content}${padding}${close}${trailing}`;
  }).join("");
  if (formatted === selected) {return undefined;}
  const separated = paragraphs.length > 1;
  const { leading, content } = paragraph(selected);
  const padding = open.includes("`") && (/^`/.test(content) || /`$/.test(content)) ? " " : "";
  return { start, end, text: formatted, selectionStart: separated ? 0 : leading.length + open.length + padding.length,
    selectionEnd: separated ? formatted.length : leading.length + open.length + padding.length + content.length };
}

function lineRange(text: string, start: number, end: number): [number, number] {
  const first = text.lastIndexOf("\n", start - 1) + 1;
  const lastCharacter = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const last = text.indexOf("\n", lastCharacter);
  return [first, last < 0 ? text.length : last];
}

function list(lines: readonly string[], ordered: boolean): string {
  let number = 1;
  return lines.map((line) => {
    if (!line.trim()) {return line;}
    const prefix = line.match(/^(\s*)(?:(?:[-*+])\s+|\d+[.)]\s+)?/)?.[1] ?? "";
    return `${prefix}${ordered ? `${number++}. ` : "- "}${line.slice(prefix.length).replace(/^(?:(?:[-*+])\s+|\d+[.)]\s+)?/, "")}`;
  }).join("\n");
}

function delimiter(text: string, minimum: number): string {
  return "`".repeat(Math.max(minimum, ...[...text.matchAll(/`+/g)].map(([match]) => match.length + 1)));
}

function block(text: string, start: number, end: number, format: Extract<MarkdownFormat, "heading" | "bullet-list" | "numbered-list" | "code-block">): Edit {
  if (start === end) {
    const placeholders = { heading: "Heading", "bullet-list": "List item", "numbered-list": "List item", "code-block": "code" };
    const before = start > 0 && text[start - 1] !== "\n" ? "\n\n" : start > 0 ? "\n" : "";
    const after = end < text.length && text[end] !== "\n" ? "\n\n" : end < text.length ? "\n" : "";
    const marker = format === "heading" ? "## " : format === "bullet-list" ? "- " : format === "numbered-list" ? "1. " : "```\n";
    const placeholder = placeholders[format];
    const closing = format === "code-block" ? "\n```" : "";
    return { start, end, text: `${before}${marker}${placeholder}${closing}${after}`,
      selectionStart: before.length + marker.length, selectionEnd: before.length + marker.length + placeholder.length };
  }

  const [first, last] = lineRange(text, start, end);
  const selected = text.slice(first, last);
  if (format === "code-block") {
    const fence = delimiter(selected, 3);
    return { start: first, end: last, text: `${fence}\n${selected}\n${fence}`, selectionStart: fence.length + 1,
      selectionEnd: fence.length + 1 + selected.length };
  }
  const lines = selected.split("\n");
  const formatted = format === "heading"
    ? lines.map((line) => {
      if (!line) {return line;}
      return `## ${line.replace(/^\s{0,3}#{1,6}\s+/, "")}`;
    }).join("\n")
    : list(lines, format === "numbered-list");
  return { start: first, end: last, text: formatted, selectionStart: 0, selectionEnd: formatted.length };
}

function edit(text: string, start: number, end: number, format: MarkdownFormat): Edit | undefined {
  switch (format) {
    case "bold": return inline(text, start, end, "**", "**", "bold text");
    case "italic": return inline(text, start, end, "*", "*", "italic text");
    case "inline-code": {
      const selected = text.slice(start, end) || "code";
      const fence = delimiter(selected, 1);
      return inline(text, start, end, fence, fence, "code");
    }
    default: return block(text, start, end, format);
  }
}

function replace(textarea: HTMLTextAreaElement, start: number, end: number, replacement: string): void {
  let receivedInput = false;
  const noteInput = (): void => {receivedInput = true;};
  textarea.focus();
  textarea.setSelectionRange(start, end);
  textarea.addEventListener("input", noteInput);
  const inserted = textarea.ownerDocument.execCommand?.("insertText", false, replacement) === true;
  textarea.removeEventListener("input", noteInput);
  if (!inserted) {
    textarea.setRangeText(replacement, start, end);
  }
  if (!receivedInput) {
    const InputEvent = textarea.ownerDocument.defaultView?.Event ?? Event;
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
  }
}

export function applyMarkdownFormat(textarea: HTMLTextAreaElement, format: MarkdownFormat): boolean {
  if (textarea.disabled || textarea.readOnly) {return false;}
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const next = edit(textarea.value, start, end, format);
  if (!next) {return false;}
  if (textarea.maxLength >= 0 && textarea.value.length - (next.end - next.start) + next.text.length > textarea.maxLength) {return false;}
  replace(textarea, next.start, next.end, next.text);
  textarea.setSelectionRange(next.start + next.selectionStart, next.start + next.selectionEnd);
  return true;
}
