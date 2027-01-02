import { once } from "node:events";
import { stat } from "node:fs/promises";
import { openPromise } from "yauzl";

const MAX_ARCHIVE_BYTES = 1_100_000;
const MAX_EXPANDED_BYTES = 3_300_000;

export async function checkVsixSize(vsixPath) {
  const { size: archiveBytes } = await stat(vsixPath);
  const archive = await openPromise(vsixPath, { autoClose: false });
  let expandedBytes = 0;
  const bundles = [];
  try {
    for await (const { fileName, compressedSize, uncompressedSize } of archive.eachEntry()) {
      expandedBytes += uncompressedSize;
      if (fileName.startsWith("extension/dist/") && fileName.endsWith(".js")) {
        bundles.push({ fileName, compressedSize, uncompressedSize });
      }
    }
  } finally {
    const closed = once(archive, "close");
    archive.close();
    await closed;
  }

  console.log(`VSIX size (bytes): ${archiveBytes} compressed (limit ${MAX_ARCHIVE_BYTES}), ${expandedBytes} expanded (limit ${MAX_EXPANDED_BYTES})`);
  console.log("JavaScript bundles (bytes):");
  for (const { fileName, compressedSize, uncompressedSize } of bundles.sort((a, b) => b.compressedSize - a.compressedSize)) {
    console.log(`  ${compressedSize} compressed, ${uncompressedSize} expanded  ${fileName}`);
  }

  const overBudget = [];
  if (archiveBytes > MAX_ARCHIVE_BYTES) overBudget.push("compressed archive");
  if (expandedBytes > MAX_EXPANDED_BYTES) overBudget.push("expanded payload");
  if (overBudget.length > 0) {
    throw new Error(`VSIX size budget exceeded for ${overBudget.join(" and ")}`);
  }
}
