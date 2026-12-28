import { describe, it, expect, vi, afterEach } from "vitest";
import * as vscode from "vscode";
import type { AddTestsToContainerResult, AuthoredTest, TestContainerKind, TestContainerTarget } from "../../traceability/contracts";
import { captureProgressCancel, containerRig, nameAndConfirm, type WarnCalls } from "./helpers/authoring-container";
import { RemoteOutcomeUnknownError } from "../../core/workspace-trust";

function modalCall(warn: WarnCalls): unknown[] | undefined {
  return warn.mock.calls.find((call) => (call[1] as { modal?: boolean } | undefined)?.modal === true);
}

function targetAndConfirm(noun: string, key = "CALC-90"): WarnCalls {
  vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(key as never);
  return vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(`Add to ${noun}` as never);
}

describe("TraceabilityAuthoringCommands container creates", () => {
  afterEach(() => vi.restoreAllMocks());

  it("points at the board and creates nothing when no test is checked", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, sets } = containerRig({ selected: [] });

    await commands.createTestSet();

    expect(String(info.mock.calls[0]?.[0])).toBe("Select tests on the Coverage Board's Mapping tab first.");
    expect(input).not.toHaveBeenCalled();
    expect(sets).toEqual([]);
  });

  it("makes no remote call when the adapter does not expose the container seams", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, plans } = containerRig({ seams: false });

    await commands.createTestPlan();

    expect(String(info.mock.calls[0]?.[0])).toBe("Connect to your test tracker before creating a Test Plan.");
    expect(input).not.toHaveBeenCalled();
    expect(plans).toEqual([]);
  });

  it("makes no remote call when no credentials are stored for the site", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, sets } = containerRig({ credentials: false });

    await commands.createTestSet();

    expect(String(info.mock.calls[0]?.[0])).toContain("Connect to your test tracker");
    expect(sets).toEqual([]);
  });

  it("asks for a project instead of guessing one under All Projects", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, sets } = containerRig({ project: undefined });

    await commands.createTestSet();

    expect(String(info.mock.calls[0]?.[0])).toBe("Pick a project on the Coverage Board to create this Test Set in.");
    expect(sets).toEqual([]);
  });

  it("defaults a Test Set name to the project without claiming a member count", async () => {
    const input = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined as never);
    const confirm = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, sets } = containerRig();

    await commands.createTestSet();

    expect(input.mock.calls[0]?.[0]).toMatchObject({ value: "CALC Test Set" });
    expect(confirm).not.toHaveBeenCalled();
    expect(sets).toEqual([]);
  });

  it("names the container type, the project, the count and the site in the one confirmation modal", async () => {
    const confirm = nameAndConfirm("Test Set");
    const { commands } = containerRig();

    await commands.createTestSet();

    expect(String(confirm.mock.calls[0]?.[0])).toBe(
      "Create a new Xray Test Set in project CALC on https://acme.atlassian.net holding 2 selected tests?"
    );
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({ modal: true });
  });

  it("creates nothing when the confirmation modal is dismissed", async () => {
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("Regression suite" as never);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    const { commands, sets, plans } = containerRig();

    await commands.createTestSet();

    expect(sets).toEqual([]);
    expect(plans).toEqual([]);
  });

  it.each(["name prompt", "confirmation"])("blocks a create when the site changes during the %s", async (step) => {
    let site = "https://acme.atlassian.net";
    vi.spyOn(vscode.window, "showInputBox").mockImplementation(async () => {
      if (step === "name prompt") {site = "https://other.atlassian.net";}
      return "Regression suite";
    });
    const warn = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async (_message, options) => {
      if ((options as vscode.MessageOptions | undefined)?.modal) {
        site = "https://other.atlassian.net";
        return "Create Test Set" as never;
      }
      return undefined as never;
    });
    const { commands, sets, recoveries } = containerRig({ siteUrl: () => site });

    await commands.createTestSet();

    if (step === "name prompt") {expect(modalCall(warn)).toBeUndefined();}
    else {expect(modalCall(warn)?.[0]).toContain("https://acme.atlassian.net");}
    expect(warn).toHaveBeenLastCalledWith("The tracker connection changed. Reopen the create action for the current connection.");
    expect(sets).toEqual([]);
    expect(recoveries).toEqual([]);
  });

  it("sends one Test Set holding the checked tests' issue ids and reports only the created key", async () => {
    nameAndConfirm("Test Set");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const progress = vi.spyOn(vscode.window, "withProgress");
    const { commands, sets, plans, signals } = containerRig();

    await commands.createTestSet();

    expect(sets).toEqual([{ project: "CALC", summary: "Regression suite", testIssueIds: ["45678", "45679"] }]);
    expect(plans).toEqual([]);
    expect(progress.mock.calls[0]?.[0]).toMatchObject({
      location: vscode.ProgressLocation.Notification,
      title: "Creating Xray Test Set in CALC…",
      cancellable: true,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    expect(String(info.mock.calls.at(-1)?.[0])).toBe("Created Test Set CALC-90.");
  });

  it("routes the plan verb to its own seam, trimming the name it was given", async () => {
    nameAndConfirm("Test Plan", "  Release 4  ");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, sets, plans, signals } = containerRig({ selected: ["CALC-2"] });

    await commands.createTestPlan();

    expect(plans).toEqual([{ project: "CALC", summary: "Release 4", testIssueIds: ["45679"] }]);
    expect(sets).toEqual([]);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    expect(String(info.mock.calls.at(-1)?.[0])).toBe("Created Test Plan CALC-90 holding 1 test.");
  });

  it("creates nothing and names every unresolvable key when a checked test has no synced issue id", async () => {
    const warn = nameAndConfirm("Test Set");
    const { commands, sets, logger } = containerRig({ selected: ["CALC-3", "CALC-1", "CALC-4"] });
    const logged = vi.spyOn(logger, "warn");

    await commands.createTestSet();

    expect(sets).toEqual([]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Nothing was created: there is no synced issue id for CALC-3, CALC-4, which is the only handle a Test Set takes. Sync traceability, then try again."
    );
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ keys: "CALC-3, CALC-4" });
  });

  it("reports a container created without a readable key as created, naming the issue id", async () => {
    const warn = nameAndConfirm("Test Set");
    const { commands, sets } = containerRig({ created: { issueId: "9000", warnings: [] } });

    await commands.createTestSet();

    expect(sets).toHaveLength(1);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "The Test Set was created (issue id 9000) but its key could not be read back, so it could not be named here."
    );
  });

  it.each([true, false])("reports a keyless execution and its warnings (issue id supplied: %s)", async (hasIssueId) => {
    const warn = nameAndConfirm("Test Execution");
    const { commands, executions, recorded, logger } = containerRig({
      created: { ...(hasIssueId ? { issueId: "9000" } : {}), warnings: ["Summary was trimmed"] },
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.createTestExecution();

    expect(executions).toHaveLength(1);
    expect(recorded).toEqual([]);
    const issue = hasIssueId ? " (issue id 9000)" : "";
    expect(warn.mock.calls.at(-1)?.[0]).toBe(
      `The Test Execution was created${issue} but its key could not be read back, so it could not be named here. 1 provider warning logged.`
    );
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ warnings: "Summary was trimmed" });
  });

  it("counts the tracker's warnings in the toast and logs bounded detail", async () => {
    nameAndConfirm("Test Plan");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, logger } = containerRig({
      created: { key: "CALC-91", warnings: ["45679 is not a test"] },
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.createTestPlan();

    expect(String(info.mock.calls.at(-1)?.[0])).toBe(
      "Created Test Plan CALC-91 holding 2 tests. 1 provider warning logged."
    );
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ warnings: "45679 is not a test" });
  });

  it("releases the shared container guard before a successful warning toast settles", async () => {
    nameAndConfirm("Test Set");
    const warning = "Project CALC may require administrator reindexing";
    vi.spyOn(vscode.window, "showInformationMessage").mockImplementation(() => new Promise<never>(() => undefined));
    const { commands, sets, recoveries } = containerRig({ created: { key: "CALC-90", warnings: [warning] } });

    await commands.createTestSet();
    await commands.createTestSet();

    expect(sets).toHaveLength(2);
    expect(recoveries).toEqual([
      { project: "CALC" },
      { project: "CALC" },
    ]);
  });

  it("surfaces the original create failure when progress cleanup throws", async () => {
    nameAndConfirm("Test Set");
    const dispose = vi.fn(() => {throw new Error("private host data");});
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      task({ report: () => {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose }) })
    );
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, logger } = containerRig({ create: () => Promise.reject(new Error("permission denied")) });
    const logged = vi.spyOn(logger, "error");
    const logWarning = vi.spyOn(logger, "warn");

    await commands.createTestSet();

    expect(String(error.mock.calls[0]?.[0])).toBe("Could not create this Test Set: permission denied");
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ project: "CALC" });
    expect(dispose).toHaveBeenCalledOnce();
    expect(logWarning.mock.calls).toEqual([["Could not dispose the progress cancellation listener."]]);
  });

  it("does not start the POST or report an ambiguous result when progress was already cancelled", async () => {
    const warn = nameAndConfirm("Test Plan");
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: true,
          onCancellationRequested: (listener: () => void) => {
            listener();
            return { dispose: () => {} };
          },
        }
      )
    );
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, plans } = containerRig();

    await commands.createTestPlan();

    expect(plans).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  });

  it("aborts an in-flight Test Set and warns that the POST may still have landed", async () => {
    const warn = nameAndConfirm("Test Set");
    const cancel = captureProgressCancel();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, sets, signals } = containerRig({
      create: (signal) =>
        new Promise<AuthoredTest>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });

    const pending = commands.createTestSet();
    await vi.waitFor(() => expect(sets).toHaveLength(1));
    cancel();
    await pending;

    expect(sets).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Cancelled while waiting for Xray. The Test Set may still have been created; check in Jira before retrying."
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("preserves an uncertain execution receipt after cancellation without recording it", async () => {
    const warn = nameAndConfirm("Test Execution");
    const cancel = captureProgressCancel();
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const ambiguity = new RemoteOutcomeUnknownError("The Xray write", "execution-op", "Xray returned data and errors for issue id 9000.");
    const { commands, executions, recorded } = containerRig({
      create: (signal) => new Promise<AuthoredTest>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("Adapter request failed", { cause: ambiguity })), { once: true });
      }),
    });

    const pending = commands.createTestExecution();
    await vi.waitFor(() => expect(executions).toHaveLength(1));
    cancel();
    await pending;

    expect(executions).toHaveLength(1);
    expect(recorded).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenLastCalledWith(`The Test Execution create outcome is unknown. ${ambiguity.recoveryMessage}`);
  });

  it("runs one container create at a time, so a second click cannot author a duplicate", async () => {
    nameAndConfirm("Test Set");
    let release!: () => void;
    const { commands, sets } = containerRig({
      create: () =>
        new Promise<AuthoredTest>((resolve) => {
          release = () => resolve({ key: "CALC-90", warnings: [] });
        }),
    });

    const first = commands.createTestSet();
    await vi.waitFor(() => expect(sets).toHaveLength(1));
    expect(commands.createTestSet()).toBe(first);
    expect(sets).toHaveLength(1);

    release();
    await first;

    expect(sets).toHaveLength(1);
  });

  // One guard covers BOTH verbs: they act on the same selection, so the plan must wait rather than
  // write alongside a set already in flight.
  it("holds the other verb too while a container create is running", async () => {
    nameAndConfirm("Test Set");
    let release!: () => void;
    const { commands, sets, plans } = containerRig({
      create: () =>
        new Promise<AuthoredTest>((resolve) => {
          release = () => resolve({ key: "CALC-90", warnings: [] });
        }),
    });

    const set = commands.createTestSet();
    await vi.waitFor(() => expect(sets).toHaveLength(1));
    expect(commands.createTestPlan()).toBe(set);
    expect(sets).toHaveLength(1);
    expect(plans).toEqual([]);

    release();
    await set;

    expect(sets).toHaveLength(1);
    expect(plans).toEqual([]);
  });
});

