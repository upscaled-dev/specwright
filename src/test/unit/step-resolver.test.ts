import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as vscode from "vscode";
import { findStepFilesInFolder, isStepSourceFile, StepResolver } from "../../providers/step-resolver";
import { extractStepDefsFromSource } from "../../providers/step-definition-provider";

function makeResolver(): StepResolver {
  return new StepResolver();
}

describe("StepResolver source formats", () => {
  it("accepts exactly the supported TypeScript and JavaScript module extensions", () => {
    for (const extension of ["ts", "mts", "cts", "js", "mjs", "cjs"]) {
      expect(isStepSourceFile(`/repo/features/steps/example.${extension}`)).toBe(true);
    }
    expect(isStepSourceFile("/repo/features/steps/extensionless")).toBe(false);
    expect(isStepSourceFile("/repo/features/steps/example.tsx")).toBe(false);
    expect(isStepSourceFile("/repo/features/steps/example.json")).toBe(false);
  });
});

describe("StepResolver.findUnmatchedSteps", () => {
  it("treats And/But as inheriting the previous Given/When/Then keyword", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource(
      [
        "Given('I am ready', async () => {});",
        "Given('I have started', async () => {});",
      ].join("\n")
    );

    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    Given I am ready",
      "    And I have not started",
      "    But I have started",
      "    Then I see results",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, defs);

    expect(unmatched).toHaveLength(2);
    expect(unmatched[0]!.keyword).toBe("And");
    expect(unmatched[0]!.effectiveKeyword).toBe("Given");
    expect(unmatched[0]!.text).toBe("I have not started");
    expect(unmatched[1]!.keyword).toBe("Then");
    expect(unmatched[1]!.effectiveKeyword).toBe("Then");
    expect(unmatched[1]!.text).toBe("I see results");
  });

  it("chains consecutive And keywords back to the last concrete keyword", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource("");

    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    When I click",
      "    And I wait",
      "    And I scroll",
      "    But I do not blink",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, defs);

    expect(unmatched.map((s) => s.effectiveKeyword)).toEqual([
      "When",
      "When",
      "When",
      "When",
    ]);
  });

  it("returns mixed matched and unmatched results in feature order", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource(
      "Given('I have {int} widgets', async ({}, _c: number) => {});"
    );

    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    Given I have 5 widgets",
      "    When I click submit",
      "    Then it works",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, defs);

    expect(unmatched).toHaveLength(2);
    expect(unmatched[0]!.text).toBe("I click submit");
    expect(unmatched[0]!.effectiveKeyword).toBe("When");
    expect(unmatched[1]!.text).toBe("it works");
    expect(unmatched[1]!.effectiveKeyword).toBe("Then");
  });

  it("returns every step as unmatched when defs is empty", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    Given a",
      "    When b",
      "    Then c",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, []);
    expect(unmatched).toHaveLength(3);
    expect(unmatched.map((s) => s.text)).toEqual(["a", "b", "c"]);
  });

  it("returns an empty array for features with no step lines", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  # just a comment",
      "  Scenario: S",
    ].join("\n");

    expect(resolver.findUnmatchedSteps(feature, [])).toEqual([]);
  });

  it("treats * steps as inheriting the previous Given/When/Then keyword", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource("");

    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    Given I am on the login page",
      "    * I have valid credentials",
      "    * I click the login button",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, defs);

    expect(unmatched).toHaveLength(3);
    expect(unmatched.map((s) => s.effectiveKeyword)).toEqual([
      "Given",
      "Given",
      "Given",
    ]);
    expect(unmatched.map((s) => s.keyword)).toEqual(["Given", "*", "*"]);
    expect(unmatched.map((s) => s.text)).toEqual([
      "I am on the login page",
      "I have valid credentials",
      "I click the login button",
    ]);
  });

  it("re-resolves * carryover when keyword switches mid-scenario", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource("");

    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    When I click",
      "    * I wait",
      "    Then I see results",
      "    * results are correct",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, defs);

    expect(unmatched).toHaveLength(4);
    expect(unmatched[1]!.keyword).toBe("*");
    expect(unmatched[1]!.effectiveKeyword).toBe("When");
    expect(unmatched[3]!.keyword).toBe("*");
    expect(unmatched[3]!.effectiveKeyword).toBe("Then");
  });

  it("does NOT inherit a prior scenario's keyword across a Scenario: boundary", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  Scenario: A",
      "    When I click",
      "  Scenario: B",
      "    And this dangles",
      "    Given a real start",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, []);
    expect(unmatched.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["this dangles", "Given"],
      ["a real start", "Given"],
    ]);
  });

  it("does NOT inherit across a Scenario Outline: boundary", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  Scenario: A",
      "    Then x",
      "  Scenario Outline: B",
      "    * this dangles",
      "    When real start",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, []);
    expect(unmatched.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["x", "Then"],
      ["this dangles", "Given"],
      ["real start", "When"],
    ]);
  });

  it("does not offer step-looking lines inside docstrings as unmatched", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  Scenario: S",
      "    Given real step",
      `    """`,
      "    Given fake step inside a docstring",
      `    """`,
      "    When another real step",
      "    ```",
      "    Then fake step inside a backtick docstring",
      "    ```",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, []);
    expect(unmatched.map((s) => s.text)).toEqual(["real step", "another real step"]);
  });

  it("does NOT inherit across a Background: boundary", () => {
    const resolver = makeResolver();
    const feature = [
      "Feature: F",
      "  Scenario: A",
      "    When I click",
      "  Background:",
      "    And this dangles",
      "    Given setup",
    ].join("\n");

    const unmatched = resolver.findUnmatchedSteps(feature, []);
    expect(unmatched.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["this dangles", "Given"],
      ["setup", "Given"],
    ]);
  });
});

