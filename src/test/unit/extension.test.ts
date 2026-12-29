import { describe, it, expect, vi, afterEach, type Mock } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { activate, deactivate } from "../../extension";
import { CommandManager } from "../../commands/command-manager";
import { PROMPTED_STATE_KEY } from "../../commands/prompt-worker-count";
import { Logger } from "../../utils/logger";
import { PlaywrightJsonParser } from "../../utils/playwright-json-parser";
import { ExecutionAdmissionBlockedError, FileAdmissionStore } from "../../core/execution-admission";
import { LEGACY_SCHEMA_PROFILE, SelectedExecutionGateway } from "../../core/execution-engine";
import { executionStateKey, executionStorageRoot } from "../../core/execution-namespace";
import { ExtensionConfig } from "../../core/extension-config";
import type { LegacyDirectExecutionGateway } from "../../core/execution-gateway";
import * as cliCancellation from "../../core/playwright-cli-cancellation";
import * as boot from "../../core/system-boot-id";
import * as posixTree from "../../core/posix-process-tree";
import { LIVE_REPORT_FILE_ENV } from "../../core/live-reporter-protocol";
import { DefectHistory } from "../../defects/defect-history";
import * as defectEvidence from "../../defects/defect-evidence";
import { TraceabilitySubsystem } from "../../traceability/traceability-subsystem";
import { WorkspaceTrust, WorkspaceTrustRevokedError } from "../../core/workspace-trust";
import { TestExecutor } from "../../core/test-executor";
import { PlaywrightBddTestProvider } from "../../test-providers/playwright-bdd-test-provider";
import type { RunArtifact, TraceabilityAdapter } from "../../traceability/contracts";
import { NO_PROJECT_SCOPE } from "../../traceability/project-scope";
import { XrayCredentialStore } from "../../xray/xray-credential-store";
import { normalizeSiteUrl } from "../../xray/xray-adapter";
import { shellQuote } from "../../utils/shell";
import { FakeTestController } from "./helpers/fake-test-controller";

const { gatewayArgs, gateways } = vi.hoisted(() => ({
  gatewayArgs: [] as unknown[][],
  gateways: [] as LegacyDirectExecutionGateway[],
}));

vi.mock("../../core/execution-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../core/execution-gateway")>();
  return {
    ...actual,
    LegacyDirectExecutionGateway: class extends actual.LegacyDirectExecutionGateway {
      constructor(...args: ConstructorParameters<typeof actual.LegacyDirectExecutionGateway>) {
        super(...args);
        gatewayArgs.push(args);
        gateways.push(this);
      }
    },
  };
});

interface StubMemento {
  get: Mock<(key: string, fallback?: unknown) => unknown>;
  update: Mock<(key: string, value: unknown) => Promise<void>>;
  keys: Mock<() => string[]>;
}

interface StubContext {
  subscriptions: { dispose(): void }[];
  workspaceState: StubMemento;
  globalState: StubMemento;
  globalStorageUri: { fsPath: string };
  storageUri?: { fsPath: string };
  extensionUri: { fsPath: string };
  secrets: {
    get: ReturnType<typeof vi.fn>;
    store: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    onDidChange: ReturnType<typeof vi.fn>;
  };
}

function stubMemento(): StubMemento {
  const values = new Map<string, unknown>();
  return {
    get: vi.fn((key: string, fallback?: unknown) => values.get(key) ?? fallback),
    update: vi.fn((key: string, value: unknown) => {
      values.set(key, structuredClone(value));
      return Promise.resolve();
    }),
    keys: vi.fn(() => [...values.keys()]),
  };
}

const contexts: StubContext[] = [];
const workspace = vscode.workspace as { workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined };
const originalFolders = workspace.workspaceFolders;

function makeStubContext(): StubContext {
  const context: StubContext = {
    subscriptions: [],
    workspaceState: stubMemento(),
    // The Xray metadata cache keys off globalState; a realistic stub keeps activation honest.
    globalState: stubMemento(),
    globalStorageUri: { fsPath: fs.mkdtempSync(path.join(os.tmpdir(), "specwright-extension-")) },
    extensionUri: { fsPath: process.cwd() },
    secrets: {
      get: vi.fn().mockResolvedValue(undefined),
      store: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      onDidChange: vi.fn().mockReturnValue({ dispose: vi.fn() }),
    },
  };
  contexts.push(context);
  return context;
}

