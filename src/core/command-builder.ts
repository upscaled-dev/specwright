import { TestExecutionOptions } from "../types";
import { ExtensionConfig } from "./extension-config";
import { resolveWorkerCount } from "../commands/prompt-worker-count";
import { quoteExecutableArgument } from "../utils/shell";
import { Logger } from "../utils/logger";

// Callers sometimes pass "" for an unknown scenario/outline name; treating it as a real name
// would emit --grep "" and run the entire suite.
function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

function nonEmptyValues(values: readonly string[] | undefined): string[] {
  return values?.filter((value) => value !== "") ?? [];
}

/**
 * Builds shell commands to drive playwright-bdd.
 *
 * playwright-bdd's flow:
 *   1. `bddgen` reads .feature files and emits Playwright spec files under .features-gen/ (configurable).
 *   2. `playwright test` runs those generated specs.
 *
 * Targeted runs need current generated specs. Keep `bddgenCommand` configured, or arrange for
 * `preRunCommand` to produce the specs before the targeted Playwright command runs.
 *
 * Targeting:
 *   - Tags     → `bddgen --tags "<expr>"` (filters which specs get generated)
 *   - Scenario → `playwright test --grep "<name>"`
 *   - Feature  → `playwright test "<generated spec path filter>"`
 *
 * Playwright-bdd does not support line-number selection the way behave does, so we fall back to
 * matching by scenario name via --grep. The line number is informational only.
 */
export class CommandBuilder {
  private forceParallel = false;
  private forceParallelWorkers: number | undefined;
  private _lastForcedWorkers: number | undefined;

  constructor(
    private readonly config: ExtensionConfig,
    private readonly logger: Logger
  ) {}

  public static create(config: ExtensionConfig, logger: Logger): CommandBuilder {
    return new CommandBuilder(config, logger);
  }

  public setForceParallel(value: boolean, workers?: number): void {
    this.forceParallel = value;
    this.forceParallelWorkers = value ? workers : undefined;
    if (value) {
      this._lastForcedWorkers = workers;
    }
  }

  public isForceParallel(): boolean {
    return this.forceParallel;
  }

  public get lastForcedWorkers(): number | undefined {
    return this._lastForcedWorkers;
  }

  /**
   * A scenario run, split into its bddgen and playwright halves, so the executor can run bddgen
   * FIRST and then resolve a precise `<spec>:<pwTestLine>` target from the freshly generated spec
   * before running playwright (mirrors {@link buildDebugCommandParts}). `bddgenCommand` is undefined
   * when generation is delegated and this run has no tag override.
   */
  public buildScenarioCommandParts(
    options: TestExecutionOptions
  ): { bddgenCommand: string | undefined; playwrightCommand: string } {
    return {
      bddgenCommand: this.buildBddgen(options.tags),
      playwrightCommand: this.buildPlaywright(options, /*greppedByName*/ true),
    };
  }

  /**
   * Run every generated spec whose path matches a positional filter. Playwright treats the filter as
   * a regular expression, so the caller passes an already forward-slashed, regex-escaped path (see
   * `resolveBatchSelection`); a Windows-separator path would read as regex poison and match nothing
   * (the v0.3.9 gotcha). Used by the batch feature/folder scopes.
   *
   * `titles` intersects that filter with an anchored title grep, so several scenarios of one feature
   * run in one pass and a same-titled scenario in another feature cannot join them.
   */
  public buildPathFilterCommand(
    pathFilter: string,
    tagExpression?: string,
    titles: readonly string[] = []
  ): string {
    const commands = this.buildPathFilterCommandParts(pathFilter, tagExpression, titles);
    return [commands.bddgenCommand, commands.playwrightCommand].filter(Boolean).join(" && ");
  }

  public buildPathFilterCommandParts(
    pathFilter: string,
    tagExpression?: string,
    titles: readonly string[] = []
  ): { bddgenCommand: string | undefined; playwrightCommand: string } {
    return {
      bddgenCommand: this.buildBddgen(tagExpression),
      playwrightCommand: this.buildPathFilterPlaywrightCommand(pathFilter, titles),
    };
  }