describe("StepResolver.parseFeatureSteps", () => {
  it.each(["  Given   I have 5 users  ", "\tWhen\tI have 5 users", "* I have 5 users"])("reads the step body of '%s'", (line) => {
    expect(makeResolver().parseFeatureSteps(line).map(({ text }) => text)).toEqual(["I have 5 users"]);
  });

  it("resolves And after Given to Given", () => {
    const resolver = makeResolver();
    const steps = resolver.parseFeatureSteps(
      [
        "Feature: F",
        "  Scenario: S",
        "    Given a",
        "    And b",
      ].join("\n")
    );
    expect(steps).toHaveLength(2);
    expect(steps[1]!.keyword).toBe("And");
    expect(steps[1]!.effectiveKeyword).toBe("Given");
  });

  it("does not let And at top of a new Scenario inherit the prior scenario's keyword", () => {
    const resolver = makeResolver();
    const steps = resolver.parseFeatureSteps(
      [
        "Feature: F",
        "  Scenario: A",
        "    When I click",
        "  Scenario: B",
        "    And orphan",
        "    Given real",
      ].join("\n")
    );
    expect(steps.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["orphan", "Given"],
      ["real", "Given"],
    ]);
  });

  it("does not let And at top of a Rule:-scoped block inherit the prior scenario's keyword", () => {
    const resolver = makeResolver();
    const steps = resolver.parseFeatureSteps(
      [
        "Feature: F",
        "  Scenario: A",
        "    When I click",
        "  Rule: business rule",
        "    Scenario: under rule",
        "    And orphan",
        "    Given real",
      ].join("\n")
    );
    expect(steps.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["orphan", "Given"],
      ["real", "Given"],
    ]);
  });

  it("does not let And at top of an Example: block inherit the prior scenario's keyword", () => {
    const resolver = makeResolver();
    const steps = resolver.parseFeatureSteps(
      [
        "Feature: F",
        "  Scenario: A",
        "    When I click",
        "  Example: B",
        "    And orphan",
        "    Given real",
      ].join("\n")
    );
    expect(steps.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["orphan", "Given"],
      ["real", "Given"],
    ]);
  });

  it("does not let And at top of a Scenario Template: block inherit the prior scenario's keyword", () => {
    const resolver = makeResolver();
    const steps = resolver.parseFeatureSteps(
      [
        "Feature: F",
        "  Scenario: A",
        "    When I click",
        "  Scenario Template: B",
        "    And orphan",
        "    Given real",
      ].join("\n")
    );
    expect(steps.map(({ text, effectiveKeyword }) => [text, effectiveKeyword])).toEqual([
      ["I click", "When"],
      ["orphan", "Given"],
      ["real", "Given"],
    ]);
  });
});

