import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  TestExecutionOptions,
  TestRunResult,
  PlaywrightBddExtensionContext,
} from "../types/index";
import { Logger } from "../utils/logger";
import { errMsg } from "../utils/text";
import { ExtensionConfig } from "./extension-config";
import type { PlaywrightCommands } from "./command-builder";
import {
  PlaywrightJsonParser,
  type PlaywrightReportEvidence,
  type ScenarioStatus,
  type ScenarioResult,
  normalizePathKey,
} from "../utils/playwright-json-parser";
import {
  canonicalCwd,
  findNearestPlaywrightConfigDir,
  isSameOrInsideDir,
  redactWorkspaceCommand,
  toPathFilterRegex,
  workspaceFolderRootFor,
} from "../utils/working-dir";
import type { BreakpointMirror } from "./breakpoint-mirror";
import { PlaywrightDebugSession } from "./playwright-debug-session";
import {
  captureFileVersions,
  scopeArtifactDetails,
  type ArtifactCaptureTarget,
  type RunArtifactStore,
} from "../traceability/run-artifact-store";
import { openLiveRunSession, type LiveRunHandle } from "./live-run-session";
import { fileVersion, sourceFileVersion } from "../traceability/file-version";
import { reportRunProgress, type RunProgressObserver } from "./run-progress";
import { TemporaryReport } from "./temporary-report";
import {
  resolveExecutableCommand,
  runBoundedCommand,
  type BoundedCommandResult,
  type CommandOutputHandler,
} from "./bounded-command-runner";
import type { TerminationLease } from "./execution-admission";
import {
  exactGeneratedTargets,
  needsGeneratedSpecs,
  scopedGeneratedSpecFilter,
  verifiedGeneratedSpecPaths,
} from "./generated-test-target";
import {
  GeneratedSpecReuse,
  canReuseGeneratedSpecs,
  type GenerationReuseAttempt,
} from "./generated-spec-reuse";
import { selectedBatchCommandTooLarge, selectedPlaywrightCommand } from "./selected-test-batch";
import { SELECTED_CHECKOUT_CHANGED_MESSAGE } from "./execution-sources";

type FinalReportEvidence = PlaywrightReportEvidence & { readonly reportReadFailure?: true };

/**
 * A test run result enriched with the per-scenario outcomes parsed from Playwright's JSON
 * report: a status lookup keyed for the Test Explorer, plus the full structured results used to
 * render a legible summary and attach error messages.
 */
export type RunOutputResult = TestRunResult & {
  scenarioResults?: Record<string, ScenarioStatus>;
  scenarioDetails?: ScenarioResult[];
  /** Present when the process did not produce a complete report, even if earlier cases landed. */
  infrastructureFailure?: string;
  sourceInvalidated?: true;
  /** True when process chunks were already written to a live consumer. */
  outputStreamed?: boolean;
  /** A recorded process outlived termination. Set only together with terminationLease. */
  admissionUnsafe?: boolean;
  /** Durable recovery evidence for an unsafe termination. */
  terminationLease?: TerminationLease;
  /** The batch can be divided before any Playwright process starts. */
  selectedBatchTooLarge?: true;
};

function infrastructureResult(
  start: number,
  failure: string,
  output = "",
  outputStreamed = false,
  admissionUnsafe = false,
  lease?: TerminationLease
): RunOutputResult {
  return {
    success: false,
    output,
    error: failure,
    duration: Math.max(1, Date.now() - start),
    infrastructureFailure: failure,
    ...(outputStreamed ? { outputStreamed: true } : {}),
    ...(admissionUnsafe ? { admissionUnsafe: true } : {}),
    ...(lease ? { terminationLease: lease } : {}),
  };
}

function generationRequiredFailure(): string {
  return "An exact test target needs current generated specs, but " +
    "'playwrightBddRunner.bddgenCommand' is empty. Configure it to run bddgen, or ensure " +
    "'playwrightBddRunner.preRunCommand' produces current specs. No broader target was executed.";
}

function requireSourceVersion(options: TestExecutionOptions): void {
  if (options.sourceVersion === undefined) {return;}
  const source = fs.lstatSync(options.filePath, { bigint: true, throwIfNoEntry: false });
  if (!source?.isFile() || fileVersion(source) !== options.sourceVersion) {
    throw new Error("The feature changed after selecting the verification case. Select Verify fix again.");
  }
}

export const SELECTED_SOURCE_CHANGED_MESSAGE =
  "The selected source changed after discovery. Refresh Testing and run the current item again.";

export function selectedSourceChangedFailure(value: string | undefined): boolean {
  return value === SELECTED_SOURCE_CHANGED_MESSAGE || value === SELECTED_CHECKOUT_CHANGED_MESSAGE;
}

export function sourceSnapshotsCurrent(snapshots: TestExecutionOptions["sourceSnapshots"]): boolean {
  return (snapshots ?? []).every(({ filePath, version }) => sourceFileVersion(filePath) === version);
}

export function requireSourceSnapshots(snapshots: TestExecutionOptions["sourceSnapshots"]): void {
  if (!sourceSnapshotsCurrent(snapshots)) {throw new Error(SELECTED_SOURCE_CHANGED_MESSAGE);}
}

function missingGeneratedSpecsFailure(filePath: string, action: "executed" | "launched"): string {
  return `Could not find generated specs for ${filePath} after bddgen. Check ` +
    "'playwrightBddRunner.featuresGenDir' and the bddgen features configuration. " +
    `No broader target was ${action}.`;
}

interface ScenarioPlaywrightAttempt {
  readonly result: RunOutputResult;
  readonly command: string;
  readonly exitCode: number;
}

/**
 * True when the run executed nothing at all and Playwright said so. Distinguishes a filter
 * matching zero tests from real failures (compile errors, failing tests), which produce either
 * scenario results or a different error text.
 */
function foundNoTests(result: RunOutputResult): boolean {
  return (
    (result.scenarioDetails ?? []).length === 0 &&
    /no tests found/i.test(`${result.output}\n${result.error ?? ""}`)
  );
}

function missingExecutableHint(executable: string): string {
  return `The command "${executable}" was not found. Install the project dependencies ` +
    "(npm i -D playwright-bdd @playwright/test) or adjust the " +
    "'playwrightBddRunner.playwrightCommand' / 'playwrightBddRunner.bddgenCommand' settings.";
}

function withBinaryHint(result: CommandResult): CommandResult {
  if (!result.missingExecutable) {return result;}
  const hint = missingExecutableHint(result.missingExecutable);
  return { ...result, error: result.error.trim() === "" ? hint : `${result.error}\n\n${hint}` };
}

// Only the explicit pre-run shell interprets commands. Direct runner output is never a spawn error.
function missingHookExecutable(result: CommandResult): string | undefined {
  if (result.missingExecutable) {return result.missingExecutable;}
  const detail = result.error.trim() || result.output;
  if (process.platform === "win32") {
    return result.returnCode === 9009 || result.returnCode === 1
      ? /^'([^'\r\n]+)' is not recognized as an internal or external command/m.exec(detail)?.[1] : undefined;
  }
  return result.returnCode === 127 ? /^\/bin\/sh: (?:\d+: )?([^:\r\n]+): (?:command )?not found$/m.exec(detail)?.[1] : undefined;
}

type CommandResult = BoundedCommandResult;

export type ShellRunner = (
  command: string,
  workingDir: string,
  extraEnv?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onOutput?: CommandOutputHandler,
  shell?: boolean
) => Promise<CommandResult>;

