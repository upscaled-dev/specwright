import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EXECUTION_LIMITS } from "../execution-limits";

export const PROOF_VERSION = "1.64.0";
export const PROOF_MANIFEST = "SPECWRIGHT_PLAYWRIGHT_PROOF";
export const PROOF_LIMITS = {
  sourceBytes: 64 * 1024,
  evidenceBytes: 2 * 1024 * 1024,
  outputBytes: EXECUTION_LIMITS.liveDetailBytesPerRun,
  cases: 256,
  projects: 8,
  repeats: 3,
  retries: 2,
  nesting: 8,
  titleBytes: 512,
  steps: 2048,
  runMs: 30_000,
} as const;

export interface Declaration {
  readonly titlePath: readonly string[];
  readonly line: number;
  readonly column: number;
}

export interface ProofCase extends Declaration {
  readonly file: string;
  readonly project: string;
  readonly id: string;
  readonly repeat: number;
}

interface ProofSources {
  readonly configFile: string;
  readonly specFile: string;
  readonly configDigest: string;
  readonly specDigest: string;
}

export interface ProofInventory extends ProofSources {
  readonly cases: readonly ProofCase[];
}

export interface ProofAttempt {
  readonly retry: number;
  readonly worker: number;
  readonly parallel: number;
  readonly status: "passed" | "failed" | "timedOut";
}

export interface ProofSelection {
  readonly inventory: ProofInventory;
  readonly selected: ProofCase;
}

export interface ProofManifest extends ProofSources {
  readonly token: string;
  readonly mirrorConfig: string;
  readonly mirrorSpec: string;
  readonly mirrorRoot: string;
  readonly titleFile: string;
  readonly testPackage: string;
  readonly reporter: string;
  readonly projects: readonly string[];
  readonly repeats: number;
  readonly retries: number;
  readonly declarations: readonly Declaration[];
  readonly selection?: ProofSelection;
}

export interface ProofPermit {
  readonly token: string;
  readonly selected: ProofCase;
}

export interface ProofReceipt {
  readonly permit: ProofPermit;
  readonly retry: number;
  readonly worker: number;
  readonly parallel: number;
}

export function requireProof(condition: unknown, reason: string): asserts condition {
  if (!condition) {throw new Error(`Standard Playwright proof refused: ${reason}`);}
}

export function supportsProofRuntime(): boolean {
  return !process.versions["electron"] && process.arch === "arm64" &&
    ((process.platform === "darwin" && ["22.14.0", "26.15.1"].includes(process.versions.node)) ||
      (process.platform === "linux" && process.versions.node === "22.17.1"));
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function inside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function bytesFrom(file: string, limit: number): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    requireProof(stat.isFile() && stat.size <= limit, "a required file is not regular or exceeds its byte limit.");
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (count === 0) {break;}
      read += count;
    }
    requireProof(read === stat.size, "a required file changed while it was read.");
    return bytes.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

export function jsonFrom(file: string): unknown {
  return parseEvidence(bytesFrom(file, PROOF_LIMITS.evidenceBytes));
}