describe("StepResolver.findStepMatches", () => {
  it("returns an empty array when no def matches", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource("Given('something else', async () => {});");
    expect(resolver.findStepMatches("not a match", defs)).toEqual([]);
  });

  it("returns a single match when exactly one def matches", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource(
      [
        "Given('I am ready', async () => {});",
        "Given('not me', async () => {});",
      ].join("\n")
    );
    const matches = resolver.findStepMatches("I am ready", defs);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.pattern).toBe("I am ready");
  });

  it("returns all defs when two match (no early return)", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource(
      [
        "Given('I am ready', async () => {});",
        "Given(/^I am ready$/, async () => {});",
      ].join("\n")
    );
    const matches = resolver.findStepMatches("I am ready", defs);
    expect(matches).toHaveLength(2);
  });

  it("returns all three defs when three match", () => {
    const resolver = makeResolver();
    const defs = extractStepDefsFromSource(
      [
        "Given('I am ready', async () => {});",
        "Given(/^I am ready$/, async () => {});",
        "Given(/^I am (ready|set)$/, async () => {});",
      ].join("\n")
    );
    const matches = resolver.findStepMatches("I am ready", defs);
    expect(matches).toHaveLength(3);
  });
});

interface FakeWatcher {
  onDidCreate: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  onDidChange: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  onDidDelete: (cb: (uri: vscode.Uri) => void) => { dispose: () => void };
  dispose: () => void;
  triggerCreate: (uri?: vscode.Uri) => void;
  triggerDelete: (uri?: vscode.Uri) => void;
  disposed: boolean;
}

function makeFakeWatcher(): FakeWatcher {
  const createHandlers: Array<(uri: vscode.Uri) => void> = [];
  const deleteHandlers: Array<(uri: vscode.Uri) => void> = [];
  const defaultUri = vscode.Uri.file("/ws/features/steps/x.ts");
  const watcher: FakeWatcher = {
    onDidCreate: (cb) => {
      createHandlers.push(cb);
      return { dispose: () => {} };
    },
    onDidChange: () => ({ dispose: () => {} }),
    onDidDelete: (cb) => {
      deleteHandlers.push(cb);
      return { dispose: () => {} };
    },
    dispose: () => {
      watcher.disposed = true;
    },
    triggerCreate: (uri) => {
      for (const h of createHandlers) {h(uri ?? defaultUri);}
    },
    triggerDelete: (uri) => {
      for (const h of deleteHandlers) {h(uri ?? defaultUri);}
    },
    disposed: false,
  };
  return watcher;
}