export type ExecutableCommandResolver = typeof resolveExecutableCommand;

/**
 * Drives playwright-bdd via captured executable arguments and parses the JSON report so scenario
 * status can be projected consistently to every UI surface.
 *
 * The final JSON reporter remains authoritative. A lightweight additional reporter writes
 * current results to a private side channel so consumers can update while Playwright is active.
 */
export class TestExecutor {
  private readonly config: ExtensionConfig;
  private readonly logger: Logger;
  private readonly workspace: typeof vscode.workspace;
  private readonly window: typeof vscode.window;
  private readonly playwrightJsonParser: PlaywrightJsonParser;
  private context?: PlaywrightBddExtensionContext;
  private readonly defaultShellRunner: ShellRunner;
  private shellRunner: ShellRunner;
  private readonly shutdown = new AbortController();
  private readonly debugSession: PlaywrightDebugSession;
  private readonly artifactSinks = new Map<number, Pick<RunArtifactStore, "contributeShard">>();
  /** One extension-session generation only. Never trusts specs produced before this executor ran bddgen. */
  private readonly generatedSpecReuse = new GeneratedSpecReuse();

  /** Test hooks: shrink the debug watchdog timings so tests don't wait seconds. */
  public debugWatchdogPollMs = 1000;
  public debugWatchdogGraceMs = 5000;

  public static create(
    workspace?: typeof vscode.workspace,
    window?: typeof vscode.window,
    _debug?: typeof vscode.debug,
    config?: ExtensionConfig,
    logger?: Logger,
    playwrightJsonParser?: PlaywrightJsonParser,
    shellRunner?: ShellRunner,
    mirror?: BreakpointMirror,
    commandResolver?: ExecutableCommandResolver
  ): TestExecutor {
    return new TestExecutor(
      workspace,
      window,
      _debug,
      config,
      logger,
      playwrightJsonParser,
      shellRunner,
      mirror,
      commandResolver
    );
  }

  constructor(
    workspace: typeof vscode.workspace = vscode.workspace,
    window: typeof vscode.window = vscode.window,
    _debug: typeof vscode.debug = vscode.debug,
    config?: ExtensionConfig,
    logger?: Logger,
    playwrightJsonParser?: PlaywrightJsonParser,
    shellRunner?: ShellRunner,
    mirror?: BreakpointMirror,
    commandResolver: ExecutableCommandResolver = resolveExecutableCommand
  ) {
    this.workspace = workspace;
    this.window = window;
    this.config = config ?? ExtensionConfig.create();
    this.logger = logger ?? Logger.create();
    this.playwrightJsonParser = playwrightJsonParser ?? PlaywrightJsonParser.create(this.logger);
    this.defaultShellRunner = (command, workingDir, extraEnv, signal, onOutput, shell) =>
      this.spawnCommand(command, workingDir, extraEnv, signal, onOutput, shell);
    this.shellRunner = shellRunner ?? this.defaultShellRunner;
    this.debugSession = new PlaywrightDebugSession(_debug, this.logger, this, commandResolver, mirror);
  }

  public setContext(context: PlaywrightBddExtensionContext): void {
    this.context = context;
  }

  /**
   * Swap the shell runner used to execute Playwright. Intended for integration tests, which inject
   * a runner returning a canned JSON report so the run→status path can be exercised in a real VS
   * Code host without spawning a browser. `resetShellRunner` restores the real spawning runner.
   */
  public setShellRunner(runner: ShellRunner): void {
    this.shellRunner = runner;
  }

  public resetShellRunner(): void {
    this.shellRunner = this.defaultShellRunner;
  }

  public registerArtifactSink(
    handle: number,
    sink: Pick<RunArtifactStore, "contributeShard">
  ): { dispose(): void } {
    if (this.artifactSinks.has(handle)) {throw new Error(`Artifact batch ${handle} is already registered.`);}
    this.artifactSinks.set(handle, sink);
    return { dispose: () => {this.artifactSinks.delete(handle);} };
  }

  public setForceParallel(value: boolean, workers?: number): void {
    this.commandBuilder().setForceParallel(value, workers);
  }

  public reloadConfiguration(): void {
    this.config.reload();
  }

  public async debugScenario(options: TestExecutionOptions): Promise<void> {
    try {
      const lease = await this.launchDebugScenario(options);
      if (lease) {throw new Error(lease.failure);}
    } catch (error) {
      const msg = errMsg(error);
      this.logger.error(`Failed to start debug session: ${msg}`, {
        filePath: options.filePath,
        lineNumber: options.lineNumber,
        scenarioName: options.scenarioName,
      });
      await this.window.showErrorMessage(`Failed to start Playwright debug session: ${msg}`);
    }
  }

  private async launchDebugScenario(options: TestExecutionOptions): Promise<TerminationLease | undefined> {
    this.generatedSpecReuse.clear();
    // bddgen runs separately first, so generated specs exist before feature breakpoints are mirrored.
    const workingDir = this.getWorkingDirectory(options.filePath);
    const preRunFailure = await this.runPreRunHook(workingDir, options.signal, options.progress);
    if (preRunFailure) {
      if (preRunFailure.terminationLease) {return preRunFailure.terminationLease;}
      if (options.signal?.aborted) {return undefined;}
      throw new Error(preRunFailure.failure);
    }
    if (options.signal?.aborted) {return undefined;}
    const { bddgenCommand } = this.commandBuilder().buildDebugCommandParts(options);

    if (bddgenCommand !== undefined) {
      reportRunProgress(options.progress, { phase: "generating" });
      const result = await this.shellRunner(
        bddgenCommand,
        workingDir,
        undefined,
        options.signal,
        options.progress?.onOutput
      );
      reportRunProgress(options.progress, { phase: "preparing" });
      // A cancelled bddgen reports failure like any other non-zero exit; stopping is not an error.
      if (result.terminationLease) {return result.terminationLease;}
      if (options.signal?.aborted) {return undefined;}
      if (!result.success) {
        const detail = result.error.trim() === "" ? result.output : result.error;
        throw new Error(`bddgen failed (exit code ${result.returnCode}): ${detail}`);
      }
    }
    if (bddgenCommand === undefined && this.needsFreshGeneratedSpecs(options, workingDir)) {
      throw new Error(generationRequiredFailure());
    }

    const specPaths = this.resolveSpecPaths(workingDir, options.filePath);
    if (specPaths.length === 0) {
      throw new Error(missingGeneratedSpecsFailure(options.filePath, "launched"));
    }

    return this.debugSession.launch(options, workingDir, specPaths, () => {
      // Resolve the precise spec target from the freshly generated spec (bddgen just ran), so a
      // single Scenario Outline row debugs exactly one test instead of grepping its title. The
      // same exact-target contract as a run: a plain scenario whose line cannot be recovered
      // refuses instead of debugging every title match, and every grep shape (whole outline,
      // whole feature) is scoped to this feature's generated spec by positional filter.
      const enriched = this.withSpecLineTargets(options, specPaths);
      if (
        enriched.specLineTargets === undefined &&
        options.scenarioName !== undefined &&
        options.outlineName === undefined
      ) {
        const at = options.lineNumber ? `:${options.lineNumber}` : "";
        throw new Error(
          `Could not resolve the exact test at ${options.filePath}${at}: a name grep for ` +
            `"${options.scenarioName}" would debug every match. No broader target was launched.`
        );
      }
      const { playwrightCommand } = this.commandBuilder().buildDebugCommandParts(
        enriched.specLineTargets !== undefined
          ? enriched
          : { ...enriched, specFileFilters: specPaths.map((specPath) =>
            toPathFilterRegex(workingDir, specPath, "spec")) }
      );

      const folder =
        this.workspace.workspaceFolders?.find((f) => isSameOrInsideDir(workingDir, f.uri.fsPath)) ??
        this.workspace.workspaceFolders?.[0];
      return {
        playwrightCommand,
        folder,
        verifySnapshot: () => requireSourceSnapshots(options.sourceSnapshots),
      };
    });
  }

