import type { FeatureParser } from "../parsers/feature-parser";
import type { TestDiscoveryManager } from "./test-discovery-manager";
import type { ExecutionDefinition, ExecutionDiscovery } from "./run-contracts";
import { sourceFileVersion } from "../traceability/file-version";
import { normalizePath } from "../traceability/scenario-ref";
import { DefectCases } from "../defects/defect-cases";
import type { Scenario } from "../types";
import { readExecutionGit } from "./execution-git";

export interface LegacyDiscoveryPort {
  discover(options?: { readonly refresh?: boolean | undefined }, signal?: AbortSignal): Promise<ExecutionDiscovery>;
}

export function unreadableSource(filePath: string): ExecutionDiscovery["diagnostics"][number] {
  return {
    code: "execution.discovery.unreadable-source",
    filePath,
    severity: "warning",
    message: `Could not parse ${filePath}.`,
    identity: { engine: "legacy-direct", schemaProfile: "legacy-v1" },
  };
}

export function changedSource(filePath: string): ExecutionDiscovery["diagnostics"][number] {
  return {
    code: "execution.discovery.changed-source",
    filePath,
    severity: "warning",
    message: `Skipped ${filePath} because it changed while discovery read it. Refresh and try again.`,
    identity: { engine: "legacy-direct", schemaProfile: "legacy-v1" },
  };
}

export class LegacyExecutionDiscovery implements LegacyDiscoveryPort {
  constructor(
    private readonly files: TestDiscoveryManager,
    private readonly parser: FeatureParser
  ) {}

  public async discover(
    options: { readonly refresh?: boolean | undefined } = {}, signal?: AbortSignal
  ): Promise<ExecutionDiscovery> {
    const found = await this.files.discoverTestFiles({ forceRefresh: options.refresh ?? false });
    const paths = [...new Map(found.map((file) => [normalizePath(file), file])).values()];
    const versions = new Map(paths.map((file) => [file, sourceFileVersion(file)]));
    const git = signal && (await readExecutionGit(paths, signal, "binding")).bindings;
    signal?.throwIfAborted();
    const discovered: { definition: ExecutionDefinition; scenario: Scenario }[] = [];
    const identities = new DefectCases();
    const diagnostics: ExecutionDiscovery["diagnostics"][number][] = [];
    for (const filePath of paths) {
      const before = versions.get(filePath);
      const parsed = this.parser.parseFeatureFile(filePath, { captureExampleValues: true });
      if (!parsed) {
        diagnostics.push(unreadableSource(filePath));
        continue;
      }
      const after = sourceFileVersion(filePath);
      if (before === undefined || before !== after) {
        diagnostics.push(changedSource(filePath));
        continue;
      }
      identities.add(filePath, parsed, after);
      for (const scenario of parsed.scenarios) {
        const sourceBinding = git?.get(filePath);
        const suites: ExecutionDefinition["suites"][number][] = [{
          name: parsed.feature,
          ...(parsed.featureLineNumber
            ? { source: { path: filePath, line: parsed.featureLineNumber } }
            : {}),
        }];
        if (scenario.ruleName) {suites.push({ name: scenario.ruleName });}
        const definition: ExecutionDefinition = {
          id: `${filePath}:${scenario.lineNumber}`,
          name: scenario.name,
          source: Object.freeze({ path: filePath, line: scenario.lineNumber }),
          suites: Object.freeze(suites.map((suite) => Object.freeze({ ...suite,
            ...(suite.source ? { source: Object.freeze(suite.source) } : {}),
          }))),
          tags: Object.freeze([...(scenario.tags ?? [])]),
          sourceVersion: after,
          ...(sourceBinding ? { sourceBinding } : {}),
          ...(scenario.isScenarioOutline ? {
            parameterized: Object.freeze({
              groupName: scenario.outlineName,
              groupLine: scenario.outlineLineNumber,
              ...("examplesBlockLineNumber" in scenario
                ? {
                    blockLine: scenario.examplesBlockLineNumber,
                    ...(scenario.examplesBlockTags ? { blockTags: Object.freeze([...scenario.examplesBlockTags]) } : {}),
                    ...(scenario.examplesBlockName ? { blockName: scenario.examplesBlockName } : {}),
                    ...(scenario.substitutedName ? { substitutedName: scenario.substitutedName } : {}),
                  }
                : {}),
            }),
          } : {}),
        };
        discovered.push({ definition, scenario });
      }
    }
    return Object.freeze({
      cases: Object.freeze(discovered.map(({ definition, scenario }) => {
        const identity = identities.at(definition.source.path, scenario);
        return Object.freeze({
          ...definition,
          ...(identity ? { caseIdentity: Object.freeze(identity) } : {}),
        });
      })),
      diagnostics: Object.freeze(diagnostics),
    });
  }
}
