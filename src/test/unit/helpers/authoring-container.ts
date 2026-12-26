import { vi } from "vitest";
import * as vscode from "vscode";
import { AuthoringCommandDeps, TraceabilityAuthoringCommands } from "../../../commands/traceability-authoring-commands";
import { trustedWorkspace } from "./test-workspace-trust";
import {
  AuthoredTest,
  AddTestsToContainerResult,
  NewContainerSpec,
  NewExecutionSpec,
  TestContainerKind,
  TestContainerTarget,
  TraceabilityAdapter,
} from "../../../traceability/contracts";
import type { ScenarioRef } from "../../../traceability/scenario-ref";
import type { TraceabilitySnapshot } from "../../../traceability/traceability-model";
import { Logger } from "../../../utils/logger";

// CALC-1 is mapped, CALC-2 is available, and CALC-3 has no issue id.
function containerSnapshot(): TraceabilitySnapshot {
  const scenario: ScenarioRef = { filePath: "/ws/a.feature", line: 3, name: "Log in", kind: "scenario" };
  return {
    links: [{ testKey: "CALC-1", scenario, reqKeys: [], meta: { key: "CALC-1", issueId: "45678" } }],
    untraced: [],
    orphans: [
      { testKey: "CALC-2", meta: { key: "CALC-2", issueId: "45679" } },
      { testKey: "CALC-3", meta: { key: "CALC-3" } },
    ],
    stale: false,
    completeProjects: ["CALC"],
    errors: [],
  };
}

interface ContainerRig {
  commands: TraceabilityAuthoringCommands;
  sets: NewContainerSpec[];
  plans: NewContainerSpec[];
  executions: NewExecutionSpec[];
  signals: Array<AbortSignal | undefined>;
  resolved: Array<{ kind: TestContainerKind; key: string }>;
  additions: Array<{ kind: TestContainerKind; issueId: string; testIssueIds: readonly string[] }>;
  // What the standalone create wrote to the publish ledger.
  recorded: Array<{ key: string; summary: string }>;
  logger: Logger;
  recoveries: Array<{ project: string; diagnostics?: readonly string[] }>;
}

interface ContainerRigOptions {
  selected?: string[];
  project?: string | undefined;
  siteUrl?: () => string;
  seams?: boolean;
  credentials?: boolean;
  snapshot?: TraceabilitySnapshot;
  created?: AuthoredTest;
  create?: (signal?: AbortSignal) => Promise<AuthoredTest>;
  recordError?: Error;
  target?: TestContainerTarget | undefined;
  resolve?: ((
    kind: TestContainerKind,
    key: string,
    signal?: AbortSignal
  ) => Promise<TestContainerTarget | undefined>) | undefined;
  addResult?: AddTestsToContainerResult;
  add?: ((signal?: AbortSignal) => Promise<AddTestsToContainerResult>) | undefined;
}

export function containerRig(options: ContainerRigOptions = {}): ContainerRig {
  const sets: NewContainerSpec[] = [];
  const plans: NewContainerSpec[] = [];
  const executions: NewExecutionSpec[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const resolved: Array<{ kind: TestContainerKind; key: string }> = [];
  const additions: Array<{ kind: TestContainerKind; issueId: string; testIssueIds: readonly string[] }> = [];
  const recorded: Array<{ key: string; summary: string }> = [];
  const recoveries: Array<{ project: string; diagnostics?: readonly string[] }> = [];
  const created = options.created ?? { key: "CALC-90", issueId: "9000", warnings: [] };
  const create = options.create ?? ((): Promise<AuthoredTest> => Promise.resolve(created));
  const adapter = {
    label: "Xray",
    keyGrammar: {
      testPrefix: "TEST_",
      reqPrefix: "REQ_",
      keyShape: /^[A-Za-z][A-Za-z0-9_-]*-\d+$/,
      canonicalizeKey: (key: string) => key.toUpperCase(),
      projectOf: (key: string) => key.replace(/-\d+$/, ""),
    },
    testAuthoring: {
      createTest: () => Promise.resolve<AuthoredTest>({ key: "CALC-1", warnings: [] }),
      ...(options.seams === false
        ? {}
        : {
            createTestSet: (spec: NewContainerSpec, signal?: AbortSignal) => {
              sets.push(spec);
              signals.push(signal);
              return create(signal);
            },
            createTestPlan: (spec: NewContainerSpec, signal?: AbortSignal) => {
              plans.push(spec);
              signals.push(signal);
              return create(signal);
            },
            createTestExecution: (spec: NewExecutionSpec, signal?: AbortSignal) => {
              executions.push(spec);
              signals.push(signal);
              return create(signal);
            },
            resolveTestContainer: (kind: TestContainerKind, key: string, signal?: AbortSignal) => {
              resolved.push({ kind, key });
              return options.resolve
                ? options.resolve(kind, key, signal)
                : Promise.resolve("target" in options
                  ? options.target
                  : { kind, key, issueId: kind === "test-set" ? "5000" : "6000" });
            },
            addTestsToContainer: (
              kind: TestContainerKind,
              issueId: string,
              testIssueIds: readonly string[],
              signal?: AbortSignal
            ) => {
              additions.push({ kind, issueId, testIssueIds });
              signals.push(signal);
              return options.add
                ? options.add(signal)
                : Promise.resolve(options.addResult ?? { addedTests: [...testIssueIds] });
            },
          }),
    },
  } as unknown as TraceabilityAdapter;
  const logger = Logger.create();
  const snapshot = options.snapshot ?? containerSnapshot();
  const deps: AuthoringCommandDeps = {
    workspaceTrust: trustedWorkspace(),
    snapshot: () => snapshot,
    adapter: () => adapter,
    selectedScenarios: () => [],
    selectedTests: () => options.selected ?? ["CALC-1", "CALC-2"],
    targetProject: () => ("project" in options ? options.project : "CALC"),
    credentialsPresent: () => Promise.resolve(options.credentials !== false),
    siteUrl: options.siteUrl ?? (() => "https://acme.atlassian.net"),
    merge: () => undefined,
    recordExecution: (key, summary) => {
      recorded.push({ key, summary });
      return options.recordError ? Promise.reject(options.recordError) : Promise.resolve();
    },
    scheduleProjectSync: (project, diagnostics) => recoveries.push({
      project,
      ...(diagnostics !== undefined ? { diagnostics: [...diagnostics] } : {}),
    }),
  };
  return {
    commands: new TraceabilityAuthoringCommands(logger, deps),
    sets,
    plans,
    executions,
    signals,
    resolved,
    additions,
    recorded,
    logger,
    recoveries,
  };
}

export interface WarnCalls {
  mock: { calls: unknown[][] };
}

// The name prompt and the modal, both answered: a container create runs on a named, confirmed batch.
export function nameAndConfirm(kind: string, name: string | undefined = "Regression suite"): WarnCalls {
  vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(name as never);
  return vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(`Create ${kind}` as never);
}

export function captureProgressCancel(): () => void {
  let cancel = (): void => {};
  vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
    (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
      { report: () => {} },
      {
        isCancellationRequested: false,
        onCancellationRequested: (listener: () => void) => {
          cancel = listener;
          return { dispose: () => {} };
        },
      }
    )
  );
  return () => cancel();
}
