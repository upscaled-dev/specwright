/** Quote an argument for a command that runs through a platform shell. */
export function shellQuote(
  value: string,
  platform: NodeJS.Platform = process.platform
): string {
  return platform === "win32" ? windowsQuote(value) : quoteExecutableArgument(value);
}

/** Quote an argument for parseExecutableCommand, whose syntax is the same on every platform. */
export function quoteExecutableArgument(value: string): string {
  const escaped = value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("$", String.raw`\$`)
    .replaceAll("`", "\\`")
    .replaceAll('"', String.raw`\"`);
  return `"${escaped}"`;
}

// `$` and `` ` `` are literal in cmd.exe and must NOT be escaped. Known gap: `%VAR%` of an
// existing environment variable still expands inside cmd double quotes; there is no in-quote
// escape for `%` on the command line, and test titles matching a set variable are rare enough
// that we accept it.
function windowsQuote(value: string): string {
  // Single linear pass instead of /(\\*)"/ replaces: buffer each run of backslashes and decide
  // its fate at the next non-backslash character.
  let escaped = "";
  let backslashes = 0;
  for (const ch of value) {
    if (ch === "\\") {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      // A run of backslashes directly before a double quote: double the run, then escape the
      // quote itself so the child's argv parser keeps it literal (and stays in quoted mode).
      escaped += "\\".repeat(backslashes * 2) + String.raw`\"`;
    } else {
      escaped += "\\".repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  // A trailing run of backslashes sits before the closing quote we add: double it so that
  // quote isn't swallowed as an escaped literal.
  escaped += "\\".repeat(backslashes * 2);
  return `"${escaped}"`;
}

/** Read literal argv with source spans for callers that need to preserve the original spelling. */
export function tokenizeExecutableCommand(command: string): Array<{ value: string; start: number; end: number }> {
  const tokens: Array<{ value: string; start: number; end: number }> = [];
  const offset = command.length - command.trimStart().length;
  let token = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let start: number | undefined;
  const push = (end: number): void => {
    if (start === undefined) {return;}
    tokens.push({ value: token, start: offset + start, end: offset + end });
    token = "";
    start = undefined;
  };
  const source = command.trim();
  for (let index = 0; index < source.length; index += 1) {
    const character = source.charAt(index);
    if (start === undefined && /\s/u.test(character)) {continue;}
    start ??= index;
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      const next = source[index + 1];
      const escapable = quote === '"'
        ? next !== undefined && ['"', "\\", "$", "`"].includes(next)
        : next !== undefined && (/\s/u.test(next) || ['"', "'", "\\"].includes(next));
      if (escapable) {
        escaped = true;
        continue;
      }
      token += character;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) {quote = undefined;}
      else {token += character;}
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (/\s/u.test(character)) {
      push(index);
      continue;
    }
    if ("&|;<>".includes(character)) {
      throw new Error(`Shell operator '${character}' is not supported in executable commands.`);
    }
    token += character;
  }
  if (escaped || quote !== undefined) {throw new Error("Command has an unfinished quote or escape.");}
  push(source.length);
  return tokens;
}
