/** Split a row at unescaped pipes. Cells keep their escapes for formatting. */
export function parseRow(row: string): string[] {
  const trimmed = row.trimStart();
  const cells: string[] = [];
  let buf = "";
  // The opening pipe starts the first cell. Text after the last separator doesn't form a cell.
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && (trimmed[i + 1] === "|" || trimmed[i + 1] === "\\")) {
      buf += trimmed.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  return cells;
}

export function unescapeTableCell(cell: string): string {
  return cell.replace(/\\([\\|n])/g, (_escape, character: string) => (character === "n" ? "\n" : character));
}