// Activation registers host-wide singletons (the board's webview serializer among them) on the
// context's subscriptions, so an undrained context makes the next activation fail.
afterEach(async () => {
  workspace.workspaceFolders = originalFolders;
  gatewayArgs.length = 0;
  gateways.length = 0;
  vi.restoreAllMocks();
  await deactivate();
  for (const context of contexts.splice(0)) {
    for (const subscription of context.subscriptions.splice(0)) {
      subscription.dispose();
    }
    fs.rmSync(context.globalStorageUri.fsPath, { recursive: true, force: true });
  }
});

const legacyRunKey = "specwright.runArtifacts";
const legacyExecution = { engine: "legacy-direct", schemaProfile: LEGACY_SCHEMA_PROFILE } as const;
const ledgerKey = "specwright.publishLedger";

function savedRun(filePath: string): RunArtifact {
  return {
    id: "paid-order-run",
    createdAt: 1000,
    state: "complete",
    selection: { kind: "suite" },
    results: [{
      scenario: { filePath, line: 3, name: "Pay for the order", kind: "scenario" },
      testKey: "PAY-23",
      outcome: "passed",
      durationMs: 125,
      attempts: 1,
      flaky: false,
      evidenceRefs: [],
      sourceVersion: "unverified",
    }],
    shards: [],
    preflight: [],
  };
}

function registeredCommands(): (id: string, ...args: unknown[]) => Promise<unknown> {
  vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);
  const register = vi.spyOn(vscode.commands, "registerCommand");
  return (id, ...args) => {
    const handler = register.mock.calls.filter(([command]) => command === `playwrightBddRunner.${id}`).at(-1)?.[1];
    expect(handler).toBeTypeOf("function");
    return Promise.resolve(handler?.(...args));
  };
}

async function restart(context: StubContext): Promise<void> {
  await deactivate();
  disposeHostSubscriptions(context);
}

function disposeHostSubscriptions(context: StubContext): void {
  for (const subscription of context.subscriptions.splice(0)) {subscription.dispose();}
}

async function expectPersistedGroup(root: string, pgid: number): Promise<void> {
  const namespacedRoot = executionStorageRoot(root, legacyExecution);
  for (const storage of [root, namespacedRoot]) {
    expect(await FileAdmissionStore.create(storage).readAll()).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ kind: "posix-group", pgid }) }),
    ]);
  }
}

