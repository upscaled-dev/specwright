import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_SCHEMA, load, mergeTag } from "js-yaml";
import test from "node:test";
import {
  artifactSet,
  assertRequiredSbomComponents,
  assertReleaseSource,
  assertPackageContents,
  listedPackageFiles,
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
    "regexp-match-indices", "regexp-tree",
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

test("packaged Jira search retains the worker, panel and MiniSearch license", () => {
  const inventory = JSON.parse(readFileSync(resolve(REPO_ROOT, "scripts", "package-contents.json"), "utf8"));
  for (const file of ["dist/project-search.js", "dist/project-search-worker.js"]) {
    assert.ok(inventory.includes(file), `package inventory is missing ${file}`);
  }
  const license = readFileSync(resolve(REPO_ROOT, "node_modules", "minisearch", "LICENSE.txt"), "utf8").trim();
  const notices = readFileSync(resolve(REPO_ROOT, "THIRD_PARTY_LICENSES.md"), "utf8");
  assert.ok(notices.replaceAll(/\s+/gu, " ").includes(license.replaceAll(/\s+/gu, " ")));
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
    for (const name of ["@babel/parser", "@cucumber/cucumber-expressions", "@cucumber/tag-expressions", "@vscode/codicons", "marked", "minisearch"]) {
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

test("spawnPlan shells only npm and npx on Windows and quotes whitespace", () => {
  assert.deepEqual(spawnPlan("git", ["rev-parse", "HEAD"], "win32"), {
    file: "git",
    args: ["rev-parse", "HEAD"],
    shell: false,
  });
  assert.deepEqual(spawnPlan("npx", ["vsce", "package", "--out", "C:\\a dir\\x.vsix"], "win32"), {
    file: "npx",
    args: ["vsce", "package", "--out", "\"C:\\a dir\\x.vsix\""],
    shell: true,
  });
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

test("release orchestration keeps artifact gates mandatory and ordered", () => {
  // Strip line comments so a commented-out gate cannot satisfy the assertions.
  const release = readFileSync(resolve(REPO_ROOT, "scripts", "release.mjs"), "utf8")
    .replace(/^\s*\/\/.*$/gmu, "");
  assert.equal(release.includes("skip-tests"), false);
  const ordered = [
    "runPipeline();",
    "commitRelease(next);",
    "packageAndTest();",
    "rollbackReleaseCommit(release);",
    "tagRelease(next, release);",
  ].map((needle) => release.indexOf(needle));
  assert.ok(ordered.every((index) => index >= 0));
  assert.deepEqual(ordered, [...ordered].sort((left, right) => left - right));
  assert.ok(release.indexOf('log("  git push origin main")') < release.indexOf("git push origin v${next}"));
  assert.doesNotMatch(release, /reset --hard/u);
  assert.equal(
    release.includes('--commit "$(git rev-parse v${next}^{})" --version ${next}'),
    true
  );
});

test("release gates preserve concurrent edits and commits and tag only the tested commit", () => {
  const script = readFileSync(resolve(REPO_ROOT, "scripts", "release.mjs"), "utf8");
  for (const change of ["clean", "fail", "unstaged", "staged", "commit", "switch", "before", "before-staged", "success-commit"]) {
    const cwd = mkdtempSync(resolve(tmpdir(), "specwright-release-"));
    const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("config", "commit.gpgsign", "false");
      git("config", "tag.gpgSign", "false");
      mkdirSync(resolve(cwd, "scripts"));
      const fixture = script.replace('  log(`$ ${cmd}`);', `
        if (cmd === "npm run test:coverage" && "${change}".startsWith("before")) {
          writeFileSync(CHANGELOG_PATH, "manual edit");
          if ("${change}" === "before-staged") run("git add CHANGELOG.md");
        }
        if (cmd === "npm run verify:release") {
          if (["unstaged", "staged", "commit", "success-commit"].includes("${change}")) {
            writeFileSync(resolve(REPO_ROOT, "notes"), "keep me");
            if ("${change}" !== "unstaged") run("git add notes");
            if ("${change}".endsWith("commit")) {
              run('git commit -m "chore(release): v1.0.1"');
              writeFileSync(resolve(REPO_ROOT, ".git", "concurrent-head"), runCapture("git rev-parse HEAD"));
            }
          }
          if ("${change}" === "switch") run("git switch -c other");
          if (!["clean", "switch", "success-commit"].includes("${change}")) throw new Error("gate failed");
        }
        if (cmd.startsWith("npm ")) return;
      `);
      writeFileSync(resolve(cwd, "scripts/release.mjs"), fixture);
      writeFileSync(resolve(cwd, "package.json"), '{"version":"1.0.0"}');
      writeFileSync(resolve(cwd, "package-lock.json"), "{}");
      writeFileSync(resolve(cwd, "CHANGELOG.md"), "## [Unreleased]\n");
      writeFileSync(resolve(cwd, "notes"), "initial");
      git("add", ".");
      git("commit", "-qm", "initial");
      const parent = git("rev-parse", "HEAD");
      const result = spawnSync(process.execPath, ["scripts/release.mjs"], { cwd, encoding: "utf8" });
      if (change.startsWith("before")) {
        assert.equal(result.status, 2, result.stderr);
        assert.equal(readFileSync(resolve(cwd, "CHANGELOG.md"), "utf8"), "manual edit");
        assert.equal(git("rev-parse", "HEAD"), parent);
        assert.equal(git("tag"), "");
        continue;
      }
      assert.equal(result.status, change === "clean" ? 0 : ["switch", "success-commit"].includes(change) ? 2 : 1, result.stderr);
      assert.equal(git("tag"), change === "clean" ? "v1.0.1" : "");
      if (change === "clean") assert.equal(git("rev-parse", "v1.0.1^{}"), git("rev-parse", "HEAD"));
      if (change === "fail") assert.equal(git("rev-parse", "HEAD"), parent);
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
  }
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
    assert.match(result.stderr, /--date must be a valid YYYY-MM-DD date/u);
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
