import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_SCHEMA, load, mergeTag } from "js-yaml";
import test from "node:test";
import { bumpAndName } from "../package-vsix.mjs";
import { changelogProblem, parseReleaseArgs, rollbackVersionBump } from "../release.mjs";
import {
  artifactSet,
  assertRequiredSbomComponents,
  assertReleaseSource,
  assertPackageContents,
  listedPackageFiles,
  parseFlags,
  pathsFor,
  productionSbom,
  sha256,
  spawnPlan,
  verifyReleaseArtifact,
} from "../release-artifact.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..");
const JOB_PERMISSION_ALLOWLIST = new Map([["ci.yml:promote", [
  "actions: read",
  "contents: read",
  "id-token: write",
  "attestations: write",
]]]);
const CI_QUALITY_MATRIX = {
  os: ["ubuntu-latest", "windows-latest", "macos-latest"],
  node: [
    { file: ".node-version", suffix: "" },
    { file: ".github/node-version-24", suffix: " Node 24" },
  ],
};
const CI_QUALITY_NODE_PINS = new Map([
  [".node-version", "26.15.1"],
  [".github/node-version-24", "24.21.0"],
]);
let generatedReleaseSbom;

function releaseSbom() {
  return generatedReleaseSbom ??= productionSbom();
}

function writeReleaseSbom(path) {
  writeFileSync(path, `${JSON.stringify(releaseSbom())}\n`);
}

