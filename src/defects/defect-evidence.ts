import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Logger } from "../utils/logger";
import { fileVersion } from "../traceability/file-version";
import { EVIDENCE_MAX_FILE_BYTES, nodeEvidenceFs } from "../traceability/evidence-resolution";

export interface DefectFile {
  readonly id: string;
  readonly file: string;
  readonly root?: string | undefined;
  readonly version: string;
  readonly size: number;
}

export function inFolder(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function fileInFolder(file: string, root: string | undefined): Promise<string | undefined> {
  if (!path.isAbsolute(file)) {return undefined;}
  if (!root) {return file;}
  if (!inFolder(root, file)) {return undefined;}
  const resolvedRoot = await fs.realpath(root);
  const resolvedFile = await fs.realpath(file);
  const expected = path.join(resolvedRoot, path.relative(root, file));
  return inFolder(resolvedRoot, resolvedFile) && path.relative(expected, resolvedFile) === ""
    ? resolvedFile : undefined;
}

export async function captureDefectFile(
  file: string,
  root?: string,
  expected?: string
): Promise<DefectFile | undefined> {
  try {
    const resolved = await fileInFolder(file, root);
    if (!resolved) {return undefined;}
    const stat = await fs.lstat(resolved, { bigint: true });
    const version = fileVersion(stat);
    if (!stat.isFile() || stat.size > EVIDENCE_MAX_FILE_BYTES || (expected !== undefined && expected !== version)) {return undefined;}
    return { id: randomUUID(), file, root, version, size: Number(stat.size) };
  } catch {
    return undefined;
  }
}

export async function usableDefectFile(evidence: DefectFile): Promise<string | undefined> {
  try {
    const resolved = await fileInFolder(evidence.file, evidence.root);
    if (resolved && await nodeEvidenceFs.version?.(resolved) === evidence.version) {return resolved;}
  } catch { /* files may have been removed since the run */ }
  return undefined;
}

export async function readDefectFile(evidence: DefectFile, maxBytes: number, signal?: AbortSignal): Promise<Buffer | undefined> {
  const file = await usableDefectFile(evidence);
  return file ? nodeEvidenceFs.read(file, maxBytes, evidence.version, signal) : undefined;
}

export function screenshotType(file: string, data: Buffer): string | undefined {
  const extension = path.extname(file).toLowerCase();
  if (extension === ".png" && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if ((extension === ".jpg" || extension === ".jpeg") && data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
    return "image/jpeg";
  }
  return undefined;
}

export async function exportDefectDraft(
  destination: string, markdown: string, files: readonly DefectFile[], signal: AbortSignal, logger: Logger,
): Promise<string> {
  signal.throwIfAborted();
  const result = path.join(destination, `specwright-defect-${randomUUID()}`);
  const staging = await fs.mkdtemp(path.join(destination, ".specwright-defect-"));
  const staged: string[] = [];
  const write = async (name: string, data: string | Buffer): Promise<void> => {
    signal.throwIfAborted();
    const file = path.join(staging, name);
    const handle = await fs.open(file, "wx");
    staged.push(file);
    try {await handle.writeFile(data, { signal });} finally {await handle.close();}
  };
  try {
    const listings: string[] = [];
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const data = await readDefectFile(file, EVIDENCE_MAX_FILE_BYTES, signal).catch(() => undefined);
      signal.throwIfAborted();
      if (!data) {continue;}
      const name = `${index + 1}-${path.basename(file.file).replace(/[^a-zA-Z0-9_.-]/g, "_").slice(-140)}`;
      await write(name, data);
      listings.push(`- ${name}`);
    }
    const text = markdown + (listings.length ? `\n## Evidence\n${listings.join("\n")}\n` : "");
    await write("defect.md", text);
    signal.throwIfAborted();
    await fs.rename(staging, result);
    return `Exported to ${result}.${listings.length < files.length ? " Some files are unavailable or changed since capture." : ""}`;
  } catch (error) {
    await Promise.allSettled(staged.map((file) => fs.unlink(file)));
    await fs.rmdir(staging).catch(() => logger.warn("Could not remove an unfinished Defects export directory."));
    throw error;
  }
}