  public async runScenarioWithOutput(
    options: TestExecutionOptions,
    artifactTarget?: ArtifactCaptureTarget | readonly ArtifactCaptureTarget[]
  ): Promise<RunOutputResult> {
    const start = Date.now();
    const workingDir = this.getWorkingDirectory(options.filePath);
    const signal = options.signal;
    const { bddgenCommand } = this.commandBuilder().buildScenarioCommandParts(options);
    const mayReuseGeneration = canReuseGeneratedSpecs(
      this.config, options, workingDir, bddgenCommand
    );
    if (!mayReuseGeneration) {this.generatedSpecReuse.clear();}
    let generationReuse: GenerationReuseAttempt | undefined;
    let cachedEnriched: TestExecutionOptions | undefined;
    if (options.sourceVersion !== undefined) {
      if (bddgenCommand === undefined) {
        return infrastructureResult(start,
          "Verify fix requires test generation for this run. Configure playwrightBddRunner.bddgenCommand and try again.");
      }
      try {requireSourceVersion(options);}
      catch (error) {return infrastructureResult(start, errMsg(error));}
    }
    try {requireSourceSnapshots(options.sourceSnapshots);}
    catch (error) {return infrastructureResult(start, errMsg(error));}
    const preRunFailure = await this.runPreRunHook(workingDir, signal, options.progress);
    if (preRunFailure) {
      if (signal?.aborted) {
        return this.cancelledResult(
          start,
          undefined,
          [],
          "",
          false,
          preRunFailure.terminationFailure,
          preRunFailure.terminationLease
        );
      }
      await this.contributeArtifactShard(
        options.artifactBatch,
        workingDir,
        this.config.preRunCommand || "pre-run hook",
        false,
        1,
        [],
        artifactTarget,
        preRunFailure.terminationLease
      );
      return infrastructureResult(
        start,
        preRunFailure.failure,
        "",
        false,
        preRunFailure.terminationFailure !== undefined,
        preRunFailure.terminationLease
      );
    }

    // Run bddgen first so the generated pickleLine→pwTestLine map is fresh before resolving an
    // exact spec target. A delegated, untagged run resolves from the existing generated spec.
    if (bddgenCommand !== undefined) {
      try {
        const cacheCheckStart = Date.now();
        let reuse = await this.generatedSpecReuse.beforeGeneration(
          mayReuseGeneration, workingDir, this.config.featuresGenDir, signal
        );
        // A hit is useful only when the current generated files still prove this exact source row.
        // Resolve before deciding to skip bddgen, not after starting Playwright.
        if (reuse.reused) {
          try {cachedEnriched = this.withSpecLineTargets(options);}
          catch {
            this.generatedSpecReuse.clear();
            reuse = await this.generatedSpecReuse.beforeGeneration(
              mayReuseGeneration, workingDir, this.config.featuresGenDir, signal
            );
          }
        }
        if (mayReuseGeneration) {
          this.logger.debug(`Generated-spec cache ${reuse.reused ? "hit" : "miss"} checked in ${Date.now() - cacheCheckStart}ms.`);
        }
        generationReuse = reuse;
        let gen: CommandResult | undefined;
        if (reuse.reused) {
          this.logger.debug("Reusing verified generated specs for an unchanged exact target.");
        } else {
          requireSourceSnapshots(options.sourceSnapshots);
          reportRunProgress(options.progress, { phase: "generating" });
          gen = withBinaryHint(
            await this.shellRunner(
              bddgenCommand,
              workingDir,
              undefined,
              signal,
              options.progress?.onOutput
            )
          );
        }
        reportRunProgress(options.progress, { phase: "preparing" });
        if (signal?.aborted) {
          this.generatedSpecReuse.clear();
          return this.cancelledResult(
            start,
            undefined,
            [],
            gen?.output ?? "",
            gen?.outputStreamed ?? false,
            gen?.terminationFailure,
            gen?.terminationLease
          );
        }
        if (gen !== undefined) {this.publishBddgenDiagnostics(gen, workingDir);}
        if (gen !== undefined && !gen.success) {
          this.generatedSpecReuse.clear();
          return await this.generationFailure(start, gen, workingDir, bddgenCommand, options.artifactBatch, artifactTarget);
        }
      } catch (error) {
        this.generatedSpecReuse.clear();
        if (signal?.aborted) { return this.cancelledResult(start); }
        await this.contributeArtifactShard(
          options.artifactBatch,
          workingDir,
          bddgenCommand,
          false,
          1,
          [],
          artifactTarget
        );
        return infrastructureResult(start, errMsg(error));
      }
    }
    if (bddgenCommand === undefined && (options.sourceTargets?.length || this.needsFreshGeneratedSpecs(options, workingDir))) {
      this.generatedSpecReuse.clear();
      await this.contributeArtifactShard(
        options.artifactBatch,
        workingDir,
        "exact scenario target resolution",
        false,
        1,
        [],
        artifactTarget
      );
      return infrastructureResult(start, generationRequiredFailure());
    }

    let enriched: TestExecutionOptions;
    try {
      enriched = cachedEnriched ?? this.withSpecLineTargets(options);
      if (generationReuse !== undefined && !generationReuse.reused && enriched.specLineTargets !== undefined) {
        await this.generatedSpecReuse.afterSuccessfulGeneration(
          mayReuseGeneration, generationReuse, workingDir, this.config.featuresGenDir, signal
        );
      }
      // A run may proceed without an exact spec line only as a whole outline (title, no line),
      // whose grep intentionally covers every row. A plain scenario names one exact test even when
      // its line is stale or missing (the parse-miss line-0 shape), and its name grep would search
      // the whole suite; no exact identity, no execution. Debug keeps its own name fallback:
      // buildDebugCommandParts narrows by title under the debugger the user is driving.
      if (
        enriched.specLineTargets === undefined &&
        options.scenarioName !== undefined &&
        options.outlineName === undefined
      ) {
        const at = options.lineNumber ? `:${options.lineNumber}` : "";
        throw new Error(
          `Could not resolve the exact test at ${options.filePath}${at}: a name grep for ` +
            `"${options.scenarioName}" would search the whole suite. No broader target was executed.`
        );
      }
      // The whole-outline title grep intentionally covers every row of THIS outline, but unscoped
      // it also runs a same-titled outline in another feature file. The generated spec positional
      // pins it to its own feature; a feature that cannot map to a spec has no runnable identity.
      if (enriched.specLineTargets === undefined && options.outlineName !== undefined) {
        const specPaths = this.resolveSpecPaths(workingDir, options.filePath);
        if (specPaths.length === 0) {
          throw new Error(missingGeneratedSpecsFailure(options.filePath, "executed"));
        }
        enriched = {
          ...enriched,
          specFileFilters: specPaths.map((specPath) => toPathFilterRegex(workingDir, specPath, "spec")),
        };
      }
    } catch (error) {
      this.generatedSpecReuse.clear();
      const failure = errMsg(error);
      await this.contributeArtifactShard(
        options.artifactBatch,
        workingDir,
        "exact scenario target resolution",
        false,
        1,
        [],
        artifactTarget
      );
      return infrastructureResult(start, failure);
    }
    let attempt = await this.runScenarioPlaywright(enriched, workingDir, start, signal, options.progress);
    if (attempt.result.selectedBatchTooLarge) {return attempt.result;}

    // A generated line can drift between resolution and Playwright collecting the spec. Refresh
    // generation, resolve the same source row again, and retry only that exact line. A title grep
    // is not a safe fallback: for an outline row it runs every sibling, and for a plain scenario it
    // can match a joined Feature/Rule/title chain the executor cannot prove unique.
    const specLineTargetWasAdded =
      enriched.specLineTargets !== undefined && options.specLineTargets === undefined;
    if (specLineTargetWasAdded && !signal?.aborted && !attempt.result.admissionUnsafe && foundNoTests(attempt.result)) {
      this.generatedSpecReuse.clear();
      if (bddgenCommand === undefined) {
        await this.contributeArtifactShard(
          options.artifactBatch,
          workingDir,
          attempt.command,
          false,
          attempt.exitCode,
          [],
          artifactTarget
        );
        return infrastructureResult(
          start,
          generationRequiredFailure(),
          attempt.result.output,
          attempt.result.outputStreamed
        );
      }
      this.logger.warn(
        `Playwright found no tests for the spec-line targets ${enriched.specLineTargets?.join(", ")}; ` +
          "regenerating and re-resolving the same source row."
      );
      const refreshCommand = bddgenCommand;
      try {requireSourceSnapshots(options.sourceSnapshots);}
      catch (error) {
        return infrastructureResult(
          start,
          errMsg(error),
          attempt.result.output,
          attempt.result.outputStreamed
        );
      }
      reportRunProgress(options.progress, { phase: "generating" });
      const refreshed = withBinaryHint(
        await this.shellRunner(
          refreshCommand,
          workingDir,
          undefined,
          signal,
          options.progress?.onOutput
        )
      );
      reportRunProgress(options.progress, { phase: "preparing" });
      if (signal?.aborted) {
        return this.cancelledResult(
          start,
          undefined,
          [],
          refreshed.output,
          refreshed.outputStreamed,
          refreshed.terminationFailure,
          refreshed.terminationLease
        );
      }
      this.publishBddgenDiagnostics(refreshed, workingDir);
      if (!refreshed.success) {
        return this.generationFailure(
          start, refreshed, workingDir, refreshCommand, options.artifactBatch, artifactTarget,
          " while refreshing the exact target"
        );
      }
      let refreshedTarget: TestExecutionOptions;
      try {
        refreshedTarget = this.withSpecLineTargets(options);
      } catch (error) {
        const failure =
          `Playwright found no tests for ${enriched.specLineTargets?.join(", ")}, and the exact source row ` +
          `could not be re-resolved: ${errMsg(error)}`;
        await this.contributeArtifactShard(
          options.artifactBatch,
          workingDir,
          attempt.command,
          false,
          attempt.exitCode,
          [],
          artifactTarget
        );
        return infrastructureResult(
          start,
          failure,
          attempt.result.output,
          attempt.result.outputStreamed
        );
      }
      attempt = await this.runScenarioPlaywright(
        refreshedTarget,
        workingDir,
        start,
        signal,
        options.progress,
        false
      );
    }
    await this.contributeArtifactShard(
      options.artifactBatch,
      workingDir,
      attempt.command,
      attempt.result.success,
      attempt.exitCode,
      attempt.result.scenarioDetails ?? [],
      artifactTarget,
      attempt.result.terminationLease
    );
    if (signal?.aborted || attempt.result.infrastructureFailure !== undefined || attempt.result.admissionUnsafe) {
      this.generatedSpecReuse.clear();
    }
    return attempt.result;
  }