function yamlJob(workflow, name) {
  const marker = new RegExp(`^  ["']?${escapeRegex(name)}["']?:\\r?$`, "mu");
  const match = marker.exec(workflow);
  const start = match?.index ?? -1;
  assert.notEqual(start, -1, `missing ${name} job`);
  const following = workflow.slice(start + match[0].length);
  const nextJob = /^  ["']?[a-z][a-z0-9_-]*["']?:\r?$/mu.exec(following);
  return nextJob ? workflow.slice(start, start + match[0].length + nextJob.index) : workflow.slice(start);
}

function yamlSteps(job) {
  return job.split(/^      - /gmu).slice(1).map((block) => {
    const [header] = block.split(/\r?\n/u);
    const run = /^        run: \|\r?\n((?:^          .*\r?\n?)*)/mu.exec(block)?.[1] ?? "";
    return { header, run, source: block };
  });
}

function workflowSources(workflows = resolve(REPO_ROOT, ".github", "workflows")) {
  return new Map(readdirSync(workflows)
    .filter((filename) => /\.ya?ml$/iu.test(filename))
    .sort()
    .map((filename) => [filename, readFileSync(resolve(workflows, filename), "utf8")]));
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNodeRun(value) {
  if (typeof value !== "string") return false;
  const command = value.split(/\r?\n/u)
    .map((line) => line.replace(/\s+#.*$/u, ""))
    .join("\n");
  return /\b(?:node|npm|npx|corepack|pnpm|yarn)\b/u.test(command);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isLocalAction(reference) {
  if (!reference.startsWith("./")) return false;
  const relative = reference.slice(2);
  return relative !== "" && !relative.includes("\\") && !relative.split("/").includes("..") && posix.normalize(relative) === relative && !posix.isAbsolute(relative);
}

function hasActionVersionComment(stepSource, reference) {
  const line = new RegExp(`^(?:uses| {8}uses)\\s*:\\s*["']?${escapeRegex(reference)}["']?\\s+#\\s*v\\d+(?:\\.\\d+){0,2}\\s*$`, "mu");
  return line.test(stepSource);
}

function loadPolicyYaml(source) {
  return load(source, { schema: CORE_SCHEMA.withTags(mergeTag) });
}

function assertWorkflowSupplyPolicy(workflows) {
  assert.ok(workflows.size > 0, "repository has no workflows");
  for (const [filename, source] of workflows) {
    const workflow = loadPolicyYaml(source);
    assert.ok(isRecord(workflow), `${filename} must contain an object`);
    assert.deepEqual(workflow.permissions, { contents: "read" }, `${filename} must default to contents: read`);
    assert.ok(isRecord(workflow.jobs), `${filename} must contain jobs`);
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert.ok(isRecord(job), `${filename}: ${name} must be an object`);
      assert.ok(Number.isInteger(job["timeout-minutes"]) && job["timeout-minutes"] > 0, `${filename}: ${name} needs a timeout`);
      if (Object.hasOwn(job, "permissions")) {
        const allowed = JOB_PERMISSION_ALLOWLIST.get(`${filename}:${name}`);
        assert.ok(allowed, `${filename}: ${name} has no approved job permissions`);
        assert.deepEqual(
          job.permissions,
          Object.fromEntries(allowed.map((line) => line.split(": "))),
          `${filename}: ${name} must use its approved permissions`
        );
      }
      assert.ok(Array.isArray(job.steps), `${filename}: ${name} must contain steps`);
      let sourceSteps;

      let checkout = -1;
      let setupNode = -1;
      let firstNodeRun = -1;
      for (const [index, step] of job.steps.entries()) {
        assert.ok(isRecord(step), `${filename}: ${name} step ${index + 1} must be an object`);
        if (Object.hasOwn(step, "uses")) {
          assert.equal(typeof step.uses, "string", `${filename}: ${name} step ${index + 1} uses must be a string`);
          if (step.uses.startsWith("./")) {
            assert.ok(isLocalAction(step.uses), `${filename}: ${step.uses} must name a normalized repository-local action`);
          } else {
            assert.match(step.uses, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/u, `${filename}: ${step.uses} must use an immutable commit SHA`);
            sourceSteps ??= yamlSteps(yamlJob(source, name));
            assert.equal(sourceSteps.length, job.steps.length, `${filename}: ${name} source steps must match parsed steps`);
            assert.ok(hasActionVersionComment(sourceSteps[index].source, step.uses), `${filename}: ${step.uses} must name its version on its uses line`);
          }
          if (step.uses.startsWith("actions/checkout@")) checkout = index;
          if (step.uses.startsWith("actions/setup-node@")) {
            setupNode = index;
            assert.ok(isRecord(step.with), `${filename}: ${name} setup-node needs inputs`);
            assert.equal(
              step.with["node-version-file"],
              filename === "ci.yml" && name === "quality" ? "${{ matrix.node.file }}" : ".node-version",
              `${filename}: ${name} setup-node must use its approved Node version file`
            );
          }
        }
        if (firstNodeRun === -1 && isNodeRun(step.run)) firstNodeRun = index;
      }
      if (firstNodeRun !== -1) {
        assert.ok(checkout >= 0 && checkout < setupNode, `${filename}: ${name} must check out before setting up Node`);
        assert.ok(setupNode >= 0 && setupNode < firstNodeRun, `${filename}: ${name} must set up Node before running it`);
      }
    }
  }
}

function assertCiQualityNodeMatrix(workflow) {
  const quality = loadPolicyYaml(workflow).jobs?.quality;
  assert.ok(isRecord(quality), "ci.yml must contain the quality job");
  assert.equal(
    quality.name,
    "Quality${{ matrix.node.suffix }} (${{ matrix.os }})"
  );
  assert.deepEqual(quality.strategy?.matrix, CI_QUALITY_MATRIX);

  for (const [filename, version] of CI_QUALITY_NODE_PINS) {
    assert.equal(readFileSync(resolve(REPO_ROOT, filename), "utf8").trim(), version, `${filename} must pin ${version}`);
  }

  const setupNode = quality.steps.find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"));
  assert.ok(setupNode, "quality must set up Node");
  assert.equal(quality.steps.some((step) => Object.hasOwn(step.with ?? {}, "node-version")), false, "quality must not override its Node pins");
  assert.deepEqual(setupNode.with, {
    "node-version-file": "${{ matrix.node.file }}",
    cache: "npm",
  });

  const coverage = quality.steps.find((step) => step.name === "Unit coverage");
  const tests = quality.steps.find((step) => step.name === "Unit tests");
  assert.equal(coverage?.if, "runner.os == 'Linux'");
  assert.equal(coverage?.run, "npm run test:coverage");
  assert.equal(tests?.if, "runner.os != 'Linux'");
  assert.equal(tests?.run, "npm test");
}

function assertDependencyAutomation(config) {
  const parsed = loadPolicyYaml(config);
  assert.ok(isRecord(parsed), "Dependabot config must be a YAML object");
  assert.equal(parsed.version, 2, "Dependabot config must use version 2");
  assert.ok(Array.isArray(parsed.updates), "Dependabot config needs updates");
  const matching = (ecosystem) => parsed.updates.filter((update) => isRecord(update)
    && update["package-ecosystem"] === ecosystem
    && update.directory === "/"
    && isRecord(update.schedule)
    && update.schedule.interval === "weekly"
    && update.schedule.day === "monday");
  const npm = matching("npm");
  const actions = matching("github-actions");
  assert.ok(npm.length > 0, "npm updates must run weekly");
  assert.ok(actions.length > 0, "github-actions updates must run weekly");
  for (const update of [...npm, ...actions]) {
    const pullRequestLimit = update["open-pull-requests-limit"];
    assert.ok(
      pullRequestLimit === undefined || (Number.isInteger(pullRequestLimit) && pullRequestLimit > 0),
      `${update["package-ecosystem"]} updates must omit open-pull-requests-limit or use a positive integer`
    );
    assert.ok(!Array.isArray(update.ignore) || !update.ignore.some((rule) => isRecord(rule)
      && typeof rule["dependency-name"] === "string"
      && /^\*+$/u.test(rule["dependency-name"])), `${update["package-ecosystem"]} updates cannot ignore every dependency`);
  }
  assert.ok(npm.some((update) => isRecord(update.groups)
    && isRecord(update.groups["production-dependencies"])
    && update.groups["production-dependencies"]["dependency-type"] === "production"
    && isRecord(update.groups["development-dependencies"])
    && update.groups["development-dependencies"]["dependency-type"] === "development"), "npm updates need production and development groups");
  assert.ok(actions.some((update) => isRecord(update.groups)
    && isRecord(update.groups["github-actions"])
    && Array.isArray(update.groups["github-actions"].patterns)
    && update.groups["github-actions"].patterns.includes("*")), "github-actions updates need the action group");
}

function assertImmutablePromotion(promotion, packageScripts) {
  const steps = yamlSteps(promotion);
  assert.deepEqual(steps.map(({ header }) => header), [
    "uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2",
    "uses: actions/setup-node@0a44ba7841725637a19e28fa30b79a866c81b0a6 # v4.0.4",
    "name: Validate release tag and source commit",
    "name: Locate successful main candidate",
    "name: Download tested release candidate",
    "name: Verify candidate identity and contents",
    "name: Attest exact VSIX",
    "name: Retain promoted artifact set",
  ]);

  const commands = steps.map(({ run }) => run).filter(Boolean).join("\n");
  const npmRuns = [...commands.matchAll(/\bnpm run ([\w:-]+)/gu)].map((match) => match[1]);
  for (const script of Object.keys(packageScripts)) {
    assert.equal(npmRuns.includes(script), false, `promotion invokes ${script}`);
  }
  assert.deepEqual(npmRuns, []);
  assert.deepEqual(
    [...commands.matchAll(/\bnode scripts\/([^\s\\]+)/gu)].map((match) => match[1]),
    ["release-artifact.mjs"]
  );
  assert.match(commands, /release-artifact\.mjs --verify[\s\S]*?--commit "\$COMMIT" --version "\$VERSION"/u);
  assert.doesNotMatch(commands, /\b(?:npx\s+vsce\s+package|npm\s+(?:exec\s+vsce\s+package|pack|publish)|vsce\s+package)\b/u);
}

test("listedPackageFiles normalizes platform line endings and ordering", () => {
  assert.deepEqual(listedPackageFiles("b\r\na\r\n\r\n"), ["a", "b"]);
});

test("assertPackageContents reports missing and unexpected files", () => {
  assert.throws(
    () => assertPackageContents(["a", "extra"], ["a", "missing"]),
    /missing: missing; unexpected: extra/u
  );
});

test("production SBOM includes bundled dependencies and their runtime dependencies", () => {
  const sbom = releaseSbom();
  const packageJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(packageJson.dependencies["@vscode/codicons"], "^0.0.46-24");
  assertRequiredSbomComponents(sbom);
  assert.deepEqual(sbom.components.map(({ name }) => name).sort(), [
    "@babel/helper-string-parser", "@babel/helper-validator-identifier", "@babel/parser", "@babel/types",
    "@cucumber/cucumber-expressions", "@cucumber/tag-expressions", "@vscode/codicons", "marked", "minisearch",
    "re2js", "regexp-match-indices", "regexp-tree",
  ]);
  const root = sbom.metadata.component["bom-ref"];
  const runtimeRefs = sbom.components.map((component) => component["bom-ref"]).sort();
  const direct = sbom.components.filter(({ name }) => Object.hasOwn(packageJson.dependencies, name)).map((component) => component["bom-ref"]).sort();
  assert.deepEqual(sbom.dependencies.find(({ ref }) => ref === root).dependsOn.sort(), direct);
  assert.deepEqual(sbom.dependencies.map(({ ref }) => ref).sort(), [root, ...runtimeRefs].sort());
});

test("packaged Codicons retain their license and inventory records", () => {
  const codiconLicense = readFileSync(resolve(REPO_ROOT, "node_modules", "@vscode", "codicons", "LICENSE-CODE"), "utf8")
    .replaceAll("\r\n", "\n")
    .trim()
    .replace(/^ {4}/gmu, "");
  const thirdParty = readFileSync(resolve(REPO_ROOT, "THIRD_PARTY_LICENSES.md"), "utf8").replaceAll("\r\n", "\n");
  const projectLicense = readFileSync(resolve(REPO_ROOT, "LICENSE"), "utf8");
  const development = readFileSync(resolve(REPO_ROOT, "docs", "development.md"), "utf8");
  const inventory = JSON.parse(readFileSync(resolve(REPO_ROOT, "scripts", "package-contents.json"), "utf8"));

  assert.ok(thirdParty.includes(codiconLicense));
  assert.match(thirdParty, /creativecommons\.org\/licenses\/by\/4\.0\/legalcode/u);
  assert.match(projectLicense, /license notices and details for bundled third-party works\./u);
  assert.match(development, new RegExp(`currently lists ${inventory.length} files`));
  for (const file of ["dist/codicon.css", "dist/codicon.ttf", "THIRD_PARTY_LICENSES.md", "LICENSE"]) {
    assert.ok(inventory.includes(file), `package inventory is missing ${file}`);
  }
});

test("packaged Jira tools retain the search worker, panel and library licenses", () => {
  const inventory = JSON.parse(readFileSync(resolve(REPO_ROOT, "scripts", "package-contents.json"), "utf8"));
  for (const file of ["dist/project-search.js", "dist/project-search-worker.js"]) {
    assert.ok(inventory.includes(file), `package inventory is missing ${file}`);
  }
  const notices = readFileSync(resolve(REPO_ROOT, "THIRD_PARTY_LICENSES.md"), "utf8");
  for (const file of ["minisearch/LICENSE.txt", "re2js/LICENSE"]) {
    const license = readFileSync(resolve(REPO_ROOT, "node_modules", file), "utf8").trim();
    assert.ok(notices.replaceAll(/\s+/gu, " ").includes(license.replaceAll(/\s+/gu, " ")), file);
  }
});

test("packaged Marked retains its copyright and license notices", () => {
  const markedLicense = readFileSync(resolve(REPO_ROOT, "node_modules", "marked", "LICENSE"), "utf8")
    .replaceAll("\r\n", "\n").split("## Marked\n\n")[1].replace(/^## /gmu, "### ").trim();
  const thirdParty = readFileSync(resolve(REPO_ROOT, "THIRD_PARTY_LICENSES.md"), "utf8").replaceAll("\r\n", "\n");
  assert.ok(thirdParty.includes(markedLicense));
});

test("artifactSet records one extensible component with the tested digest", () => {
  const manifest = artifactSet({
    packageJson: {
      name: "specwright",
      publisher: "upscaled-dev",
      version: "1.2.3",
      repository: { url: "https://example.test/specwright.git" },
    },
    commit: "abc123",
    vsixPath: "/tmp/specwright-1.2.3.vsix",
    digest: "digest",
    sbomPath: "/tmp/specwright-1.2.3.sbom.cdx.json",
    sbomDigest: "sbom-digest",
  });

  assert.equal(manifest.schemaVersion, 2);
  assert.deepEqual(manifest.source, {
    repository: "https://example.test/specwright.git",
    commit: "abc123",
  });
  assert.deepEqual(manifest.components, [{
    kind: "vscode-extension",
    id: "upscaled-dev.specwright",
    version: "1.2.3",
    artifact: { file: "specwright-1.2.3.vsix", sha256: "digest" },
    sbom: { file: "specwright-1.2.3.sbom.cdx.json", sha256: "sbom-digest" },
  }]);
});

test("assertReleaseSource rejects dirty or unidentified source", () => {
  assert.equal(assertReleaseSource("", "abc123"), "abc123");
  assert.throws(() => assertReleaseSource(" M package.json", "abc123"), /clean Git worktree/u);
  assert.throws(() => assertReleaseSource("", "unknown"), /require a Git commit/u);
});

test("verifyReleaseArtifact rejects a changed artifact", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-artifact-test-"));
  const artifact = resolve(directory, "specwright.vsix");
  try {
    writeFileSync(artifact, "tested");
    const digest = sha256(artifact);
    const sbom = resolve(directory, "specwright.sbom.cdx.json");
    writeReleaseSbom(sbom);
    writeFileSync(`${artifact}.sha256`, `${digest}  specwright.vsix\n`);
    writeFileSync(resolve(directory, "specwright.artifact-set.json"), JSON.stringify({
      schemaVersion: 2,
      source: { commit: "abc123" },
      components: [{
        kind: "vscode-extension",
        version: "1.2.3",
        artifact: { file: "specwright.vsix", sha256: digest },
        sbom: { file: "specwright.sbom.cdx.json", sha256: sha256(sbom) },
      }],
    }));
    assert.equal(
      verifyReleaseArtifact(artifact, { commit: "abc123", version: "1.2.3" }),
      sha256(artifact)
    );

    writeFileSync(artifact, "changed");
    assert.throws(() => verifyReleaseArtifact(artifact), /checksum mismatch/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verifyReleaseArtifact rejects a manifest that disagrees with the checksum file", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-artifact-test-"));
  const artifact = resolve(directory, "specwright.vsix");
  try {
    writeFileSync(artifact, "tested");
    const sbom = resolve(directory, "specwright.sbom.cdx.json");
    writeReleaseSbom(sbom);
    writeFileSync(`${artifact}.sha256`, `${sha256(artifact)}  specwright.vsix\n`);
    writeFileSync(resolve(directory, "specwright.artifact-set.json"), JSON.stringify({
      schemaVersion: 2,
      components: [{
        kind: "vscode-extension",
        artifact: { file: "specwright.vsix", sha256: "stale-digest" },
        sbom: { file: "specwright.sbom.cdx.json", sha256: sha256(sbom) },
      }],
    }));
    assert.throws(() => verifyReleaseArtifact(artifact), /manifest checksum mismatch/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verifyReleaseArtifact rejects an SBOM missing shipped components", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-artifact-test-"));
  const artifact = resolve(directory, "specwright.vsix");
  const sbom = resolve(directory, "specwright.sbom.cdx.json");
  try {
    writeFileSync(artifact, "tested");
    const digest = sha256(artifact);
    writeFileSync(`${artifact}.sha256`, `${digest}  specwright.vsix\n`);
    for (const name of ["@babel/parser", "@cucumber/cucumber-expressions", "@cucumber/tag-expressions", "@vscode/codicons", "marked", "minisearch", "re2js"]) {
      const withoutComponent = {
        ...releaseSbom(),
        components: releaseSbom().components.filter((component) => component.name !== name),
      };
      writeFileSync(sbom, `${JSON.stringify(withoutComponent)}\n`);
      writeFileSync(resolve(directory, "specwright.artifact-set.json"), JSON.stringify({
        schemaVersion: 2,
        source: { commit: "abc123" },
        components: [{
          kind: "vscode-extension",
          version: "1.2.3",
          artifact: { file: "specwright.vsix", sha256: digest },
          sbom: { file: "specwright.sbom.cdx.json", sha256: sha256(sbom) },
        }],
      }));
      assert.throws(
        () => verifyReleaseArtifact(artifact, { commit: "abc123", version: "1.2.3" }),
        { message: `Release SBOM missing required components: ${name}` }
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verifyReleaseArtifact binds the candidate commit, version, and SBOM", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-artifact-test-"));
  const artifact = resolve(directory, "specwright.vsix");
  const sbom = resolve(directory, "specwright.sbom.cdx.json");
  try {
    writeFileSync(artifact, "tested");
    writeReleaseSbom(sbom);
    const digest = sha256(artifact);
    writeFileSync(`${artifact}.sha256`, `${digest}  specwright.vsix\n`);
    const manifestPath = resolve(directory, "specwright.artifact-set.json");
    const manifest = {
      schemaVersion: 2,
      source: { commit: "abc123" },
      components: [{
        kind: "vscode-extension",
        version: "1.2.3",
        artifact: { file: "specwright.vsix", sha256: digest },
        sbom: { file: "specwright.sbom.cdx.json", sha256: sha256(sbom) },
      }],
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    assert.throws(
      () => verifyReleaseArtifact(artifact, { commit: "different" }),
      /commit mismatch/u
    );
    assert.throws(
      () => verifyReleaseArtifact(artifact, { version: "2.0.0" }),
      /version mismatch/u
    );
    writeFileSync(`${artifact}.sha256`, `${digest}  other.vsix\n`);
    assert.throws(() => verifyReleaseArtifact(artifact), /VSIX checksum mismatch/u);
    writeFileSync(`${artifact}.sha256`, `${digest}  specwright.vsix\n`);
    writeFileSync(sbom, "changed");
    assert.throws(() => verifyReleaseArtifact(artifact), /SBOM checksum mismatch/u);

    writeFileSync(sbom, "sbom");
    for (const schemaVersion of [undefined, 1, 3]) {
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, schemaVersion }));
      assert.throws(() => verifyReleaseArtifact(artifact), /Unsupported artifact-set schema/u);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function withArtifactCli(runTest) {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-artifact-test-"));
  try {
    mkdirSync(resolve(directory, "scripts"));
    for (const script of ["release-artifact.mjs", "vsix-size.mjs"]) {
      copyFileSync(resolve(REPO_ROOT, "scripts", script), resolve(directory, "scripts", script));
    }
    const dependencies = resolve(directory, "node_modules");
    symlinkSync(resolve(REPO_ROOT, "node_modules"), dependencies, "junction");
    const packagePath = resolve(directory, "package.json");
    writeFileSync(packagePath, JSON.stringify({ name: "fixture", publisher: "test", version: "1.2.3" }));
    writeFileSync(resolve(directory, "scripts/package-contents.json"), '["dist/extension.js", "package.json"]');
    writeReleaseSbom(resolve(directory, "fixture.sbom.json"));
    const extension = resolve(directory, "fixture");
    const entryPoint = "dist/extension.js";
    mkdirSync(resolve(extension, "dist/local-previous/deeper"), { recursive: true });
    writeFileSync(resolve(extension, "dist/local-previous/deeper/artifact.txt"), "excluded nested artifact\n");
    writeFileSync(resolve(extension, "dist/local-check.json"), "{}\n");
    copyFileSync(resolve(REPO_ROOT, ".vscodeignore"), resolve(extension, ".vscodeignore"));
    writeFileSync(resolve(extension, "package.json"), JSON.stringify({
      name: "fixture", publisher: "test", version: "1.2.3", engines: { vscode: "^1.99.0" }, main: entryPoint,
      activationEvents: ["onStartupFinished"],
    }));
    // Use the real VSCE against the fixture and double only source and SBOM discovery.
    writeFileSync(resolve(directory, "build-fixture.mjs"), `
      import childProcess from "node:child_process";
      import { readFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const execFileSync = childProcess.execFileSync;
      childProcess.execFileSync = (file, args, options) => {
        if (file === "git" && args[0] === "rev-parse") return "abc123";
        if (file === "git" && args[0] === "status") return "";
        if (file === "npm" && args[0] === "sbom") return readFileSync("fixture.sbom.json", "utf8");
        if (file === process.execPath && ["ls", "package"].includes(args[1])) {
          return execFileSync(file, args, { ...options, cwd: "fixture" });
        }
        throw new Error("Unexpected command: " + file + " " + args.join(" "));
      };
      syncBuiltinESMExports();
    `);
    const invoke = (...args) => spawnSync(
      process.execPath,
      ["--import", "./build-fixture.mjs", "scripts/release-artifact.mjs", ...args],
      { cwd: directory, encoding: "utf8" }
    );
    const paths = pathsFor("1.2.3", resolve(directory, "RC 1.vsix"));
    const build = (source) => {
      writeFileSync(resolve(extension, entryPoint), source);
      return invoke("--out", paths.vsixPath);
    };
    const source = "exports.activate = () => {};\n";
    const built = build(source);
    assert.equal(built.status, 0, built.stderr);
    assert.ok(built.stdout.includes(`release artifact: ${paths.vsixPath}`), built.stdout);
    runTest({ invoke, packagePath, paths, dependencies, built, build, source });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the release package reports archive and bundle sizes and removes oversized outputs", () => {
  withArtifactCli(({ paths, built, build, source }) => {
    assert.match(built.stdout, new RegExp(`VSIX size \\(bytes\\): ${statSync(paths.vsixPath).size} compressed \\(limit 1100000\\), \\d+ expanded \\(limit 3300000\\)`, "u"));
    assert.match(built.stdout, new RegExp(`\\d+ compressed, ${Buffer.byteLength(source)} expanded  extension/dist/extension\\.js`, "u"));
    assert.doesNotMatch(built.stdout, /local-(?:previous|check)/u);

    for (const [oversizedSource, expected] of [
      [Buffer.alloc(3_300_000), "expanded payload"],
      [randomBytes(1_100_000), "compressed archive"],
    ]) {
      const rejected = build(oversizedSource);
      assert.equal(rejected.status, 1, rejected.stdout);
      assert.equal(rejected.stderr.trim().split(/\r?\n/u).at(-1), `VSIX size budget exceeded for ${expected}`);
      assert.doesNotMatch(rejected.stdout, /release artifact:/u);
      assert.equal(Object.values(paths).some(existsSync), false);
    }
  });
});

test("artifact creation rejects verification bindings without --verify before reads and writes", () => {
  withArtifactCli(({ invoke, packagePath, paths }) => {
    const files = Object.values(paths);
    const before = files.map((path) => readFileSync(path));
    for (const [flag, value] of [["commit", "other"], ["version", "2.0.0"]]) {
      for (const args of [[`--${flag}`, value], [`--${flag}=${value}`]]) {
        const result = invoke("--out", paths.vsixPath, ...args);
        assert.equal(result.status, 1, result.stdout);
        assert.equal(result.stderr.trim(), `--${flag} requires --verify`);
        assert.equal(result.stdout, "");
        assert.deepEqual(files.map((path) => readFileSync(path)), before);
      }
    }

    rmSync(packagePath);
    const result = invoke(`--out=${paths.vsixPath}`, "--commit=other", "--version=2.0.0");
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), "--commit requires --verify");
    assert.deepEqual(files.map((path) => readFileSync(path)), before);
  });
});

test("the verify command binds commit and version in both flag forms and rejects misspelt flags", () => {
  withArtifactCli(({ invoke, dependencies, paths: { vsixPath: artifact, checksumPath } }) => {
    rmSync(dependencies);
    const verify = (...args) => invoke("--verify", ...args);
    const digest = sha256(artifact);
    for (const args of [
      ["--out", artifact, "--commit", "abc123", "--version", "1.2.3"],
      [`--out=${artifact}`, "--commit=abc123", "--version=1.2.3"],
    ]) {
      const accepted = verify(...args);
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.equal(accepted.stdout.trim(), `verified sha256: ${digest} (commit abc123, version 1.2.3)`);
    }
    for (const [args, checked] of [
      [[], "commit not checked, version not checked"],
      [["--commit=abc123"], "commit abc123, version not checked"],
      [["--version=1.2.3"], "commit not checked, version 1.2.3"],
    ]) {
      assert.equal(verify("--out", artifact, ...args).stdout.trim(), `verified sha256: ${digest} (${checked})`);
    }
    for (const [args, message] of [
      [["--commit=other"], /commit mismatch/u],
      [["--version=2.0.0"], /version mismatch/u],
      [["--comit", "other"], /Unknown option '--comit'/u],
      [["--commit="], /--commit needs a value/u],
      [["--commit", ""], /--commit needs a value/u],
      [["other"], /Unexpected argument 'other'\. With npm, add after --: --<flag> other$/mu],
      [["--commit", "other", "--commit", "abc123"], /--commit was given more than once/u],
    ]) {
      const rejected = verify("--out", artifact, ...args);
      assert.equal(rejected.status, 1, `accepted ${args.join(" ")}`);
      assert.match(rejected.stderr, message);
      assert.doesNotMatch(rejected.stdout, /verified/u);
    }

    const checksum = readFileSync(checksumPath, "utf8");
    assert.equal(checksum, `${digest}  RC 1.vsix\n`);
    writeFileSync(checksumPath, checksum.replace("\n", "\r\n"));
    const windows = verify("--out", artifact, "--commit", "abc123", "--version", "1.2.3");
    assert.equal(windows.status, 0, windows.stderr);
    assert.equal(windows.stdout.trim(), `verified sha256: ${digest} (commit abc123, version 1.2.3)`);

    for (const invalid of [checksum.replace("RC 1.vsix", "RC 2.vsix"), checksum + checksum, checksum + "\n"]) {
      writeFileSync(checksumPath, invalid);
      const rejected = verify("--out", artifact);
      assert.equal(rejected.status, 1, invalid);
      assert.equal(rejected.stderr.trim(), 'VSIX checksum mismatch: expected a single checksum record naming "RC 1.vsix"');
      assert.equal(rejected.stdout, "");
    }
  });
});

test("the release scripts run when invoked through a symlinked path", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-link-test-"));
  const link = resolve(directory, "scripts");
  const invoke = (script, ...args) => spawnSync(process.execPath, [resolve(link, script), ...args], { encoding: "utf8" });
  try {
    symlinkSync(resolve(REPO_ROOT, "scripts"), link, "junction");
    const release = invoke("release.mjs", "--version", "9999.0.0", "--dry-run");
    assert.equal(release.status, 0, release.stderr);
    assert.match(release.stdout, /release\.mjs \(dry-run\)/u);
    assert.equal(invoke("release-artifact.mjs", "--verify", "--commit", "WRONG").status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("spawnPlan shells only npm on Windows and keeps vsce paths away from the shell", () => {
  assert.deepEqual(spawnPlan("git", ["rev-parse", "HEAD"], "win32"), {
    file: "git",
    args: ["rev-parse", "HEAD"],
    shell: false,
  });
  const out = "C:\\a & b\\%TEMP%^\\x.vsix";
  const vsce = spawnPlan("vsce", ["package", "--out", out], "win32");
  assert.equal(vsce.file, process.execPath);
  assert.equal(vsce.shell, false);
  assert.deepEqual(vsce.args.slice(1), ["package", "--out", out]);
  assert.ok(existsSync(vsce.args[0]), `missing ${vsce.args[0]}`);
  assert.deepEqual(spawnPlan("npm", ["sbom"], "win32"), { file: "npm", args: ["sbom"], shell: true });
  assert.deepEqual(spawnPlan("npm", ["sbom"], "linux"), {
    file: "npm",
    args: ["sbom"],
    shell: false,
  });
});

test("pathsFor anchors a relative --out to the repo root and derives the set from the stem", () => {
  const relative = pathsFor("1.2.3", "build/custom.vsix");
  assert.equal(relative.vsixPath, resolve(REPO_ROOT, "build", "custom.vsix"));
  assert.equal(relative.checksumPath, `${relative.vsixPath}.sha256`);
  assert.equal(relative.sbomPath, resolve(REPO_ROOT, "build", "custom.sbom.cdx.json"));
  assert.equal(relative.manifestPath, resolve(REPO_ROOT, "build", "custom.artifact-set.json"));

  const defaulted = pathsFor("1.2.3", undefined);
  assert.equal(defaulted.vsixPath, resolve(REPO_ROOT, "dist", "specwright-1.2.3.vsix"));
});

test("release arguments keep dry-run after an equals form and reject anything unknown", () => {
  assert.deepEqual({ ...parseReleaseArgs(["--type=minor", "--dry-run"]) }, { type: "minor", "dry-run": true });
  assert.deepEqual({ ...parseReleaseArgs(["--version", "1.2.3", "--date=2026-10-11"]) }, { version: "1.2.3", date: "2026-10-11" });
  for (const argv of [["--dryrun"], ["--type=minor", "--dry_run"], ["--type", "--dry-run"], ["minor"], ["--dry-run=yes"], ["--date"]]) {
    assert.throws(
      () => parseReleaseArgs(argv),
      (error) => error.name === "TypeError" && !/To specify|Did you forget/u.test(error.message),
      argv.join(" ")
    );
  }
  for (const version of ["", "1.2", "v1.2.3"]) {
    assert.throws(() => parseReleaseArgs([`--version=${version}`]), /--version must be X\.Y\.Z/u);
  }
  assert.throws(() => parseReleaseArgs(["--type=patch", "--type", "minor"]), /--type was given more than once/u);
});

test("release arguments refuse every known flag that npm kept for itself", () => {
  for (const [argv, kept, flag] of [
    [["--type", "minor"], { npm_config_dry_run: "true" }, "--dry-run"],
    [[], { npm_config_type: "minor" }, "--type=minor"],
    [[], { NPM_CONFIG_DRY_RUN: "true" }, "--dry-run"],
    [[], { npm_config_dryrun: "true" }, "--dry-run"],
    [[], { "npm_config_Dry-Run": "" }, "--dry-run"],
    [["2026-10-11"], { npm_config_date: "true" }, "--date=<value>"],
    [[], { npm_config_version: "1.2.3", npm_config_dry_run: "true" }, "--version=1.2.3 --dry-run"],
    [[], { npm_config_dry_run: "true", NPM_CONFIG_DRYRUN: "true" }, "--dry-run"],
    [["--type", "minor", "minor"], { npm_config_dry_run: "true", npm_config_type: "true" }, "--dry-run"],
  ]) {
    assert.throws(
      () => parseReleaseArgs(argv, kept),
      (error) => error.message.endsWith(`, and add after --: ${flag}`) && !error.message.includes("npm run")
    );
  }
  for (const [argv, setting, value] of [
    [["--type", "minor"], "npm_config_type", "major"],
    [["--type=minor"], "npm_config_type", "major"],
    [["--type", "patch", "--dry-run"], "NPM_CONFIG_DRY_RUN", "true"],
  ]) {
    assert.throws(() => parseReleaseArgs(argv, { [setting]: value }), (error) => {
      assert.ok(error.message.includes(setting));
      assert.match(error.message, /already receives its own --/u);
      assert.doesNotMatch(error.message, /npm run/u);
      return true;
    });
  }
  assert.deepEqual({ ...parseReleaseArgs([], { npm_config_comit: "x", npm_config_user_agent: "npm" }) }, {});
  const longer = { npm_config_commit_hooks: "false", npm_config_git_tag_version: "false", npm_config_save_exact: "true", npm_config_dry_run_all: "true" };
  assert.deepEqual({ ...parseFlags([], { commit: { type: "string" }, "dry-run": { type: "boolean" }, version: { type: "string" } }, longer) }, {});
  assert.deepEqual({ ...parseReleaseArgs(["--dry-run"], {}) }, { "dry-run": true });
});

test("a failed release restores the version bump only in an unchanged checkout", () => {
  const before = Object.fromEntries(["package.json", "package-lock.json", "CHANGELOG.md"]
    .map((file) => [file, readFileSync(resolve(REPO_ROOT, file), "utf8")]));
  const stagedDiff = `git diff --cached --name-status --no-renames -- ${Object.keys(before).join(" ")}`;
  const unchanged = {
    "git rev-parse HEAD": "parent-sha",
    "git symbolic-ref HEAD": "refs/heads/main",
    "git write-tree": "staged-tree",
    "git diff --name-only": "",
    [stagedDiff]: Object.keys(before).map((file) => `M\t${file}`).join("\n"),
  };
  const rollback = (changes, { tree } = { tree: "staged-tree" }) => {
    const prepared = { parent: "parent-sha", branch: "refs/heads/main", tree, before, bumped: before };
    const commands = [];
    const state = { ...unchanged, ...changes };
    rollbackVersionBump(prepared, { read: (command) => state[command], run: (command) => commands.push(command) });
    return commands;
  };
  assert.deepEqual(rollback({}), [
    "git restore --source=HEAD --staged --worktree package.json package-lock.json CHANGELOG.md",
  ]);
  for (const change of [
    { "git rev-parse HEAD": "other-sha" },
    { "git symbolic-ref HEAD": "refs/heads/other" },
    { "git write-tree": "other-tree" },
    { "git diff --name-only": "CHANGELOG.md" },
    { "git diff --name-only": undefined },
  ]) {
    assert.deepEqual(rollback(change), [], JSON.stringify(change));
  }
  const beforeStaging = (changes) => rollback({ [stagedDiff]: "", ...changes }, {});
  assert.equal(beforeStaging({}).length, 1);
  for (const change of [
    { "git rev-parse HEAD": "other-sha" },
    { "git symbolic-ref HEAD": "refs/heads/other" },
    { "git diff --name-only": undefined },
    { [stagedDiff]: undefined },
  ]) {
    assert.deepEqual(beforeStaging(change), [], `before staging: ${JSON.stringify(change)}`);
  }
});

test("a release needs at least one visible entry under Unreleased", () => {
  const older = "\n## [1.0.0] - 2026-01-01\n### Added\n\n- Old entry.\n";
  assert.equal(changelogProblem(`# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- New entry.\n${older}`), undefined);
  assert.equal(changelogProblem("## Unreleased\r\n- New entry.\r\n"), undefined);
  assert.equal(changelogProblem("## Unreleased\n\nPlain text.\n"), undefined);
  assert.equal(changelogProblem("## Unreleased\n\n<div style=\"visibility:hidden\"><span style=\"visibility:visible\">Visible entry.</span></div>\n"), undefined);
  assert.equal(changelogProblem("## Unreleased\n\n<h2 hidden>Ignored</h2>\n\n- New entry.\n"), undefined);
  assert.equal(changelogProblem(`## Unreleased\n\n<section>\n\n<h2 hidden>Ignored</h2>\n\n- New entry.\n${older}\n</section>\n`), undefined);
  assert.equal(changelogProblem(`## Unreleased\n\n- [Details][issue]\n${older}\n[issue]: https://example.org/\n`), undefined);
  assert.match(changelogProblem(`# Changelog\n${older}`), /no '## Unreleased'/u);
  for (const body of ["", "  \r\n", "  ### Fixed\n", "---\n", "[issue]: https://example.org/\n", "<!-- note -->\n",
    "<!--\n- Invisible\n-->\n", "- <!-- note -->\n", "- &nbsp;\n", "- <span hidden>Invisible</span>\n", "-\n",
    "<div hidden=\"until-found\">Invisible</div>\n", "<noscript>Fallback only</noscript>\n",
    "<script>document.body.textContent = 'Injected entry';</script>\n"]) {
    const empty = `## [Unreleased]\n\n${body}`;
    assert.match(changelogProblem(`${empty}${older}`), /no entries under Unreleased/u, body);
    assert.match(changelogProblem(empty), /no entries under Unreleased/u, body);
  }
  for (const hidden of ["<!--\n## Unreleased\n\n- Hidden\n-->\n", "```md\n## Unreleased\n\n- Example\n```\n",
    "<div hidden>\n\n## Unreleased\n\n- Hidden\n\n</div>\n"]) {
    assert.match(changelogProblem(`${hidden}${older}`), /no '## Unreleased'/u, hidden);
  }
});

test("dev packaging names the source state from before its own version bump", () => {
  const { version } = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  const nameFor = (initialStatus) => {
    let status = initialStatus;
    return basename(bumpAndName({
      capture: (_name, args) => (args[0] === "status" ? status : "abc1234"),
      run: () => { status = "M package.json"; },
    }));
  };
  assert.equal(nameFor(""), `specwright-${version}-gabc1234.vsix`);
  assert.equal(nameFor("M src/extension.ts"), `specwright-${version}-gabc1234-dirty.vsix`);
  assert.equal(
    basename(bumpAndName({ capture: () => { throw new Error("no git"); }, run: () => {} })),
    `specwright-${version}-gnogit.vsix`
  );
});

test("the dev packaging script starts when it is invoked", () => {
  const cwd = mkdtempSync(resolve(tmpdir(), "specwright-package-test-"));
  try {
    mkdirSync(resolve(cwd, "scripts"));
    for (const script of ["package-vsix.mjs", "release-artifact.mjs"]) {
      copyFileSync(resolve(REPO_ROOT, "scripts", script), resolve(cwd, "scripts", script));
    }
    // An unreadable package.json stops npm version, so nothing is ever packaged.
    writeFileSync(resolve(cwd, "package.json"), "{");
    const result = spawnSync(process.execPath, ["scripts/package-vsix.mjs"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /bumping patch version/u);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("release orchestration keeps artifact gates mandatory and ordered", () => {
  // Strip line comments so a commented-out gate cannot satisfy the assertions.
  const release = readFileSync(resolve(REPO_ROOT, "scripts", "release.mjs"), "utf8")
    .replace(/^\s*\/\/.*$/gmu, "");
  assert.equal(release.includes("skip-tests"), false);
  const ordered = [
    "runPipeline();",
    "commitRelease(next);",
    "rollbackVersionBump(prepared);",
    "packageAndTest(next, release);",
    "rollbackReleaseCommit(release);",
    "tagRelease(next, release);",
  ].map((needle) => release.indexOf(needle));
  assert.ok(ordered.every((index) => index >= 0));
  assert.match(release, /npm run verify:release -- --commit \$\{release\.sha\} --version \$\{newVersion\}/u);
  assert.deepEqual(ordered, [...ordered].sort((left, right) => left - right));
  assert.ok(release.indexOf('log("  git push origin main")') < release.indexOf("git push origin v${next}"));
  assert.doesNotMatch(release, /reset --hard/u);
  assert.equal(
    release.includes('--commit "$(git rev-parse v${next}^{})" --version ${next}'),
    true
  );
});

test("release gates preserve concurrent edits and commits and tag only the tested commit", async (t) => {
  const script = readFileSync(resolve(REPO_ROOT, "scripts", "release.mjs"), "utf8").replaceAll("\r\n", "\n");
  const npmVersionCommand = /^▸ \$ npm version --no-git-tag-version /mu;
  // npm version rewrites a whole JSON file, so a release must not depend on how the file was formatted.
  const reformatted = {
    "releases a package.json with an object on one line": { "package.json": (text) => text.replace('"scripts"', '"items": { "type": "string" },\n  "scripts"') },
    "releases JSON files without a trailing newline": { "package.json": (text) => text.trimEnd(), "package-lock.json": (text) => text.trimEnd() },
    "releases a package.json with an escaped letter": { "package.json": (text) => text.replace('"scripts"', '"author": "Ren\\u00e9",\n  "scripts"') },
    "releases a lock whose root version is behind": { "package-lock.json": (text) => text.replaceAll(/("name": "fixture",\s+"version": )"1\.0\.0"/gu, '$1"0.9.0"') },
  };
  const notesWithDuplicateDefinitions = '# Changelog\n\n[Docs]: /old\n[docs]: /current\n  "Docs"\n\n<!--\n## Unreleased\n-->\n\n## [Unreleased]\n\n- [Details](https://example.org/)\n';
  const releaseNotes = {
    "real Unreleased heading with LF": notesWithDuplicateDefinitions,
    "real Unreleased heading with CRLF": notesWithDuplicateDefinitions.replaceAll("\n", "\r\n"),
    "open dialog entry": "## [Unreleased]\n\n<dialog open>Visible note.</dialog>\n",
    "entry after a canvas fallback heading": "## [Unreleased]\n\n<div><canvas><h2>Fallback heading</h2></canvas></div>\n\n- Visible note.\n",
    "entry beside iframe fallback": "## [Unreleased]\n\n- <iframe>Fallback text</iframe> Visible note.\n",
  };
  const rejectedNotes = {
    "reference definition only": "## Unreleased\n\n[issue]: https://example.org/\n",
    "multiline comment only": "## Unreleased\n\n<!--\n- Hidden.\n-->\n",
    "invisible bullet only": "## Unreleased\n\n- &nbsp;\n",
    "fenced fake Unreleased heading": "```md\n## Unreleased\n\n- Example.\n```\n",
    "old entry under a wrapped heading": "## Unreleased\n\n<section>\n\n## [1.0.0]\n\n- Old.\n\n</section>\n",
    "HTML title only": "## Unreleased\n\n<title>Metadata</title>\n",
    "HTML datalist only": "## Unreleased\n\n<datalist><option>Metadata</option></datalist>\n",
    "closed dialog only": "## Unreleased\n\n<dialog>Not shown</dialog>\n\n## [1.0.0]\n\n- Old.\n",
    "closed popover only": "## Unreleased\n\n<div popover>Not shown</div>\n",
    "ruby fallback only": "## Unreleased\n\n<rp>Not shown</rp>\n",
    "canvas fallback only": "## Unreleased\n\n<div><canvas><span>Fallback text</span></canvas></div>\n",
    "iframe fallback only": "## Unreleased\n\n- <iframe>Fallback text</iframe>\n",
  };
  const changelogs = {
    ...rejectedNotes,
    ...releaseNotes,
    "dry run with invisible notes warns": rejectedNotes["invisible bullet only"],
    "empty-changelog": "## [Unreleased]\n",
    "dry run without an Unreleased section promises no insert": "# Changelog\n",
  };
  const released = { clean: "v1.0.1", "npm-clean": "v1.1.0", ...Object.fromEntries([...Object.keys(reformatted), ...Object.keys(releaseNotes)].map((name) => [name, "v1.0.1"])) };
  const npmArgs = {
    "npm-clean": ["release:minor"],
    "npm-dry-run": ["release:minor", "--", "--dry-run"],
    "npm-kept-flag": ["release", "--dry-run"],
    "npm-kept-joined": ["release", "--dryrun"],
    "npm-kept-upper": ["release"],
    "npm-kept-type": ["release", "--type", "minor", "--", "--dry-run"],
    "npm-kept-type-moved": ["release", "--", "--type=minor", "--dry-run"],
    "npm-kept-override": ["release:minor", "--type", "major"],
    "npm-kept-two": ["release:minor", "--dry-run", "--type", "minor"],
  };
  const untouched = {
    "equals-dry-run": { status: 0, output: /\(dry-run\)/u },
    "npm-dry-run": { status: 0, output: /\(dry-run\)[\s\S]*bumping 1\.0\.0 → 1\.1\.0/u },
    "npm-kept-flag": { status: 3, output: /^✗ npm kept npm_config_dry_run=true\. Remove it from before --, npm config and the environment, and add after --: --dry-run$/mu },
    "npm-kept-joined": { status: 3, output: /and add after --: --dry-run$/mu },
    "npm-kept-upper": { status: 3, output: /and add after --: --dry-run$/mu },
    "npm-kept-type": { status: 3, output: /and add after --: --type=(?:minor|<value>)$/mu },
    "npm-kept-type-moved": { status: 0, output: /\(dry-run\)[\s\S]*bumping 1\.0\.0 → 1\.1\.0/u },
    "npm-kept-override": { status: 3, output: /its own --type\. Remove it from before --, npm config and the environment\.$/mu },
    "npm-kept-two": { status: 3, output: /its own --type\. Remove them from .*, and add after --: --dry-run$/mu },
    "dry run without an Unreleased section promises no insert": { status: 0, output: /^(?![\s\S]*would insert)[\s\S]*no '## Unreleased'/u },
    "dry run with invisible notes warns": { status: 0, output: /would insert[\s\S]*no entries under Unreleased/u },
  };
  // Each edit is saved at the named moment, before the named step fails.
  const files = ["package.json", "package-lock.json", "CHANGELOG.md"];
  const edits = {};
  for (const file of files) {
    for (const step of ["bump", "add", "tree"]) edits[`unstaged ${file} edit, then ${step} fails`] = { file, mode: "unstaged", step, when: "npm version" };
    for (const mode of ["staged", "index only"]) edits[`${mode} ${file} edit, then bump fails`] = { file, mode, step: "bump", when: "npm version" };
    edits[`${file} removed from the index, then bump fails`] = { file, mode: "index removal", step: "bump", when: "after npm version" };
    for (const mode of ["unstaged", "staged", "index only"]) edits[`${mode} ${file} edit during npm version is not released`] = { file, mode, step: "none", when: "npm version" };
    edits[`${file} edit during git add is not released`] = { file, mode: "unstaged", step: "none", when: "git add" };
    edits[`${file} put back before git add is not released`] = { file, mode: "put back", step: "none", when: "git add" };
    edits[`${file} deleted during npm version is named`] = { file, mode: "deleted", step: "none", when: "npm version" };
  }
  edits["updated CHANGELOG.md removed from the index, then add fails"] = { file: "CHANGELOG.md", mode: "index removal", step: "add", when: "git add" };
  edits["CHANGELOG.md renamed in the index, then bump fails"] = { file: "CHANGELOG.md", mode: "index removal", movedTo: "old-changelog.md", step: "bump", when: "after npm version" };
  edits["package.json edit staged right after git add is not released"] = { file: "package.json", mode: "index only", step: "none", when: "git write-tree" };
  edits["package-lock.json cut short during git add is named"] = { file: "package-lock.json", mode: "cut short", step: "none", when: "git add" };
  edits["another file staged during npm version is not released"] = { file: "notes", mode: "staged", step: "none", when: "npm version" };
  edits["another file staged during git add is not released"] = { file: "notes", mode: "staged", step: "none", when: "git add" };
  edits["CHANGELOG.md edit right after the clean-tree check is not released"] = { file: "CHANGELOG.md", mode: "unstaged", step: "none", when: "git rev-parse --abbrev-ref HEAD" };
  const restore = "git restore --source=HEAD --staged --worktree package.json package-lock.json CHANGELOG.md";
  for (const change of [...Object.keys(released), ...Object.keys(untouched), ...Object.keys(rejectedNotes), ...Object.keys(edits), "empty-changelog", "bump", "bump-other-staged", "add", "tree", "locked", "lint", "hook", "fail", "unstaged", "staged", "commit", "switch", "before", "before-staged", "success-commit"]) await t.test(change, () => {
    const edit = edits[change] ?? (change === "bump-other-staged" ? { file: "notes", mode: "staged", when: "npm version" } : undefined);
    const step = edit?.step ?? (reformatted[change] || releaseNotes[change] || change.startsWith("dry run") ? "none" : change.replace("-other-staged", ""));
    const cwd = mkdtempSync(resolve(tmpdir(), "specwright-release-"));
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("config", "commit.gpgsign", "false");
      git("config", "tag.gpgSign", "false");
      git("config", "core.autocrlf", "false");
      mkdirSync(resolve(cwd, "scripts"));
      mkdirSync(resolve(cwd, "node_modules"));
      for (const name of ["marked", "jsdom"]) {
        symlinkSync(resolve(REPO_ROOT, "node_modules", name), resolve(cwd, "node_modules", name), "junction");
      }
      writeFileSync(resolve(cwd, ".gitignore"), "/node_modules/\n");
      const fixture = script.replace('  log(`$ ${cmd}`);', `$&
        if (cmd.startsWith("npm version")) {
          saveEdit(cmd);
          execSync(cmd, { cwd: REPO_ROOT, stdio: "ignore" });
          saveEdit("after npm version");
          if ("${step}" === "bump") throw new Error("npm version failed");
        }
        if (cmd.startsWith("git add package.json")) saveEdit(cmd);
        if (cmd.startsWith("git add package.json") && "${step}" === "add") throw new Error("git add failed");
        if (cmd.startsWith("git add package.json") && "${step}" === "locked") writeFileSync(resolve(REPO_ROOT, ".git", "index.lock"), "");
        if (cmd === "npm run lint" && "${step}" === "lint") throw new Error("lint failed");
        if (cmd.startsWith("git commit") && "${change}" === "hook") throw new Error("commit hook failed");
        if (cmd === "npm run test:coverage" && "${change}".startsWith("before")) {
          writeFileSync(CHANGELOG_PATH, "manual edit");
          if ("${change}" === "before-staged") run("git add CHANGELOG.md");
        }
        if (cmd.startsWith("npm run verify:release")) {
          if (["unstaged", "staged", "commit", "success-commit"].includes("${change}")) {
            writeFileSync(resolve(REPO_ROOT, "notes"), "keep me");
            if ("${change}" !== "unstaged") run("git add notes");
            if ("${change}".endsWith("commit")) {
              run('git commit -m "chore(release): v1.0.1"');
              writeFileSync(resolve(REPO_ROOT, ".git", "concurrent-head"), runCapture("git rev-parse HEAD"));
            }
          }
          if ("${change}" === "switch") run("git switch -c other");
          if (!["clean", "npm-clean", "equals-dry-run", "npm-dry-run", "npm-kept-type-moved", "empty-changelog", "switch", "success-commit"].includes("${change}") && ${step !== "none"}) throw new Error("gate failed");
        }
        if (cmd.startsWith("npm ")) return;
      `).replace("function runCapture(cmd) {", `function runCapture(cmd) {
        if (cmd === "git write-tree") saveEdit(cmd);
        if (cmd === "git write-tree" && "${step}" === "tree") throw new Error("git write-tree failed");
      `).replace(/(function tryCapture\(cmd\) \{\n\s*try \{\n)(.*)return (.*);\n/u, `$1$2const answer = $3;
        saveEdit(cmd);
        return answer;
      `) + `
        import { unlinkSync } from "node:fs";
        function saveEdit(cmd) {
          const edit = ${JSON.stringify(edit ?? null)};
          if (!edit || process.env.FIXTURE_RETRY || !cmd.startsWith(edit.when)) return;
          const path = resolve(REPO_ROOT, edit.file);
          const before = readFileSync(path, "utf8");
          if (edit.mode === "index removal") {
            if (edit.movedTo) {
              execSync("git mv -- " + edit.file + " " + edit.movedTo, { cwd: REPO_ROOT });
              writeFileSync(path, before);
            } else {
              execSync("git rm --cached -- " + edit.file, { cwd: REPO_ROOT });
            }
            writeFileSync(resolve(REPO_ROOT, ".git", "file-before-rollback"), before);
            return;
          }
          if (edit.mode === "deleted") return unlinkSync(path);
          if (edit.mode === "put back") return writeFileSync(path, execSync("git show HEAD:" + edit.file));
          if (edit.mode === "cut short") return writeFileSync(path, before.slice(0, 40));
          writeFileSync(path, edit.file.endsWith(".json") ? before.replace("{", '{ "mine": true,') : before + "- Mine.\\n");
          if (edit.mode !== "unstaged") execSync("git add " + edit.file, { cwd: REPO_ROOT });
          if (edit.mode === "index only") writeFileSync(path, before);
        }
      `;
      assert.equal(fixture.match(/saveEdit\(cmd\);/gu).length, 4);
      writeFileSync(resolve(cwd, "scripts/release.mjs"), fixture);
      copyFileSync(resolve(REPO_ROOT, "scripts", "release-artifact.mjs"), resolve(cwd, "scripts/release-artifact.mjs"));
      const scripts = { release: "node scripts/release.mjs", "release:minor": "node scripts/release.mjs --type minor" };
      writeFileSync(resolve(cwd, "package.json"), `${JSON.stringify({ name: "fixture", version: "1.0.0", scripts }, null, 2)}\n`);
      writeFileSync(resolve(cwd, "package-lock.json"), `${JSON.stringify({
        name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "1.0.0" }, "node_modules/same-version": { version: "1.0.0" } },
      }, null, 2)}\n`);
      writeFileSync(resolve(cwd, "CHANGELOG.md"), changelogs[change] ?? "## [Unreleased]\n\n- Entry.\n");
      for (const [file, reformat] of Object.entries(reformatted[change] ?? {})) {
        const text = readFileSync(resolve(cwd, file), "utf8");
        assert.notEqual(reformat(text), text);
        writeFileSync(resolve(cwd, file), reformat(text));
      }
      const [manifest, lock] = files.slice(0, 2).map((file) => JSON.parse(readFileSync(resolve(cwd, file), "utf8")));
      writeFileSync(resolve(cwd, "notes"), "initial");
      git("add", ".");
      git("commit", "-qm", "initial");
      const parent = git("rev-parse", "HEAD");
      const releaseArgs = ["scripts/release.mjs"];
      if (releaseNotes[change]) releaseArgs.push("--date=2026-12-28");
      if (change === "equals-dry-run" || change.startsWith("dry run")) releaseArgs.push("--type=minor", "--dry-run");
      const plan = npmArgs[change]
        ? spawnPlan("npm", ["run", ...npmArgs[change]])
        : { file: process.execPath, args: releaseArgs, shell: false };
      const result = spawnSync(plan.file, plan.args, {
        cwd,
        shell: plan.shell,
        encoding: "utf8",
        env: change === "npm-kept-upper" ? { ...process.env, NPM_CONFIG_DRY_RUN: "true" } : process.env,
      });
      if (rejectedNotes[change]) {
        assert.doesNotMatch(result.stdout, npmVersionCommand);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /no (?:entries under Unreleased|'## Unreleased')/u);
        assert.equal(git("status", "--porcelain"), "");
        assert.equal(git("rev-parse", "HEAD"), parent);
        assert.equal(git("tag"), "");
        return;
      }
      if (edits[change]) {
        if (edit.mode === "index removal") {
          assert.equal(result.status, 1, result.stderr);
          const staged = edit.movedTo ? `R100\t${edit.file}\t${edit.movedTo}` : `D\t${edit.file}`;
          assert.equal(git("diff", "--cached", "--name-status", "--find-renames"), staged);
          assert.equal(readFileSync(resolve(cwd, edit.file), "utf8"), readFileSync(resolve(cwd, ".git", "file-before-rollback"), "utf8"));
          assert.match(result.stderr, /Nothing was restored\./u);
        }
        const stagedFirst = edit.step === "none" && edit.when === "npm version" && ["staged", "index only"].includes(edit.mode);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, stagedFirst ? /✗ Index changed during version bump\./u : new RegExp(`Other changes in [^\\n]*${escapeRegex(edit.file)}`, "u"));
        assert.ok(result.stderr.includes(restore), result.stderr);
        assert.doesNotMatch(result.stderr, /^\s+at /mu);
        assert.equal(git("rev-parse", "HEAD"), parent);
        assert.equal(git("tag"), "");
        if (edit.mode === "index removal") return;
        if (edit.step === "none") {
          // npm itself fails without a package.json; every other case is stopped by the script.
          assert.equal(result.status, edit.mode === "deleted" && edit.file === "package.json" ? 1 : 2, result.stderr);
          const onDisk = resolve(cwd, edit.file);
          if (edit.mode === "deleted") assert.equal(existsSync(onDisk), false);
          else if (edit.mode === "put back") assert.equal(readFileSync(onDisk, "utf8").trim(), git("show", `HEAD:${edit.file}`));
          else if (edit.mode === "cut short") assert.equal(readFileSync(onDisk, "utf8").length, 40);
          else if (edit.mode !== "index only") assert.match(readFileSync(onDisk, "utf8"), /mine/iu);
          if (["staged", "index only"].includes(edit.mode)) assert.match(git("show", `:${edit.file}`), /mine/iu);
          git(...restore.split(" ").slice(1));
          assert.equal(git("status", "--porcelain"), edit.file === "notes" ? "M  notes" : "");
          if (edit.file === "notes") git("commit", "-qm", "notes");
          const retry = spawnSync(process.execPath, ["scripts/release.mjs"], { cwd, encoding: "utf8", env: { ...process.env, FIXTURE_RETRY: "1" } });
          assert.equal(retry.status, 0, retry.stderr);
          assert.equal(git("tag"), "v1.0.1");
          return;
        }
        if (edit.mode !== "index only") assert.match(readFileSync(resolve(cwd, edit.file), "utf8"), /mine/iu);
        if (edit.mode !== "unstaged") assert.match(git("show", `:${edit.file}`), /mine/iu);
        return;
      }
      if (change === "locked") {
        assert.equal(result.status, 1, result.stderr);
        const failures = [/✗ Command failed: git add/u, /^! Restore failed: fatal: .*index\.lock/mu].map((line) => result.stderr.search(line));
        assert.ok(failures[0] >= 0 && failures[0] < failures[1], result.stderr);
        assert.ok(result.stderr.includes(restore));
        assert.doesNotMatch(result.stderr, /^\s+at /mu);
        return;
      }
      if (change.startsWith("before")) {
        assert.equal(result.status, 2, result.stderr);
        assert.equal(readFileSync(resolve(cwd, "CHANGELOG.md"), "utf8"), "manual edit");
        assert.equal(git("rev-parse", "HEAD"), parent);
        assert.equal(git("tag"), "");
        return;
      }
      if (untouched[change]) {
        assert.doesNotMatch(result.stderr, /^✗.*npm run/mu);
        assert.equal(result.status, untouched[change].status, result.stderr);
        assert.match(result.stdout + result.stderr, untouched[change].output);
        assert.equal(git("status", "--porcelain"), "");
        assert.equal(git("rev-parse", "HEAD"), parent);
        assert.equal(git("tag"), "");
        return;
      }
      assert.equal(result.status, released[change] ? 0 : ["switch", "success-commit"].includes(change) ? 2 : 1, result.stderr);
      assert.equal(git("tag"), released[change] ?? "");
      if (released[change]) {
        assert.match(result.stdout, npmVersionCommand);
        assert.equal(git("rev-parse", `${released[change]}^{}`), git("rev-parse", "HEAD"));
      }
      if (releaseNotes[change]) {
        const newline = releaseNotes[change].includes("\r\n") ? "\r\n" : "\n";
        const committed = execFileSync("git", ["show", "HEAD:CHANGELOG.md"], { cwd, encoding: "utf8" });
        assert.equal(committed, releaseNotes[change].replace("## [Unreleased]", `## [Unreleased]${newline}${newline}## [1.0.1] - 2026-12-28`));
      }
      if (reformatted[change]) {
        manifest.version = lock.version = lock.packages[""].version = "1.0.1";
        assert.deepEqual([manifest, lock], files.slice(0, 2).map((file) => JSON.parse(git("show", `HEAD:${file}`))));
        assert.match(git("show", "HEAD:CHANGELOG.md"), /^## \[1\.0\.1\]/mu);
      }
      if (change === "bump-other-staged") {
        assert.equal(git("status", "--porcelain"), "M  notes");
        assert.match(readFileSync(resolve(cwd, "notes"), "utf8"), /mine/iu);
      }
      if (["empty-changelog", "bump", "add", "tree", "lint", "hook", "fail"].includes(change)) {
        assert.equal(git("status", "--porcelain"), "", change);
        assert.equal(git("rev-parse", "HEAD"), parent);
      }
      if (["unstaged", "staged", "commit", "success-commit"].includes(change)) {
        assert.equal(readFileSync(resolve(cwd, "notes"), "utf8"), "keep me");
        assert.equal(git("diff", "--cached", "--name-only"), change === "staged" ? "notes" : "");
        if (change.endsWith("commit")) {
          assert.equal(git("rev-parse", "HEAD"), readFileSync(resolve(cwd, ".git", "concurrent-head"), "utf8"));
        }
        assert.equal(git("rev-list", "--count", "HEAD"), change.endsWith("commit") ? "3" : "2");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

test("release dry run uses an explicit validated changelog date", () => {
  const output = execFileSync(process.execPath, [
    "scripts/release.mjs", "--version", "9999.0.0", "--date", "2026-10-11", "--dry-run",
  ], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(output, /would insert '## \[9999\.0\.0\] - 2026-10-11'/u);
});

test("invalid release dates fail before version or changelog changes", () => {
  const files = ["package.json", "package-lock.json", "CHANGELOG.md"];
  const before = files.map((name) => readFileSync(resolve(REPO_ROOT, name), "utf8"));
  for (const date of ["2026-02-30", "2026-2-3", undefined]) {
    const args = ["scripts/release.mjs", "--version", "9999.0.0", "--date"];
    if (date !== undefined) args.push(date);
    const result = spawnSync(process.execPath, args, { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(result.status, 3);
    assert.match(result.stderr, date === undefined ? /'--date <value>' argument missing/u : /--date must be a valid YYYY-MM-DD date/u);
    assert.doesNotMatch(result.stdout, /bumping|\$ npm version/u);
  }
  assert.deepEqual(files.map((name) => readFileSync(resolve(REPO_ROOT, name), "utf8")), before);
});

test("workflow policy parses discovered YAML semantics", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "specwright-workflow-test-"));
  const checkout = "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683";
  const setupNode = "actions/setup-node@0a44ba7841725637a19e28fa30b79a866c81b0a6";
  const write = (filename, source) => writeFileSync(resolve(directory, filename), source);
  const failure = (source, message, filename = "invalid.yaml") => {
    write(filename, source);
    assert.throws(() => assertWorkflowSupplyPolicy(workflowSources(directory)), message);
    rmSync(resolve(directory, filename), { force: true });
  };
  try {
    write("local.yml", `name: Local
defaults: &readOnly { contents: read }
permissions: { <<: *readOnly }
jobs:
  local:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - { uses: "./local-action" }
`);
    write("semantic.yaml", `name: Semantic
permissions:
  contents: read
"jobs":
  "node":
    runs-on: ubuntu-latest
    "timeout-minutes": 1
    steps:
      - uses : "${checkout}" # v4.2.2
      - uses : "${setupNode}" # v4.0.4
        with: { node-version-file: .node-version }
      - uses: acme/example/action-path@0123456789abcdef0123456789abcdef01234567 # v1.2.3
      - run: >-
          npm test
`);
    assert.equal(workflowSources(directory).size, 2);
    assertWorkflowSupplyPolicy(workflowSources(directory));

    failure(`name: Docker
permissions: { contents: read }
jobs:
  job: { runs-on: ubuntu-latest, timeout-minutes: 1, steps: [{ uses: docker://alpine:3.20 }] }
`, /must use an immutable commit SHA/u);
    failure(`name: Mutable
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: "actions/checkout@v4" # v4
`, /must use an immutable commit SHA/u);
    failure(`name: Missing comment
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout}
`, /must name its version/u);
    failure(`name: Timeout
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    steps: [{ uses: ./local-action }]
`, /needs a timeout/u);
    failure(`name: Traversal
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps: [{ uses: ./../outside }]
`, /normalized repository-local action/u);
    failure(`name: Detached comment
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout}
      # uses: ${checkout} # v4.2.2
      - uses: ${setupNode} # v4.0.4
        with: { node-version-file: .node-version }
      - run: npm test
`, /must name its version on its uses line/u);
    failure(`name: Duplicate action comment
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout} # v4.2.2
      - uses: ${checkout}
      - uses: ${setupNode} # v4.0.4
        with: { node-version-file: .node-version }
      - run: npm test
`, /must name its version on its uses line/u);
    failure(`name: Block scalar decoy
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout}
        run: |
          uses: ${checkout} # v4.2.2
      - uses: ${setupNode} # v4.0.4
        with: { node-version-file: .node-version }
      - run: npm test
`, /must name its version on its uses line/u);
    failure(`name: Package runner
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout} # v4.2.2
      - run: corepack pnpm test
`, /must check out before setting up Node/u);
    failure(`name: Permissions
permissions: { contents: read }
jobs:
  promote:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    permissions: write-all
    steps: [{ uses: ./local-action }]
`, /ci.yml: promote must use its approved permissions/u, "ci.yml");
    failure(`name: Merged permissions
permissions: { contents: read }
jobs:
  job:
    <<: { permissions: write-all }
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps: [{ uses: ./local-action }]
`, /has no approved job permissions/u);
    failure(`name: Merged mutable action
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - <<: { uses: actions/checkout@v4 }
`, /must use an immutable commit SHA/u);
    failure(`name: Duplicate permissions
permissions: { contents: read }
permissions: write-all
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps: [{ uses: ./local-action }]
`, /duplicat(?:e|ed) mapping key/u);
    failure(`name: Comment only
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout} # v4.2.2
      # - uses: ${setupNode} # v4.0.4
      - run: npm test
`, /must check out before setting up Node/u);
    failure(`name: Wrong order
permissions: { contents: read }
jobs:
  job:
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - uses: ${checkout} # v4.2.2
      - run: npm test
      - uses: ${setupNode} # v4.0.4
        with: { node-version-file: .node-version }
`, /must set up Node before running it/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CI builds the candidate after its gates and promotes it without rebuilding", () => {
  const workflows = workflowSources();
  const workflow = workflows.get("ci.yml");
  assert.ok(workflow, "missing ci.yml");
  // Normalized so the mutation probes below can splice on their "\n" anchors after a CRLF checkout.
  const dependabot = readFileSync(resolve(REPO_ROOT, ".github", "dependabot.yml"), "utf8").replaceAll("\r\n", "\n");
  const packageJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  assertWorkflowSupplyPolicy(workflows);
  assertDependencyAutomation(dependabot);
  assertCiQualityNodeMatrix(workflow);
  assert.equal(packageJson.devDependencies["js-yaml"], "5.4.3");
  assert.equal(readFileSync(resolve(REPO_ROOT, ".node-version"), "utf8").trim(), "26.15.1");
  assert.match(readFileSync(resolve(REPO_ROOT, ".devcontainer", "Dockerfile"), "utf8"), /^FROM node:26\.15\.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214$/mu);
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("package-ecosystem: github-actions", "package-ecosystem: pip")),
    /github-actions updates must run weekly/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("version: 2", "version: 1")),
    /must use version 2/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("dependency-type: production", "dependency-type: direct")),
    /production and development groups/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("groups:\n", "open-pull-requests-limit: 0\n    groups:\n")),
    /must omit open-pull-requests-limit or use a positive integer/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("groups:\n", "<<: { open-pull-requests-limit: 0 }\n    groups:\n")),
    /must omit open-pull-requests-limit or use a positive integer/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("groups:\n", "open-pull-requests-limit: \"0\"\n    groups:\n")),
    /must omit open-pull-requests-limit or use a positive integer/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("groups:\n", "open-pull-requests-limit: 1.5\n    groups:\n")),
    /must omit open-pull-requests-limit or use a positive integer/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("labels:\n", "ignore:\n      - dependency-name: \"*\"\n    labels:\n")),
    /cannot ignore every dependency/u
  );
  assert.throws(
    () => assertDependencyAutomation(dependabot.replace("labels:\n", "ignore:\n      - dependency-name: \"**\"\n    labels:\n")),
    /cannot ignore every dependency/u
  );
  assert.throws(
    () => assertCiQualityNodeMatrix(workflow.replace("file: .github/node-version-24", "file: .github/node-version-22")),
    assert.AssertionError
  );
  assert.throws(
    () => assertCiQualityNodeMatrix(workflow.replace("node-version-file: ${{ matrix.node.file }}", "node-version: 24.21.0\n          node-version-file: ${{ matrix.node.file }}")),
    assert.AssertionError
  );
  assert.match(workflow, /package:\r?\n[\s\S]*?needs: \[quality, integration\]/u);
  assert.match(workflow, /run: npm run package:release[\s\S]*?run: xvfb-run -a npm run test:vsix:built[\s\S]*?run: npm run verify:release/u);
  assert.match(workflow, /name: specwright-\$\{\{ github\.sha \}\}[\s\S]*?retention-days: 90/u);

  const noTag = "if: ${{ !startsWith(github.ref, 'refs/tags/v') }}";
  for (const job of ["quality", "integration", "package"]) {
    assert.equal(yamlJob(workflow, job).split(/\r?\n/u).map((line) => line.trim()).includes(noTag), true);
  }

  const promotion = yamlJob(workflow, "promote");
  assert.equal(
    promotion.split(/\r?\n/u).map((line) => line.trim())
      .includes("if: startsWith(github.ref, 'refs/tags/v')"),
    true
  );
  assert.doesNotMatch(promotion, /^\s+needs:/mu);
  assertImmutablePromotion(promotion, packageJson.scripts);
  const packagingMutation = promotion.replace(
    "node scripts/release-artifact.mjs --verify",
    "npm run package:vsix\n          node scripts/release-artifact.mjs --verify"
  );
  assert.throws(
    () => assertImmutablePromotion(packagingMutation, packageJson.scripts),
    /promotion invokes package:vsix/u
  );
  assert.match(promotion, /actions: read\r?\n\s+contents: read\r?\n\s+id-token: write\r?\n\s+attestations: write/u);
  assert.match(promotion, /\/actions\/workflows\/ci\.yml\/runs/u);
  assert.match(promotion, /event=push[\s\S]*?head_sha="\$COMMIT"/u);
  assert.doesNotMatch(promotion, /\.path\s*==/u);
  assert.match(promotion, /uses: actions\/download-artifact@[0-9a-f]{40} # v4\.3\.0[\s\S]*?github-token:[\s\S]*?run-id:/u);
  assert.match(promotion, /--commit "\$COMMIT" --version "\$VERSION"/u);
  assert.match(
    promotion,
    /uses: actions\/attest-build-provenance@[0-9a-f]{40} # v2\.2\.2\r?\n\s+with:\r?\n\s+subject-path:/u
  );
  assert.match(promotion, /name: specwright-\$\{\{ github\.ref_name \}\}[\s\S]*?retention-days: 90/u);

  const ignore = readFileSync(resolve(REPO_ROOT, ".vscodeignore"), "utf8");
  const excluded = new Set(ignore.split(/\r?\n/u));
  for (const pattern of ["packages/**", ".specwright-*/**", "playwright-report/**",
    "dist/*.vsix", "dist/*.vsix.sha256", "dist/*.artifact-set.json", "dist/*.sbom.cdx.json"]) {
    assert.ok(excluded.has(pattern), `Missing VSIX exclusion for ${pattern}`);
  }
  assert.match(ignore, /^\.node-version$/mu);
  assert.match(ignore, /^\*\*\/\*\.map$/mu);
});

test("compatibility record matches the lockfile, README, and exact CI hosts", () => {
  const record = readFileSync(resolve(REPO_ROOT, "docs", "compatibility.md"), "utf8");
  const rows = new Map(record.split(/\r?\n/u)
    .filter((line) => line.startsWith("|") && line.includes("`") && !line.includes("---"))
    .map((line) => {
      const [, component, version] = line.split("|").map((value) => value.trim());
      return [component.replaceAll("`", ""), /`([^`]+)`/u.exec(version)?.[1]];
    }));
  const minimum = rows.get("VS Code declared minimum");
  const current = rows.get("VS Code pinned current target");
  const playwright = rows.get("@playwright/test");
  const playwrightBdd = rows.get("playwright-bdd");
  assert.ok(minimum && current && playwright && playwrightBdd);

  const packageJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
  const lockfile = JSON.parse(readFileSync(resolve(REPO_ROOT, "package-lock.json"), "utf8"));
  assert.equal(/^[~^]?(\d+\.\d+\.\d+)/u.exec(packageJson.engines.vscode)?.[1], minimum);
  assert.equal(lockfile.packages["node_modules/@playwright/test"].version, playwright);
  assert.equal(lockfile.packages["node_modules/playwright-bdd"].version, playwrightBdd);

  const workflow = readFileSync(resolve(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const hosts = [...workflow.matchAll(/^\s+vscode: (\S+)$/gmu)].map((match) => match[1]);
  assert.deepEqual(hosts.sort(), [minimum, current, current, current].sort());
  assert.doesNotMatch(workflow, /^\s+vscode: (?:stable|minimum)$/gmu);

  const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf8");
  const gettingStarted = readFileSync(resolve(REPO_ROOT, "docs", "getting-started.md"), "utf8");
  assert.match(readme, /\[compatibility record\]\(docs\/compatibility\.md\)/u);
  assert.equal(readme.includes(`VS Code declares \`${minimum}\``), true);
  assert.doesNotMatch(readme, /\d+\.\d+\.x|current stable/u);
  assert.match(gettingStarted, /\[exact compatibility record\]\(compatibility\.md\)/u);
  assert.equal(gettingStarted.includes(`declared minimum is ${minimum}.`), true);

  const development = readFileSync(resolve(REPO_ROOT, "docs", "development.md"), "utf8");
  assert.match(development, /--commit "\$\(git rev-parse v0\.1\.1\^\{\}\)" \\\r?\n\s+--version 0\.1\.1/u);
});
