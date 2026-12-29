import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { fileVersion } from "../traceability/file-version";
import { isFullCommitId } from "../utils/git-revision";
import type { ExecutionSourceBinding } from "./execution-source";

type Checkout = Pick<ExecutionSourceBinding, "repositoryId" | "revision">;

const runGit = promisify(execFile);
const MAX_FILES = 2_000;
const MAX_REPOSITORIES = 16;
const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_ARGUMENT_BYTES = 16 * 1024;
const PROMISOR_CONFIG = String.raw`^(extensions\.partialclone|remote\..*\.promisor)$`;

export function localGitCommand(signal: AbortSignal, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const checked = new Set<string>();
  let noLazyFetch = true;
  async function run(root: string, args: readonly string[], maxBuffer = 1024 * 1024, input?: string) {
    signal.throwIfAborted();
    const timeout = deadline - Date.now();
    if (timeout <= 0) {throw new Error("Local Git metadata timed out.");}
    const flags = ["--no-pager", ...(noLazyFetch ? ["--no-lazy-fetch"] : []), "--no-replace-objects", "--literal-pathspecs"];
    const child = runGit("git", [...flags, ...args], {
      cwd: root, signal, timeout, killSignal: "SIGKILL", windowsHide: true, maxBuffer, encoding: "buffer",
      env: { ...env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    if (input !== undefined) {
      child.child.stdin?.on("error", () => undefined);
      child.child.stdin?.end(input);
    }
    return (await child).stdout;
  }
  return async (root: string, args: readonly string[], maxBuffer?: number, input?: string) => {
    if (noLazyFetch) {
      try {return await run(root, args, maxBuffer, input);}
      catch (error) {
        if (!reportsUnsupportedOption(error)) {throw error;}
        noLazyFetch = false;
      }
    }
    // Older Git can ignore the environment guard. Check config before accessing any objects.
    if (!checked.has(root)) {
      try {await run(root, ["config", "--get-regexp", PROMISOR_CONFIG]);}
      catch (error) {
        const { code, stderr } = error as GitError;
        if (code !== 1 || stderr?.length !== 0) {throw error;}
        checked.add(root);
      }
      if (!checked.has(root)) {throw new Error("Local Git cannot disable lazy fetch for this repository.");}
    }
    return run(root, args, maxBuffer, input);
  };
}

export function gitCheckoutId(root: string): string {
  const metadata = fs.statSync(path.join(root, ".git"), { bigint: true });
  return createHash("sha256").update(`${root}\0${metadata.dev}\0${metadata.ino}`).digest("hex");
}

export function gitBlobId(data: Buffer, revision: string): string {
  return createHash(revision.length === 40 ? "sha1" : "sha256")
    .update(`blob ${data.length}\0`).update(data).digest("hex");
}

export function gitTreeBlobs(tree: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of tree.split("\0")) {
    const match = entry.match(/^(?:100644|100755) blob ([a-f0-9]+)\t([\s\S]+)$/);
    if (match?.[1] && match[2]) {blobs.set(match[2], match[1]);}
  }
  return blobs;
}

type GitError = { readonly code?: number; readonly stderr?: Buffer };

function reportsUnsupportedOption(error: unknown): boolean {
  const { code, stderr } = error as GitError;
  return code === 129 && /^unknown option: --no-lazy-fetch\r?\n/.test(stderr?.toString() ?? "");
}

/** Scope Git to the checkout containing a real feature file, including nested repositories. */
function groupByCheckout(files: readonly string[]): Map<string, string[]> {
  const known = new Map<string, string | undefined>();
  const rootFor = (directory: string): string | undefined => {
    if (known.has(directory)) {return known.get(directory);}
    const metadata = fs.lstatSync(path.join(directory, ".git"), { throwIfNoEntry: false });
    const parent = path.dirname(directory);
    const root = metadata ? directory : parent === directory ? undefined : rootFor(parent);
    known.set(directory, root);
    return root;
  };
  const groups = new Map<string, string[]>();
  for (const file of new Set(files)) {
    try {
      if (!fs.lstatSync(file).isFile()) {continue;}
      const root = rootFor(fs.realpathSync.native(path.dirname(file)));
      if (!root) {continue;}
      const group = groups.get(root) ?? [];
      group.push(file);
      groups.set(root, group);
    } catch { /* unavailable metadata is optional */ }
  }
  return groups;
}

function relativeFile(root: string, file: string): string {
  return path.relative(root, path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file))).split(path.sep).join("/");
}