  /** The conservative command shape whose selected rows can share one fresh generator pass. */
  public canBatchSelectedTests(): boolean {
    return this.config.batchSelectedTests &&
      this.config.bddgenCommand.trim() === "npx bddgen" &&
      selectedPlaywrightCommand(this.config.playwrightCommand) !== undefined &&
      this.config.preRunCommand.trim() === "" &&
      this.config.tags.trim() === "" &&
      !this.config.dryRun;
  }

  /** The playwright half of a scenario run: execute with a JSON report and map the outcome. */
  private async runScenarioPlaywright(
    options: TestExecutionOptions,
    workingDir: string,
    start: number,
    signal: AbortSignal | undefined,
    progress: RunProgressObserver | undefined,
    allowSelectedBatchSplit = true
  ): Promise<ScenarioPlaywrightAttempt> {
    const { playwrightCommand: command, reportCommand } = this.commandBuilder().buildScenarioCommandParts(options);
    const verifySource = async (): Promise<void> => {
      if (progress?.requireCurrentCheckout) {
        await progress.requireCurrentCheckout(options.sourceTargets?.map(({ filePath }) => filePath) ?? [options.filePath]);
      }
      requireSourceSnapshots(options.sourceSnapshots);
    };

    if (options.sourceTargets !== undefined && selectedBatchCommandTooLarge(reportCommand)) {
      const result = infrastructureResult(
        start,
        "The exact selected-test command exceeds the safe cross-platform argument limit. " +
          "Select fewer tests; no broader target was executed."
      );
      return {
        command,
        exitCode: 1,
        result: allowSelectedBatchSplit ? { ...result, selectedBatchTooLarge: true } : result,
      };
    }
    try {await verifySource();}
    catch (error) {
      return {
        result: infrastructureResult(start, errMsg(error)),
        command,
        exitCode: 1,
      };
    }
    return this.invokePlaywrightWithReport(
      reportCommand, workingDir, signal, progress,
      async (result, reportPath, live) => {
        const sourcesCurrent = sourceSnapshotsCurrent(options.sourceSnapshots);
        if (signal?.aborted) {
          return {
            result: this.cancelledResult(
              start,
              workingDir,
              sourcesCurrent ? live?.recoverResults([]) : [],
              result.output,
              result.outputStreamed,
              result.terminationFailure,
              result.terminationLease
            ),
            command,
            exitCode: result.returnCode,
          };
        }
        if (!sourcesCurrent) {
          return {
            result: infrastructureResult(
              start,
              SELECTED_SOURCE_CHANGED_MESSAGE,
              result.output,
              result.outputStreamed,
              result.terminationLease !== undefined || result.terminationFailure !== undefined,
              result.terminationLease
            ),
            command,
            exitCode: result.returnCode,
          };
        }
        // Delegated generation failures update Problems with the Playwright result.
        if (result.terminationLease === undefined && result.terminationFailure === undefined) {
          this.publishBddgenDiagnostics(result, workingDir);
        }
        return {
          result: await this.buildOutputResult(
            result,
            reportPath,
            workingDir,
            start,
            command,
            undefined, live, signal, { progress, verifySource }
          ),
          command,
          exitCode: result.returnCode,
        };
      },
      (error, live) => {
        if (signal?.aborted) {
          return {
            result: this.cancelledResult(start, workingDir, live?.recoverResults([])),
            command,
            exitCode: 1,
          };
        }
        return {
          result: infrastructureResult(start, errMsg(error)),
          command,
          exitCode: 1,
        };
      }
    );
  }

