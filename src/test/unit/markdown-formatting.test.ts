import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { renderDefectMarkdown } from "../../webview/defect-markdown-preview";
import { applyMarkdownFormat, type MarkdownFormat } from "../../webview/markdown-formatting";

function editor(value: string, start = 0, end = start, maxLength = -1): HTMLTextAreaElement {
  const dom = new JSDOM(`<textarea maxlength="${maxLength}"></textarea>`);
  const textarea = dom.window.document.querySelector("textarea")!;
  textarea.value = value;
  textarea.setSelectionRange(start, end);
  return textarea;
}

function preview(source: string): HTMLElement {
  const dom = new JSDOM("<div></div>");
  const view = dom.window.document.querySelector<HTMLElement>("div")!;
  vi.stubGlobal("document", dom.window.document);
  try {
    renderDefectMarkdown(view, source);
    return view.cloneNode(true) as HTMLElement;
  } finally {
    vi.unstubAllGlobals();
    dom.window.close();
  }
}

describe("Markdown formatting", () => {
  it("formats selected text with every toolbar action and keeps code delimiters safe", () => {
    const inline: readonly [MarkdownFormat, string, string][] = [
      ["bold", "bold", "**bold**"], ["italic", "italic", "*italic*"], ["inline-code", "a`b", "``a`b``"],
    ];
    for (const [format, text, expected] of inline) {
      const textarea = editor(text, 0, text.length);
      expect(applyMarkdownFormat(textarea, format)).toBe(true);
      expect(textarea.value).toBe(expected);
      expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(text);
    }

    const blocks: readonly [MarkdownFormat, string, string][] = [
      ["heading", "first\nsecond", "## first\n## second"],
      ["bullet-list", "first\nsecond", "- first\n- second"],
      ["numbered-list", "first\nsecond", "1. first\n2. second"],
      ["code-block", "a```b", "````\na```b\n````"],
    ];
    for (const [format, text, expected] of blocks) {
      const textarea = editor(text, 1, text.length - 1);
      expect(applyMarkdownFormat(textarea, format)).toBe(true);
      expect(textarea.value).toBe(expected);
    }
  });

  it("inserts selected placeholders at a caret and refuses locked or oversized edits", () => {
    for (const [format, expected] of [
      ["heading", "## Heading"], ["bold", "**bold text**"], ["italic", "*italic text*"],
      ["bullet-list", "- List item"], ["numbered-list", "1. List item"], ["inline-code", "`code`"],
      ["code-block", "```\ncode\n```"],
    ] as const) {
      const textarea = editor("");
      expect(applyMarkdownFormat(textarea, format)).toBe(true);
      expect(textarea.value).toBe(expected);
      expect(textarea.selectionEnd).toBeGreaterThan(textarea.selectionStart);
    }

    const textarea = editor("value", 5, 5, 5);
    const input = vi.fn();
    textarea.addEventListener("input", input);
    expect(applyMarkdownFormat(textarea, "bold")).toBe(false);
    expect(textarea.value).toBe("value");
    expect(input).not.toHaveBeenCalled();
    textarea.readOnly = true;
    expect(applyMarkdownFormat(textarea, "italic")).toBe(false);
    textarea.readOnly = false;
    textarea.disabled = true;
    expect(applyMarkdownFormat(textarea, "inline-code")).toBe(false);
  });

  it("renders paragraph-separated marks and literal edge backticks", () => {
    for (const [format, selector] of [["bold", "strong"], ["italic", "em"], ["inline-code", "code"]] as const) {
      const source = "one\n\ntwo";
      const textarea = editor(source, 0, source.length);
      applyMarkdownFormat(textarea, format);
      const view = preview(textarea.value);
      expect([...view.querySelectorAll(selector)].map((node) => node.textContent)).toEqual(["one", "two"]);
    }

    for (const literal of ["`foo", "foo`", "`foo`", "`"]) {
      const textarea = editor(literal, 0, literal.length);
      applyMarkdownFormat(textarea, "inline-code");
      expect(preview(textarea.value).querySelector("code")?.textContent).toBe(literal);
    }

    const mixedCode = "foo\n\n`bar`\n\nbaz";
    const codeEditor = editor(mixedCode, 0, mixedCode.length);
    applyMarkdownFormat(codeEditor, "inline-code");
    expect([...preview(codeEditor.value).querySelectorAll("code")].map((node) => node.textContent)).toEqual(["foo", "`bar`", "baz"]);

    const whitespaceBreak = "one\n \ntwo";
    const boldEditor = editor(whitespaceBreak, 0, whitespaceBreak.length);
    applyMarkdownFormat(boldEditor, "bold");
    expect([...preview(boldEditor.value).querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["one", "two"]);
  });

  it("keeps inline boundary whitespace outside formatting", () => {
    for (const [format, selector] of [["bold", "strong"], ["italic", "em"]] as const) {
      for (const source of ["\nword", "word\n", " word "]) {
        const textarea = editor(source, 0, source.length);
        expect(applyMarkdownFormat(textarea, format)).toBe(true);
        expect(preview(textarea.value).querySelector(selector)?.textContent).toBe("word");
      }
      const spaced = editor(" word ", 0, 6);
      applyMarkdownFormat(spaced, format);
      expect(spaced.value).toBe(format === "bold" ? " **word** " : " *word* ");
    }

    const code = editor(" word ", 0, 6);
    applyMarkdownFormat(code, "inline-code");
    expect(code.value).toBe(" `word` ");
    const codePreview = preview(code.value);
    expect(codePreview.querySelector("code")?.textContent).toBe("word");
    expect(codePreview.textContent).toBe(" word ");

    const whitespace = editor(" \n ", 0, 3);
    expect(applyMarkdownFormat(whitespace, "bold")).toBe(false);
    expect(whitespace.value).toBe(" \n ");
  });
});