describe("StepResolver.findStepFiles file-list cache", () => {
  const originalFindFiles = vscode.workspace.findFiles;
  const originalCreateWatcher = vscode.workspace.createFileSystemWatcher;
  let findFilesMock: ReturnType<typeof vi.fn>;
  let watchers: FakeWatcher[];

  beforeEach(() => {
    findFilesMock = vi.fn(async () => []);
    watchers = [];
    (vscode.workspace as { findFiles: unknown }).findFiles = findFilesMock;
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher = (): FakeWatcher => {
      const w = makeFakeWatcher();
      watchers.push(w);
      return w;
    };
  });

  afterEach(() => {
    (vscode.workspace as { findFiles: unknown }).findFiles = originalFindFiles;
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher = originalCreateWatcher;
  });

  it("returns the cached file list on the second call with the same globs", async () => {
    const resolver = makeResolver();
    const globs = ["features/steps/**/*.ts"];

    await resolver.findStepFiles(globs);
    await resolver.findStepFiles(globs);

    expect(findFilesMock).toHaveBeenCalledTimes(1);
    resolver.dispose();
  });

  it("refreshes diagnostics from the new list even when their watcher fires first", async () => {
    const resolver = makeResolver();
    const globs = ["features/steps/**/*.ts"];
    let refresh: Promise<string[]> | undefined;
    const diagnostics = resolver.watchStepFiles(globs, () => {refresh = resolver.findStepFiles(globs);});
    try {
      expect(await resolver.findStepFiles(globs)).toEqual([]);
      const step = vscode.Uri.file("/ws/features/steps/x.ts");
      findFilesMock.mockResolvedValueOnce([step]);
      watchers[0]!.triggerCreate();
      await expect(refresh).resolves.toEqual([step.fsPath]);
      watchers[0]!.triggerDelete();
      await expect(refresh).resolves.toEqual([]);
    } finally {
      diagnostics.dispose();
      resolver.dispose();
    }
  });

  it("invalidates and re-fetches when a watcher onDidCreate handler fires", async () => {
    const resolver = makeResolver();
    const globs = ["features/steps/**/*.ts"];

    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(1);
    expect(watchers).toHaveLength(1);

    watchers[0]!.triggerCreate();
    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it("invalidates and re-fetches when a watcher onDidDelete handler fires", async () => {
    const resolver = makeResolver();
    const globs = ["features/steps/**/*.ts"];

    await resolver.findStepFiles(globs);
    watchers[0]!.triggerDelete();
    await resolver.findStepFiles(globs);

    expect(findFilesMock).toHaveBeenCalledTimes(2);
    resolver.dispose();
  });

  it("dispose() disposes all watchers and clears caches", async () => {
    const resolver = makeResolver();
    await resolver.findStepFiles(["features/steps/**/*.ts", "tests/steps/**/*.ts"]);
    expect(watchers).toHaveLength(2);

    resolver.dispose();
    for (const w of watchers) {
      expect(w.disposed).toBe(true);
    }
  });

  it("disposes the previous batch of watchers when findStepFiles is called with a different glob set", async () => {
    const resolver = makeResolver();

    await resolver.findStepFiles(["a"]);
    expect(watchers).toHaveLength(1);
    const firstWatcher = watchers[0]!;

    await resolver.findStepFiles(["b"]);
    expect(firstWatcher.disposed).toBe(true);
    resolver.dispose();
  });

  it("cache key is order-insensitive: same globs in different order hit the cache", async () => {
    const resolver = makeResolver();

    await resolver.findStepFiles(["a", "b"]);
    const callsAfterFirst = findFilesMock.mock.calls.length;

    await resolver.findStepFiles(["b", "a"]);
    expect(findFilesMock.mock.calls.length).toBe(callsAfterFirst);
    resolver.dispose();
  });

  it("node_modules events from watchers do not invalidate the cache", async () => {
    const resolver = makeResolver();
    const globs = ["**/*.ts"];

    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(1);

    watchers[0]!.triggerCreate(vscode.Uri.file(`/ws/node_modules/foo/bar.ts`));
    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(1);
    resolver.dispose();
  });

  it("node_modules events with Windows-style fsPaths do not invalidate the cache", async () => {
    const resolver = makeResolver();
    const globs = ["**/*.ts"];

    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(1);

    watchers[0]!.triggerCreate(vscode.Uri.file("C:\\ws\\node_modules\\foo\\bar.ts"));
    await resolver.findStepFiles(globs);
    expect(findFilesMock).toHaveBeenCalledTimes(1);
    resolver.dispose();
  });
});

describe("StepResolver.findStepFiles per-folder discovery (monorepo)", () => {
  const originalFindFiles = vscode.workspace.findFiles;
  const originalGetConfiguration = vscode.workspace.getConfiguration;
  const originalFolders = vscode.workspace.workspaceFolders;
  let findFilesMock: ReturnType<typeof vi.fn>;

  function folder(name: string): { name: string; index: number; uri: vscode.Uri } {
    return { name, index: 0, uri: vscode.Uri.file(`/repo/packages/${name}`) };
  }

  beforeEach(() => {
    findFilesMock = vi.fn(async () => []);
    (vscode.workspace as { findFiles: unknown }).findFiles = findFilesMock;
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher =
      (): unknown => ({
        onDidCreate: () => ({ dispose: () => {} }),
        onDidChange: () => ({ dispose: () => {} }),
        onDidDelete: () => ({ dispose: () => {} }),
        dispose: () => {},
      });
  });

  afterEach(() => {
    (vscode.workspace as { findFiles: unknown }).findFiles = originalFindFiles;
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration =
      originalGetConfiguration;
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = originalFolders;
  });

  it("reads each folder's own stepDefinitionPaths and binds discovery to that folder", async () => {
    const app = folder("app");
    const lib = folder("lib");
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [app, lib];

    const perFolder: Record<string, string[]> = {
      [app.uri.fsPath]: ["tests/steps/**/*.ts"],
      [lib.uri.fsPath]: ["src/steps/**/*.ts"],
    };
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration = (
      _ns: string,
      resource?: vscode.Uri
    ) => ({
      get: <T>(key: string, fallback: T): T =>
        key === "stepDefinitionPaths" && resource
          ? ((perFolder[resource.fsPath] as unknown as T) ?? fallback)
          : fallback,
    });

    const resolver = makeResolver();
    // Caller-supplied (merged) globs are the fallback; per-folder config wins.
    await resolver.findStepFiles(["features/steps/**/*.ts"]);

    expect(findFilesMock).toHaveBeenCalledTimes(2);
    const patterns = findFilesMock.mock.calls.map((c) => c[0] as vscode.RelativePattern);
    expect(patterns[0]!.baseUri.fsPath).toBe(app.uri.fsPath);
    expect(patterns[0]!.pattern).toBe("tests/steps/**/*.ts");
    expect(patterns[1]!.baseUri.fsPath).toBe(lib.uri.fsPath);
    expect(patterns[1]!.pattern).toBe("src/steps/**/*.ts");
    resolver.dispose();
  });

  it("falls back to a folder's value when only some folders override the setting", async () => {
    const app = folder("app");
    const lib = folder("lib");
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [app, lib];

    const perFolder: Record<string, string[]> = {
      [lib.uri.fsPath]: ["src/steps/**/*.ts"],
    };
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration = (
      _ns: string,
      resource?: vscode.Uri
    ) => ({
      get: <T>(key: string, fallback: T): T =>
        key === "stepDefinitionPaths" && resource
          ? ((perFolder[resource.fsPath] as unknown as T) ?? fallback)
          : fallback,
    });

    const resolver = makeResolver();
    await resolver.findStepFiles(["steps/**/*.ts"]);

    const patterns = findFilesMock.mock.calls.map((c) => c[0] as vscode.RelativePattern);
    // app has no override -> uses the caller-supplied fallback glob
    expect(patterns.find((p) => p.baseUri.fsPath === app.uri.fsPath)!.pattern).toBe(
      "steps/**/*.ts"
    );
    expect(patterns.find((p) => p.baseUri.fsPath === lib.uri.fsPath)!.pattern).toBe(
      "src/steps/**/*.ts"
    );
    resolver.dispose();
  });

  it("excludes node_modules, the generated featuresGenDir, and Playwright output dirs", async () => {
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration = () => ({
      get: <T>(key: string, fallback: T): T =>
        key === "featuresGenDir" ? (".features-gen" as unknown as T) : fallback,
    });

    const resolver = makeResolver();
    await resolver.findStepFiles(["**/*.ts"]);

    const exclude = findFilesMock.mock.calls[0]![1] as string;
    expect(exclude).toContain("**/node_modules/**");
    expect(exclude).toContain("**/.features-gen/**");
    expect(exclude).toContain("**/playwright-report/**");
    expect(exclude).toContain("**/test-results/**");
    resolver.dispose();
  });

  it("honors a custom featuresGenDir in the exclude", async () => {
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration = () => ({
      get: <T>(key: string, fallback: T): T =>
        key === "featuresGenDir" ? ("build/.bdd-gen" as unknown as T) : fallback,
    });

    const resolver = makeResolver();
    await resolver.findStepFiles(["**/*.ts"]);

    const exclude = findFilesMock.mock.calls[0]![1] as string;
    expect(exclude).toContain("**/build/.bdd-gen/**");
    resolver.dispose();
  });

  it("merges user-configured stepDefinitionExcludePaths into the exclude", async () => {
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    (vscode.workspace as { getConfiguration: unknown }).getConfiguration = () => ({
      get: <T>(key: string, fallback: T): T =>
        key === "stepDefinitionExcludePaths"
          ? (["**/reports/**", "  ", "**/generated/**"] as unknown as T)
          : fallback,
    });

    const resolver = makeResolver();
    await resolver.findStepFiles(["**/*.ts"]);

    const exclude = findFilesMock.mock.calls[0]![1] as string;
    // built-in excludes still present
    expect(exclude).toContain("**/node_modules/**");
    // user globs merged in, blank entries dropped
    expect(exclude).toContain("**/reports/**");
    expect(exclude).toContain("**/generated/**");
    resolver.dispose();
  });
});

describe("findStepFilesInFolder", () => {
  const root = path.resolve("one-shot-steps");
  const app = { name: "app", index: 0, uri: vscode.Uri.file(path.join(root, "app")) };
  const nested = { name: "nested", index: 1, uri: vscode.Uri.file(path.join(app.uri.fsPath, "nested")) };
  const sibling = { name: "sibling", index: 2, uri: vscode.Uri.file(path.join(root, "sibling")) };
  const a = vscode.Uri.file(path.join(app.uri.fsPath, "steps", "a.ts"));
  const b = vscode.Uri.file(path.join(app.uri.fsPath, "steps", "b.ts"));

  afterEach(() => vi.restoreAllMocks());

  it("uses only the selected folder's settings and leaves sibling and nested roots untouched", async () => {
    const configuration = vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation((_section, scope) => {
      expect(scope).toBe(app.uri);
      return { get: (key: string, fallback: unknown) => ({
        stepDefinitionPaths: ["steps/**/*.ts", "steps/**/*.ts", "test/steps/**/*.ts"],
        stepDefinitionExcludePaths: ["**/artifacts/**"],
        featuresGenDir: "build/generated",
      })[key] ?? fallback } as vscode.WorkspaceConfiguration;
    });
    const source = new vscode.CancellationTokenSource();
    const nestedStep = vscode.Uri.file(path.join(nested.uri.fsPath, "n.ts"));
    const siblingStep = vscode.Uri.file(path.join(sibling.uri.fsPath, "s.ts"));
    const outside = vscode.Uri.file(path.join(root, "outside.ts"));
    const search = vi.spyOn(vscode.workspace, "findFiles").mockImplementation(async (include, exclude, max, token) => {
      if (typeof include === "string" || include.baseUri.fsPath !== app.uri.fsPath) {throw new Error("Unrelated root failed");}
      expect(exclude).toEqual(expect.stringContaining("**/artifacts/**"));
      expect(exclude).toEqual(expect.stringContaining("**/build/generated/**"));
      expect(max).toBe(9);
      expect(token).toBe(source.token);
      return [a, nestedStep, siblingStep, outside];
    });
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((uri) => {
      if (uri === siblingStep) {return sibling;}
      if (uri === nestedStep) {return nested;}
      return app;
    });
    const watch = vi.spyOn(vscode.workspace, "createFileSystemWatcher");
    try {
      await expect(findStepFilesInFolder(app, ["fallback/**/*.ts"], 8, source.token)).resolves.toEqual([a.fsPath]);
      expect(configuration).toHaveBeenCalled();
      expect(search.mock.calls.map(([include]) => (include as vscode.RelativePattern).pattern)).toEqual([
        "steps/**/*.ts", "test/steps/**/*.ts",
      ]);
      expect(watch).not.toHaveBeenCalled();
    } finally {
      source.dispose();
    }
  });

  it("stops after the path or glob budget is exceeded", async () => {
    const source = new vscode.CancellationTokenSource();
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue(app);
    const search = vi.spyOn(vscode.workspace, "findFiles").mockResolvedValueOnce([a]).mockResolvedValueOnce([b]);
    try {
      await expect(findStepFilesInFolder(app, ["a", "b", "c"], 1, source.token)).resolves.toBeUndefined();
      expect(search).toHaveBeenCalledTimes(2);
      expect(search.mock.calls.map(([, , max]) => max)).toEqual([2, 2]);
      search.mockClear();
      await expect(findStepFilesInFolder(app, Array.from({ length: 65 }, (_, index) => `glob${index}`), 10, source.token))
        .resolves.toBeUndefined();
      expect(search).not.toHaveBeenCalled();
    } finally {
      source.dispose();
    }
  });

  it("drops partial results when the active finder is cancelled", async () => {
    const source = new vscode.CancellationTokenSource();
    const search = vi.spyOn(vscode.workspace, "findFiles").mockImplementationOnce(async (_include, _exclude, _max, token) => {
      expect(token).toBe(source.token);
      source.cancel();
      return [a];
    });
    try {
      await expect(findStepFilesInFolder(app, ["a", "b"], 2, source.token)).resolves.toBeUndefined();
      expect(search).toHaveBeenCalledTimes(1);
    } finally {
      source.dispose();
    }
  });
});

describe("StepResolver file-type restriction", () => {
  const originalFindFiles = vscode.workspace.findFiles;

  afterEach(() => {
    (vscode.workspace as { findFiles: unknown }).findFiles = originalFindFiles;
  });

  it("findStepFiles keeps only TypeScript/JavaScript sources, whatever the glob matched", async () => {
    (vscode.workspace as { findFiles: unknown }).findFiles = async () => [
      vscode.Uri.file("/ws/e2e/steps/login.steps.ts"),
      vscode.Uri.file("/ws/e2e/steps/common.steps.js"),
      vscode.Uri.file("/ws/reports/run.log"),
      vscode.Uri.file("/ws/reports/index.html"),
      vscode.Uri.file("/ws/reports/attachment.txt"),
      vscode.Uri.file("/ws/reports/results.json"),
      vscode.Uri.file("/ws/features/login.feature"),
    ];
    (vscode.workspace as { createFileSystemWatcher: unknown }).createFileSystemWatcher =
      (): unknown => ({
        onDidCreate: () => ({ dispose: () => {} }),
        onDidDelete: () => ({ dispose: () => {} }),
        dispose: () => {},
      });

    const resolver = makeResolver();
    const files = await resolver.findStepFiles(["**/*"]);

    const sorted = [...files].sort((a, b) => a.localeCompare(b));
    expect(sorted).toEqual([
      "/ws/e2e/steps/common.steps.js",
      "/ws/e2e/steps/login.steps.ts",
    ]);
    resolver.dispose();
  });

  it("parseStepFile refuses non-script files even when called directly", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "step-resolver-ext-"));
    const logPath = path.join(tmpDir, "run.log");
    fs.writeFileSync(logPath, "Given('echoed into a log', async () => {});");

    const resolver = makeResolver();
    expect(resolver.parseStepFile(logPath)).toEqual([]);

    resolver.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("StepResolver.loadAllStepDefs structural-copy dedupe", () => {
  const originalFolders = vscode.workspace.workspaceFolders;
  let tmpDir: string;
  let resolver: StepResolver;

  const STEP_SOURCE = [
    "import { createBdd } from 'playwright-bdd';",
    "const { Given } = createBdd();",
    "Given('I open the dashboard', async () => {});",
  ].join("\n");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "step-resolver-copies-"));
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [
      { name: "ws", index: 0, uri: vscode.Uri.file(tmpDir) },
    ];
    resolver = makeResolver();
  });

  afterEach(() => {
    resolver.dispose();
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = originalFolders;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(relPath: string, content: string): string {
    const abs = path.join(tmpDir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    return abs;
  }

  it("deduplicates regex definitions while tolerating empty source files", async () => {
    const source = STEP_SOURCE.replace("'I open the dashboard'", "/I open .+/");
    const original = write("e2e/steps/login.steps.ts", source);
    const copy = write("reports/e2e/steps/login.steps.ts", source);
    const empty = write("e2e/steps/empty.ts", "export {};");
    vi.spyOn(resolver, "findStepFiles").mockResolvedValue([empty, copy, original]);
    const defs = await resolver.loadAllStepDefs(["**/*.ts"]);
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ filePath: original, isRegex: true });
  });

  it("drops a report copy that mirrors the original's path structure", async () => {
    const original = write("e2e/steps/login.steps.ts", STEP_SOURCE);
    const copy = write("reports/e2e/steps/login.steps.ts", STEP_SOURCE);
    vi.spyOn(resolver, "findStepFiles").mockResolvedValue([copy, original]);

    const defs = await resolver.loadAllStepDefs(["**/*.ts"]);

    expect(defs).toHaveLength(1);
    expect(defs[0]!.filePath).toBe(original);
  });

  it("keeps both files when paths are not nested (genuine runtime ambiguity)", async () => {
    const a = write("e2e/steps/login.steps.ts", STEP_SOURCE);
    const b = write("e2e/steps-old/login.steps.ts", STEP_SOURCE);
    vi.spyOn(resolver, "findStepFiles").mockResolvedValue([a, b]);

    const defs = await resolver.loadAllStepDefs(["**/*.ts"]);

    expect(defs).toHaveLength(2);
  });

  it("keeps a nested-path file whose definitions differ from the shallower one", async () => {
    const original = write("e2e/steps/login.steps.ts", STEP_SOURCE);
    const different = write(
      "reports/e2e/steps/login.steps.ts",
      STEP_SOURCE.replace("I open the dashboard", "I open the settings page")
    );
    vi.spyOn(resolver, "findStepFiles").mockResolvedValue([different, original]);

    const defs = await resolver.loadAllStepDefs(["**/*.ts"]);

    expect(defs).toHaveLength(2);
  });
});