  public async runAllTestsWithTagsOutput(
    tag: string,
    signal?: AbortSignal,
    artifactBatch?: number,
    progress?: RunProgressObserver
  ): Promise<RunOutputResult> {
    return this.runWithJsonReport(
      () => this.commandBuilder().buildTagCommandParts(tag),
      undefined,
      signal,
      artifactBatch,
      progress
    );
  }

  // Resolve a source feature or folder against the generated projects after bddgen completes.
  public async runPathFilterWithOutput(
    target: string,
    signal?: AbortSignal,
    artifactBatch?: number,
    progress?: RunProgressObserver,
    tagExpression?: string,
    titles?: readonly string[]
  ): Promise<RunOutputResult> {
    const builder = this.commandBuilder();
    return this.runWithJsonReport(
      () => ({
        bddgenCommand: builder.buildBddgen(tagExpression),
        scopedPlaywright: async (workingDir: string) => builder.buildPathFilterPlaywrightCommands(
          await scopedGeneratedSpecFilter(workingDir, this.config.featuresGenDir, path.resolve(workingDir, target), signal), titles ?? []
        ),
      }),
      target,
      signal,
      artifactBatch,
      progress
    );
  }

  public async runSuiteWithOutput(
    signal?: AbortSignal,
    artifactBatch?: number,
    progress?: RunProgressObserver
  ): Promise<RunOutputResult> {
    return this.runWithJsonReport(
      () => this.commandBuilder().buildAllTestsCommandParts(),
      undefined,
      signal,
      artifactBatch,
      progress
    );
  }

  public async debugScenarioWithOutput(
    options: TestExecutionOptions,
    artifactTarget?: ArtifactCaptureTarget
  ): Promise<RunOutputResult> {
    const start = Date.now();
    const workingDir = this.getWorkingDirectory(options.filePath);
    const report = this.createTemporaryReport();
    try {
      const termination = await this.launchDebugScenario({
        ...options,
        waitForSessionEnd: true,
        jsonReportPath: report.jsonPath,
      });
      if (termination) {
        await this.contributeArtifactShard(
          options.artifactBatch,
          workingDir,
          "playwright debug run",
          false,
          1,
          [],
          artifactTarget,
          termination
        );
        return infrastructureResult(start, termination.failure, "", false, true, termination);
      }
      if (options.signal?.aborted) {
        return this.cancelledDebugResult(start, workingDir, [], options.progress);
      }
      const reportEvidence = await this.readScenarioReport(report.jsonPath, "", options.signal);
      const details = reportEvidence.details;
      if (options.signal?.aborted) {
        return this.cancelledDebugResult(start, workingDir, details, options.progress);
      }
      if (options.progress?.requireCurrentCheckout) {await options.progress.requireCurrentCheckout([options.filePath]);}
      requireSourceSnapshots(options.sourceSnapshots);
      const infrastructureFailure = reportEvidence.complete
        ? details.length === 0
          ? "The debug session completed without a readable JSON report"
          : undefined
        : reportEvidence.failureKind === "unreadable"
          ? "The debug session completed without a readable JSON report"
          : reportEvidence.failure;
      const anyUnsuccessful = details.some((detail) => detail.status === "failed" || detail.outcome === "interrupted");
      const success = infrastructureFailure === undefined && !anyUnsuccessful;
      this.ingestResultBadges(details, workingDir, options.progress);
      await this.contributeArtifactShard(
        options.artifactBatch,
        workingDir,
        "playwright debug run",
        success,
        success ? 0 : 1,
        details,
        artifactTarget
      );
      return {
        success,
        output: "",
        ...(infrastructureFailure ? {
          error: infrastructureFailure,
          infrastructureFailure,
        } : {}),
        duration: Math.max(1, Date.now() - start),
        scenarioResults: this.playwrightJsonParser.toStatusMap(details, workingDir),
        scenarioDetails: details,
      };
    } catch (error) {
      if (options.signal?.aborted) {
        return this.cancelledDebugResult(start, workingDir, [], options.progress);
      }
      await this.contributeArtifactShard(
        options.artifactBatch,
        workingDir,
        "playwright debug run",
        false,
        1,
        [],
        artifactTarget
      );
      throw error;
    } finally {
      report.dispose();
    }
  }

  // A parse that completed before cancellation remains useful evidence. Cancellation never starts
  // replacement report I/O after the admitted parse has stopped.
  private cancelledDebugResult(
    start: number,
    workingDir: string,
    details: ScenarioResult[],
    progress?: RunProgressObserver
  ): RunOutputResult {
    this.ingestResultBadges(details, workingDir, progress);
    return this.cancelledResult(start, workingDir, details);
  }

  public async dispose(): Promise<void> {
    this.shutdown.abort();
    await this.debugSession.dispose();
  }

  /**
   * Enrich one source line or a selected outline's source rows with precise generated-test lines.
   * A target without source lines keeps the command builder's name path. An exact target never
   * widens to a name grep when resolution fails.
   */
  private withSpecLineTargets(
    options: TestExecutionOptions,
    specPaths?: readonly string[]
  ): TestExecutionOptions {
    requireSourceVersion(options);
    if (options.specLineTargets !== undefined) {
      return options;
    }
    if (options.sourceTargets !== undefined) {
      if (options.sourceTargets.length === 0) {
        throw new Error("No exact selected-test targets were provided. No broader target was executed.");
      }
      const targets: string[] = [];
      for (const source of options.sourceTargets) {
        const resolution = this.resolveSpecLineTargets(source.filePath, source.lines, undefined, true);
        if ("reason" in resolution) {
          throw new Error(
            `Could not resolve the exact test at ${source.filePath}:${source.lines.join(",")}: ${resolution.reason}. ` +
              "No broader target was executed."
          );
        }
        targets.push(...resolution.targets);
      }
      return { ...options, specLineTargets: targets };
    }
    const resolution = this.resolveSpecLineTargets(
      options.filePath,
      options.sourceLineTargets ?? options.lineNumber,
      specPaths
    );
    if ("targets" in resolution) {
      return { ...options, specLineTargets: resolution.targets };
    }
    if (
      options.sourceLineTargets !== undefined ||
      (options.lineNumber !== undefined &&
        options.lineNumber > 0 &&
        (options.scenarioName !== undefined || options.outlineName !== undefined))
    ) {
      const source = options.sourceLineTargets?.join(",") ?? options.lineNumber;
      throw new Error(
        `Could not resolve the exact test at ${options.filePath}:${source}: ${resolution.reason}. ` +
          "No broader target was executed."
      );
    }
    return options;
  }

  private resolveSpecPaths(workingDir: string, filePath: string): string[] {
    const resolution = verifiedGeneratedSpecPaths(
      workingDir,
      this.config.featuresGenDir,
      filePath
    );
    if ("reason" in resolution) {
      throw new Error(
        `Could not use generated specs for ${filePath}: ${resolution.reason}. ` +
          "No broader target was executed."
      );
    }
    return resolution.paths;
  }

  private needsFreshGeneratedSpecs(
    options: TestExecutionOptions,
    workingDir: string
  ): boolean {
    return needsGeneratedSpecs(
      workingDir,
      this.config.featuresGenDir,
      options.filePath,
      options.sourceLineTargets ?? options.lineNumber,
      options.outlineName,
      options.scenarioName,
      options.specLineTargets !== undefined
    );
  }

