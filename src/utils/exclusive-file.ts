import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileVersion, sourceFileVersion } from "../traceability/file-version";

type DirectoryLease = { readonly id: string; current(): Promise<string | undefined> };

/** Publishes a finished regular file without replacing a destination or following a changed owner. */
export async function writeExclusiveFile<T>(target: string, contents: string, signal: AbortSignal,
  directory: DirectoryLease, verify: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const temporary = path.join(path.dirname(target), `.specwright-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx", 0o600);
  let identity: string | undefined;
  let version: string | undefined;
  try {
    try {
      const created = await handle.stat({ bigint: true });
      identity = `${created.dev}/${created.ino}`;
      await handle.writeFile(contents, { signal });
      version = fileVersion(await handle.stat({ bigint: true }));
    } finally {await handle.close();}
    const proof = await verify();
    if (directory.id !== await directory.current() || !version || sourceFileVersion(temporary) !== version) {
      throw new Error("The file destination changed before publication.");
    }
    signal.throwIfAborted();
    await fs.link(temporary, target);
    return proof;
  } finally {
    const actual = await fs.lstat(temporary, { bigint: true }).catch(() => undefined);
    if (actual?.isFile() && identity === `${actual.dev}/${actual.ino}` &&
        directory.id === await directory.current().catch(() => undefined)) {await fs.unlink(temporary).catch(() => undefined);}
  }
}