/** Read only local commit and tree objects. Feature content is hashed raw, without Git filters. */
export async function readExecutionGit(
  files: readonly string[], signal: AbortSignal, mode: "binding" | "checkout",
): Promise<{ bindings: ReadonlyMap<string, ExecutionSourceBinding>; checkouts: ReadonlyMap<string, Checkout> }> {
  const bindings = new Map<string, ExecutionSourceBinding>();
  const checkouts = new Map<string, Checkout>();
  const result = { bindings, checkouts };
  if (signal.aborted || files.length > MAX_FILES) {return result;}
  const groups = groupByCheckout(files);
  if (!groups.size || groups.size > MAX_REPOSITORIES) {return result;}
  const command = localGitCommand(signal, 3_000);
  const git = async (root: string, ...args: string[]) => (await command(root, args)).toString();
  let remaining = MAX_SOURCE_BYTES;
  for (const [root, group] of groups) {
    if (signal.aborted) {break;}
    try {
      const repositoryId = gitCheckoutId(root);
      const output = (await git(root, "rev-parse", "--show-toplevel", "--verify", "--end-of-options", "HEAD^{commit}")).trimEnd();
      const newline = output.lastIndexOf("\n");
      const revision = output.slice(newline + 1);
      if (newline < 0 || !isFullCommitId(revision) || fs.realpathSync.native(output.slice(0, newline).replace(/\r$/, "")) !== root) {continue;}
      const checkout = Object.freeze({ repositoryId, revision });
      if (mode === "checkout") {
        for (const file of group) {checkouts.set(file, checkout);}
        continue;
      }
      const relative = group.map((file) => [file, relativeFile(root, file)] as const);
      let batch: typeof relative = [];
      let bytes = 0;
      const inspect = async () => {
        const tree = await git(root, "ls-tree", "-rz", "--full-tree", revision, "--", ...batch.map(([, file]) => file));
        const blobs = gitTreeBlobs(tree);
        for (const [file, key] of batch) {
          const blob = blobs.get(key);
          if (!blob) {
            bindings.set(file, Object.freeze({ ...checkout, sourceState: "local" }));
            continue;
          }
          try {
            const before = fs.lstatSync(file, { bigint: true });
            const size = Number(before.size);
            if (!before.isFile() || size > MAX_FILE_BYTES || size > remaining) {continue;}
            const data = Buffer.alloc(size + 1);
            const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
            let read: number;
            try {
              if (fileVersion(fs.fstatSync(fd, { bigint: true })) !== fileVersion(before)) {continue;}
              read = fs.readSync(fd, data, 0, data.length, 0);
            } finally {fs.closeSync(fd);}
            if (read !== size || fileVersion(before) !== fileVersion(fs.lstatSync(file, { bigint: true }))) {continue;}
            remaining -= size;
            const hash = gitBlobId(data.subarray(0, size), revision);
            bindings.set(file, Object.freeze({ ...checkout, sourceState: hash === blob ? "committed" : "local" }));
          } catch { /* the feature changed while reading it */ }
        }
      };
      for (const entry of relative) {
        const entryBytes = Buffer.byteLength(entry[1]) + 1;
        if (entryBytes > MAX_ARGUMENT_BYTES) {continue;}
        if (bytes + entryBytes > MAX_ARGUMENT_BYTES) {
          await inspect();
          batch = [];
          bytes = 0;
        }
        batch.push(entry);
        bytes += entryBytes;
      }
      if (batch.length) {await inspect();}
    } catch { /* Git is optional or this checkout changed */ }
  }
  return result;
}