  private resolveSpecLineTargets(
    filePath: string,
    lineNumber?: number | readonly number[],
    specPathArgs?: readonly string[],
    strictSelectors = true
  ): { targets: string[] } | { reason: string } {
    const workingDir = this.getWorkingDirectory(filePath);
    return exactGeneratedTargets(
      workingDir,
      this.config.featuresGenDir,
      filePath,
      lineNumber,
      specPathArgs === undefined ? undefined : [...specPathArgs],
      strictSelectors
    );
  }

  private async runWithJsonReport(
    buildCommand: () => { bddgenCommand: string | undefined } & (
      PlaywrightCommands | { scopedPlaywright: (workingDir: string) => Promise<PlaywrightCommands> }
    ),
    forFile?: string,
    signal?: AbortSignal,
    artifactBatch?: number,
    progress?: RunProgressObserver
  ): Promise<RunOutputResult> {
    this.generatedSpecReuse.clear();
    const start = Date.now();
    progress?.suiteBenchmark?.begin();
    const workingDir = progress?.suiteBenchmark ? canonicalCwd(progress.suiteBenchmark.root) : this.getWorkingDirectory(forFile);


    const preRunFailure = await this.runPreRunHook(workingDir, signal, progress);
    if (preRunFailure) {
      if (signal?.aborted) {
        return this.cancelledResult(
          start,
          undefined,
          [],
          "",
          false,
          preRunFailure.terminationFailure,
          preRunFailure.terminationLease
        );
      }
      await this.contributeArtifactShard(
        artifactBatch,
        workingDir,
        this.config.preRunCommand || "pre-run hook",
        false,
        1,
        [],
        undefined,
        preRunFailure.terminationLease
      );
      return infrastructureResult(
        start,
        preRunFailure.failure,
        "",
        false,
        preRunFailure.terminationFailure !== undefined,
        preRunFailure.terminationLease
      );
    }

    const commands = buildCommand();
    if (commands.bddgenCommand !== undefined) {
      reportRunProgress(progress, { phase: "generating" });
      const generation = withBinaryHint(
        await this.shellRunner(
          commands.bddgenCommand,
          workingDir,
          undefined,
          signal,
          progress?.onOutput
        )
      );
      reportRunProgress(progress, { phase: "preparing" });
      this.publishBddgenDiagnostics(generation, workingDir);
      if (!generation.success) {
        if (signal?.aborted) {
          return this.cancelledResult(
            start,
            workingDir,
            [],
            generation.output,
            generation.outputStreamed,
            generation.terminationFailure,
            generation.terminationLease
          );
        }
        return this.generationFailure(start, generation, workingDir, commands.bddgenCommand, artifactBatch);
      }
    }
    let command = this.config.playwrightCommand;
    const failed = async (error: unknown, live?: LiveRunHandle): Promise<RunOutputResult> => {
      if (signal?.aborted) {
        const cancelled = this.cancelledResult(start, workingDir, live?.recoverResults([]));
        await this.contributeArtifactShard(
          artifactBatch,
          workingDir,
          command,
          false,
          1,
          cancelled.scenarioDetails ?? []
        );
        return cancelled;
      }
      await this.contributeArtifactShard(artifactBatch, workingDir, command, false, 1, []);
      return infrastructureResult(start, errMsg(error));
    };

    let reportCommand: string;
    try {
      const playwright = "scopedPlaywright" in commands ? await commands.scopedPlaywright(workingDir) : commands;
      command = playwright.playwrightCommand;
      reportCommand = playwright.reportCommand;
      if (progress?.suiteBenchmark) {await progress.requireCurrentCheckout?.();}
      if ("scopedPlaywright" in commands && selectedBatchCommandTooLarge(reportCommand)) {
        throw new Error("The scoped Playwright command exceeds the safe argument limit. Select a smaller scope.");
      }
    } catch (error) {
      return failed(error);
    }

    return this.invokePlaywrightWithReport(
      reportCommand, workingDir, signal, progress,
      async (result, reportPath, live) => {
        if (signal?.aborted) {
          const cancelled = this.cancelledResult(
            start,
            workingDir,
            live?.recoverResults([]),
            result.output,
            result.outputStreamed,
            result.terminationFailure,
            result.terminationLease
          );
          await this.contributeArtifactShard(
            artifactBatch,
            workingDir,
            command,
            false,
            result.returnCode,
            cancelled.scenarioDetails ?? [],
            undefined,
            cancelled.terminationLease
          );
          return cancelled;
        }
        this.publishBddgenDiagnostics(result, workingDir);
        const verifySource = progress?.requireCurrentCheckout?.bind(progress);
        return this.buildOutputResult(
          result,
          reportPath,
          workingDir,
          start,
          command,
          artifactBatch, live, signal, {
            progress,
            ...(verifySource ? { verifySource } : {}),
          }
        );
      },
      failed
    );
  }

  private async invokePlaywrightWithReport<Result>(
    reportCommand: string,
    workingDir: string,
    signal: AbortSignal | undefined,
    progress: RunProgressObserver | undefined,
    complete: (result: CommandResult, reportPath: string, live: LiveRunHandle | undefined) => Promise<Result>,
    failed: (error: unknown, live: LiveRunHandle | undefined) => Result | Promise<Result>
  ): Promise<Result> {
    let report: TemporaryReport | undefined;
    let live: LiveRunHandle | undefined;
    try {
      report = this.createTemporaryReport();
      reportRunProgress(progress, { phase: "running" });
      live = this.openLiveRun(report.livePath, progress, signal);
      let result: CommandResult;
      try {
        result = await this.shellRunner(
          reportCommand,
          workingDir,
          { PLAYWRIGHT_JSON_OUTPUT_NAME: report.jsonPath, ...(live?.env ?? {}) },
          signal,
          progress?.onOutput
        );
      } finally {
        live?.stream.finish();
      }
      return await complete(withBinaryHint(result), report.jsonPath, live);
    } catch (error) {
      return await failed(error, live);
    } finally {
      report?.dispose();
    }
  }

  private createTemporaryReport(): TemporaryReport {
    return TemporaryReport.create((error) => {
      this.logger.warn(`Temporary Playwright report cleanup failed: ${error.message}`);
    });
  }

  /** Open the extension-owned reporter stream for one captured Playwright invocation. */
  private openLiveRun(
    liveReportPath: string,
    progress: RunProgressObserver | undefined,
    signal: AbortSignal | undefined
  ): LiveRunHandle | undefined {
    if (progress === undefined) {return undefined;}
    return openLiveRunSession({
      liveReportPath,
      reporterPath: path.join(__dirname, "specwright-live-reporter.js"),
      progress,
      signal,
      ...(progress.detailBudget ? { detailBudget: progress.detailBudget } : {}),
      onError: (error) => this.logger.warn(`Live test result stream failed: ${error.message}`),
    });
  }

  // A cancelled run is a deliberate stop, never a failure: the killed process exits non-zero,
  // but the result says Cancelled and the caller marks the affected items skipped.
  private cancelledResult(
    start: number,
    workingDir?: string,
    scenarioDetails: ScenarioResult[] = [],
    output = "",
    outputStreamed = false,
    terminationFailure?: string,
    lease?: TerminationLease
  ): RunOutputResult {
    return {
      success: false,
      output,
      error: terminationFailure ?? "Cancelled",
      duration: Math.max(1, Date.now() - start),
      ...(workingDir !== undefined && scenarioDetails.length > 0 ? {
        scenarioDetails,
        scenarioResults: this.playwrightJsonParser.toStatusMap(scenarioDetails, workingDir),
      } : {}),
      ...(outputStreamed ? { outputStreamed: true } : {}),
      ...(terminationFailure ? {
        infrastructureFailure: terminationFailure,
        admissionUnsafe: true,
      } : {}),
      ...(lease ? { terminationLease: lease } : {}),
    };
  }