function parseEvidence(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

export function writePrivate(file: string, text: Buffer | string): void {
  fs.writeFileSync(file, text, { flag: "wx", mode: 0o600 });
}

export function evidenceText(value: unknown): string {
  const text = JSON.stringify(value);
  requireProof(Buffer.byteLength(text) <= PROOF_LIMITS.evidenceBytes, "the evidence exceeds its byte limit.");
  return text;
}

export function writeEvidence(file: string, value: unknown): void {
  writePrivate(file, evidenceText(value));
}

/** Compare exact, ordered fields. Property order in caller-supplied evidence is irrelevant. */
export function caseKey(value: ProofCase): string {
  return JSON.stringify([value.file, value.project, value.titlePath, value.line, value.column, value.id, value.repeat]);
}

export function declarationKey(value: Declaration): string {
  return JSON.stringify([value.titlePath, value.line, value.column]);
}

export function caseFrom(value: unknown): ProofCase {
  const item = record(value);
  requireProof(item !== undefined && typeof item["file"] === "string" && Buffer.byteLength(item["file"]) <= 4096 &&
    typeof item["project"] === "string" && Buffer.byteLength(item["project"]) <= PROOF_LIMITS.titleBytes &&
    Array.isArray(item["titlePath"]) && item["titlePath"].length > 0 && item["titlePath"].length <= PROOF_LIMITS.nesting + 1 &&
    item["titlePath"].every((part: unknown) => typeof part === "string" && Buffer.byteLength(part) <= PROOF_LIMITS.titleBytes) &&
    positive(item["line"]) && positive(item["column"]) && typeof item["id"] === "string" &&
    /^[a-f0-9]{20}-[a-f0-9]{20}$/.test(item["id"]) && nonnegative(item["repeat"]),
  "a case identity is invalid.");
  return {
    file: item["file"], project: item["project"], titlePath: [...item["titlePath"]] as string[],
    line: item["line"], column: item["column"], id: item["id"], repeat: item["repeat"],
  };
}

function casesFrom(cases: unknown): ProofCase[] {
  requireProof(Array.isArray(cases) && cases.length > 0 && cases.length <= PROOF_LIMITS.cases, "the case inventory exceeds its limit or is empty.");
  return Array.from(cases, caseFrom);
}

export function inventoryFrom(value: unknown): ProofInventory {
  const item = record(value);
  requireProof(item, "the inventory is missing.");
  const { configFile, specFile, configDigest, specDigest, cases } = item;
  requireProof(typeof configFile === "string" && Buffer.byteLength(configFile) <= 4096 &&
    typeof specFile === "string" && Buffer.byteLength(specFile) <= 4096 &&
    typeof configDigest === "string" && /^[a-f0-9]{64}$/.test(configDigest) &&
    typeof specDigest === "string" && /^[a-f0-9]{64}$/.test(specDigest), "the inventory source identity is invalid.");
  return { configFile, specFile, configDigest, specDigest, cases: casesFrom(cases) };
}

export function inventoryKey(cases: readonly ProofCase[]): string {
  return JSON.stringify(casesFrom(cases).map(caseKey).sort());
}

export function declaredInventory(manifest: ProofManifest, value: unknown): readonly ProofCase[] {
  const cases = casesFrom(value);
  const expected = new Set<string>();
  for (const project of manifest.projects) {
    for (let repeat = 0; repeat < manifest.repeats; repeat++) {
      for (const declaration of manifest.declarations) {
        expected.add(JSON.stringify([project, repeat, declarationKey(declaration)]));
      }
    }
  }
  requireProof(cases.length === expected.size, "the inventory is incomplete or ambiguous.");
  for (const item of cases) {
    requireProof(item.file === manifest.specFile && expected.delete(JSON.stringify([item.project, item.repeat, declarationKey(item)])),
      "an inventory case does not match the admitted source declaration.");
  }
  requireProof(new Set(cases.map(({ id }) => id)).size === cases.length, "Playwright returned duplicate case IDs.");
  return cases;
}

export function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function positive(value: unknown): value is number {
  return nonnegative(value) && value > 0;
}

export function attemptFrom(value: unknown): ProofAttempt {
  const item = record(value);
  requireProof(item !== undefined && nonnegative(item["retry"]) && nonnegative(item["worker"]) &&
    nonnegative(item["parallel"]) && (item["status"] === "passed" || item["status"] === "failed" || item["status"] === "timedOut"),
  "an attempt is incomplete or has an unsupported status.");
  return { retry: item["retry"], worker: item["worker"], parallel: item["parallel"], status: item["status"] };
}

export function proofDigest(contents: Buffer | string): string {
  return createHash("sha256").update(contents).digest("hex");
}

export function readOperation(manifestPath: string, binding: string): { manifest: ProofManifest; directory: string } {
  const directory = path.dirname(manifestPath);
  const bytes = bytesFrom(manifestPath, PROOF_LIMITS.evidenceBytes);
  requireProof(proofDigest(bytes) === binding, "the operation manifest differs from the prepared operation.");
  const manifest = parseEvidence(bytes) as ProofManifest;
  requireProof(bytesFrom(path.join(directory, "active"), 64).toString() === manifest.token, "the operation is no longer active.");
  return { manifest, directory };
}

export function verifiedSources(manifest: ProofManifest, directory: string): { config: Buffer; spec: Buffer } {
  const config = bytesFrom(manifest.configFile, PROOF_LIMITS.sourceBytes);
  const spec = bytesFrom(manifest.specFile, PROOF_LIMITS.sourceBytes);
  requireProof(proofDigest(config) === manifest.configDigest && proofDigest(spec) === manifest.specDigest &&
    config.equals(bytesFrom(path.join(directory, "config.source"), PROOF_LIMITS.sourceBytes)) &&
    spec.equals(bytesFrom(path.join(directory, "spec.source"), PROOF_LIMITS.sourceBytes)),
  "the original config or spec changed after admission.");
  return { config, spec };
}
