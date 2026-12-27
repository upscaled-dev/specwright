import { afterAll, describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  canonicalCwd,
  findNearestPlaywrightConfigDir,
  generatedSpecFilter,
  isSameOrInsideDir,
  toPathFilterRegex,
} from "../../utils/working-dir";

describe("generatedSpecFilter", () => {
  function matcher(root: string, scopes: Record<string, string | undefined>, elsewhere: string): RegExp {
    return new RegExp(generatedSpecFilter(root, new Map(Object.entries(scopes)), elsewhere).slice(1, -1));
  }

  it.each([
    ["a mapped drive", String.raw`z:\shop (1)\.features-gen`, String.raw`Z:\shop (1)\.features-gen`],
    ["a network share", String.raw`\\server\share$\.features-gen`, String.raw`\\server\share$\.features-gen`],
  ])("selects the same Windows specs with either separator on %s", (_name, root, reported) => {
    const features = path.win32.join(root, "features");
    const login = path.win32.join(features, "login");
    const project = path.win32.dirname(root);
    const filter = matcher(root, {
      [path.win32.join(login, "a.feature.spec.js")]: login,
      [path.win32.join(login, "b.feature.spec.js")]: login,
      [path.win32.join(login, "foreign/c.feature.spec.js")]: undefined,
      [path.win32.join(features, "login.feature.spec.js")]: undefined,
    }, toPathFilterRegex(project, path.win32.join(project, "features/login")));
    const matches = (name: string, output = reported): boolean[] => {
      const spec = path.win32.join(output, "features", `${name}.feature.spec.js`);
      return [filter.test(spec), filter.test(spec.replaceAll("\\", "/"))];
    };
    expect(["login/a", "login/b"].map((name) => matches(name))).toEqual([[true, true], [true, true]]);
    expect(matches("login/a", "D:\\gen")).toEqual([true, true]);
    expect(matches("login", "D:\\gen")).toEqual([false, false]);
    expect(["login/foreign/c", "login", "Login/a", "login2/a"].flatMap((name) => matches(name))).not.toContain(true);
  });

  it("keeps a POSIX file name that contains a backslash", () => {
    const filter = matcher("/ws/gen", {
      "/ws/gen/a\\b.feature.spec.ts": "/ws/gen",
      "/ws/gen/c.feature.spec.ts": "/ws/gen",
      "/ws/gen/foreign/d.feature.spec.ts": undefined,
    }, toPathFilterRegex("/ws", "/ws/features"));
    expect(filter.test("/ws/gen/a\\b.feature.spec.ts")).toBe(true);
    expect(filter.test("/ws/gen/foreign/d.feature.spec.ts")).toBe(false);
  });
});