describe("StepResolver.parseStepFile mtime cache", () => {
  it("re-parses the file when its mtime changes after first read", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "step-resolver-"));
    const filePath = path.join(tmpDir, "steps.ts");
    fs.writeFileSync(
      filePath,
      [
        "import { createBdd } from 'playwright-bdd';",
        "const { Given } = createBdd();",
        "Given('first step', async () => {});",
      ].join("\n")
    );

    const resolver = makeResolver();
    const first = resolver.parseStepFile(filePath);
    expect(first).toHaveLength(1);
    expect(first[0]!.pattern).toBe("first step");

    await new Promise((resolve) => setTimeout(resolve, 25));
    fs.writeFileSync(
      filePath,
      [
        "import { createBdd } from 'playwright-bdd';",
        "const { Given, When } = createBdd();",
        "Given('first step', async () => {});",
        "When('second step', async () => {});",
      ].join("\n")
    );
    const newMtime = new Date(Date.now() + 1000);
    fs.utimesSync(filePath, newMtime, newMtime);

    const second = resolver.parseStepFile(filePath);
    expect(second).toHaveLength(2);
    expect(second.map((d) => d.pattern)).toEqual(["first step", "second step"]);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});


describe("step discovery failures", () => {
  it.each([new Error("unavailable"), "unavailable"])("returns no definitions after discovery fails: %s", async error => {
    const find = vi.spyOn(vscode.workspace, "findFiles").mockRejectedValue(error);
    const resolver = makeResolver();
    try { expect(await resolver.loadAllStepDefs(["**/*.ts"])).toEqual([]); }
    finally { resolver.dispose(); find.mockRestore(); }
  });

  it("treats a directory named like a step source as unreadable", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "step-source-directory-"));
    const directory = path.join(root, "steps.ts");
    fs.mkdirSync(directory);
    const resolver = makeResolver();
    try { expect(resolver.parseStepFile(directory)).toEqual([]); }
    finally { resolver.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("StepResolver doc strings and leading conjunctions", () => {
  it.each(["Feature: toggles are on for this one", "Rule of thumb: pay once"])("keeps the steps after the description line '%s'", (line) => {
    const feature = [
      "Feature: Pay", "  Background:", `    ${line}`, "    Given a shop", "  Scenario Outline: S", `    ${line}`,
      "    Given <count> cards", "    When I pay", "    Examples:", "      | count |", "      | 5 |",
    ].join("\n");
    expect(makeResolver().parseFeatureSteps(feature).map(({ candidates }) => candidates)).toEqual([["a shop"], ["5 cards"], ["I pay"]]);
  });

  it("reads a Rule line after a scenario as a heading, as Gherkin does", () => {
    const feature = ["Feature: Pay", "  Scenario: S", "    Given a card", "  Rule: Members", "    * see the terms"].join("\n");
    expect(makeResolver().parseFeatureSteps(feature).map(({ text }) => text)).toEqual(["a card"]);
  });

  it("does not read description lines under Feature or Rule as steps", () => {
    const description = ["  * supports cards", "  And nothing else", "  But only for members", "  Given the usual limits"];
    const feature = [
      "Feature: Pay", ...description, "  Background:", "    * a shop", "  Rule: Members", ...description,
      "    Scenario: Card", "      Given a card",
    ].join("\n");
    expect(makeResolver().findUnmatchedSteps(feature, []).map(({ text }) => text)).toEqual(["a shop", "a card"]);
  });

  it.each(["*", "And", "But"])("treats a leading %s as Given", (keyword) => {
    const steps = makeResolver().parseFeatureSteps(
      ["Feature: F", "  Scenario: A", "    When I click", "  Scenario: B", `    ${keyword} a basket`, `    ${keyword} a card`].join("\n")
    );
    expect(steps.slice(1)).toMatchObject([
      { keyword, effectiveKeyword: "Given", text: "a basket" }, { keyword, effectiveKeyword: "Given", text: "a card" },
    ]);
  });

  it("carries the keyword and the Examples past a Scenario line inside a doc string", () => {
    const feature = [
      "Feature: F", "  Scenario Outline: A", "    When I post", '      """', "      Scenario: embedded", "      Given fake", '      """',
      "    And I have <count> items", "    Examples:", "      | count |", "      | 5 |",
    ].join("\n");
    const resolver = makeResolver();
    expect(resolver.parseFeatureSteps(feature)).toMatchObject([
      { text: "I post" }, { keyword: "And", effectiveKeyword: "When", text: "I have <count> items" },
    ]);
    const defs = extractStepDefsFromSource("When('I post', async () => {});\nWhen('I have {int} items', async () => {});");
    expect(resolver.findUnmatchedSteps(feature, defs)).toEqual([]);
  });
});