  private async generationFailure(
    start: number,
    result: CommandResult,
    workingDir: string,
    command: string,
    artifactBatch: number | undefined,
    artifactTarget?: ArtifactCaptureTarget | readonly ArtifactCaptureTarget[],
    stage = ""
  ): Promise<RunOutputResult> {
    await this.contributeArtifactShard(
      artifactBatch, workingDir, command, false, result.returnCode, [], artifactTarget, result.terminationLease
    );
    const detail = result.error.trim() || result.output;
    return infrastructureResult(
      start, `bddgen failed${stage} (exit code ${result.returnCode}): ${detail}`,
      result.output, result.outputStreamed, result.terminationFailure !== undefined, result.terminationLease
    );
  }

  /** Mirror bddgen output into the Problems panel: clear on success, publish the errors on failure. */
  private publishBddgenDiagnostics(result: CommandResult, workingDir: string): void {
    const bddgenDiagnostics = this.context?.bddgenDiagnostics;
    if (!bddgenDiagnostics) {
      return;
    }
    if (result.success) {
      bddgenDiagnostics.clear();
    } else {
      bddgenDiagnostics.publish(`${result.output}\n${result.error}`, workingDir);
    }
  }

  // Contribute one shard to the open artifact batch (no-op when the run carries no handle, e.g. a
  // command-driven run). Every invocation contributes exactly once: success or spawn failure.
  private async contributeArtifactShard(
    artifactBatch: number | undefined,
    workingDir: string,
    command: string,
    success: boolean,
    exitCode: number,
    details: ScenarioResult[],
    artifactTarget?: ArtifactCaptureTarget | readonly ArtifactCaptureTarget[],
    terminationLease?: TerminationLease
  ): Promise<void> {
    if (artifactBatch === undefined) {return;}
    const sink = this.artifactSinks.get(artifactBatch);
    if (!sink) {return;}
    const shutdown = this.shutdown.signal;
    let stop!: () => void;
    const stopped = new Promise<undefined>((resolve) => {stop = () => resolve(undefined);});
    if (shutdown.aborted) {stop();}
    else {shutdown.addEventListener("abort", stop, { once: true });}
    try {
      const workspaceRoot = this.workspaceRootFor(workingDir);
      const physicalRoot = workspaceRoot && !shutdown.aborted
        ? fs.promises.realpath(workspaceRoot).catch(() => null)
        : undefined;
      const scoped = scopeArtifactDetails(details, artifactTarget, workingDir);
      const invocation = artifactTarget !== undefined && !Array.isArray(artifactTarget)
        ? artifactTarget as ArtifactCaptureTarget
        : undefined;
      const versions = shutdown.aborted ? undefined :
        await Promise.race([stopped, captureFileVersions(scoped, workspaceRoot, shutdown)]);
      const alias = await Promise.race([stopped, physicalRoot]);
      const shard = {
        workingDir,
        command: workspaceRoot !== undefined && shutdown.aborted && alias === undefined
          ? "[Command unavailable]" : redactWorkspaceCommand(command, workspaceRoot, alias),
        success,
        exitCode,
        details: scoped,
        fileVersions: versions ?? new Map(scoped.flatMap(({ featurePath, attachmentPaths }) =>
          [featurePath, ...attachmentPaths ?? []].map((file) => [normalizePathKey(file), "unverified"] as const)
        )),
        workspaceRoot,
        ...(invocation ? { invocation: invocation.scenario } : {}),
      };
      // Keep the parsed results. Optional capture must yield so the gateway can record any survivor.
      const observers = shutdown.aborted ? sink.contributeShard(artifactBatch, shard, true) :
        sink.contributeShard(artifactBatch, shard);
      await Promise.race([stopped, observers]);
    } catch (error) {
      if (!terminationLease && !shutdown.aborted) {throw error;}
      this.logger.warn("Could not capture run details.");
    } finally {
      shutdown.removeEventListener("abort", stop);
    }
  }

  // The workspace folder that owns this run (multi-root aware), mirroring the debug-launch cwd
  // resolution; a run under folder #2 must relativize evidence against folder #2, not the first.
  private workspaceRootFor(workingDir: string): string | undefined {
    const folders = this.workspace.workspaceFolders;
    return (folders?.find((f) => isSameOrInsideDir(workingDir, f.uri.fsPath)) ?? folders?.[0])?.uri.fsPath;
  }

  /** Parse the JSON report into a RunOutputResult and fire the matching success/failure event. */
  private async buildOutputResult(
    result: CommandResult,
    reportPath: string,
    workingDir: string,
    start: number,
    command: string,
    artifactBatch: number | undefined,
    live: LiveRunHandle | undefined,
    signal: AbortSignal | undefined,
    capture: { progress?: RunProgressObserver | undefined; verifySource?: () => Promise<void> }
  ): Promise<RunOutputResult> {
    const suite = capture.progress?.suiteBenchmark;
    const report = await this.readRunReport(reportPath, result, signal, live?.runtimePath !== undefined, suite !== undefined);
    if (!signal?.aborted && capture.verifySource) {
      try {await capture.verifySource();}
      catch (error) {
        const failure = infrastructureResult(start, errMsg(error), result.output, result.outputStreamed,
          result.terminationLease !== undefined || result.terminationFailure !== undefined, result.terminationLease);
        await this.contributeArtifactShard(artifactBatch, workingDir, command, false, result.returnCode, [],
          undefined, result.terminationLease);
        return failure;
      }
    }
    if (!signal?.aborted && !result.terminationLease && !result.terminationFailure) {
      capture.progress?.runtimeObservations?.collect(live?.runtimePath, report);
      suite?.record(report);
    }
    const scenarioDetails = live?.recoverResults(report.details) ?? report.details;
    const hasAssertionFailure = scenarioDetails.some((detail) => detail.status === "failed");
    const interrupted = scenarioDetails.some(({ outcome }) => outcome === "interrupted");
    const infrastructureFailure = result.terminationFailure ?? (!report.complete
      ? report.reportReadFailure
        ? report.failure
        : report.failureKind === "unreadable" && result.error.trim() !== ""
        ? result.error
        : report.failure
      : !result.success && !hasAssertionFailure && !interrupted
        ? result.error || "The Playwright process failed after producing no assertion failure."
        : undefined);
    const success = result.success && infrastructureFailure === undefined && !interrupted;
    const scenarioResults = this.playwrightJsonParser.toStatusMap(scenarioDetails, workingDir);
    // Feed the badge store before the ephemeral report is gone: this is the extension-launched run
    // that leaves nothing on disk for the traceability panel to scan (§3.5).
    this.ingestResultBadges(scenarioDetails, workingDir, capture.progress);
    // Same seam feeds the richer artifact store. The shard carries already-parsed details before
    // the enclosing temporary-report lifetime ends.
    await this.contributeArtifactShard(
      artifactBatch,
      workingDir,
      command,
      success,
      result.returnCode,
      scenarioDetails,
      undefined,
      result.terminationLease
    );
    return {
      success,
      output: result.output,
      error: infrastructureFailure ?? result.error,
      duration: Math.max(1, Date.now() - start),
      scenarioResults,
      scenarioDetails,
      ...(infrastructureFailure ? { infrastructureFailure } : {}),
      ...(result.outputStreamed ? { outputStreamed: true } : {}),
      ...(result.terminationFailure ? { admissionUnsafe: true } : {}),
      ...(result.terminationLease ? { terminationLease: result.terminationLease } : {}),
    };
  }

