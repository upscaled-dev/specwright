import * as fs from "node:fs/promises";
import * as path from "node:path";
import { captureDefectFile, readDefectFile } from "../defects/defect-evidence";
import { checkedSpecwrightDirectory } from "../framework-map/storage";
import { sourceTextFingerprint } from "../traceability/file-version";
import { writeExclusiveFile } from "../utils/exclusive-file";
import { validKnowledgeScope, type KnowledgeScope } from "../webview/impact-knowledge-protocol";
import { approvedKnowledge, emptyKnowledge, sameKnowledgeScope, type ApprovedKnowledge } from "./team-knowledge";

const maxVersions = 64;
const maxVersionBytes = 128 * 1024;
const maxDirectoryEntries = 4096;
const workspaceDirectory = ".specwright";
const unavailable = "The shared knowledge files are unavailable. Review the workspace copies before making changes.";
const changed = "Shared knowledge changed. Review the current version before approving.";

type Version = { readonly token: string; readonly snapshot: ApprovedKnowledge };

function prefix(scope: KnowledgeScope): string {
  if (!validKnowledgeScope(scope)) {throw new Error("Enter a project and domain.");}
  return `impact-knowledge.${scope.project}.${scope.domain}.v`;
}

async function readVersion(root: string, dir: string, name: string, scope: KnowledgeScope,
  ordinal: number, signal: AbortSignal): Promise<Version> {
  const file = path.join(dir, name);
  if (!(await fs.lstat(file)).isFile()) {throw new Error(unavailable);}
  const ref = await captureDefectFile(file, root);
  const bytes = ref && await readDefectFile(ref, maxVersionBytes, signal);
  if (!bytes) {throw new Error(unavailable);}
  const text = bytes.toString("utf8");
  const snapshot: unknown = JSON.parse(text);
  if (!approvedKnowledge(snapshot) || snapshot.version !== ordinal || !sameKnowledgeScope(snapshot.scope, scope)) {throw new Error(unavailable);}
  return { token: sourceTextFingerprint(text), snapshot };
}

export async function loadKnowledge(root: string, scope: KnowledgeScope, signal: AbortSignal) {
  const start = prefix(scope);
  signal.throwIfAborted();
  const owner = await checkedSpecwrightDirectory(root, false);
  const versions: Version[] = [];
  if (owner) {
    const directory = path.join(root, workspaceDirectory);
    const listing = await fs.opendir(directory);
    const entries: { name: string; ordinal: number }[] = [];
    let count = 0;
    for await (const entry of listing) {
      signal.throwIfAborted();
      if (++count > maxDirectoryEntries) {throw new Error(unavailable);}
      if (!entry.name.startsWith(start) || !entry.name.endsWith(".json")) {continue;}
      const suffix = entry.name.slice(start.length);
      const ordinal = Number(/^([1-9]\d{0,15})\.json$/u.exec(suffix)?.[1]);
      if (!Number.isSafeInteger(ordinal) || !entry.isFile()) {throw new Error(unavailable);}
      entries.push({ name: entry.name, ordinal });
    }
    const latest = entries.sort((a, b) => a.ordinal - b.ordinal).slice(-maxVersions);
    const first = latest[0]?.ordinal ?? 0;
    for (const [index, { name, ordinal }] of latest.entries()) {
      if (ordinal !== first + index) {throw new Error(unavailable);}
      versions.push(await readVersion(root, directory, name, scope, ordinal, signal));
    }
    if (owner !== await checkedSpecwrightDirectory(root, false)) {throw new Error(changed);}
  }
  const current = versions.at(-1) ?? { token: "", snapshot: emptyKnowledge(scope) };
  return { current, versions };
}

export async function publishKnowledge(root: string, snapshot: ApprovedKnowledge, reviewed: string, signal: AbortSignal,
  restore?: { readonly version: number; readonly token: string }): Promise<Awaited<ReturnType<typeof loadKnowledge>>> {
  if (!approvedKnowledge(snapshot)) {throw new Error("The shared knowledge version is invalid.");}
  signal.throwIfAborted();
  const owner = await checkedSpecwrightDirectory(root, true);
  if (!owner) {throw new Error(changed);}
  const verify = async (): Promise<readonly Version[]> => {
    const { current, versions } = await loadKnowledge(root, snapshot.scope, signal);
    if (current.token !== reviewed || snapshot.version !== current.snapshot.version + 1 ||
        (restore && restore.version !== 0 && !versions.some(({ snapshot, token }) => snapshot.version === restore.version && token === restore.token))) {
      throw new Error(changed);
    }
    return versions;
  };
  await verify();
  const contents = `${JSON.stringify(snapshot, null, 2)}\n`;
  if (Buffer.byteLength(contents) > maxVersionBytes) {throw new Error("The shared knowledge version is too large.");}
  const directory = path.join(root, workspaceDirectory);
  const target = path.join(directory, `${prefix(snapshot.scope)}${snapshot.version}.json`);
  const retained = await writeExclusiveFile(target, contents, signal, { id: owner, current: () => checkedSpecwrightDirectory(root, false) }, verify);
  const current = { token: sourceTextFingerprint(contents), snapshot };
  return { current, versions: [...retained, current].slice(-maxVersions) };
}
