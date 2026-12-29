import * as fs from "node:fs";
import { createHash } from "node:crypto";

// Includes replacement, resize and in-place changes. Bigints must be serialized before persistence.
export function fileVersion(stat: Pick<fs.BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

// VS Code omits the BOM and can normalize line endings when it loads the document.
export function sourceTextFingerprint(text: string): string {
  return createHash("sha256").update(text.replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n")).digest("hex");
}

/** Post-run file identity alone cannot prove that the feature was unchanged during execution. */
export function predatesRun(version: string | undefined, startedAt: number | undefined): boolean {
  if (!version || !startedAt) {return false;}
  const parts = version.split("/");
  const changed = Math.max(Number(parts[3]), Number(parts[4]));
  return parts.length === 5 && changed > 0 && changed < startedAt * 1_000_000;
}

/** Version a readable feature through its target, preserving existing symlinked-workspace support. */
export function sourceFileVersion(file: string): string | undefined {
  try {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() ? fileVersion(stat) : undefined;
  } catch {
    return undefined;
  }
}

export async function readFileVersion(file: string, kind: "evidence" | "source" = "evidence"): Promise<string | undefined> {
  try {
    const stat = kind === "source"
      ? await fs.promises.stat(file, { bigint: true })
      : await fs.promises.lstat(file, { bigint: true });
    return stat.isFile() ? fileVersion(stat) : undefined;
  } catch {
    return undefined;
  }
}
