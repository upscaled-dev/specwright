import * as path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { gitBlobId, gitCheckoutId, gitTreeBlobs, localGitCommand } from "../core/execution-git";
import type { FrameworkScan } from "../framework-map/scan";
import { portablePath } from "../framework-map/storage";
import { samePath } from "../utils/path-keys";
import type { CommittedImpactSelection } from "../webview/impact-protocol";
import { isSourceFile } from "./changes";
import { readGitChanges } from "./git";
import { isFullCommitId, type ImpactRevision } from "./snapshot";

export class ImpactCheckoutError extends Error {}

export type ImpactCheckout = { root: string; repositoryId: string; revision: ImpactRevision; branch: string | null };

function runIn(root: string, signal: AbortSignal, timeoutMs: number) {
  const run = localGitCommand(signal, timeoutMs);
  return (args: readonly string[], maxBytes?: number, input?: string) => run(root, args, maxBytes, input);
}

const refName = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/;

async function commitFor(git: ReturnType<typeof runIn>, name: string, message: string): Promise<string> {
  try {
    const object = isFullCommitId(name) ? name :
      (await git(["show-ref", "--verify", "--head", "--hash", "--", name])).toString().trim();
    if (isFullCommitId(object)) {
      const commit = (await git(["rev-parse", "--verify", "--end-of-options", `${object}^{commit}`])).toString().trim();
      if (isFullCommitId(commit)) {return commit;}
    }
  } catch { /* missing or unreadable local ref/object */ }
  throw new ImpactCheckoutError(message);
}

async function baselineCommit(git: ReturnType<typeof runIn>, baseline: string): Promise<string> {
  const unavailable = "Enter an available local baseline branch, tag or full commit ID.";
  if (!refName.test(baseline)) {throw new ImpactCheckoutError(unavailable);}
  if (baseline === "HEAD" || baseline.startsWith("refs/") || isFullCommitId(baseline)) {
    return commitFor(git, baseline, unavailable);
  }
  const candidates = new Set([`refs/${baseline}`, `refs/heads/${baseline}`, `refs/tags/${baseline}`,
    `refs/remotes/${baseline}`, `refs/remotes/${baseline}/HEAD`]);
  const output = await git(["for-each-ref", "--format=%(refname)", "--", ...candidates]);
  const refs = output.toString().split("\n").filter(ref => candidates.has(ref.trimEnd()));
  if (refs.length > 1) {
    throw new ImpactCheckoutError("The baseline name is ambiguous. Enter a full ref such as refs/heads/main or a full commit ID.");
  }
  return commitFor(git, refs[0]?.trimEnd() ?? baseline, unavailable);
}

export async function resolveImpactCheckout(folder: string, selection: CommittedImpactSelection, signal: AbortSignal): Promise<ImpactCheckout> {
  const root = await realpath(folder);
  if (!samePath(folder, root)) {
    throw new ImpactCheckoutError(`Open the checkout at its canonical path ${root}, then review the change again.`);
  }
  const git = runIn(root, signal, 4_000);
  let top: string;
  try {top = (await git(["rev-parse", "--show-toplevel"])).toString().replace(/\r?\n$/, "");}
  catch {throw new ImpactCheckoutError("Open a readable local Git checkout. Update Git if this repository uses a partial clone.");}
  if (!top || await realpath(top) !== root) {
    throw new ImpactCheckoutError("Open the repository root as a workspace folder to review this change.");
  }
  const repositoryId = gitCheckoutId(root);
  const base = await baselineCommit(git, selection.baseline);
  const checkedOut = await commitFor(git, "HEAD", "Check out the commit you want to review.");
  const current = (await git(["symbolic-ref", "--quiet", "HEAD"]).catch((error: unknown) => {
    if ((error as { code?: number }).code === 1) {return Buffer.alloc(0);}
    throw error;
  })).toString().trim();
  if (current && !current.startsWith("refs/heads/")) {throw new ImpactCheckoutError("Check out a local branch or commit and review again.");}
  const branch = current ? current.slice("refs/heads/".length) : null;
  let head = checkedOut;
  if (selection.mode === "branch") {
    const missingBranch = "Enter an existing local branch name and check it out.";
    if (!refName.test(selection.target)) {throw new ImpactCheckoutError(missingBranch);}
    const ref = `refs/heads/${selection.target}`;
    head = await commitFor(git, ref, missingBranch);
    if (current !== ref || head !== checkedOut) {throw new ImpactCheckoutError(missingBranch);}
  } else if (selection.mode === "pull-request") {
    if (!/^[1-9]\d*$/.test(selection.target)) {throw new ImpactCheckoutError("Enter a pull request number.");}
    const ref = `refs/pull/${selection.target}/head`;
    head = await commitFor(git, ref, `Local pull request ref ${ref} is unavailable. Make the ref available locally and try again.`);
    if (head !== checkedOut) {throw new ImpactCheckoutError(`Check out the commit at ${ref}, then review again.`);}
  }
  return { root, repositoryId, revision: { base, head }, branch };
}