describe("activate", () => {
  it("matches the VS Code ExtensionMode numeric constants", () => {
    expect(vscode.ExtensionMode).toEqual({ Production: 1, Development: 2, Test: 3 });
  });

  it("uses workspace feature discovery instead of unconditional startup activation", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
      activationEvents: string[];
    };
    expect(manifest.activationEvents).toEqual([
      "workspaceContains:**/*.feature",
      "onWebviewPanel:playwrightBddRunner.defects",
      "onWebviewPanel:playwrightBddRunner.coverageBoard",
    ]);
  });

  it("activates for every panel whose restored tab it can revive", async () => {
    const { activationEvents } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as {
      activationEvents: string[];
    };
    const serializers = vi.spyOn(vscode.window, "registerWebviewPanelSerializer");
    vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);

    await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    const revived = serializers.mock.calls.map(([viewType]) => `onWebviewPanel:${viewType}`);
    expect(revived).toContain("onWebviewPanel:playwrightBddRunner.coverageBoard");
    expect(activationEvents.filter((event) => event.startsWith("onWebviewPanel:")).sort()).toEqual(revived.sort());
  });

  it("does not discover tests while activation wires the provider", async () => {
    const discover = vi.spyOn(PlaywrightBddTestProvider.prototype, "discoverTests");

    await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    expect(discover).not.toHaveBeenCalled();
  });

  it("reports the saved test grouping when the command becomes available", async () => {
    const context = makeStubContext();
    await context.workspaceState.update("playwrightBddRunner.organizationStrategyType", "FileBasedOrganization");
    vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const register = vscode.commands.registerCommand;
    let invocation: Promise<unknown> | undefined;
    vi.spyOn(vscode.commands, "registerCommand").mockImplementation((id, handler) => {
      const registration = register(id, handler);
      if (id === "playwrightBddRunner.debugOrganization") {
        invocation = Promise.resolve(handler());
      }
      return registration;
    });

    await activate(context as unknown as vscode.ExtensionContext);
    expect(invocation).toBeDefined();
    await invocation;

    expect(info).toHaveBeenCalledWith("Current test grouping: FileBasedOrganization");
    expect(error).not.toHaveBeenCalled();
  });

  it.each([false, true])("supplies workspace attachment storage on activation when available (%s)", async (hasWorkspaceStorage) => {
    vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);
    const context = makeStubContext();
    if (hasWorkspaceStorage) {context.storageUri = { fsPath: path.join(context.globalStorageUri.fsPath, "workspace") };}
    const create = vi.spyOn(CommandManager, "create");

    await activate(context as unknown as vscode.ExtensionContext);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentSpoolRoot: context.storageUri?.fsPath }),
      expect.anything()
    );
  });

  it("records activation duration as structured logger data", async () => {
    const info = vi.spyOn(Logger.prototype, "info");
    vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);

    await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    expect(info).toHaveBeenCalledWith(
      "✅ Specwright activated",
      expect.objectContaining({ durationMs: expect.any(Number) })
    );
  });

  it("configures discovery on the legacy execution boundary", async () => {
    await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    const discovery = gatewayArgs.at(-1)?.[5] as { discover?: unknown } | undefined;
    expect(discovery?.discover).toBeTypeOf("function");
  });

  it("does not hold extension activation on traceability evidence reconciliation", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {finish = resolve;});
    vi.spyOn(TraceabilitySubsystem.prototype, "applyCurrent").mockReturnValue(pending);

    await expect(activate(makeStubContext() as unknown as vscode.ExtensionContext)).resolves.toBeDefined();

    finish();
    await pending;
  });


  it("returns an ExtensionApi with a working seedParallelProfilePrompted bound to the given workspaceState", async () => {
    const context = makeStubContext();
    const api = await activate(context as unknown as vscode.ExtensionContext);

    expect(typeof api.seedParallelProfilePrompted).toBe("function");
    expect("testProvider" in api).toBe(true);
    expect("providerRegistry" in api).toBe(true);
    expect(api.runArtifacts?.list()).toEqual([]);
    expect(typeof api.runArtifacts?.onDidChange).toBe("function");

    await api.seedParallelProfilePrompted(true);
    expect(context.workspaceState.update).toHaveBeenCalledWith(PROMPTED_STATE_KEY, true);

    await api.seedParallelProfilePrompted(false);
    expect(context.workspaceState.update).toHaveBeenLastCalledWith(PROMPTED_STATE_KEY, false);
  });

  it("serves the live run-artifact catalog across a duplicate activation and a fresh one after deactivate", async () => {
    // A controller the provider can register profiles on, so activation completes and the second
    // call takes the already-activated path.
    vi.spyOn(vscode.tests, "createTestController").mockReturnValue(new FakeTestController() as never);
    const context = makeStubContext();
    const first = await activate(context as unknown as vscode.ExtensionContext);
    const duplicate = await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    const shared = first.runArtifacts?.onDidChange;
    expect(shared).toBeTypeOf("function");
    expect(duplicate.runArtifacts?.onDidChange).toBe(shared);

    await restart(context);
    const restarted = await activate(makeStubContext() as unknown as vscode.ExtensionContext);

    expect(restarted.runArtifacts?.onDidChange).toBeTypeOf("function");
    expect(restarted.runArtifacts?.onDidChange).not.toBe(shared);
  });

  it("keeps activation alive and execution blocked when a durable lease record is corrupt", async () => {
    const context = makeStubContext();
    const admissionDirectory = path.join(context.globalStorageUri.fsPath, "execution-admission");
    fs.mkdirSync(admissionDirectory, { recursive: true });
    fs.writeFileSync(path.join(admissionDirectory, "corrupt.json"), "not JSON");
    const logged = vi.spyOn(Logger.prototype, "error");

    const api = await activate(context as unknown as vscode.ExtensionContext);

    expect(api.providerRegistry).toBeDefined();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("Execution admission recovery failed"));
    await expect(gateways.at(-1)?.execute({
      mode: "run",
      targets: [],
    })).rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);
  });

  it("keeps the saved legacy run and usable commands when its namespace copy fails", async () => {
    const context = makeStubContext();
    const run = savedRun(path.join(context.globalStorageUri.fsPath, "payment.feature"));
    const destination = executionStateKey(legacyExecution, legacyRunKey);
    const marker = executionStateKey(legacyExecution, "migration.legacy-v1");
    await context.workspaceState.update(legacyRunKey, [run]);
    context.workspaceState.update.mockRejectedValueOnce(new Error("workspace state contains private payment data"));
    const commands = registeredCommands();
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const logger = vi.spyOn(Logger.prototype, "error");

    const api = await activate(context as unknown as vscode.ExtensionContext);
    await commands("validateConfiguration");

    expect(info).toHaveBeenCalledWith("Configuration is valid");
    expect(logger).toHaveBeenCalledWith("Execution namespace migration failed");
    expect(JSON.stringify(logger.mock.calls)).not.toContain("private payment data");
    expect(context.workspaceState.get(legacyRunKey)).toEqual([run]);
    expect(context.workspaceState.get(destination)).toBeUndefined();
    expect(context.workspaceState.get(marker)).toBeUndefined();
    expect(api.runArtifacts?.list()[0]?.results[0]?.scenario.name).toBe("Pay for the order");

    await restart(context);
    const recovered = await activate(context as unknown as vscode.ExtensionContext);

    expect(context.workspaceState.get(destination)).toEqual([run]);
    expect(context.workspaceState.get(marker)).toBe(true);
    expect(recovered.runArtifacts?.list()[0]?.results[0]?.testKey).toBe("PAY-23");
  });

  it("keeps core commands usable and blocks publication and execution creation until ledger recovery", async () => {
    const context = makeStubContext();
    const run = savedRun(path.join(context.globalStorageUri.fsPath, "payment.feature"));
    const oldEntry = {
      artifactId: run.id, executionRef: "PAY-45", site: "payment.example.com",
      account: "fixture", publishedAt: 2000, pendingAttachments: ["/private/report.zip"],
    };
    await context.workspaceState.update(legacyRunKey, [run]);
    await context.workspaceState.update(ledgerKey, [oldEntry]);
    const update = context.workspaceState.update.getMockImplementation()!;
    context.workspaceState.update.mockImplementation((key: string, value: unknown) =>
      key === ledgerKey ? Promise.reject(new Error("workspace state contains private payment data")) : update(key, value)
    );
    const commands = registeredCommands();
    const logger = vi.spyOn(Logger.prototype, "error");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const board = vi.spyOn(vscode.window, "createWebviewPanel");
    const create = vi.spyOn(CommandManager, "create");
    const publish = vi.fn();
    const createTestExecution = vi.fn().mockResolvedValue({ key: "PAY-46", warnings: [] });
    vi.spyOn(TraceabilitySubsystem.prototype, "getActiveAdapter").mockReturnValue({
      label: "Payment tracker",
      keyGrammar: { projectOf: () => "PAY" },
      resultPublishing: { publish },
      testAuthoring: { createTestExecution },
    } as unknown as TraceabilityAdapter);
    vi.spyOn(TraceabilitySubsystem.prototype, "projectScope").mockReturnValue({ ...NO_PROJECT_SCOPE, get: () => "PAY" });
    vi.spyOn(ExtensionConfig.prototype, "xraySiteUrl", "get").mockReturnValue(`https://${oldEntry.site}`);
    vi.spyOn(XrayCredentialStore.prototype, "hasCredentials").mockResolvedValue(true);
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("Payment release");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Create Test Execution" as never);

    const api = await activate(context as unknown as vscode.ExtensionContext);
    expect(api.runArtifacts?.list()[0]?.results[0]?.testKey).toBe("PAY-23");
    await commands("validateConfiguration");
    await commands("traceability.publishLastRun");
    await commands("traceability.createTestExecution");
    const ledger = create.mock.lastCall?.[1].publishLedger;
    expect(ledger?.entriesForSite(normalizeSiteUrl(`https://${oldEntry.site}`))).toEqual([
      { ...oldEntry, pendingAttachments: [] },
    ]);

    expect(info).toHaveBeenCalledWith("Configuration is valid");
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/publishing.*reload/i));
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/creat.*test execution.*reload/i));
    expect(logger).toHaveBeenCalledWith("Publish ledger recovery failed");
    expect(JSON.stringify(logger.mock.calls)).not.toContain("private payment data");
    expect(context.workspaceState.get(ledgerKey)).toEqual([oldEntry]);
    expect(board).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(createTestExecution).not.toHaveBeenCalled();

    vi.mocked(vscode.window.showWarningMessage).mockResolvedValueOnce("Clear runs and ledger" as never);
    await commands("traceability.clearLocalRunHistory");
    expect(api.runArtifacts?.list()[0]?.id).toBe(run.id);
    expect(context.workspaceState.get(ledgerKey)).toEqual([oldEntry]);

    await restart(context);
    context.workspaceState.update.mockImplementation(update);
    await activate(context as unknown as vscode.ExtensionContext);
    await commands("traceability.createTestExecution");

    expect(createTestExecution).toHaveBeenCalledExactlyOnceWith(
      { project: "PAY", summary: "Payment release" }, expect.any(AbortSignal)
    );
    expect(info).toHaveBeenCalledWith("Created Test Execution PAY-46 in PAY.");
    expect(context.workspaceState.get(ledgerKey)).toEqual([
      expect.objectContaining({ executionRef: "PAY-46" }),
      { ...oldEntry, pendingAttachments: [] },
    ]);
  });
});

