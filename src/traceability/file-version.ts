import * as fs from "node:fs";

// Includes replacement, resize and in-place changes. Bigints must be serialized before persistence.
export function fileVersion(stat: Pick<fs.BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

export async function readFileVersion(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.promises.lstat(file, { bigint: true });
    return stat.isFile() ? fileVersion(stat) : undefined;
  } catch {
    return undefined;
  }
}
