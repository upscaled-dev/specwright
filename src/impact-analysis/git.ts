import { execFileSync } from "node:child_process";
import { isSourceFile, type SourceChange } from "./changes";
import { maxFiles, maxSourceBytes, maxTotalBytes } from "./input";
import { isFullCommitId } from "./snapshot";

const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

const unreadable = () =>
  new Error("Cannot read local Git objects. Check Git support, commit availability, UTF-8 and size limits.");

// The CLI uses synchronous local object reads. Neither reader uses paths or filters to read blobs.
export function gitChanges(base: string, head: string, cutoff?: number): SourceChange[] {
  if (!isFullCommitId(base) || !isFullCommitId(head)) {throw new Error("Use two full commit IDs.");}
  const deadline = Date.now() + 15_000;
  // An inherited GIT_DIR or object directory would redirect these reads to another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  function run(args: string[], maxBuffer: number, input?: string) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) {throw new Error("Local Git comparison timed out.");}
    try {
      return { failed: false, output: execFileSync("git", ["--no-pager", "--no-lazy-fetch", "--no-replace-objects", ...args], {
        timeout, killSignal: "SIGKILL", maxBuffer, windowsHide: true, stdio: "pipe", ...(input && { input }),
        env: { ...env, GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
      }) };
    } catch (error) {
      return { failed: true, output: (error as { stdout?: Buffer | null }).stdout ?? Buffer.alloc(0) };
    }
  }
  function git(...args: string[]) {
    const { failed, output } = run(args, maxSourceBytes);
    if (failed) {throw unreadable();}
    return decode(output);
  }
  for (const revision of [base, head]) {
    // A 40-character ID can also be an abbreviation in a repository with 64-character IDs.
    if (git("rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`).trim() !== revision) {
      throw new Error("Use two full commit IDs from this repository.");
    }
    if (cutoff !== undefined) {
      const seconds = git("show", "--no-patch", "--format=%ct", "--no-notes", "--no-show-signature", revision, "--").trim();
      const timestamp = Number(seconds);
      if (!/^-?\d+$/.test(seconds) || !Number.isSafeInteger(timestamp)) {
        throw new Error("Cannot read a valid Git committer timestamp.");
      }
      if (timestamp > cutoff / 1000) {throw new Error("Git commits must be recorded by the replay cutoff.");}
    }
  }
  const entries = diffEntries(git(...diffArguments(base, head)));
  const input = blobInput(entries);
  const batch = input && run(["cat-file", "--batch"], blobBuffer, input);
  const changes = sourceChanges(entries, batch ? batch.output : Buffer.alloc(0));
  if (batch && batch.failed) {throw unreadable();}
  return changes;
}

export async function readGitChanges(
  git: (args: readonly string[], maxBytes?: number, input?: string) => Promise<Buffer>, base: string, head: string,
): Promise<SourceChange[]> {
  const entries = diffEntries(decode(await git(diffArguments(base, head), maxSourceBytes)));
  const input = blobInput(entries);
  const blobs = input ? await git(["cat-file", "--batch"], blobBuffer, input) : Buffer.alloc(0);
  return sourceChanges(entries, blobs);
}

function decode(bytes: Buffer): string {
  try {return utf8.decode(bytes);}
  catch {throw unreadable();}
}

function diffArguments(base: string, head: string) {
  return ["diff-tree", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", "-r", "-z", "--raw", "--no-abbrev", base, head, "--"];
}

const absent = (id: string) => /^0+$/.test(id);

function diffEntries(output: string) {
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 || fields.length > 2 * maxFiles) {
    throw new Error("Invalid or oversized Git diff. Compare at most 50 files.");
  }
  const entries: { file: string; from: string; to: string; unread: SourceChange | undefined }[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [, fromMode, toMode, from, to] = /^:(100644|100755|120000|160000|000000) (100644|100755|120000|160000|000000) ([a-f0-9]+) ([a-f0-9]+) [AMDT]$/
      .exec(fields[i] ?? "") ?? [];
    const file = fields[i + 1];
    if (!file || !isFullCommitId(from) || !isFullCommitId(to)) {throw new Error("Invalid Git diff entry.");}
    const regular = [fromMode, toMode].every((mode) => mode !== "120000" && mode !== "160000");
    let unread: SourceChange | undefined;
    if (!regular || !isSourceFile(file)) {
      // An executable bit flip changes no content, so it is an identical pair. A type change can also keep its object ID.
      unread = regular && from === to ? { file, before: "", after: "" }
        : { file, before: absent(from) ? null : from, after: absent(to) ? null : to, unread: true };
    }
    entries.push({ file, from, to, unread });
  }
  return entries;
}

function blobInput(entries: ReturnType<typeof diffEntries>) {
  const ids = entries.flatMap(({ from, to, unread }) => (unread ? [] : [from, to])).filter((id) => !absent(id));
  return ids.length ? `${ids.join("\n")}\n` : "";
}

// Room for the last blob that can still pass and every header.
const blobBuffer = maxTotalBytes + 2 * maxSourceBytes;

function sourceChanges(entries: ReturnType<typeof diffEntries>, output: Buffer): SourceChange[] {
  let offset = 0;
  let remaining = maxTotalBytes;
  function source(id: string) {
    if (absent(id)) {return null;}
    const start = output.indexOf("\n", offset) + 1;
    const [name, type, length] = output.toString("latin1", offset, start).trimEnd().split(" ");
    const end = start + Number(length);
    // Git writes a newline after each blob, so a complete one never reaches the end of the output.
    if (name !== id || type !== "blob" || end - start > maxSourceBytes || !(end < output.length)) {throw unreadable();}
    offset = end + 1;
    const text = decode(output.subarray(start, end));
    remaining -= end - start;
    if (remaining < 0 || text.includes("\0")) {throw new Error("Git diff contains binary or oversized source.");}
    return text;
  }
  return entries.map(({ file, from, to, unread }) => unread ?? { file, before: source(from), after: source(to) });
}
