import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sourceTextFingerprint } from "../traceability/file-version";
import { writeExclusiveFile } from "../utils/exclusive-file";
import { exact, record } from "../webview/protocol-validation";
import { observationFileBytes, readObservationExport, reviewObservations, type ObservationExport } from "./observation-exchange";
import { readLocalJson, readWorkspaceJson, regularDirectoryIdentity, writeWorkspaceJson } from "./workspace-json";

const fileSlots = 16;
const privateFileBytes = observationFileBytes + 1024;
const libraryDirectory = "impact-observations";
const unavailable = "The private runtime observation history is unavailable or damaged.";

export class ObservationHistoryError extends Error {}

async function checkedChild(parent: string, name: string, create: boolean): Promise<string | undefined> {
  const directory = path.join(parent, name);
  if (create) {
    await fs.mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") {throw error;}
    });
  }
  return await regularDirectoryIdentity(directory) === undefined ? undefined : directory;
}

export function writeObservationExport(root: string, filename: string, envelope: ObservationExport, signal: AbortSignal): Promise<void> {
  return writeWorkspaceJson(root, filename, envelope, observationFileBytes, signal);
}

const slotName = (slot: number) => `import-${slot}.json`;
const integrity = (directory: string, slot: number, envelope: ObservationExport) =>
  sourceTextFingerprint(JSON.stringify([path.basename(directory), slot, envelope]));

function certificate(directory: string, slot: number, envelope: ObservationExport): string {
  return `${JSON.stringify({ schemaVersion: 1, slot, envelope, fingerprint: integrity(directory, slot, envelope) })}\n`;
}

async function readSlot(directory: string, slot: number, signal: AbortSignal): Promise<ObservationExport | undefined> {
  const file = path.join(directory, slotName(slot));
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {return undefined;}
    throw error;
  });
  if (!stat) {return undefined;}
  if (!stat.isFile() || stat.size > privateFileBytes) {throw new ObservationHistoryError(unavailable);}
  const input = await readLocalJson(directory, file, privateFileBytes, signal);
  if (!record(input) || !exact(input, ["schemaVersion", "slot", "envelope", "fingerprint"]) ||
      input["schemaVersion"] !== 1 || input["slot"] !== slot || typeof input["fingerprint"] !== "string") {
    throw new ObservationHistoryError(unavailable);
  }
  const envelope = readObservationExport(input["envelope"]);
  if (integrity(directory, slot, envelope) !== input["fingerprint"]) {throw new ObservationHistoryError(unavailable);}
  return envelope;
}

export class ObservationImportStore {
  public constructor(private readonly storage: string) {}

  public async review(root: string, signal: AbortSignal) {
    const directory = await this.directory(root, false, signal);
    return reviewObservations(directory ? [...(await this.read(directory, signal)).values()] : []);
  }

  public async import(root: string, filename: string, signal: AbortSignal) {
    const envelope = readObservationExport(await readWorkspaceJson(root, filename, observationFileBytes, signal));
    const directory = await this.directory(root, true, signal);
    const owner = directory && await regularDirectoryIdentity(directory);
    if (!directory || !owner) {throw new ObservationHistoryError(unavailable);}
    const content = JSON.stringify(envelope);
    for (let collision = 0; collision <= fileSlots; collision++) {
      const retained = await this.read(directory, signal);
      const packages = [...retained.values()];
      if (packages.some(saved => JSON.stringify(saved) === content)) {return { duplicate: true, library: reviewObservations(packages) };}
      const available = Array.from({ length: fileSlots }, (_, index) => index + 1).find(slot => !retained.has(slot));
      if (!available) {throw new Error("The private runtime observation history reached its import limit.");}
      try {
        await writeExclusiveFile(path.join(directory, slotName(available)), certificate(directory, available, envelope), signal,
          { id: owner, current: () => regularDirectoryIdentity(directory) }, () => Promise.resolve());
        return { duplicate: false, library: reviewObservations([...packages, envelope]) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {throw error;}
      }
    }
    throw new ObservationHistoryError(unavailable);
  }

  private async directory(root: string, create: boolean, signal: AbortSignal): Promise<string | undefined> {
    try {
      signal.throwIfAborted();
      if (create) {await fs.mkdir(this.storage, { recursive: true, mode: 0o700 });}
      const storage = await fs.realpath(this.storage).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" && !create) {return undefined;}
        throw error;
      });
      if (!storage) {return undefined;}
      const store = await checkedChild(storage, libraryDirectory, create);
      return store ? await checkedChild(store, sourceTextFingerprint(await fs.realpath(root)), create) : undefined;
    } catch {
      signal.throwIfAborted();
      throw new ObservationHistoryError(unavailable);
    }
  }

  private async read(directory: string, signal: AbortSignal): Promise<Map<number, ObservationExport>> {
    // A slot can appear mid-read, or its ctime can change while the publisher removes its staging link.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {return await this.readContiguous(directory, signal);}
      catch {signal.throwIfAborted();}
    }
    throw new ObservationHistoryError(unavailable);
  }

  private async readContiguous(directory: string, signal: AbortSignal): Promise<Map<number, ObservationExport>> {
    const owner = await regularDirectoryIdentity(directory);
    const packages = new Map<number, ObservationExport>();
    for (let slot = 1; slot <= fileSlots; slot++) {
      signal.throwIfAborted();
      const envelope = await readSlot(directory, slot, signal);
      if (!envelope) {continue;}
      if (packages.size !== slot - 1) {throw new ObservationHistoryError(unavailable);}
      packages.set(slot, envelope);
    }
    if (!owner || owner !== await regularDirectoryIdentity(directory)) {throw new ObservationHistoryError(unavailable);}
    return packages;
  }
}