describe("deactivate", () => {
  it("disposes the executor and trust once when activation fails before wiring the gateway", async () => {
    const context = makeStubContext();
    const executor = vi.spyOn(TestExecutor.prototype, "dispose");
    const trust = vi.spyOn(WorkspaceTrust.prototype, "dispose");
    context.secrets.onDidChange.mockImplementationOnce(() => {throw new Error("SecretStorage unavailable");});

    await expect(activate(context as unknown as vscode.ExtensionContext)).rejects.toThrow("SecretStorage unavailable");
    disposeHostSubscriptions(context);
    await deactivate();

    expect(executor).toHaveBeenCalledBefore(trust);
    expect(executor).toHaveBeenCalledOnce();
    expect(trust).toHaveBeenCalledOnce();
  });

  it("cancels trusted work and finishes cleanup while a notification stays open", async () => {
    const context = makeStubContext();
    await activate(context as unknown as vscode.ExtensionContext);
    const trust = gatewayArgs.at(-1)?.[2] as WorkspaceTrust;
    const gateway = vi.spyOn(SelectedExecutionGateway.prototype, "dispose");
    const executor = vi.spyOn(TestExecutor.prototype, "dispose");
    const trustDisposal = vi.spyOn(trust, "dispose");
    const logger = vi.spyOn(Logger.prototype, "dispose");
    let closeToast!: () => void;
    const toast = new Promise<undefined>((resolve) => {closeToast = () => resolve(undefined);});
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(toast);
    const sawAbort = vi.fn();
    const running = trust.run((signal) => {
      signal.addEventListener("abort", () => {
        sawAbort(signal.reason, executor.mock.calls.length);
      }, { once: true });
      return Promise.resolve(vscode.window.showWarningMessage("Finish the workspace operation?"));
    });
    vi.useFakeTimers();
    try {
      const deactivation = deactivate();
      // VS Code calls deactivate before disposing the subscription list or awaiting either.
      disposeHostSubscriptions(context);
      await vi.advanceTimersByTimeAsync(0);
      expect(sawAbort).toHaveBeenCalledWith(expect.any(WorkspaceTrustRevokedError), 1);
      expect(logger).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(logger).toHaveBeenCalledOnce();
      await deactivation;
      expect(gateway).toHaveBeenCalledOnce();
      expect(executor).toHaveBeenCalledOnce();
      expect(trustDisposal).toHaveBeenCalledOnce();
    } finally {
      closeToast();
      await running;
      vi.useRealTimers();
    }
  });

  it("finishes other cleanups within the host budget when traceability shutdown never settles", async () => {
    await activate(makeStubContext() as unknown as vscode.ExtensionContext);
    const traceability = vi.spyOn(TraceabilitySubsystem.prototype, "shutdown")
      .mockReturnValueOnce(new Promise<void>(() => {}));
    const executor = vi.spyOn(TestExecutor.prototype, "dispose");
    const trust = vi.spyOn(WorkspaceTrust.prototype, "dispose");
    const reporter = vi.spyOn(Logger.prototype, "error");
    const logger = vi.spyOn(Logger.prototype, "dispose");
    vi.useFakeTimers();
    try {
      const deactivation = deactivate();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(traceability).toHaveBeenCalledOnce();
      expect(executor).toHaveBeenCalledOnce();
      expect(trust).toHaveBeenCalledOnce();
      expect(reporter).toHaveBeenCalledWith("Extension deactivation completed with cleanup failures", {
        error: expect.stringContaining("traceability subsystem: cleanup timed out"),
      });
      expect(logger).toHaveBeenCalledOnce();
      await deactivation;
    } finally {vi.useRealTimers();}
  });

  it.skipIf(process.platform === "win32").each([false, true])(
    "escalates an ordinary Stop during shutdown and awaits survivor persistence (cooperative: %s)",
    async (cooperative) => {
      const context = makeStubContext();
      vi.spyOn(boot, "systemBootId").mockReturnValue(`${process.platform}:b051a1de-8630-4b5d-b3b9-27d8579d53ba`);
      const script = "process.on('message',()=>{});process.stdout.write(String(process.pid)+'\\n');setInterval(()=>{},1000)";
      if (cooperative) {
        vi.spyOn(ExtensionConfig.prototype, "bddgenCommand", "get").mockReturnValue("");
        vi.spyOn(cliCancellation, "playwrightCliInvocation").mockReturnValue({
          executable: process.execPath,
          args: ["-e", script],
        });
      } else {
        vi.spyOn(ExtensionConfig.prototype, "preRunCommand", "get").mockReturnValue(
          `exec ${shellQuote(process.execPath)} -e ${shellQuote(script)}`
        );
      }
      await activate(context as unknown as vscode.ExtensionContext);
      const gateway = gateways.at(-1)!;
      let sawPid!: (pid: number) => void;
      const ready = new Promise<number>((resolve) => {sawPid = resolve;});
      const stop = new AbortController();
      const intent = { mode: "run", targets: [{ kind: "suite" }] } as const;
      const run = gateway.execute(intent, {
        signal: stop.signal,
        onEvent: (event) => {
          if (event.kind === "output" && event.stream === "stdout") {sawPid(Number(event.text.trim()));}
        },
      }).catch((error: unknown) => error);
      const pid = await Promise.race([ready, run.then(() => 0)]);
      expect(pid).toBeGreaterThan(0);
      vi.spyOn(posixTree, "readPosixProcesses").mockResolvedValue([{
        pid, parentPid: process.pid, groupId: pid, creationDate: 1, running: true,
      }]);

      const signalProcess = process.kill.bind(process);
      const signals: Array<string | number> = [];
      vi.spyOn(process, "kill").mockImplementation((id, signal) => {
        if (id !== -pid) {return signalProcess(id, signal as NodeJS.Signals | number | undefined);}
        if (signal !== undefined && signal !== 0) {signals.push(signal);}
        return true;
      });
      let beginWrite!: () => void;
      let releaseWrite!: () => void;
      const writeStarted = new Promise<void>((resolve) => {beginWrite = resolve;});
      const writeReady = new Promise<void>((resolve) => {releaseWrite = resolve;});
      if (cooperative) {
        const write = FileAdmissionStore.prototype.write;
        vi.spyOn(FileAdmissionStore.prototype, "write").mockImplementationOnce(async function (this: FileAdmissionStore, record) {
          beginWrite();
          await writeReady;
          await write.call(this, record);
        });
      }
      vi.useFakeTimers();
      let deactivation: Promise<void> | undefined;
      try {
        stop.abort();
        await vi.advanceTimersByTimeAsync(250);
        expect(signals).toEqual(cooperative ? [] : ["SIGTERM"]);
        deactivation = deactivate();
        disposeHostSubscriptions(context);
        await vi.advanceTimersByTimeAsync(500);
        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
        await vi.advanceTimersByTimeAsync(2_500);
        if (cooperative) {
          await writeStarted;
          let finished = false;
          void deactivation.then(() => {finished = true;});
          await vi.advanceTimersByTimeAsync(1_200);
          expect(finished).toBe(false);
          releaseWrite();
        }
        await deactivation;
        expect(await run).toMatchObject({ completion: { state: "partial" } });
        await expectPersistedGroup(context.globalStorageUri.fsPath, pid);
        await activate(context as unknown as vscode.ExtensionContext);
        await expect(gateways.at(-1)?.execute(intent)).rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);
      } finally {
        releaseWrite();
        signalProcess(-pid, "SIGKILL");
        await vi.advanceTimersByTimeAsync(10_000);
        await deactivation;
        await run;
        vi.useRealTimers();
      }
    }
  );

  it.skipIf(process.platform === "win32").each([
    "before capture", "during metadata read", "during Defects capture", "during workspace resolution",
    "while opening the suite report", "while reading the scenario report",
  ] as const)(
    "seals observed results and survivor leases when shutdown starts %s",
    async (phase) => {
      const context = makeStubContext();
      const duringDefects = phase === "during Defects capture";
      const holdAlias = phase === "during workspace resolution";
      const holdOpen = phase === "while opening the suite report";
      const holdRead = phase === "while reading the scenario report";
      const duringReport = holdOpen || holdRead;
      const status = duringDefects ? "failed" : "passed";
      const root = fs.realpathSync(context.globalStorageUri.fsPath);
      const feature = path.join(root, "payment.feature");
      const spec = path.join(root, ".features-gen", "payment.feature.spec.js");
      const pidPath = path.join(root, "child.pid");
      fs.writeFileSync(feature, "Feature: Payment\n\n  Scenario: Pay for the order\n    Given a paid order\n");
      fs.mkdirSync(path.dirname(spec));
      fs.writeFileSync(spec, [
        `// Generated from: ${feature}`,
        "", "", "", "", "",
        'test("Pay for the order", async () => {});',
        "const bddFileData = [ // bdd-data-start",
        '  {"pwTestLine":7,"pickleLine":3,"steps":[]},',
        "]; // bdd-data-end",
      ].join("\n"));
      const lines = [
        { kind: "run-begin", rootDir: root, total: 1 },
        { kind: "test-end", file: spec, line: 7, title: "Pay for the order",
          titlePath: ["chromium", "Payment", "Pay for the order"], status, durationMs: 15,
          retry: 0, retries: 0, expectedStatus: "passed", projectName: "chromium", completed: 1, total: 1 },
      ].map((line) => JSON.stringify(line)).join("\n") + "\n";
      const commands = registeredCommands();
      workspace.workspaceFolders = [{ uri: vscode.Uri.file(root), index: 0, name: "Payment" }];
      vi.spyOn(boot, "systemBootId").mockReturnValue(`${process.platform}:b051a1de-8630-4b5d-b3b9-27d8579d53ba`);
      vi.spyOn(ExtensionConfig.prototype, "bddgenCommand", "get").mockReturnValue("");
      const bin = path.join(root, "node_modules", ".bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.symlinkSync(path.join(process.cwd(), "node_modules", ".bin", "playwright"), path.join(bin, "playwright"));
      vi.spyOn(cliCancellation, "playwrightCliInvocation").mockReturnValue({
        executable: process.execPath,
        args: ["-e", [
          "const fs = require('node:fs');",
          "process.on('SIGUSR2', () => process.exit(0));",
          "fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, '{}');",
          `fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
          `fs.appendFileSync(process.env[${JSON.stringify(LIVE_REPORT_FILE_ENV)}], ${JSON.stringify(lines)});`,
          "process.on('message', () => {}); setInterval(() => {}, 1000);",
        ].join("\n")],
      });
      let resultObserved!: () => void;
      const observed = new Promise<void>((resolve) => {resultObserved = resolve;});
      let stop!: () => void;
      vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) => task({
        report: ({ message }) => {if (message === "Running 1/1") {resultObserved();}},
      }, {
        isCancellationRequested: false,
        onCancellationRequested: (listener) => {
          stop = () => listener(undefined);
          return { dispose() {} };
        },
      }));
      const api = await activate(context as unknown as vscode.ExtensionContext);
      const failedRun = vi.spyOn(vscode.window, "showErrorMessage");
      const runErrors = vi.spyOn(Logger.prototype, "error");
      const command = holdRead ? commands("runScenario", feature, 3, "Pay for the order") : commands("runAllTests");
      await Promise.race([observed, command.then(() => {
        throw new Error(`The run ended before reporting the scenario. ${JSON.stringify([...failedRun.mock.calls, ...runErrors.mock.calls])}`);
      })]);

      const pid = Number(fs.readFileSync(pidPath, "utf8"));
      vi.spyOn(posixTree, "readPosixProcesses").mockResolvedValue([{
        pid, parentPid: process.pid, groupId: pid, creationDate: 1, running: true,
      }]);
      const signalProcess = process.kill.bind(process);
      let groupProbed!: () => void;
      const probed = new Promise<void>((resolve) => {groupProbed = resolve;});
      vi.spyOn(process, "kill").mockImplementation((id, signal) => {
        if (id !== -pid) {return signalProcess(id, signal as NodeJS.Signals | number | undefined);}
        groupProbed();
        return true;
      });
      let enteredRead!: () => void;
      let releaseRead!: () => void;
      const readEntered = new Promise<void>((resolve) => {enteredRead = resolve;});
      const readReleased = new Promise<void>((resolve) => {releaseRead = resolve;});
      const stat = fs.promises.stat;
      const reads = vi.spyOn(fs.promises, "stat").mockImplementation(async (file, options) => {
        if (!duringDefects && !holdAlias && file === feature) {
          enteredRead();
          await readReleased;
        }
        return stat(file, options);
      });
      const realpath = fs.promises.realpath;
      const workspaceLookup = holdAlias ? vi.spyOn(fs.promises, "realpath").mockImplementation(async (...args) => {
        if (args[0] === root) {
          enteredRead();
          await readReleased;
        }
        return realpath(...args);
      }) : undefined;
      const defectCapture = vi.spyOn(DefectHistory.prototype, "addShard");
      if (duringDefects) {
        const read = defectEvidence.readDefectFile;
        vi.spyOn(defectEvidence, "readDefectFile").mockImplementationOnce(async (...args) => {
          enteredRead();
          await readReleased;
          return read(...args);
        });
      }
      const finalReport = vi.spyOn(PlaywrightJsonParser.prototype, "inspectFromFileAsync");
      if (duringReport) {
        const open = fs.promises.open;
        vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
          const file = await open(...args);
          if (typeof args[0] !== "string" || path.basename(args[0]) !== "report.json") {return file;}
          if (holdOpen) {
            enteredRead();
            await readReleased;
          } else {
            const read = file.read.bind(file);
            vi.spyOn(file, "read").mockImplementationOnce(async (...readArgs) => {
              enteredRead();
              await readReleased;
              return read(...readArgs);
            });
          }
          return file;
        });
      }
      let closing: Promise<void> | undefined;
      vi.useFakeTimers();
      try {
        if (duringReport) {
          signalProcess(pid, "SIGUSR2");
          await probed;
          await vi.advanceTimersByTimeAsync(4_250);
          await readEntered;
        } else if (phase !== "before capture") {
          stop();
          await vi.advanceTimersByTimeAsync(9_250);
          await readEntered;
        }
        closing = deactivate();
        disposeHostSubscriptions(context);
        await vi.advanceTimersByTimeAsync(4_999);
        // Disk writes are real. Await the observed outcome with the optional file read still parked.
        vi.useRealTimers();
        await vi.waitFor(() => expectPersistedGroup(root, pid), { timeout: 300 });
        await closing;
        await command;
        const [artifact] = api.runArtifacts?.list() ?? [];
        expect(artifact).toMatchObject({
          state: "partial",
          selection: { kind: holdRead ? "scenario" : "suite" },
          results: [{ outcome: status, scenario: { filePath: feature, line: 3, name: "Pay for the order" } }],
        });
        const guardedReads = reads.mock.calls.findIndex(([file]) => file === feature);
        if (holdAlias) {
          expect(artifact?.shards[0]?.command).toBe("[Command unavailable]");
          expect(defectCapture).not.toHaveBeenCalled();
        } else if (!duringDefects) {
          expect(artifact?.results[0]?.sourceVersion).toBe("unverified");
          expect(guardedReads >= 0).toBe(phase === "during metadata read");
          expect(defectCapture).not.toHaveBeenCalled();
        } else {
          expect(artifact?.results[0]?.sourceVersion).toMatch(/^\d+\//);
          expect(defectCapture).toHaveBeenCalledOnce();
        }
        const defectStateKey = "specwright.defects.v1";
        const priorHistory = structuredClone(context.workspaceState.get(defectStateKey));
        releaseRead();
        if (duringReport) {await expect(finalReport.mock.results[0]?.value).rejects.toMatchObject({ name: "AbortError" });}
        else if (duringDefects) {await defectCapture.mock.results[0]?.value;}
        else if (workspaceLookup) {await workspaceLookup.mock.results[0]?.value;}
        else if (guardedReads >= 0) {await reads.mock.results[guardedReads]?.value;}
        expect(api.runArtifacts?.list()).toEqual([artifact]);
        expect(context.workspaceState.get(defectStateKey)).toEqual(priorHistory);
        if (duringReport) {
          await activate(context as unknown as vscode.ExtensionContext);
          await expect(gateways.at(-1)?.execute({ mode: "run", targets: [] })).rejects.toBeInstanceOf(ExecutionAdmissionBlockedError);
        }
      } finally {
        releaseRead();
        try {signalProcess(-pid, "SIGKILL");}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== "ESRCH") {throw error;}}
        if (vi.isFakeTimers()) {
          await vi.advanceTimersByTimeAsync(10_000);
          vi.useRealTimers();
        }
        await closing;
        await command;
      }
    }
  );

  it("attempts every later cleanup owner after an early rejection", async () => {
    const context = makeStubContext();
    await activate(context as unknown as vscode.ExtensionContext);
    expect(context.subscriptions.find((subscription) =>
      (subscription as { id?: unknown }).id === "xray"
    )).toBeUndefined();

    const gatewayDispose = vi.spyOn(SelectedExecutionGateway.prototype, "dispose")
      .mockRejectedValueOnce(new Error("gateway cleanup failed"));
    const traceabilityShutdown = vi.spyOn(TraceabilitySubsystem.prototype, "shutdown");
    const trustDispose = vi.spyOn(WorkspaceTrust.prototype, "dispose");
    const executorDispose = vi.spyOn(TestExecutor.prototype, "dispose");
    const logged = vi.spyOn(Logger.prototype, "error");
    const loggerDispose = vi.spyOn(Logger.prototype, "dispose");

    await expect(deactivate()).resolves.toBeUndefined();

    expect(gatewayDispose).toHaveBeenCalledOnce();
    expect(traceabilityShutdown).toHaveBeenCalledOnce();
    expect(trustDispose).toHaveBeenCalledOnce();
    expect(executorDispose).toHaveBeenCalledOnce();
    expect(logged).toHaveBeenCalledWith(
      "Extension deactivation completed with cleanup failures",
      { error: expect.stringContaining("execution gateway: gateway cleanup failed") }
    );
    expect(loggerDispose).toHaveBeenCalledOnce();
  });
});
