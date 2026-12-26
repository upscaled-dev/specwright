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
