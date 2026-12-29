import * as vscode from "vscode";
import { tagTokens } from "../parsers/tag-regex";
import { featureDiscovery, type FeaturePatternSetting } from "../utils/feature-paths";
import { errMsg } from "../utils/text";
import type { Logger } from "../utils/logger";

export interface TraceabilityEvidenceConfig {
  readonly testFilePattern: FeaturePatternSetting;
  readonly traceabilityTestTagPrefix: string;
  readonly traceabilityReqTagPrefix: string;
}

/**
 * Finds the first configured traceability tag without building the session-wide tag index.
 * Feature files are read one at a time and the scan stops at the first match.
 */
export async function hasTraceabilityTagEvidence(
  config: TraceabilityEvidenceConfig,
  logger: Logger
): Promise<boolean> {
  const prefixes = [
    config.traceabilityTestTagPrefix.toUpperCase(),
    config.traceabilityReqTagPrefix.toUpperCase(),
  ];
  const files = await featureDiscovery(config.testFilePattern).find((message) => logger.warn(message));
  for (const file of files) {
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(file);
    } catch (error) {
      logger.warn(`Traceability evidence: could not read ${file.fsPath}`, {
        error: errMsg(error),
      });
      continue;
    }
    const content = Buffer.from(bytes).toString("utf-8");
    for (const line of content.split("\n")) {
      if (!line.trimStart().startsWith("@")) {continue;}
      for (const match of tagTokens(line)) {
        const tag = match[0].slice(1).toUpperCase();
        if (prefixes.some((prefix) => tag.startsWith(prefix))) {
          return true;
        }
      }
    }
  }
  return false;
}
