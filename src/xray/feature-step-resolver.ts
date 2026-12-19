import * as fs from "node:fs";
import { FeatureParser } from "../parsers/feature-parser";
import { fileVersion } from "../traceability/file-version";
import type { StepResolver } from "./execution-importers";
import type { ParsedFeature, Scenario } from "../types";

// Each example can be addressed by its own row, the containing block or the outline.
function indexFeature(parsed: ParsedFeature): StepResolver {
  const owners = new Map<string, Scenario | undefined>();
  const key = (kind: string, line: number, name: string) => [kind, line, name].join("\0");
  const add = (id: string, scenario: Scenario): void => {
    const previous = owners.get(id);
    if (!owners.has(id)) {owners.set(id, scenario);}
    else if (!(previous?.isScenarioOutline && scenario.isScenarioOutline &&
        previous.outlineLineNumber === scenario.outlineLineNumber)) {owners.set(id, undefined);}
  };
  for (const s of parsed.scenarios) {
    if (s.isScenarioOutline) {
      for (const line of new Set([0, s.outlineLineNumber, s.lineNumber])) {
        add(key("outline", line, s.outlineName), s);
      }
      if ("examplesBlockLineNumber" in s) {
        add(key("examplesBlock", s.examplesBlockLineNumber, s.outlineName), s);
      }
    } else {
      add(key("scenario", s.lineNumber, s.name), s);
      if (s.lineNumber !== 0) {add(key("scenario", 0, s.name), s);}
    }
  }
  return (ref) => {
    const owner = owners.get(key(ref.kind, ref.line, ref.outlineName ?? ref.name));
    if (!owner || (ref.kind === "examplesBlock" && "examplesBlockName" in owner &&
        owner.examplesBlockName !== ref.examplesBlockName)) {return undefined;}
    return { featureName: parsed.feature, steps: owner.steps };
  };
}

export function resolveScenarioSteps(parsed: ParsedFeature, ref: Parameters<StepResolver>[0]): ReturnType<StepResolver> {
  return indexFeature(parsed)(ref);
}

// A resolver lives for one dialog refresh or one confirmed import.
export function makeFeatureStepResolver(parser: FeatureParser): StepResolver {
  const files = new Map<string, StepResolver>();
  return (ref, expected) => {
    const path = ref.filePath;
    let resolve = files.get(path);
    if (!resolve) {
      const parsed = parser.parseFeatureFile(path);
      const index = parsed && indexFeature(parsed);
      let version: string | undefined;
      resolve = (scenario, captured) => {
        if (captured && !version) {
          try {
            version = fileVersion(fs.statSync(path, { bigint: true }));
          } catch {
            return undefined;
          }
        }
        return captured && captured !== version ? undefined : index?.(scenario);
      };
      files.set(path, resolve);
    }
    return resolve(ref, expected);
  };
}
