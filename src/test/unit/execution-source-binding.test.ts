import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { withGeneratedRegistrations } from "./helpers/generated-spec";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyImpactSourceVersions } from "../../commands/impact-change-review";
import { SuiteBenchmarkTrial } from "../../core/suite-benchmark-trial";
import { RuntimeObservationCapture } from "../../core/runtime-observation-capture";
import { LegacyDirectExecutionGateway } from "../../core/execution-gateway";
import { SELECTED_CHECKOUT_CHANGED_MESSAGE } from "../../core/execution-sources";
import { readExecutionGit } from "../../core/execution-git";
import { LegacyExecutionDiscovery } from "../../core/legacy-discovery";
import type { ExecutionEvent, RunIntent } from "../../core/run-contracts";
import type { TestDiscoveryManager } from "../../core/test-discovery-manager";
import { resolveImpactCheckout, sameImpactCheckout } from "../../impact-analysis/checkout";
import { FeatureParser } from "../../parsers/feature-parser";
import { sourceFileVersion } from "../../traceability/file-version";
import { RunArtifactStore } from "../../traceability/run-artifact-store";
import { RunResultStore } from "../../traceability/run-result-store";
import { normalizePath } from "../../traceability/scenario-ref";
import { withExecutionClientContext, type ImpactExecutionCapture } from "../../ui/execution-client-context";
import { LegacyArtifactGateway } from "../../ui/legacy-artifact-gateway";
import { Logger } from "../../utils/logger";
import { makeConfig, makeExecutor } from "./helpers/test-executor-driver";
import { fakeMemento, reportJson } from "./helpers/test-provider-fixture";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { fixtureGit, recordFixtureHead } from "./helpers/git-worktree-fixture";
import { shellQuote } from "../../utils/shell";

const OUTLINE = "Check <method>";
const LABEL = "Check card";
const PRIVATE_CELL = "private fixture cell";
const FEATURE = `Feature: Checkout
  Rule: First
    @SW_CASE_first
    Scenario Outline: ${OUTLINE}
      Given I pay with <method>
      Examples:
        | method | sw_example_id | note |
        | card   | sibling       | ${PRIVATE_CELL} |
  Rule: Second
    @SW_CASE_second
    Scenario Outline: ${OUTLINE}
      Given I pay with <method>
      Examples:
        | method | sw_example_id | note |
        | card   | selected      | ${PRIVATE_CELL} |
`;