  public buildPathFilterPlaywrightCommand(pathFilter: string, titles: readonly string[]): string {
    const playwrightParts: string[] = [this.config.playwrightCommand, this.quote(pathFilter)];
    if (titles.length > 0) {
      playwrightParts.push(
        "--grep",
        this.quote(titles.map((title) => this.exactTitlePattern(title)).join("|"))
      );
    }
    this.appendCommonFlags(playwrightParts, {
      reporter: this.config.reporter,
      parallel: this.config.parallelExecution,
      dryRun: this.config.dryRun,
    });
    return playwrightParts.join(" ");
  }

  public buildTagCommand(tag: string): string {
    const commands = this.buildTagCommandParts(tag);
    return [commands.bddgenCommand, commands.playwrightCommand].filter(Boolean).join(" && ");
  }

  public buildTagCommandParts(tag: string): { bddgenCommand: string | undefined; playwrightCommand: string } {
    const playwrightParts: string[] = [this.config.playwrightCommand];
    this.appendCommonFlags(playwrightParts, {
      reporter: this.config.reporter,
      parallel: this.config.parallelExecution,
      dryRun: this.config.dryRun,
    });
    return {
      bddgenCommand: this.buildBddgen(tag),
      playwrightCommand: playwrightParts.join(" "),
    };
  }

  /**
   * Debug command, split into its bddgen and playwright halves. The executor runs bddgen
   * itself (so the generated specs exist before breakpoints are mirrored into them) and then
   * launches ONLY the playwright half under VS Code's JS debugger via structured runtime arguments,
   * so breakpoints in step-definition files are hit. We do NOT add Playwright's
   * `--debug` flag here; that opens the Playwright Inspector and pauses there instead of in
   * VS Code.
   */
  public buildDebugCommandParts(
    options: TestExecutionOptions
  ): { bddgenCommand: string | undefined; playwrightCommand: string } {
    const bddgenCommand = this.buildBddgen(options.tags);

    const playwrightParts: string[] = [this.config.playwrightCommand];
    const lineTargets = nonEmptyValues(options.specLineTargets);
    if (lineTargets.length > 0) {
      // Preferred: target the exact generated test by `<spec>:<pwTestLine>`. This is the only way
      // to debug a single Scenario Outline example row (grep on the source title can't isolate one).
      playwrightParts.push(...lineTargets.map((target) => this.quote(target)));
    } else {
      // A grep shape is always pinned to this feature's generated spec: an unscoped title (or,
      // worse, a basename) grep would debug matches from other features too.
      const fileFilters = nonEmptyValues(options.specFileFilters);
      playwrightParts.push(...fileFilters.map((filter) => this.quote(filter)));
      const grepName = nonEmpty(options.scenarioName) ?? nonEmpty(options.outlineName);
      if (grepName) {
        playwrightParts.push("--grep", this.quote(this.gripPattern(grepName, options.outlineName)));
      }
    }
    if (options.jsonReportPath) {
      // The debugged run reports through PLAYWRIGHT_JSON_OUTPUT_NAME (file output); keep the
      // user-visible reporter alongside json so the terminal output stays legible.
      const reporter = this.config.reporter;
      const reporters = reporter ? `${reporter},json` : "json";
      playwrightParts.push(`--reporter=${reporters}`);
    }
    // Keep a paused debug attempt from launching another copy after it fails.
    playwrightParts.push("--retries=0");
    return { bddgenCommand, playwrightCommand: playwrightParts.join(" ") };
  }

  public buildAllTestsCommand(): string {
    const commands = this.buildAllTestsCommandParts();
    return [commands.bddgenCommand, commands.playwrightCommand].filter(Boolean).join(" && ");
  }

  public buildAllTestsCommandParts(): { bddgenCommand: string | undefined; playwrightCommand: string } {
    const playwrightParts: string[] = [this.config.playwrightCommand];
    this.appendCommonFlags(playwrightParts, {
      reporter: this.config.reporter,
      parallel: this.config.parallelExecution,
      dryRun: this.config.dryRun,
    });
    return {
      bddgenCommand: this.buildBddgen(this.config.tags),
      playwrightCommand: playwrightParts.join(" "),
    };
  }