export function sameImpactCheckout(current: ImpactCheckout, reviewed: ImpactCheckout): boolean {
  return current.repositoryId === reviewed.repositoryId && current.branch === reviewed.branch && current.revision.base === reviewed.revision.base &&
    current.revision.head === reviewed.revision.head;
}

function* pathBatches(paths: Iterable<string>) {
  let files: string[] = [];
  let bytes = 0;
  for (const file of paths) {
    const length = Buffer.byteLength(file) + 1;
    if (bytes + length > 16 * 1024 && files.length) {
      yield files;
      files = [];
      bytes = 0;
    }
    files.push(file);
    bytes += length;
  }
  if (files.length) {yield files;}
}

export async function verifyCommittedSources(checkout: ImpactCheckout, sources: FrameworkScan["sources"], signal: AbortSignal): Promise<void> {
  const git = runIn(checkout.root, signal, 5_000);
  const { head } = checkout.revision;
  for (const files of pathBatches(sources.keys())) {
    const tree = gitTreeBlobs((await git(["ls-tree", "-rz", "--full-tree", head, "--", ...files])).toString());
    for (const file of files) {
      const source = sources.get(file);
      if (!source || tree.get(file) !== gitBlobId(Buffer.from(source.text), head)) {
        throw new ImpactCheckoutError(`${file} differs from the checked-out commit. Save and commit your source changes, or restore the reviewed files.`);
      }
    }
  }
}

export async function verifyStagedSources(checkout: ImpactCheckout, paths: Iterable<string>, signal: AbortSignal): Promise<void> {
  const git = runIn(checkout.root, signal, 5_000);
  for (const files of pathBatches(paths)) {
    try {await git(["-c", "core.fsmonitor=false", "diff-index", "--cached", "--quiet", "--no-ext-diff", "--no-textconv",
      "--ignore-submodules=none", checkout.revision.head, "--", ...files]);}
    catch (error) {
      signal.throwIfAborted();
      if ((error as { code?: number }).code === 1) {
        throw new ImpactCheckoutError("Reviewed source files have staged changes. Commit or unstage them, then review again.");
      }
      throw new ImpactCheckoutError("Could not verify the Git index. Check the local repository and try again.");
    }
  }
}

const isGraphSource = (file: string) => file.endsWith(".feature") || isSourceFile(file);

export async function verifyUnavailableSources(checkout: ImpactCheckout, probes: ReadonlySet<string>, afterSources: readonly string[],
  signal: AbortSignal): Promise<void> {
  const git = runIn(checkout.root, signal, 5_000);
  const { head } = checkout.revision;
  const [unstaged, staged] = await Promise.all([
    git(["-c", "core.fsmonitor=false", "ls-files", "--deleted", "-z", "--"]),
    git(["-c", "core.fsmonitor=false", "diff-index", "--cached", "--name-only", "--diff-filter=DT", "-z", "--no-ext-diff", "--no-textconv",
      "--ignore-submodules=none", head, "--"]),
  ]);
  const unavailable = new Set(probes);
  for (const output of [unstaged, staged]) {
    for (const file of output.toString().split("\0")) {
      if (isGraphSource(file) && portablePath(file)) {unavailable.add(file);}
    }
  }
  // An index flag can suppress a deletion from ls-files. Check changed source paths directly as well.
  for (const file of afterSources) {
    signal.throwIfAborted();
    if (!isGraphSource(file) || !portablePath(file) || unavailable.has(file)) {continue;}
    const entry = await lstat(path.join(checkout.root, file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {return undefined;}
      throw error;
    });
    if (!entry?.isFile()) {unavailable.add(file);}
  }
  for (const files of pathBatches(unavailable)) {
    const tree = gitTreeBlobs((await git(["ls-tree", "-rz", "--full-tree", head, "--", ...files])).toString());
    const missing = files.find(file => tree.has(file));
    if (missing) {throw new ImpactCheckoutError(`Tracked source ${missing} is unavailable or no longer matches the checkout. Restore the committed source and review again.`);}
  }
}

export function checkoutChanges(checkout: ImpactCheckout, signal: AbortSignal) {
  return readGitChanges(runIn(checkout.root, signal, 10_000), checkout.revision.base, checkout.revision.head);
}

export async function changedSourceLines(checkout: ImpactCheckout, files: Iterable<string>, signal: AbortSignal) {
  const git = runIn(checkout.root, signal, 8_000);
  const changed = new Map<string, { start: number; end: number }[]>();
  for (const file of files) {
    const patch = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0",
      "--inter-hunk-context=0", "--ignore-submodules=all", checkout.revision.base, checkout.revision.head, "--", file], 5 * 1024 * 1024)
      .catch(() => {signal.throwIfAborted(); return undefined;});
    if (!patch) {continue;}
    const lines = [];
    for (const match of patch.toString().matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(match[1]);
      const count = Number(match[2] ?? 1);
      if (start > 0 && count > 0) {lines.push({ start, end: start + count - 1 });}
    }
    changed.set(file, lines);
  }
  return changed;
}
