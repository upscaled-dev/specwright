import { Lexer, type MarkedToken, type Token } from "marked";
import { DEFECT_DESCRIPTION_LIMIT } from "./defects-protocol";

type Mark = "strong" | "em" | "code";
type Text = { type: "text"; text: string; marks?: { type: Mark }[] };
type Inline = Text | { type: "hardBreak" };
type Paragraph = { type: "paragraph"; content: Inline[] };
type CodeBlock = { type: "codeBlock"; attrs?: { language: string }; content: Text[] };
type ListItem = { type: "listItem"; content: (Paragraph | CodeBlock | List)[] };
type List = { type: "bulletList"; content: ListItem[] } |
  { type: "orderedList"; attrs: { order: number }; content: ListItem[] };
type Block = Paragraph | CodeBlock | List | { type: "heading"; attrs: { level: number }; content: Inline[] };

const MAX_NESTING = 12;
const DEEP_BLOCK = /^(?:[ \t]*>){13}|^(?: {4}|\t){13}/m;

function textNode(text: string, marks: readonly Mark[] = []): Text {
  return { type: "text", text, ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}) };
}

function lines(text: string, marks?: readonly Mark[]): Inline[] {
  const content: Inline[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (index > 0) {content.push({ type: "hardBreak" });}
    if (line) {content.push(textNode(line, marks));}
  }
  return content;
}

function paragraph(text: string): Paragraph {
  return { type: "paragraph", content: lines(text) };
}

function inline(tokens: Token[], marks: readonly Mark[] = [], depth = 0): Inline[] {
  return tokens.flatMap((token) => {
    const part = token as MarkedToken;
    if (depth >= MAX_NESTING) {return lines(part.raw, marks);}
    switch (part.type) {
      case "strong":
      case "em": return inline(part.tokens, marks.includes(part.type) ? marks : [...marks, part.type], depth + 1);
      case "codespan": return part.text ? [textNode(part.text, ["code"])] : [];
      case "br": return [{ type: "hardBreak" }];
      case "escape":
      case "text": return lines(part.text, marks);
      default: return lines(part.raw, marks);
    }
  });
}

function blocks(tokens: Token[], depth = 0): Block[] {
  return tokens.flatMap((token): Block[] => {
    const part = token as MarkedToken;
    if (depth >= MAX_NESTING) {return [paragraph(part.raw)];}
    switch (part.type) {
      case "space": return [];
      case "heading": return [{ type: "heading", attrs: { level: part.depth }, content: inline(part.tokens) }];
      case "paragraph":
      case "text": return [{ type: "paragraph", content: part.tokens ? inline(part.tokens) : lines(part.text) }];
      case "code": {
        const language = part.lang?.split(/\s+/, 1)[0];
        return [{ type: "codeBlock", ...(language ? { attrs: { language } } : {}),
          content: part.text ? [textNode(part.text)] : [] }];
      }
      case "list": {
        const content = part.items.map(({ tokens }): ListItem => {
          const children = blocks(tokens, depth + 1).map((block): ListItem["content"][number] => (
            block.type === "heading" ? { type: "paragraph", content: block.content } : block));
          const first = children[0];
          if (!first || first.type === "bulletList" || first.type === "orderedList") {children.unshift(paragraph(""));}
          return { type: "listItem", content: children };
        });
        return [part.ordered ? { type: "orderedList", attrs: { order: Number(part.start) }, content }
          : { type: "bulletList", content }];
      }
      default: return [paragraph(part.raw.replace(/\n$/, ""))];
    }
  });
}

export function defectMarkdown(description: string): { type: "doc"; version: 1; content: Block[] } {
  const source = description.slice(0, DEFECT_DESCRIPTION_LIMIT).replace(/\r\n?/g, "\n");
  let content: Block[];
  try {
    content = DEEP_BLOCK.test(source) ? [paragraph(source)] : blocks(Lexer.lex(source, { gfm: false }));
  } catch {
    content = [paragraph(source)];
  }
  return { type: "doc", version: 1, content };
}
