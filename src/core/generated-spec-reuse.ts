import * as path from "node:path";
import * as fs from "node:fs";
import type { TestExecutionOptions } from "../types";
import { findNearestPlaywrightConfigDir, isSameOrInsideDir } from "../utils/working-dir";
import type { ExtensionConfig } from "./extension-config";
import {
  captureGeneratedSpecFreshness,
  captureGenerationInputs,
  GENERATED_SPEC_REUSE_IGNORED_DIRECTORIES,
  sameFingerprints,
  sameGeneratedSpecFreshness,
  type GeneratedSpecFreshness,
} from "./generated-spec-freshness";

interface ReusableGeneration {
  readonly workingDir: string;
  readonly freshness: GeneratedSpecFreshness;
}

export interface GenerationReuseAttempt {
  readonly reused: boolean;
  readonly inputsBeforeGeneration?: readonly string[];
}

/** Only the default, self-contained command path can prove its generation inputs locally. */
export function canReuseGeneratedSpecs(
  config: ExtensionConfig,
  options: TestExecutionOptions,
  workingDir: string,
  bddgenCommand: string | undefined
): boolean {
  const generatedDir = path.resolve(workingDir, config.featuresGenDir);
  const sources = options.sourceTargets ?? [{
    filePath: options.filePath,
    lines: options.sourceLineTargets ?? (options.lineNumber === undefined ? [] : [options.lineNumber]),
  }];
  const eligibleSource = (source: { readonly filePath: string; readonly lines: readonly number[] }): boolean => {
    const relativeFeature = path.relative(workingDir, source.filePath);
    const ignoredFeature = relativeFeature.split(path.sep).some((segment) =>
      GENERATED_SPEC_REUSE_IGNORED_DIRECTORIES.has(segment)
    );
    return source.lines.length > 0 &&
      (options.sourceTargets !== undefined || source.lines.length === 1) &&
      source.lines.every((line) => Number.isInteger(line) && line > 0) &&
      fs.existsSync(source.filePath) &&
      isSameOrInsideDir(source.filePath, workingDir) &&
      !isSameOrInsideDir(source.filePath, generatedDir) &&
      !ignoredFeature;
  };
  return config.reuseGeneratedSpecs &&
    bddgenCommand === "npx bddgen" &&
    config.bddgenCommand.trim() === "npx bddgen" &&
    config.playwrightCommand.trim() === "npx playwright test" &&
    config.featuresGenDir === ".features-gen" &&
    config.preRunCommand.trim() === "" &&
    config.tags.trim() === "" &&
    !config.dryRun &&
    options.sourceVersion === undefined &&
    !options.debug &&
    options.specLineTargets === undefined &&
    options.specFileFilters === undefined &&
    (options.tags?.trim() ?? "") === "" &&
    (options.sourceTargets !== undefined || (options.scenarioName !== undefined || options.outlineName !== undefined)) &&
    sources.every(eligibleSource) &&
    findNearestPlaywrightConfigDir(workingDir, workingDir) === workingDir;
}

/** One conservative, memory-only bddgen result. Every attempted run takes ownership of it first. */
export class GeneratedSpecReuse {
  private entry: ReusableGeneration | undefined;

  public clear(): void {
    this.entry = undefined;
  }

  public async beforeGeneration(
    eligible: boolean,
    workingDir: string,
    featuresGenDir: string,
    signal?: AbortSignal
  ): Promise<GenerationReuseAttempt> {
    const previous = this.entry;
    this.entry = undefined;
    if (!eligible || signal?.aborted) {return { reused: false };}
    if (previous?.workingDir === workingDir) {
      const current = await captureGeneratedSpecFreshness(workingDir, featuresGenDir, signal);
      if (current !== undefined && sameGeneratedSpecFreshness(previous.freshness, current)) {
        this.entry = previous;
        return { reused: true };
      }
      if (current !== undefined) {
        return { reused: false, inputsBeforeGeneration: current.inputs };
      }
      return { reused: false };
    }
    const inputsBeforeGeneration = await captureGenerationInputs(workingDir, featuresGenDir, signal);
    return { reused: false, ...(inputsBeforeGeneration ? { inputsBeforeGeneration } : {}) };
  }

  public async afterSuccessfulGeneration(
    eligible: boolean,
    attempt: GenerationReuseAttempt,
    workingDir: string,
    featuresGenDir: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (!eligible || attempt.inputsBeforeGeneration === undefined || signal?.aborted) {
      this.entry = undefined;
      return;
    }
    const freshness = await captureGeneratedSpecFreshness(workingDir, featuresGenDir, signal);
    if (freshness === undefined || !sameFingerprints(attempt.inputsBeforeGeneration, freshness.inputs)) {
      this.entry = undefined;
      return;
    }
    this.entry = { workingDir, freshness };
  }
}
