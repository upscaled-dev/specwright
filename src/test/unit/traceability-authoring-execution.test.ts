import { describe, it, expect, vi, afterEach } from "vitest";
import * as vscode from "vscode";
import type { AuthoredTest } from "../../traceability/contracts";
import { captureProgressCancel, containerRig, nameAndConfirm } from "./helpers/authoring-container";

describe("TraceabilityAuthoringCommands.createTestExecution", () => {
  afterEach(() => vi.restoreAllMocks());

  const TODAY = new Date().toISOString().slice(0, 10);

  it("makes no remote call when the adapter cannot create executions", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, executions } = containerRig({ seams: false });

    await commands.createTestExecution();

    expect(String(info.mock.calls[0]?.[0])).toBe("Connect to your test tracker before creating a Test Execution.");
    expect(input).not.toHaveBeenCalled();
    expect(executions).toEqual([]);
  });

  it("makes no remote call when no credentials are stored for the site", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, executions } = containerRig({ credentials: false });

    await commands.createTestExecution();

    expect(String(info.mock.calls[0]?.[0])).toContain("Connect to your test tracker");
    expect(executions).toEqual([]);
  });

  it("asks for a project instead of guessing one under All Projects", async () => {
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const input = vi.spyOn(vscode.window, "showInputBox");
    const { commands, executions } = containerRig({ project: undefined });

    await commands.createTestExecution();

    expect(String(info.mock.calls[0]?.[0])).toBe(
      "Pick a project on the Coverage Board to create this Test Execution in."
    );
    expect(input).not.toHaveBeenCalled();
    expect(executions).toEqual([]);
  });

  // The execution holds no tests, so an empty board selection is a normal invocation, not a blocked one.
  it("runs with nothing checked on the board, defaulting the name to the project and today", async () => {
    const input = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue(undefined as never);
    const { commands, executions } = containerRig({ selected: [] });

    await commands.createTestExecution();

    expect(input.mock.calls[0]?.[0]).toMatchObject({ value: `CALC Test Execution (${TODAY})` });
    expect(executions).toEqual([]);
  });

  it("names the container type, the project and the site in the one confirmation modal", async () => {
    const confirm = nameAndConfirm("Test Execution");
    const { commands } = containerRig();

    await commands.createTestExecution();

    expect(String(confirm.mock.calls[0]?.[0])).toBe(
      "Create a new Xray Test Execution in project CALC on https://acme.atlassian.net with no tests yet?"
    );
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({ modal: true });
  });

  it("creates nothing when the confirmation modal is dismissed", async () => {
    vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("Nightly" as never);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined as never);
    const { commands, executions, recorded } = containerRig();

    await commands.createTestExecution();

    expect(executions).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("creates the empty execution, ledgers it, and reports the created key", async () => {
    nameAndConfirm("Test Execution", "  Nightly regression  ");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, executions, recorded, sets, plans } = containerRig({
      created: { key: "XNP-7", issueId: "7000", warnings: [] },
    });

    await commands.createTestExecution();

    expect(executions).toEqual([{ project: "CALC", summary: "Nightly regression" }]);
    expect(recorded).toEqual([{ key: "XNP-7", summary: "Nightly regression" }]);
    expect(sets).toEqual([]);
    expect(plans).toEqual([]);
    expect(String(info.mock.calls.at(-1)?.[0])).toBe("Created Test Execution XNP-7 in CALC.");
  });

  it("writes no ledger entry when the response carried no readable key, reporting it honestly", async () => {
    const warn = nameAndConfirm("Test Execution");
    const { commands, executions, recorded } = containerRig({ created: { issueId: "7000", warnings: [] } });

    await commands.createTestExecution();

    expect(executions).toHaveLength(1);
    expect(recorded).toEqual([]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "The Test Execution was created (issue id 7000) but its key could not be read back, so it could not be named here."
    );
  });

  it("counts the tracker's warnings in the toast and logs bounded detail", async () => {
    nameAndConfirm("Test Execution");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, logger } = containerRig({ created: { key: "XNP-7", warnings: ["summary was trimmed"] } });
    const logged = vi.spyOn(logger, "warn");

    await commands.createTestExecution();

    expect(String(info.mock.calls.at(-1)?.[0])).toBe(
      "Created Test Execution XNP-7 in CALC. 1 provider warning logged."
    );
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ warnings: "summary was trimmed" });
  });

  // The execution exists remotely by then, so a ledger fault costs the Executions row, never the report.
  it("still reports the created key when the ledger write fails, logging the fault", async () => {
    nameAndConfirm("Test Execution");
    const info = vi.spyOn(vscode.window, "showInformationMessage");
    const { commands, logger } = containerRig({
      created: { key: "XNP-7", warnings: [] },
      recordError: new Error("memento unavailable"),
    });
    const logged = vi.spyOn(logger, "warn");

    await commands.createTestExecution();

    expect(String(info.mock.calls.at(-1)?.[0])).toBe("Created Test Execution XNP-7 in CALC.");
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ key: "XNP-7", error: "memento unavailable" });
  });

  it("surfaces a failed create as an error and logs it", async () => {
    nameAndConfirm("Test Execution");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const { commands, recorded, logger } = containerRig({
      create: () => Promise.reject(new Error("permission denied")),
    });
    const logged = vi.spyOn(logger, "error");

    await commands.createTestExecution();

    expect(String(error.mock.calls[0]?.[0])).toBe("Could not create this Test Execution: permission denied");
    expect(recorded).toEqual([]);
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ project: "CALC" });
  });

  it("aborts an in-flight execution without writing a ledger entry", async () => {
    const warn = nameAndConfirm("Test Execution");
    const cancel = captureProgressCancel();
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    let release!: () => void;
    const { commands, executions, signals, recorded } = containerRig({
      create: () =>
        new Promise<AuthoredTest>((resolve) => {
          release = () => resolve({ key: "XNP-7", warnings: [] });
        }),
    });

    const pending = commands.createTestExecution();
    await vi.waitFor(() => expect(executions).toHaveLength(1));
    cancel();
    release();
    await pending;

    expect(executions).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(recorded).toEqual([]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toBe(
      "Cancelled while waiting for Xray. The Test Execution may still have been created; check in Jira before retrying."
    );
    expect(error).not.toHaveBeenCalled();
  });

  // The guard takes a thunk, so the joined invocation never even opens its prompt: one input box across
  // both calls is what proves it was never started, rather than started and stopped at the confirm.
  it("shares the container guard, so an execution cannot ride alongside a running set create", async () => {
    nameAndConfirm("Test Set");
    const input = vi.spyOn(vscode.window, "showInputBox");
    let release!: () => void;
    const { commands, sets, executions } = containerRig({
      create: () =>
        new Promise<AuthoredTest>((resolve) => {
          release = () => resolve({ key: "CALC-90", warnings: [] });
        }),
    });

    const set = commands.createTestSet();
    await vi.waitFor(() => expect(sets).toHaveLength(1));
    expect(commands.createTestExecution()).toBe(set);
    expect(sets).toHaveLength(1);
    expect(executions).toEqual([]);
    expect(input).toHaveBeenCalledOnce();

    release();
    await set;

    expect(executions).toEqual([]);
    expect(input).toHaveBeenCalledOnce();
  });
});