describe("TraceabilityAuthoringCommands existing containers", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { name: "the adapter lacks membership support", options: { seams: false }, message: "Connect to your test tracker before adding tests to a Test Set." },
    { name: "credentials are missing", options: { credentials: false }, message: "Connect to your test tracker before adding tests to a Test Set." },
    { name: "the board has no working project", options: { project: undefined }, message: "Pick a project on the Coverage Board before choosing a Test Set." },
  ])("stops before choosing a target when $name", async ({ options, message }) => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, resolved, additions } = containerRig(options);

    await commands.addToTestSet();

    expect(info).toHaveBeenCalledWith(message);
    expect(input).not.toHaveBeenCalled();
    expect(resolved).toEqual([]);
    expect(additions).toEqual([]);
  });

  it("fails the whole append before any read or mutation and names every test without an issue id", async () => {
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, resolved, additions } = containerRig({ selected: ["CALC-3", "CALC-1", "CALC-4"] });

    await commands.addToTestSet();

    expect(resolved).toEqual([]);
    expect(additions).toEqual([]);
    expect(input).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain("CALC-3, CALC-4");
  });

  it("rejects malformed and cross-project keys before the target read", async () => {
    const input = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("PAY-9" as never);
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, resolved, additions } = containerRig();

    await commands.addToTestPlan();

    const validate = input.mock.calls[0]?.[0]?.validateInput;
    expect(validate?.("not a key")).toBe("Enter an exact issue key, such as CALC-123.");
    expect(validate?.("PAY-9")).toBe("The target must be in project CALC.");
    expect(String(warn.mock.calls[0]?.[0])).toBe("The target must be in project CALC.");
    expect(resolved).toEqual([]);
    expect(additions).toEqual([]);
  });

  it("requires the exact expected container type before mutation", async () => {
    targetAndConfirm("Test Set");
    const { commands, resolved, additions } = containerRig({
      target: { kind: "test-plan", key: "CALC-90", issueId: "6000" },
    });

    await commands.addToTestSet();

    expect(resolved).toEqual([{ kind: "test-set", key: "CALC-90" }]);
    expect(additions).toEqual([]);
  });

  it("treats a clean missing target as not found and sends no mutation", async () => {
    targetAndConfirm("Test Plan", "CALC-91");
    const { commands, resolved, additions } = containerRig({ target: undefined });

    await commands.addToTestPlan();

    expect(resolved).toEqual([{ kind: "test-plan", key: "CALC-91" }]);
    expect(additions).toEqual([]);
  });

  it("exits silently when target resolution progress is already cancelled", async () => {
    const warn = targetAndConfirm("Test Set");
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: true,
          onCancellationRequested: (listener: () => void) => {
            listener();
            return { dispose: () => {} };
          },
        }
      )
    );
    const { commands, resolved, additions } = containerRig();

    await commands.addToTestSet();

    expect(resolved).toEqual([]);
    expect(additions).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("exits silently when target resolution is cancelled in flight", async () => {
    const warn = targetAndConfirm("Test Plan", "CALC-91");
    const dispose = vi.fn();
    let cancel = (): void => {};
    vi.spyOn(vscode.window, "withProgress").mockImplementation((_options, task) =>
      (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: false,
          onCancellationRequested: (listener: () => void) => {
            cancel = listener;
            return { dispose };
          },
        }
      )
    );
    const resolve = vi.fn((_kind: TestContainerKind, _key: string, signal?: AbortSignal) =>
      new Promise<TestContainerTarget | undefined>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })
    );
    const { commands, additions } = containerRig({ resolve });

    const pending = commands.addToTestPlan();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    cancel();
    await pending;

    expect(resolve).toHaveBeenCalledOnce();
    expect(additions).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("discards a target returned while its resolution is being cancelled", async () => {
    const warn = targetAndConfirm("Test Set");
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
    const resolve = vi.fn((kind: TestContainerKind, key: string, signal?: AbortSignal) =>
      new Promise<TestContainerTarget | undefined>((complete) => {
        signal?.addEventListener("abort", () => complete({ kind, key, issueId: "5000" }), { once: true });
      })
    );
    const { commands, additions } = containerRig({ resolve });

    const pending = commands.addToTestSet();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    cancel();
    await pending;

    expect(resolve).toHaveBeenCalledOnce();
    expect(additions).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("confirms site, exact key and type, project and count immediately before one mutation", async () => {
    const confirm = targetAndConfirm("Test Set", "calc-90");
    const progress = vi.spyOn(vscode.window, "withProgress");
    const { commands, additions, signals } = containerRig();

    await commands.addToTestSet();

    const modal = modalCall(confirm)!;
    expect(String(modal[0])).toBe(
      "Add 2 selected tests to Xray Test Set CALC-90 in project CALC on https://acme.atlassian.net?"
    );
    expect(modal[1]).toMatchObject({ modal: true });
    expect(additions).toEqual([{ kind: "test-set", issueId: "5000", testIssueIds: ["45678", "45679"] }]);
    expect(signals.at(-1)?.aborted).toBe(false);
    expect(progress.mock.calls.at(-1)?.[0]).toMatchObject({
      title: "Adding selected tests to Xray Test Set CALC-90…",
      cancellable: true,
    });
  });

  it("sends no mutation when the target-key prompt or confirmation is dismissed", async () => {
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValueOnce(undefined as never);
    const first = containerRig();
    await first.commands.addToTestPlan();
    expect(first.resolved).toEqual([]);
    expect(first.additions).toEqual([]);

    vi.restoreAllMocks();
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("CALC-91" as never);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    const second = containerRig();
    await second.commands.addToTestPlan();
    expect(second.resolved).toEqual([{ kind: "test-plan", key: "CALC-91" }]);
    expect(second.additions).toEqual([]);
  });

  it("reports partial acceptance and warnings without treating existing membership as failure", async () => {
    targetAndConfirm("Test Plan", "CALC-91");
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, additions, recoveries } = containerRig({
      addResult: { addedTests: ["45678"], warning: "45679 was already a member" },
    });

    await commands.addToTestPlan();

    expect(additions).toHaveLength(1);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Xray reported 1 of 2 selected tests added to Test Plan CALC-91. The others may already be members or may not have been accepted; inspect CALC-91 before retrying. 1 provider warning logged."
    );
    expect(recoveries).toEqual([{ project: "CALC" }]);
  });

  it.each([
    { answer: "an unknown count", addResult: {}, recovery: { project: "CALC" } },
    { answer: "an unknown count and a warning", addResult: { warning: "membership changed" }, recovery: { project: "CALC" } },
    { answer: "no added test", addResult: { addedTests: [] }, recovery: { project: "CALC", diagnostics: [] } },
    { answer: "no added test and a warning", addResult: { addedTests: [], warning: "both were already members" },
      recovery: { project: "CALC", diagnostics: ["both were already members"] } },
  ])("syncs after an add unless the answer says nothing was added: $answer", async ({ addResult, recovery }) => {
    targetAndConfirm("Test Set");
    const { commands, recoveries } = containerRig({ addResult });

    await commands.addToTestSet();

    expect(recoveries).toEqual([recovery]);
  });

  it("reports an empty added list as known zero, which may mean existing membership", async () => {
    targetAndConfirm("Test Set");
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands } = containerRig({ addResult: { addedTests: [] } });

    await commands.addToTestSet();

    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("Xray reported 0 of 2 selected tests added");
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("may already be members");
  });

  it("reports an unreadable added count honestly and instructs inspection", async () => {
    targetAndConfirm("Test Set");
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands } = containerRig({ addResult: { warning: "membership changed" } });

    await commands.addToTestSet();

    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("did not return a readable added count");
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("Inspect CALC-90 before retrying");
    expect(String(warn.mock.calls.at(-1)?.[0])).not.toContain("0 of 2");
  });

  it("does not retry an ambiguous mutation and tells the user to check the remote service for the named target", async () => {
    targetAndConfirm("Test Set");
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const ambiguity = new RemoteOutcomeUnknownError("Adding tests", "op-1");
    const add = vi.fn(() => Promise.reject(ambiguity));
    const { commands } = containerRig({ add });

    await commands.addToTestSet();

    expect(add).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      `The outcome of adding tests to Test Set CALC-90 is unknown. ${ambiguity.recoveryMessage}`
    );
  });

  it("sends nothing when mutation progress is already cancelled", async () => {
    targetAndConfirm("Test Set");
    vi.spyOn(vscode.window, "withProgress").mockImplementation((options, task) => {
      const cancelled = String(options.title).startsWith("Adding selected tests");
      return (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: cancelled,
          onCancellationRequested: (listener: () => void) => {
            if (cancelled) {listener();}
            return { dispose: () => {} };
          },
        }
      );
    });
    const add = vi.fn(() => Promise.resolve({ addedTests: ["45678", "45679"] }));
    const { commands, additions } = containerRig({ add });

    await commands.addToTestSet();

    expect(add).not.toHaveBeenCalled();
    expect(additions).toEqual([]);
  });

  it("marks cancellation after dispatch ambiguous and never retries", async () => {
    targetAndConfirm("Test Plan", "CALC-91");
    let cancel = (): void => {};
    vi.spyOn(vscode.window, "withProgress").mockImplementation((options, task) => {
      const writing = String(options.title).startsWith("Adding selected tests");
      return (task as (progress: unknown, token: unknown) => Thenable<unknown>)(
        { report: () => {} },
        {
          isCancellationRequested: false,
          onCancellationRequested: (listener: () => void) => {
            if (writing) {cancel = listener;}
            return { dispose: () => {} };
          },
        }
      );
    });
    const add = vi.fn((signal?: AbortSignal) => new Promise<AddTestsToContainerResult>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const warn = vi.spyOn(vscode.window, "showWarningMessage");
    const { commands, additions } = containerRig({ add });

    const pending = commands.addToTestPlan();
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
    cancel();
    await pending;

    expect(add).toHaveBeenCalledOnce();
    expect(additions).toHaveLength(1);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Cancelled while waiting for Xray. Tests may still have been added to Test Plan CALC-91; inspect CALC-91 before retrying."
    );
  });

  it("shares the create/append guard so a second container action cannot dispatch alongside the first", async () => {
    targetAndConfirm("Test Set");
    let release!: () => void;
    const { commands, additions, sets } = containerRig({
      add: () => new Promise((resolve) => {release = () => resolve({ addedTests: ["45678", "45679"] });}),
    });

    const append = commands.addToTestSet();
    await vi.waitFor(() => expect(additions).toHaveLength(1));
    expect(commands.createTestSet()).toBe(append);
    expect(additions).toHaveLength(1);
    expect(sets).toEqual([]);

    release();
    await append;
    expect(sets).toEqual([]);
  });
});