describe("toPathFilterRegex", () => {
  function matcher(workingDir: string, target: string, kind?: "spec"): RegExp {
    const filter = toPathFilterRegex(workingDir, target, kind);
    expect(filter).toMatch(/^\/.*\/$/);
    return new RegExp(filter.slice(1, -1));
  }

  it("relativizes a feature file against the workspace-root working dir (non-monorepo)", () => {
    expect(toPathFilterRegex("/ws", "/ws/features/a.feature")).toBe(String.raw`/(?:^|/)features/a\.feature\.spec\.[jt]s$/`);
  });

  it("relativizes against the PACKAGE working dir so a monorepo path filter matches its generated specs", () => {
    // The Playwright config lives in packages/ui; relativizing against it (not /ws) yields the short
    // path that appears inside <pkg>/.features-gen/features/a.feature.
    const filter = matcher("/ws/packages/ui", "/ws/packages/ui/features/a.feature");
    expect(filter.test("/ws/packages/ui/.features-gen/features/a.feature.spec.js")).toBe(true);
  });

  it("relativizes a folder target the same way", () => {
    expect(toPathFilterRegex("/ws/packages/ui", "/ws/packages/ui/features/sub")).toBe("/(?:^|/)features/sub//");
  });

  it("escapes every regex metacharacter so Playwright reads a literal path, not a pattern", () => {
    expect(toPathFilterRegex("/ws", "/ws/a.b+c(1).feature")).toBe(String.raw`/(?:^|/)a\.b\+c\(1\)\.feature\.spec\.[jt]s$/`);
  });

  it("falls back to the (forward-slashed, escaped) target when it is outside the working dir", () => {
    expect(toPathFilterRegex("/ws/pkg", "/other/features/a.feature")).toBe(String.raw`/^/other/features/a\.feature\.spec\.[jt]s$/`);
  });

  it("supports normalized Windows paths outside the working directory", () => {
    const feature = matcher("D:\\pkg", "c:\\repo\\features\\a.b.feature");
    expect(feature.test("C:/repo/features/a.b.feature.spec.js")).toBe(true);
    expect(feature.test("C:/repo/features/axb.feature.spec.js")).toBe(false);
  });

  it("stops a filter at its own boundary so sibling names sharing the prefix cannot match", () => {
    const file = matcher("/ws", "/ws/features/a.feature");
    expect(file.test(".features-gen/features/a.feature.spec.js")).toBe(true);
    expect(file.test(".features-gen/features/a.feature2.feature.spec.js")).toBe(false);

    const folder = matcher("/ws", "/ws/features/sub");
    expect(folder.test(".features-gen/features/sub/x.feature.spec.js")).toBe(true);
    expect(folder.test(".features-gen/features/subdir/x.feature.spec.js")).toBe(false);
  });

  it("uses exact folder components when a feature or generated extension shares the name", () => {
    const folder = matcher("/ws", "/ws/features/login");
    expect(folder.test("/ws/.features-gen/features/login/child.feature.spec.js")).toBe(true);
    expect(folder.test("/ws/.features-gen/features/login.feature.spec.js")).toBe(false);
    expect(folder.test("/ws/.features-gen/myfeatures/login/child.feature.spec.js")).toBe(false);
    expect(folder.test("/ws/.features-gen/features/Login/child.feature.spec.js")).toBe(false);

    const specFolder = matcher("/ws", "/ws/spec");
    expect(specFolder.test("/ws/.features-gen/spec/child.feature.spec.ts")).toBe(true);
    expect(specFolder.test("/ws/.features-gen/features/child.feature.spec.ts")).toBe(false);
  });

  it("matches both generated suffixes and requires the exact feature name", () => {
    const feature = matcher("/ws", "/ws/features/pay (card).feature");
    for (const extension of ["js", "ts"]) {
      expect(feature.test(`/ws/.features-gen/mobile/features/pay (card).feature.spec.${extension}`)).toBe(true);
    }
    for (const wrong of ["Pay (card).feature.spec.js", "pay (card).feature.extra.spec.js", "pay (card).feature.spec.ts.js"]) {
      expect(feature.test(`/ws/.features-gen/features/${wrong}`)).toBe(false);
    }
  });

  it("treats a real directory named like a feature as a folder", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-path-filter-"));
    try {
      const target = path.join(root, "payments.feature");
      fs.mkdirSync(target);
      const folder = matcher(root, target);
      expect(folder.test(path.join(root, ".features-gen/payments.feature/child.feature.spec.js"))).toBe(true);
      expect(folder.test(path.join(root, ".features-gen/payments.feature.spec.js"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches only the exact generated file on Windows, with either separator form", () => {
    const spec = matcher("C:\\repo", "C:\\repo\\.features-gen\\a [1].feature.spec.ts", "spec");
    expect(spec.test("C:\\repo\\.features-gen\\a [1].feature.spec.ts")).toBe(true);
    expect(spec.test("C:/repo/.features-gen/a [1].feature.spec.ts")).toBe(true);
    expect(spec.test("C:\\repo\\wrong.features-gen\\a [1].feature.spec.ts")).toBe(false);
    expect(spec.test("C:\\repo\\.features-gen\\a [1].feature.spec.ts.js")).toBe(false);
  });
});

describe("canonicalCwd", () => {
  describe("on Windows", () => {
    const win = (p: string) => canonicalCwd(p, /*isWindows*/ true);

    it("uppercases a lowercase drive letter (VS Code's uri.fsPath quirk)", () => {
      // VS Code's Uri.fsPath returns `c:\repo`; the filesystem reports `C:\repo`.
      // playwright-bdd compares these case-sensitively, so the cwd must match.
      expect(win("c:\\repo\\packages\\api")).toBe("C:\\repo\\packages\\api");
    });

    it("leaves an already-uppercase drive letter untouched", () => {
      expect(win("C:\\repo")).toBe("C:\\repo");
    });

    it("uppercases the drive and normalizes separators regardless of slash style", () => {
      // canonicalCwd picks path.win32/path.posix from the isWindows flag, so the full
      // normalized output is deterministic on every test host.
      expect(win("c:/repo/packages/ui")).toBe("C:\\repo\\packages\\ui");
    });

    it("does not alter UNC paths (no drive letter)", () => {
      expect(win("\\\\server\\share\\repo")).toBe("\\\\server\\share\\repo");
    });
  });

  describe("on POSIX", () => {
    const posix = (p: string) => canonicalCwd(p, /*isWindows*/ false);

    it("leaves absolute paths unchanged (no drive letters)", () => {
      expect(posix("/Users/dev/repo/packages/api")).toBe(
        "/Users/dev/repo/packages/api"
      );
    });

    it("does not mistake a leading letter+colon for a drive", () => {
      // A path that merely starts with a letter is normalized but not drive-cased.
      expect(posix("/srv/c:weird")).toBe("/srv/c:weird");
    });
  });
});

describe("findNearestPlaywrightConfigDir", () => {
  // A monorepo where the workspace root and one package each own a Playwright setup.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "specwright-monorepo-"));
  const ui = path.join(root, "packages", "ui");
  const uiFeatures = path.join(ui, "features");
  const api = path.join(root, "packages", "api");
  fs.mkdirSync(uiFeatures, { recursive: true });
  fs.mkdirSync(api, { recursive: true });
  fs.writeFileSync(path.join(root, "playwright.config.ts"), "");
  fs.writeFileSync(path.join(ui, "playwright.config.ts"), "");
  fs.writeFileSync(path.join(uiFeatures, "a.feature"), "");

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("finds the package config that owns a feature file", () => {
    expect(findNearestPlaywrightConfigDir(path.join(uiFeatures, "a.feature"), root)).toBe(ui);
  });

  // Starting the walk above the selection skipped the config inside it and landed on the repo root's,
  // running a folder of one package with another package's setup.
  it("finds the config inside the selected folder, not the one above it", () => {
    expect(findNearestPlaywrightConfigDir(ui, root)).toBe(ui);
  });

  it("climbs to the workspace root for a package with no config of its own", () => {
    expect(findNearestPlaywrightConfigDir(api, root)).toBe(root);
  });

  it("has no owning config for a target outside the workspace folder", () => {
    expect(findNearestPlaywrightConfigDir(path.join(root, "..", "elsewhere"), ui)).toBeUndefined();
  });

  it("has no owning config when nothing between the target and the root declares one", () => {
    expect(findNearestPlaywrightConfigDir(uiFeatures, uiFeatures)).toBeUndefined();
  });
});

describe("isSameOrInsideDir", () => {
  // Forward-slash inputs + an explicit caseInsensitive flag keep these host-independent:
  // path.normalize rewrites both operands the same way on POSIX and win32 CI runners.
  it("is true for the root directory itself", () => {
    expect(isSameOrInsideDir("/repo/pkg", "/repo/pkg", /*caseInsensitive*/ false)).toBe(true);
  });

  it("is true for a directory nested inside the root", () => {
    expect(isSameOrInsideDir("/repo/pkg/e2e", "/repo/pkg", /*caseInsensitive*/ false)).toBe(true);
  });

  it("is false for a sibling that merely shares a name prefix", () => {
    expect(isSameOrInsideDir("/repo/pkg-other", "/repo/pkg", /*caseInsensitive*/ false)).toBe(false);
  });

  it("matches case-insensitively: the canonicalCwd uppercase-drive vs lowercase-fsPath case", () => {
    // On Windows the cwd is canonicalized to an uppercase drive while the workspace folder's
    // uri.fsPath keeps the lowercase drive VS Code produced; the two must still match.
    expect(isSameOrInsideDir("/Repo/pkg/e2e", "/repo/pkg", /*caseInsensitive*/ true)).toBe(true);
  });

  it("respects case when comparing case-sensitively (POSIX)", () => {
    expect(isSameOrInsideDir("/Repo/pkg/e2e", "/repo/pkg", /*caseInsensitive*/ false)).toBe(false);
  });
});