  private async readRunReport(
    reportPath: string, result: CommandResult, signal?: AbortSignal, runtime = false, suite = false
  ): Promise<FinalReportEvidence> {
    const lease = result.terminationLease;
    if (!lease) {return this.readScenarioReport(reportPath, result.output, signal, runtime, suite);}

    // An open or read can remain pending after abort. Let the caller retain the live rows and the
    // termination diagnostic while the report reader finishes closing its own file handle.
    const shutdown = this.shutdown.signal;
    const cancellation = signal ? AbortSignal.any([signal, shutdown]) : shutdown;
    const fallback: FinalReportEvidence = { details: [], complete: false, failure: lease.failure, failureKind: "unreadable" };
    if (cancellation.aborted) {return fallback;}
    let stop!: () => void;
    const stopped = new Promise<FinalReportEvidence>((resolve) => {stop = () => resolve(fallback);});
    cancellation.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([stopped, this.readScenarioReport(reportPath, result.output, cancellation)]);
    } finally {
      cancellation.removeEventListener("abort", stop);
    }
  }

  private ingestResultBadges(details: ScenarioResult[], workingDir: string, progress?: RunProgressObserver): void {
    const store = this.context?.runResultStore;
    if (!store || !details.length) {return;}
    const statuses = this.playwrightJsonParser.toStatusMap(details, workingDir, "identity");
    if (progress?.deferBadgeIngest) {progress.deferBadgeIngest(() => store.ingest(statuses));}
    else {store.ingest(statuses);}
  }

  /**
   * Resolve parsed scenario results from the run: prefer the JSON report file (written via
   * PLAYWRIGHT_JSON_OUTPUT_NAME), falling back to parsing stdout. With useConfigReporters the
   * report only appears if the user's config has a bare `['json']` reporter for the env var to
   * steer; no file + no parseable stdout almost always means that entry is missing, so we point
   * at the fix directly rather than letting it surface as a generic "out of scope" warning.
   */
  private async readScenarioReport(
    reportPath: string,
    output: string,
    signal?: AbortSignal,
    runtime = false,
    suite = false
  ): Promise<FinalReportEvidence> {
    let hasReport = false;
    try {
      await fs.promises.access(reportPath);
      hasReport = true;
    } catch { /* no report file; fall back to legacy JSON stdout */ }
    let report: FinalReportEvidence;
    try {
      report = hasReport || suite
        ? await this.playwrightJsonParser.inspectFromFileAsync(reportPath, signal, runtime, suite)
        : this.playwrightJsonParser.inspect(output, runtime, suite);
    } catch (error) {
      if (signal?.aborted) {throw error;}
      report = {
        details: [],
        complete: false,
        failure: errMsg(error),
        failureKind: "unreadable",
        reportReadFailure: true,
      };
    }
    if (this.config.useConfigReporters && report.details.length === 0) {
      this.logger.warn(
        "useConfigReporters is on but no JSON report was produced. Add a bare ['json'] entry " +
          "(no outputFile) to the reporter array in your Playwright config so results can be mapped."
      );
    }
    return report;
  }

  private async runPreRunHook(
    workingDir: string,
    signal?: AbortSignal,
    progress?: RunProgressObserver
  ): Promise<{
    failure: string;
    terminationFailure?: string | undefined;
    terminationLease?: TerminationLease | undefined;
  } | undefined> {
    const command = this.config.preRunCommand.trim();
    reportRunProgress(progress, { phase: "preparing" });
    if (command === "") { return undefined; }

    this.logger.info(`Running preRunCommand: ${command}`);
    const result = await this.shellRunner(
      command,
      workingDir,
      undefined,
      signal,
      progress?.onOutput,
      true
    );
    if (result.success) { return undefined; }

    const detail = result.error?.trim() === "" ? result.output : result.error;
    const base = `preRunCommand "${command}" failed with exit code ${result.returnCode}. Test run aborted.`;
    const missing = missingHookExecutable(result);
    const message = missing ? `${base}\n\n${missingExecutableHint(missing)}` : base;
    this.logger.error(message, { detail });
    this.logger.showOutput();
    return {
      failure: result.terminationFailure ?? message,
      ...(result.terminationFailure ? { terminationFailure: result.terminationFailure } : {}),
      ...(result.terminationLease ? { terminationLease: result.terminationLease } : {}),
    };
  }

  private commandBuilder() {
    if (!this.context?.commandBuilder) {
      throw new Error("TestExecutor used before context was injected. Call setContext() during activation.");
    }
    return this.context.commandBuilder;
  }

  private async spawnCommand(
    command: string,
    workingDir: string,
    extraEnv?: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    onOutput?: CommandOutputHandler,
    shell = false
  ): Promise<CommandResult> {
    const started = Date.now();
    const stage = shell ? "Pre-run hook" : extraEnv?.["PLAYWRIGHT_JSON_OUTPUT_NAME"] ? "Playwright" : "bddgen";
    try {
      return await runBoundedCommand({
        command,
        workingDir,
        logger: this.logger,
        shutdown: this.shutdown.signal,
        ...(extraEnv ? { extraEnv } : {}),
        ...(signal ? { signal } : {}),
        ...(onOutput ? { onOutput } : {}),
        ...(shell ? { shell: true } : {}),
      });
    } finally {
      this.logger.debug(`${stage} completed in ${Date.now() - started}ms.`);
    }
  }

  /**
   * Resolve the cwd for spawned bddgen/playwright commands.
   *
   * An explicit `workingDirectory` setting always wins. Otherwise, when the run
   * targets a feature file, infer the package that owns the playwright-bdd setup
   * by walking up from the file to the nearest `playwright.config.*` (stopping at
   * the file's workspace folder). This makes monorepos work without configuration:
   * pnpm links binaries only into the declaring package's `node_modules/.bin`, so
   * `npx bddgen` resolves only when spawned from that package, not the repo root.
   */
  private getWorkingDirectory(forFile?: string): string {
    // Canonicalize the result so the spawn cwd has an uppercase Windows drive letter.
    // VS Code's `uri.fsPath` lowercases it, which makes playwright-bdd treat every feature
    // as "outside the features scope" on Windows (see canonicalCwd).
    return canonicalCwd(this.resolveWorkingDirectory(forFile));
  }

  /** The working directory a run of this feature would use; the anchor for generated-spec lookups. */
  public workingDirectoryFor(featureFsPath: string): string {
    return this.getWorkingDirectory(featureFsPath);
  }

  private resolveWorkingDirectory(forFile?: string): string {
    const folders = this.workspace.workspaceFolders;
    const firstRoot = folders?.[0]?.uri.fsPath;
    const configured = this.config.workingDirectory;
    if (configured) {
      // A relative setting must resolve against the workspace, not the extension host's cwd.
      return path.isAbsolute(configured) ? configured : path.resolve(firstRoot ?? process.cwd(), configured);
    }
    if (forFile) {
      const folderRoot = workspaceFolderRootFor(forFile, folders) ?? firstRoot;
      if (folderRoot) {
        return findNearestPlaywrightConfigDir(forFile, folderRoot) ?? folderRoot;
      }
    }
    return firstRoot ?? process.cwd();
  }
}