describe("Git-bound execution evidence", () => {
  let root: string;
  let tempRoot: string;
  let filePath: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "execution-source-"));
    root = fs.realpathSync.native(tempRoot);
    filePath = normalizePath(path.join(root, "test.feature"));
    fs.writeFileSync(filePath, FEATURE);
    fs.mkdirSync(path.join(root, ".features-gen", "features"), { recursive: true });
    fs.writeFileSync(path.join(root, ".features-gen", "features", "test.feature.spec.js"), withGeneratedRegistrations([
      "// Generated from: test.feature",
      "const bddFileData = [ // bdd-data-start",
      '  {"pwTestLine":19,"pickleLine":8},',
      '  {"pwTestLine":29,"pickleLine":15},',
      "]; // bdd-data-end",
    ].join("\n")));
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function git(args: string[]): string {
    return fixtureGit(root, args);
  }

  function recordHead(content: string, message: string): string {
    return recordFixtureHead(root, content, message);
  }

  function rig(paths: string[] | "suite" = [filePath], beforePlaywright?: () => void, duringPlaywright?: () => unknown,
    conflictingTitle?: string) {
    const workspace = {
      ...vscode.workspace,
      workspaceFolders: [{ name: "ws", index: 0, uri: vscode.Uri.file(root) }],
    } as typeof vscode.workspace;
    const calls: string[] = [];
    const badges = new RunResultStore();
    const { executor } = makeExecutor(makeConfig(), async (command, _cwd, env) => {
      calls.push(command);
      if (command === "npx bddgen") {
        beforePlaywright?.();
      } else {
        await duringPlaywright?.();
        const specs = [19, 29].filter((line) => paths === "suite" || command.includes(`:${line}`)).map((line) => ({
          title: LABEL, status: "passed", line,
        }));
        const report = JSON.parse(reportJson({ root, featurePath: filePath, genSpecPath: "" }, specs));
        report.suites[0].title = OUTLINE;
        if (paths === "suite") {
          Object.assign(report.config, { workers: 2, projects: [{ id: "checkout" }] });
          for (const spec of report.suites[0].specs) {
            Object.assign(spec.tests[0], { projectId: "checkout", projectName: "checkout", expectedStatus: "passed" });
            spec.tests[0].results[0].retry = 0;
          }
        }
        if (conflictingTitle) {
          report.suites.push({ ...report.suites[0], title: conflictingTitle });
        }
        fs.writeFileSync(env!["PLAYWRIGHT_JSON_OUTPUT_NAME"]!, JSON.stringify(report));
      }
      return { success: true, output: "", error: "", returnCode: 0 };
    }, { workspace, runResultStore: badges });
    const parser = FeatureParser.create();
    const files = { discoverTestFiles: async () => paths === "suite" ? [filePath] : paths } as TestDiscoveryManager;
    const logger = Logger.create();
    const memento = fakeMemento();
    const artifacts = new RunArtifactStore(memento, logger);
    const direct = new LegacyDirectExecutionGateway(executor, parser, trustedWorkspace(), undefined, undefined,
      new LegacyExecutionDiscovery(files, parser));
    return { gateway: new LegacyArtifactGateway(direct, artifacts, logger, executor), calls, artifacts, badges, memento, logger };
  }

  function selection(line = 15, impact?: ImpactExecutionCapture) {
    const scenario = { filePath, line, kind: "outline" as const, name: OUTLINE, outlineName: OUTLINE };
    const targets: RunIntent["targets"] = [{ kind: "scenario", scenario }];
    return withExecutionClientContext({ mode: "run", targets }, { selection: { kind: "scenario", scenario }, ...(impact && { impact }) });
  }

  async function approvedImpact(): Promise<ImpactExecutionCapture> {
    git(["init", "-q", "-b", "payment"]);
    const handler = path.join(root, "pay.ts");
    fs.writeFileSync(handler, "export const version = 'before';\n");
    git(["add", "--", "test.feature", "pay.ts"]);
    git(["commit", "-qm", "baseline payment"]);
    const base = git(["rev-parse", "HEAD"]);
    fs.writeFileSync(handler, "export const version = 'after';\n");
    git(["commit", "-qm", "adjust payment", "--", "pay.ts"]);
    const head = git(["rev-parse", "HEAD"]);
    git(["update-ref", "refs/pull/17/head", "HEAD"]);
    const selection = { mode: "pull-request", target: "17", baseline: base } as const;
    const checkout = await resolveImpactCheckout(root, selection, new AbortController().signal);
    const versions = new Map([["test.feature", sourceFileVersion(filePath)!], ["pay.ts", sourceFileVersion(handler)!]]);
    return {
      review: { root, branch: checkout.branch, selection: { mode: selection.mode, target: selection.target }, revision: { base, head },
        source: { repositoryId: checkout.repositoryId, revision: head, graphFingerprint: "a".repeat(64) },
        rows: [{ file: "test.feature", line: 15, label: LABEL, reason: "Change path Check card → payment handler" }] },
      async verify(signal) {
        const current = await resolveImpactCheckout(root, selection, signal);
        if (!sameImpactCheckout(current, checkout)) {throw new Error("The checked-out change has changed. Review again.");}
        verifyImpactSourceVersions(root, versions);
      },
    };
  }

  it("attaches the approved impact row to its actual artifact and verifies its exact iteration when reloading", async () => {
    const impact = await approvedImpact();
    const { gateway, calls, memento, logger } = rig();
    await gateway.discover();
    const approved = await gateway.run(await gateway.prepare(selection(15, impact)));
    expect(calls[1]).toContain(":29");
    expect(calls[1]).not.toContain(":19");
    await gateway.run(await gateway.prepare(selection(8)));
    const restored = new RunArtifactStore(memento, logger).list();
    const approvedRun = restored.find(run => run.id === approved.artifactId);
    expect(restored[0]?.impact).toBeUndefined();
    expect(approvedRun?.impact).toEqual(impact.review);
    expect(approvedRun?.results[0]?.iterations?.map(row => [row.name, row.sourceLine])).toEqual([[LABEL, 15]]);

    const key = "specwright.runArtifacts";
    const records = JSON.parse(JSON.stringify(memento.get(key)));
    const saved = records.find((run: { id: string }) => run.id === approved.artifactId);
    saved.results[0].iterations[0].sourceBinding.revision = impact.review.revision.base;
    await memento.update(key, records);
    expect(new RunArtifactStore(memento, logger).list().find(run => run.id === approved.artifactId))
      .toMatchObject({ id: approved.artifactId, results: expect.any(Array) });
    expect(new RunArtifactStore(memento, logger).list().find(run => run.id === approved.artifactId)?.impact).toBeUndefined();
  }, 15_000);

  it("binds a benchmark to a full suite, preserving results even when optional tracing is absent", async () => {
    const { gateway, calls } = rig("suite");
    await gateway.discover();
    const rows = [8, 15].map(line => ({ file: "test.feature", line }));
    const runtime = new RuntimeObservationCapture({ environment: "staging", hasLine: () => true }, root, rows);
    const config = path.join(root, "playwright.config.ts");
    const trial = new SuiteBenchmarkTrial(root, config, rows, async () => {}, runtime);
    const intent = withExecutionClientContext({ mode: "run", targets: [{ kind: "suite" }] },
      { selection: { kind: "suite" }, suiteBenchmark: trial });
    const result = await gateway.run(await gateway.prepare(intent));
    expect(result.state).toBe("complete");
    expect(trial.sample).toMatchObject({ workers: 2, observations: 0, traceIncomplete: true });
    expect(trial.sample?.cases.map(row => row.line)).toEqual([8, 15]);
    expect(calls).toHaveLength(2);
    const selected = withExecutionClientContext(selection(), { selection: { kind: "suite" }, suiteBenchmark: trial });
    await expect(gateway.run(await gateway.prepare(selected))).rejects.toThrow("complete suite");
    expect(calls).toHaveLength(2);
  });

  it("retains the approved example when the optional observation reporter produces no data", async () => {
    const impact = await approvedImpact();
    const { gateway, memento, logger } = rig();
    await gateway.discover();
    const runtime = { environment: "staging", hasLine: () => true };
    const result = await gateway.run(await gateway.prepare(selection(15, { ...impact, runtime })));
    const saved = new RunArtifactStore(memento, logger).latest();
    expect(saved?.id).toBe(result.artifactId);
    expect(saved?.impact).toMatchObject({
      ...impact.review, runtime: { environment: "staging", incomplete: true, attempts: [] },
    });
    expect(saved?.results[0]?.iterations?.map(row => row.sourceLine)).toEqual([15]);
  });

  it("does not certify the result if a pull request run finishes on another branch at the same commit", async () => {
    const impact = await approvedImpact();
    const { gateway, artifacts, badges } = rig([filePath], undefined, () => git(["switch", "-qc", "other-payment"]));
    await gateway.discover();
    const events: ExecutionEvent[] = [];
    const prepared = await gateway.prepare(selection(15, impact));
    await expect(gateway.run(prepared, { onEvent: event => events.push(event) })).rejects.toMatchObject({
      completion: { state: "partial", results: [], sourceInvalidated: true },
    });
    expect(artifacts.latest()).toMatchObject({ state: "partial", results: [] });
    expect(artifacts.latest()?.impact).toBeUndefined();
    expect(badges.statusMap()).toEqual({});
    expect(events.some(event => event.kind === "case-finished" && !event.provisional)).toBe(false);
  });

  it.each(["branch", "saved handler", "dirty handler"])("stops before Playwright when bddgen changes the approved %s", async change => {
    const impact = await approvedImpact();
    const documents = vscode.workspace.textDocuments;
    const handler = path.join(root, "pay.ts");
    const { gateway, calls, badges, artifacts } = rig([filePath], () => {
      if (change === "branch") {git(["switch", "-qc", "other-payment"]);}
      else if (change === "saved handler") {fs.writeFileSync(handler, "export const version = 'changed';\n");}
      else {Object.assign(vscode.workspace, { textDocuments: [{ uri: vscode.Uri.file(handler), isDirty: true }] });}
    });
    try {
      await gateway.discover();
      const prepared = await gateway.prepare(selection(15, impact));
      await expect(gateway.run(prepared)).rejects.toMatchObject({
        completion: { state: "partial", results: [], sourceInvalidated: true, failure: SELECTED_CHECKOUT_CHANGED_MESSAGE },
      });
      expect(calls).toEqual(["npx bddgen"]);
      expect(badges.statusMap()).toEqual({});
      expect(artifacts.latest()?.impact).toBeUndefined();
    } finally {Object.assign(vscode.workspace, { textDocuments: documents });}
  });

  it("requires committed discovery evidence before starting an impact run after Git becomes available", async () => {
    const impact = await approvedImpact();
    const { gateway, calls, artifacts } = rig();
    const dotGit = path.join(root, ".git");
    const hidden = path.join(root, "saved-git-metadata");
    fs.renameSync(dotGit, hidden);
    try {expect((await gateway.discover()).cases[1]?.sourceBinding).toBeUndefined();}
    finally {fs.renameSync(hidden, dotGit);}
    const prepared = await gateway.prepare(selection(15, impact));
    await expect(gateway.run(prepared)).rejects.toThrow("no verified source at the reviewed commit");
    expect(calls).toEqual([]);
    expect(artifacts.list()).toEqual([]);
  });

  it("keeps final case outcomes unverified when cancelled while the checkout check is pending", async () => {
    const impact = await approvedImpact();
    const controller = new AbortController();
    const events: ExecutionEvent[] = [];
    let entered!: () => void;
    const verifying = new Promise<void>(resolve => {entered = resolve;});
    const pending: ImpactExecutionCapture = { ...impact, async verify(signal) {
      await impact.verify(signal);
      if (!events.some(event => event.kind === "case-finished" && event.provisional)) {return;}
      await new Promise<void>(resolve => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        entered();
      });
    } };
    const { gateway, badges, artifacts } = rig();
    await gateway.discover();
    const prepared = await gateway.prepare(selection(15, pending));
    const running = gateway.run(prepared, { signal: controller.signal, onEvent: event => events.push(event) });
    await Promise.race([verifying, running.then(() => {throw new Error("Run ended before final verification");})]);
    controller.abort();
    expect(await running).toMatchObject({ state: "cancelled", sourceInvalidated: true, results: [], passed: 0 });
    expect(events.some(event => event.kind === "case-finished" && !event.provisional)).toBe(false);
    expect(badges.statusMap()).toEqual({});
    expect(artifacts.latest()).toMatchObject({ state: "cancelled", results: [] });
    expect(artifacts.latest()?.impact).toBeUndefined();
  });

  it("pins a committed row and preserves it through completion and reloaded evidence", async () => {
    git(["init", "--quiet"]);
    const revision = recordHead(FEATURE, "initial");
    const { gateway, calls, badges, memento, logger } = rig();
    const sourceVersion = sourceFileVersion(filePath);
    const discovery = await gateway.discover();
    expect(discovery.cases.map(({ source, caseIdentity }) => [source.line, caseIdentity])).toEqual([
      [8, { id: "first", example: "sibling" }], [15, { id: "second", example: "selected" }],
    ]);
    const selected = discovery.cases[1]!;
    const evidence = { sourceVersion, caseIdentity: { id: "second", example: "selected" }, sourceBinding: {
      revision, sourceState: "committed", repositoryId: expect.stringMatching(/^[a-f0-9]{64}$/),
    } };
    expect(selected).toMatchObject(evidence);
    const prepared = await gateway.prepare(selection());
    expect(prepared.intent.targets[0]).toMatchObject({ scenario: { line: 15, ...evidence } });
    const target = prepared.intent.targets[0]!;
    if (target.kind !== "scenario") {throw new Error("Expected an exact selected target");}
    expect(Object.isFrozen(target.scenario.caseIdentity)).toBe(true);
    expect(Object.isFrozen(target.scenario.sourceBinding)).toBe(true);
    const events: ExecutionEvent[] = [];
    const completion = await gateway.run(prepared, { onEvent: (event) => events.push(event) });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain(":29");
    expect(calls[1]).not.toContain(":19");
    expect(completion.results).toEqual([expect.objectContaining({ scenario: expect.objectContaining({ line: 15 }), ...evidence })]);
    expect(Object.values(badges.statusMap())).toContain("passed");
    expect(events.find((event) => event.kind === "case-finished" && event.provisional)).not.toHaveProperty("result.caseIdentity");
    expect(events.find((event) => event.kind === "case-finished" && !event.provisional)).toMatchObject({ result: evidence });
    const persisted = JSON.parse(JSON.stringify(memento.get("specwright.runArtifacts")));
    await memento.update("specwright.runArtifacts", persisted);
    const artifact = new RunArtifactStore(memento, logger).latest();
    expect(artifact).toMatchObject({ id: completion.artifactId, results: [expect.objectContaining({
      ...evidence, iterations: [expect.objectContaining({ sourceLine: 15, name: LABEL, ...evidence })],
    })] });
    expect(Object.isFrozen(artifact?.results[0]?.caseIdentity)).toBe(true);
    const discoveryEvidence = discovery.cases.map(({ caseIdentity, sourceBinding }) => ({ caseIdentity, sourceBinding }));
    expect(JSON.stringify({ discoveryEvidence, prepared, completion, artifact })).not.toContain(PRIVATE_CELL);
  });

  it("rejects malformed saved identity and revision evidence without losing neighboring runs", async () => {
    git(["init", "--quiet"]);
    recordHead(FEATURE, "initial");
    const { gateway, memento, logger } = rig();
    await gateway.discover();
    const completion = await gateway.run(await gateway.prepare(selection()), {});
    const key = "specwright.runArtifacts";
    const [saved] = JSON.parse(JSON.stringify(memento.get(key)));
    const invalid = [
      { caseIdentity: { id: "invalid!" } },
      { caseIdentity: { id: "ok", example: "ambiguous value" } },
      { sourceBinding: { ...saved.results[0].sourceBinding, revision: "abc123" } },
      { sourceBinding: { ...saved.results[0].sourceBinding, sourceState: "unknown" } },
      { sourceVersion: 123 },
    ].map((fields, index) => {
      const run = structuredClone(saved);
      run.id = `corrupt-${index}`;
      Object.assign(index % 2 ? run.results[0].iterations[0] : run.results[0], fields);
      return run;
    });
    await memento.update(key, [...invalid, saved]);
    expect(new RunArtifactStore(memento, logger).list().map(run => run.id)).toEqual([completion.artifactId]);
  });

  it("executes an exact row outside Git with a stable ID and no invented checkout", async () => {
    const { gateway, artifacts } = rig();
    await gateway.discover();
    const completion = await gateway.run(await gateway.prepare(selection()), {});
    expect(completion.state).toBe("complete");
    for (const result of [completion.results[0], artifacts.latest()?.results[0]]) {
      expect(result).toMatchObject({ caseIdentity: { id: "second", example: "selected" }, outcome: "passed" });
      expect(result).not.toHaveProperty("sourceBinding");
    }
  });

  it("uses the same Git identity for a feature from the temp path and its canonical checkout", async () => {
    git(["init", "--quiet"]);
    const revision = recordHead(FEATURE, "initial");
    const signal = new AbortController().signal;
    const tempFeature = path.join(tempRoot, "test.feature");
    const review = await resolveImpactCheckout(root, { mode: "criterion", target: "@AC_SHOP-142_1", baseline: "HEAD" }, signal);
    const { bindings } = await readExecutionGit([tempFeature], signal, "binding");
    expect(bindings.get(tempFeature)).toEqual({ repositoryId: review.repositoryId, revision, sourceState: "committed" });
    const { checkouts } = await readExecutionGit([tempFeature], signal, "checkout");
    expect(checkouts.get(tempFeature)).toEqual({ repositoryId: review.repositoryId, revision });
  });

  it("keeps Git lookups bounded and separates nested repositories across argument batches", async () => {
    git(["init", "--quiet"]);
    const outer = recordHead(FEATURE, "outer");
    const nested = path.join(root, "nested");
    fs.mkdirSync(nested);
    fixtureGit(nested, ["init", "--quiet"]);
    const inner = recordFixtureHead(nested, FEATURE, "inner");
    const other = path.join(nested, "test.feature");
    fs.writeFileSync(other, FEATURE);
    const local = Array.from({ length: 110 }, (_, i) => {
      const file = path.join(root, `case-${i}-${"a".repeat(150)}.feature`);
      fs.writeFileSync(file, FEATURE);
      return file;
    });
    const signal = new AbortController().signal;
    const { bindings } = await readExecutionGit([root, ...local, filePath, other], signal, "binding");
    expect(bindings.size).toBe(local.length + 2);
    expect(bindings.get(filePath)).toMatchObject({ revision: outer, sourceState: "committed" });
    expect(bindings.get(other)).toMatchObject({ revision: inner, sourceState: "committed" });
    expect(bindings.get(other)?.repositoryId).not.toBe(bindings.get(filePath)?.repositoryId);
    expect((await readExecutionGit([filePath], AbortSignal.abort(), "binding")).bindings.size).toBe(0);
    expect((await readExecutionGit(Array<string>(2001).fill(filePath), signal, "binding")).bindings.size).toBe(0);
    fs.writeFileSync(filePath, "x".repeat(256 * 1024 + 1));
    expect((await readExecutionGit([filePath], signal, "binding")).bindings.size).toBe(0);
  }, 15_000);

  it.skipIf(process.platform === "win32")("binds ordinary checkouts on older Git and skips its promisor repositories", async () => {
    git(["init", "--quiet"]);
    const revision = recordHead(FEATURE, "ordinary");
    const partial = path.join(root, "partial");
    const partialFile = path.join(partial, "test.feature");
    fs.mkdirSync(partial);
    fs.writeFileSync(partialFile, FEATURE);
    fixtureGit(partial, ["init", "--quiet"]);
    recordFixtureHead(partial, FEATURE, "promisor");
    fixtureGit(partial, ["config", "remote.origin.promisor", "true"]);

    const gitExecutable = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    const calls = path.join(root, "git-calls");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), [
      "#!/bin/sh",
      'test "${GIT_ALLOW_PROTOCOL-unset}" = "" && test "$GIT_NO_LAZY_FETCH" = "1" || exit 125',
      'for arg do',
      '  if [ "$arg" = "--no-lazy-fetch" ]; then echo "unknown option: --no-lazy-fetch" >&2; exit 129; fi',
      "done",
      `printf '%s:%s\\n' "$PWD" "$*" >> ${shellQuote(calls)}`,
      `exec ${shellQuote(gitExecutable)} "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });

    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`);
    try {
      const signal = new AbortController().signal;
      const { bindings } = await readExecutionGit([filePath, partialFile], signal, "binding");
      expect(bindings.get(filePath)).toMatchObject({ revision, sourceState: "committed" });
      expect(bindings.has(partialFile)).toBe(false);
      const { checkouts } = await readExecutionGit([filePath, partialFile], signal, "checkout");
      expect(checkouts.get(filePath)?.revision).toBe(revision);
      expect(checkouts.has(partialFile)).toBe(false);
      const partialCalls = fs.readFileSync(calls, "utf8").split("\n").filter((line) => line.startsWith(`${partial}:`));
      expect(partialCalls).toHaveLength(2);
      expect(partialCalls.every((line) => line.includes(" config "))).toBe(true);
    } finally {vi.unstubAllEnvs();}
  });

  it("marks modified and untracked source as local and keeps non-Git source unbound", async () => {
    const untracked = path.join(root, "untracked.feature");
    fs.writeFileSync(untracked, "Feature: Untracked\nScenario: no tag\n Given a step\n");
    git(["init", "--quiet"]);
    const revision = recordHead(`${FEATURE}# different committed bytes\n`, "initial");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "execution-source-non-git-"));
    try {
      const nonGit = path.join(outside, "test.feature");
      fs.writeFileSync(nonGit, "Feature: No Git\nScenario: no tag\n Given a step\n");
      const { gateway } = rig([filePath, untracked, nonGit]);
      const { cases } = await gateway.discover();
      expect(cases.slice(0, 3).map(({ sourceBinding }) => [sourceBinding?.sourceState, sourceBinding?.revision]))
        .toEqual([["local", revision], ["local", revision], ["local", revision]]);
      expect(cases[2]).not.toHaveProperty("caseIdentity");
      expect(cases[3]).not.toHaveProperty("sourceBinding");
      expect(cases[3]).toHaveProperty("sourceVersion");
    } finally {fs.rmSync(outside, { recursive: true, force: true });}
  });

  it("omits inherited, missing, and ambiguous case or example IDs", async () => {
    fs.writeFileSync(filePath, `@SW_CASE_inherited
Feature: Checkout
  Scenario: Inherited only
    Given I pay
  @SW_CASE_plain
  Scenario: Plain
    Given I pay
  @SW_CASE_duplicate
  Scenario: First owner
    Given I pay
  @SW_CASE_Invalid
  Scenario: Invalid owner
    Given I pay
  @SW_CASE_outline
  Scenario Outline: Pay
    Given I pay with <method>
    Examples:
      | method | sw_example_id |
      | card   | shared        |
      | cash   | shared        |
      | points |               |
      | gift   | Invalid       |
      | split  | unique        |
`);
    const ambiguous = path.join(root, "other.feature");
    fs.writeFileSync(ambiguous, "Feature: Other\n@SW_CASE_duplicate\nScenario: Second owner\n Given a step\n");
    const { gateway } = rig([filePath, ambiguous]);
    const { cases } = await gateway.discover();
    expect(cases.map(({ caseIdentity }) => caseIdentity)).toEqual([
      undefined, { id: "plain" }, undefined, undefined, undefined, undefined, undefined, undefined,
      { id: "outline", example: "unique" }, undefined,
    ]);
  });

  it("uses raw owner tags and aligns escaped example cells with the ID column", async () => {
    fs.writeFileSync(filePath, String.raw`Feature: Checkout
  @SW_CASE_good!
  Scenario: Punctuated tag
    Given I pay
  @SW_CASE_payment
  Scenario Outline: Pay <method>
    Given I pay
    Examples:
      | method    | sw_example_id |
      | pay\|fake | real          |
`);
    const { gateway } = rig();
    const { cases } = await gateway.discover();
    expect(cases[0]).not.toHaveProperty("caseIdentity");
    expect(cases[1]?.caseIdentity).toEqual({ id: "payment", example: "real" });
  });

  it("drops the prepared identity when a second owner is discovered while Playwright runs", async () => {
    git(["init", "--quiet"]);
    const revision = recordHead(FEATURE, "initial");
    const paths = [filePath];
    const { gateway, artifacts } = rig(paths, undefined, async () => {
      const duplicate = path.join(root, "duplicate.feature");
      fs.writeFileSync(duplicate, "Feature: Other\n@SW_CASE_second\nScenario: Second owner\n Given a step\n");
      paths.push(duplicate);
      const discovery = await gateway.discover({ refresh: true });
      expect(discovery.cases[1]).not.toHaveProperty("caseIdentity");
    });
    await gateway.discover();
    const prepared = await gateway.prepare(selection());
    expect(prepared.intent.targets[0]).toHaveProperty("scenario.caseIdentity.id", "second");
    const events: ExecutionEvent[] = [];
    const completion = await gateway.run(prepared, { onEvent: (event) => events.push(event) });
    expect(completion).toMatchObject({ state: "complete", results: [{ sourceBinding: { revision } }] });
    expect(completion.results[0]).not.toHaveProperty("caseIdentity");
    expect(artifacts.latest()?.results[0]?.iterations?.[0]).not.toHaveProperty("caseIdentity");
    expect(events.filter(({ kind }) => kind === "case-finished").every((event) =>
      event.kind === "case-finished" && event.result.caseIdentity === undefined)).toBe(true);
  });

  it("keeps checked identity off a conflicting report at the same location", async () => {
    git(["init", "--quiet"]);
    recordHead(FEATURE, "initial");
    const { gateway, artifacts } = rig([filePath], undefined, undefined, "Old check <method>");
    await gateway.discover();
    const completion = await gateway.run(await gateway.prepare(selection()));
    const checked = completion.results.find(({ scenario }) => scenario.outlineName === OUTLINE);
    const conflicting = completion.results.find(({ scenario }) => scenario.outlineName === "Old check <method>");
    expect(checked?.caseIdentity).toEqual({ id: "second", example: "selected" });
    expect(conflicting).toBeDefined();
    expect(conflicting).not.toHaveProperty("caseIdentity");
    expect(conflicting).not.toHaveProperty("sourceBinding");
    const iterations = artifacts.latest()?.results[0]?.iterations;
    expect(iterations).toHaveLength(2);
    expect(iterations?.filter(({ caseIdentity }) => caseIdentity !== undefined)).toHaveLength(1);
    expect(iterations?.filter(({ sourceBinding }) => sourceBinding !== undefined)).toHaveLength(1);
  });

  it.each(["new revision", "new repository"])("rejects a prepared target after %s with an unchanged source file", async (change) => {
    git(["init", "--quiet"]);
    const revision = recordHead(FEATURE, "initial");
    const { gateway, calls, artifacts } = rig();
    await gateway.discover();
    const prepared = await gateway.prepare(selection());
    const version = sourceFileVersion(filePath);
    if (change === "new repository") {
      fs.renameSync(path.join(root, ".git"), path.join(root, "previous-git"));
      git(["init", "--quiet"]);
      fs.cpSync(path.join(root, "previous-git", "objects"), path.join(root, ".git", "objects"), { recursive: true });
      git(["update-ref", "HEAD", revision]);
    } else {
      recordHead(FEATURE, "replacement");
    }
    expect(sourceFileVersion(filePath)).toBe(version);
    await expect(gateway.run(prepared)).rejects.toMatchObject({ completion: {
      state: "partial", failure: SELECTED_CHECKOUT_CHANGED_MESSAGE, results: [],
    } });
    expect(calls).toEqual([]);
    expect(artifacts.latest()).toMatchObject({ state: "partial", results: [] });
  });

  it("checks the prepared revision again after generation and before Playwright", async () => {
    git(["init", "--quiet"]);
    recordHead(FEATURE, "initial");
    const { gateway, calls } = rig([filePath], () => recordHead(FEATURE, "changed during generation"));
    await gateway.discover();
    await expect(gateway.run(await gateway.prepare(selection()))).rejects.toMatchObject({ completion: {
      state: "partial", failure: SELECTED_CHECKOUT_CHANGED_MESSAGE, results: [],
    } });
    expect(calls).toEqual(["npx bddgen"]);
  });

  it("does not seal stable source attribution after the revision moves during Playwright", async () => {
    git(["init", "--quiet"]);
    recordHead(FEATURE, "initial");
    const { gateway, artifacts, badges } = rig([filePath], undefined, () => recordHead(FEATURE, "changed during Playwright"));
    await gateway.discover();
    const events: ExecutionEvent[] = [];
    await expect(gateway.run(await gateway.prepare(selection()), { onEvent: (event) => events.push(event) })).rejects.toMatchObject({ completion: {
      state: "partial", results: [],
    } });
    expect(events.some(({ kind }) => kind === "case-finished")).toBe(false);
    expect(artifacts.latest()).toMatchObject({ state: "partial", results: [] });
    expect(badges.statusMap()).toEqual({});
  });

  it("discards an earlier invocation's credited evidence when a later invocation invalidates the selection", async () => {
    git(["init", "--quiet"]);
    recordHead(FEATURE, "initial");
    let invocations = 0;
    const { gateway, artifacts, badges } = rig([filePath], undefined, () => {
      if (++invocations === 2) {
        expect(badges.statusMap()).toEqual({});
        recordHead(FEATURE, "changed during the second invocation");
      }
    });
    await gateway.discover();
    const targets = [...selection(8).targets, ...selection().targets];
    const prepared = await gateway.prepare(withExecutionClientContext({ mode: "run", targets }, {
      selection: { kind: "multi-select", scenarios: targets.flatMap((target) => target.kind === "scenario" ? [target.scenario] : []) },
    }));
    const events: ExecutionEvent[] = [];
    await expect(gateway.run(prepared, { onEvent: (event) => events.push(event) })).rejects.toMatchObject({ completion: {
      state: "partial", sourceInvalidated: true, results: [],
    } });
    expect(invocations).toBe(2);
    expect(events.filter(({ kind }) => kind === "case-finished")).toMatchObject([{ provisional: true, result: { scenario: { line: 8 } } }]);
    expect(artifacts.latest()).toMatchObject({ state: "partial", results: [], shards: [{ success: true }, { success: false }] });
    expect(badges.statusMap()).toEqual({});
  });
});