  /**
   * Build the playwright test command for a single scenario; used by both run and debug paths.
   */
  private buildPlaywright(options: TestExecutionOptions, greppedByName: boolean): string {
    const parts: string[] = [this.config.playwrightCommand];

    // Grep by the scenario name, or, when targeting a whole Scenario Outline (the Test Explorer
    // outline node passes only `outlineName`), by the outline name, which matches every expanded
    // example row. Without this, an outline run with no scenarioName produced no `--grep` and ran
    // the entire suite.
    const lineTargets = nonEmptyValues(options.specLineTargets);
    if (greppedByName && lineTargets.length > 0) {
      // Precise `<spec>:<pwTestLine>` targets replace name grep when line maps are available.
      parts.push(...lineTargets.map((target) => this.quote(target)));
    } else {
      const grepName = nonEmpty(options.scenarioName) ?? nonEmpty(options.outlineName);
      const fileFilters = nonEmptyValues(options.specFileFilters);
      if (greppedByName && grepName) {
        parts.push(...fileFilters.map((filter) => this.quote(filter)));
        parts.push("--grep", this.quote(this.gripPattern(grepName, options.outlineName)));
      }
    }

    this.appendCommonFlags(parts, {
      reporter: options.reporter,
      parallel: this.config.parallelExecution,
      dryRun: options.dryRun ?? this.config.dryRun,
    });

    return parts.join(" ");
  }

  // An empty bddgenCommand is the user's statement that generation is delegated to their Playwright
  // config, so nothing is synthesized here, tags or not.
  public buildBddgen(tagExpression?: string): string | undefined {
    const cmd = this.config.bddgenCommand.trim();
    if (!cmd) {return undefined;}
    const effective = tagExpression ?? this.config.tags;
    return effective && effective.trim() !== ""
      ? `${cmd} --tags ${this.quote(effective)}`
      : cmd;
  }

  private appendCommonFlags(
    parts: string[],
    opts: { reporter?: string | undefined; parallel?: boolean | undefined; dryRun?: boolean | undefined }
  ): void {
    if (opts.dryRun) {parts.push("--list");}
    if (this.forceParallel) {
      const workers = this.forceParallelWorkers ?? resolveWorkerCount(this.config, this.logger);
      parts.push(`--workers=${workers}`);
    } else if (opts.parallel) {
      parts.push(`--workers=${resolveWorkerCount(this.config, this.logger)}`);
    }
    // When useConfigReporters is set, defer entirely to the reporters declared in the user's
    // Playwright config; injecting any `--reporter` here would override them (a CLI --reporter
    // replaces the config's reporter array), dropping their custom reporter.
    if (this.config.useConfigReporters) {
      return;
    }
    // Always emit the reporter explicitly (including the default `list`). The executor adds json
    // to this same comma-separated reporter list for result mapping, preserving visible output.
    const reporter = opts.reporter ?? this.config.reporter;
    if (reporter) {
      parts.push(`--reporter=${reporter}`);
    }
  }

  /**
   * Escape characters that have meaning in a Playwright --grep regex. When `outlineName` is
   * provided, we grep by the outline name verbatim so a single run targets every expanded row
   * of that outline.
   */
  private gripPattern(scenarioName: string, outlineName?: string): string {
    const base = nonEmpty(outlineName) ?? scenarioName;
    // Escape regex specials, THEN turn Gherkin `<placeholders>` into `.*` wildcards. playwright-bdd
    // expands an outline's example rows into tests whose titles have the placeholders substituted
    // (`<role>` → `admin`), so grepping the literal `<role>` only ever matched the parent describe,
    // and the `<`/`>` are redirection operators in cmd.exe / PowerShell, which mangled the command
    // on Windows and made the run find no tests at all. Wildcarding both fixes the match and drops
    // the shell-hostile characters. Order matters: escape first (placeholder names rarely contain
    // specials, but the surrounding text may), then substitute the (unescaped) `<...>` tokens.
    return base
      .replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll(/<[^>]*>/g, ".*");
  }

  /**
   * Match one scenario title, not every title that contains it. Playwright greps against
   * `<spec path> <describe titles> <test title> <@tags>` joined by spaces, so a test title always
   * ends that string, past the test's own tags: anchoring there stops a longer title from being
   * swept into a batch. It cannot separate a title from one that ends with it, since the join gives
   * a title boundary no mark a space inside a title does not also have. Only a plain scenario title
   * ends the string; an outline name is a describe followed by its row title, which is why the
   * single-scenario greps stay unanchored.
   */
  private exactTitlePattern(scenarioName: string): string {
    return `(?:^| )${this.gripPattern(scenarioName)}(?: @[^ ]+)*$`;
  }

  private quote(value: string): string {
    return quoteExecutableArgument(value);
  }
}
