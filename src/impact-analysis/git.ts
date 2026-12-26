import { execFileSync } from "node:child_process";
import type { SourceChange } from "./changes";
import { maxFiles, maxSourceBytes, maxTotalBytes } from "./input";

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

// Only the CLI opts in to reading local objects. Never use paths, filters or checkout files to read blobs.
export function gitChanges(base: string, head: string, cutoff?: number): SourceChange[] {
  if (!objectId.test(base) || !objectId.test(head)) {throw new Error("Use two full commit IDs.");}
  const deadline = Date.now() + 15_000;
  const git = (...args: string[]) => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) {throw new Error("Local Git comparison timed out.");}
    try {
      return utf8.decode(execFileSync("git", ["--no-pager", "--no-lazy-fetch", "--no-replace-objects", ...args], {
        timeout, killSignal: "SIGKILL", maxBuffer: maxSourceBytes, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
      }));
    } catch {
      throw new Error("Cannot read local Git objects. Check Git support, commit availability, UTF-8 and size limits.");
    }
  };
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
  const fields = git("diff-tree", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=none", "-r", "-z", "--raw", "--no-abbrev", base, head, "--").split("\0");
  if (fields.pop() !== "" || fields.length % 2 || fields.length > 2 * maxFiles) {
    throw new Error("Invalid or oversized Git diff. Compare at most 50 files.");
  }
  let remaining = maxTotalBytes;
  function source(id: string) {
    if (/^0+$/.test(id)) {return null;}
    const text = git("cat-file", "blob", id);
    remaining -= Buffer.byteLength(text);
    if (remaining < 0 || text.includes("\0")) {throw new Error("Git diff contains binary or oversized source.");}
    return text;
  }
  const changes: SourceChange[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const meta = fields[i]?.match(/^:(?:100644|100755|000000) (?:100644|100755|000000) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/);
    const file = fields[i + 1];
    const from = meta?.[1];
    const to = meta?.[2];
    if (!file || !from || !to || !objectId.test(from) || !objectId.test(to)) {
      throw new Error("Only regular files in local Git revisions are supported.");
    }
    changes.push({ file, before: source(from), after: source(to) });
  }
  return changes;
}
