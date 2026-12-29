import * as fs from "node:fs/promises";
import * as path from "node:path";
import { captureDefectFile, readDefectFile } from "../defects/defect-evidence";
import { portablePath } from "../framework-map/storage";
import { writeExclusiveFile } from "../utils/exclusive-file";
import { samePath } from "../utils/path-keys";

function workspaceFile(root: string, file: string): string {
  if (!portablePath(file) || !file.toLowerCase().endsWith(".json") || file.split("/").some(part => part.toLowerCase() === ".git")) {
    throw new Error("Enter a workspace-relative JSON file path.");
  }
  return path.join(root, file);
}

export async function readLocalJson(root: string, file: string, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  const ref = await captureDefectFile(file, root);
  const bytes = ref && await readDefectFile(ref, maxBytes, signal);
  signal.throwIfAborted();
  if (!bytes) {throw new Error("The JSON file is unreadable or exceeds the size limit.");}
  try {return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;}
  catch {throw new Error("The file is not valid UTF-8 JSON.");}
}

export function readWorkspaceJson(root: string, name: string, maxBytes: number, signal: AbortSignal): Promise<unknown> {
  return readLocalJson(root, workspaceFile(root, name), maxBytes, signal);
}

export async function regularDirectoryIdentity(directory: string): Promise<string | undefined> {
  const stat = await fs.lstat(directory, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {return undefined;}
    throw error;
  });
  if (!stat) {return undefined;}
  if (!stat.isDirectory() || !samePath(await fs.realpath(directory), directory)) {throw new Error("The JSON directory is unsafe.");}
  return `${stat.dev}/${stat.ino}`;
}

export async function writeWorkspaceJson(root: string, name: string, value: object, maxBytes: number, signal: AbortSignal,
  verify: () => Promise<void> = () => Promise.resolve()): Promise<void> {
  const file = workspaceFile(root, name);
  const parts = name.toLowerCase().split("/");
  const filename = parts.at(-1) ?? "";
  if (filename === "graph.json" || filename === "capabilities.json" ||
      (parts.includes(".specwright") && filename.startsWith("impact-knowledge."))) {
    throw new Error("Choose a new file name for the export. This name is reserved for workspace records.");
  }
  const directory = path.dirname(file);
  const actual = await fs.realpath(directory);
  if (!samePath(actual, path.join(await fs.realpath(root), path.relative(root, directory)))) {
    throw new Error("The JSON export directory is unsafe.");
  }
  const contents = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(contents) > maxBytes) {throw new Error("The JSON export exceeds the size limit.");}
  const owner = await regularDirectoryIdentity(actual);
  if (!owner) {throw new Error("The JSON export directory is unavailable.");}
  await writeExclusiveFile(path.join(actual, path.basename(file)), contents, signal,
    { id: owner, current: () => regularDirectoryIdentity(actual) }, verify).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") {throw new Error("Choose a new JSON export file.");}
    throw error;
  });
}
