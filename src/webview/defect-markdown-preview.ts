import { defectMarkdown } from "./defect-markdown";

type Block = ReturnType<typeof defectMarkdown>["content"][number];
type Inline = Extract<Block, { type: "paragraph" }>["content"][number];

function renderInline(node: Inline): Node {
  if (node.type === "hardBreak") {return document.createElement("br");}
  return (node.marks ?? []).reduceRight<Node>((child, { type }) => {
    const mark = document.createElement(type);
    mark.append(child);
    return mark;
  }, document.createTextNode(node.text));
}

function renderBlock(block: Block): HTMLElement {
  switch (block.type) {
    case "codeBlock": {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = block.content[0]?.text ?? "";
      pre.append(code);
      return pre;
    }
    case "bulletList":
    case "orderedList": {
      const list = block.type === "orderedList" ? document.createElement("ol") : document.createElement("ul");
      if (block.type === "orderedList") {list.setAttribute("start", String(block.attrs.order));}
      for (const item of block.content) {
        const entry = document.createElement("li");
        entry.append(...item.content.map(renderBlock));
        list.append(entry);
      }
      return list;
    }
    case "heading":
    case "paragraph": {
      const text = document.createElement(block.type === "heading" ? `h${block.attrs.level}` : "p");
      text.append(...block.content.map(renderInline));
      return text;
    }
  }
}

export function renderDefectMarkdown(view: HTMLElement, source: string): void {
  view.replaceChildren(...defectMarkdown(source).content.map(renderBlock));
}
