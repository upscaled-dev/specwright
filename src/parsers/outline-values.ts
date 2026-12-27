import { replaceBounded } from "../utils/text";

export function unescapeTableCell(cell: string): string {
  return cell.replace(/\\([\\|n])/g, (_escape, character: string) => (character === "n" ? "\n" : character));
}

/** Apply one Examples row using the same placeholder substitution Gherkin uses for pickles. */
export function substituteOutlineValues(
  text: string,
  headers: readonly string[],
  values: readonly string[],
  limit?: number
): string {
  if (limit !== undefined) {
    return replaceBounded(text, /<([^<>]+)>/g, limit, (token) => values[headers.indexOf(token[1] ?? "")] ?? token[0]);
  }
  let substituted = text;
  for (const [index, value] of values.entries()) {
    const header = headers[index];
    if (header) {substituted = substituted.replaceAll(`<${header}>`, () => value);}
  }
  return substituted;
}
