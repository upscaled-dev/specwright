#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const PACKAGE_PATH = resolve(REPO_ROOT, "package.json");
const CONTENTS_PATH = resolve(SCRIPT_DIR, "package-contents.json");
const VSCE_PATH = resolve(REPO_ROOT, "node_modules", "@vscode", "vsce", "vsce");
const DIST_DIR = resolve(REPO_ROOT, "dist");
const REQUIRED_SBOM_COMPONENTS = [
  "@babel/parser", "@cucumber/cucumber-expressions", "@cucumber/tag-expressions", "@vscode/codicons", "marked", "minisearch", "re2js",
];

// git resolves to git.exe and spawns directly on every platform. npm is a .cmd shim
// on Windows, which Node refuses to spawn without a shell (EINVAL since the
// CVE-2024-27980 patch), so pass npm fixed arguments only. vsce takes checkout paths,
// and cmd.exe expands % even inside quotes, so it runs from its own entry point.
export function spawnPlan(name, args, platform = process.platform) {
  if (name === "vsce") {
    return { file: process.execPath, args: [VSCE_PATH, ...args], shell: false };
  }
  return { file: name, args, shell: platform === "win32" && name === "npm" };
}

export function capture(name, args) {
  const plan = spawnPlan(name, args);
  return execFileSync(plan.file, plan.args, {
    cwd: REPO_ROOT,
    shell: plan.shell,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

export function run(name, args) {
  const plan = spawnPlan(name, args);
  execFileSync(plan.file, plan.args, { cwd: REPO_ROOT, shell: plan.shell, stdio: "inherit" });
}

export async function packageVsix(outPath) {
  run("vsce", ["package", "--no-dependencies", "--out", outPath]);
  const { checkVsixSize } = await import("./vsix-size.mjs");
  await checkVsixSize(outPath);
}

export function listedPackageFiles(output) {
  return output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).sort();
}

export function assertPackageContents(actual, expected) {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  const missing = [...expectedSet].filter((file) => !actualSet.has(file)).sort();
  const unexpected = [...actualSet].filter((file) => !expectedSet.has(file)).sort();
  if (missing.length === 0 && unexpected.length === 0) {
    return;
  }

  const details = [
    ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
    ...(unexpected.length > 0 ? [`unexpected: ${unexpected.join(", ")}`] : []),
  ];
  throw new Error(`VSIX package contents changed (${details.join("; ")})`);
}

export function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function assertRequiredSbomComponents(sbom) {
  const components = Array.isArray(sbom?.components) ? sbom.components : [];
  const names = new Set(components
    .filter((component) => component && typeof component === "object")
    .map((component) => component.name)
    .filter((name) => typeof name === "string")
  );
  const missing = REQUIRED_SBOM_COMPONENTS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Release SBOM missing required components: ${missing.join(", ")}`);
  }
}

export function productionSbom() {
  // npm's omit flag drops Marked because it is also in VSCE's dependency tree.
  const sbom = JSON.parse(capture("npm", ["sbom", "--package-lock-only", "--sbom-format", "cyclonedx"]));
  const components = sbom.components.filter(({ scope }) => scope === "required");
  const refs = new Set([sbom.metadata.component["bom-ref"], ...components.map((component) => component["bom-ref"])]);
  const dependencies = sbom.dependencies.filter(({ ref }) => refs.has(ref)).map((dependency) => ({
    ...dependency,
    dependsOn: dependency.dependsOn.filter((ref) => refs.has(ref)),
  }));
  const production = { ...sbom, components, dependencies };
  assertRequiredSbomComponents(production);
  return production;
}

export function artifactSet({ packageJson, commit, vsixPath, digest, sbomPath, sbomDigest }) {
  return {
    schemaVersion: 2,
    source: {
      repository: packageJson.repository?.url ?? "",
      commit,
    },
    components: [
      {
        kind: "vscode-extension",
        id: `${packageJson.publisher}.${packageJson.name}`,
        version: packageJson.version,
        artifact: {
          file: basename(vsixPath),
          sha256: digest,
        },
        sbom: {
          file: basename(sbomPath),
          sha256: sbomDigest,
        },
      },
    ],
  };
}

export function assertReleaseSource(status, commit) {
  if (!commit || commit === "unknown") {
    throw new Error("Release artifacts require a Git commit");
  }
  if (status.trim() !== "") {
    throw new Error("Release artifacts require a clean Git worktree; use package:vsix for development builds");
  }
  return commit;
}

export function pathsFor(version, requestedPath) {
  // A relative --out must anchor to the repo root: vsce runs with cwd REPO_ROOT,
  // so resolving against process.cwd() would split the package and checksum steps.
  const vsixPath = requestedPath
    ? resolve(REPO_ROOT, requestedPath)
    : resolve(DIST_DIR, `specwright-${version}.vsix`);
  const stem = vsixPath.endsWith(".vsix") ? vsixPath.slice(0, -5) : vsixPath;
  return {
    vsixPath,
    checksumPath: `${vsixPath}.sha256`,
    sbomPath: `${stem}.sbom.cdx.json`,
    manifestPath: `${stem}.artifact-set.json`,
  };
}

function expectedContents() {
  return JSON.parse(readFileSync(CONTENTS_PATH, "utf8")).sort();
}

function releaseCommit() {
  const commit = capture("git", ["rev-parse", "HEAD"]);
  const status = capture("git", ["status", "--porcelain", "--untracked-files=all"]);
  return assertReleaseSource(status, commit);
}

function checksumRecord(digest, vsixPath) {
  return `${digest}  ${basename(vsixPath)}`;
}

export function verifyReleaseArtifact(vsixPath, expected = {}) {
  const checksum = readFileSync(`${vsixPath}.sha256`, "utf8").replace(/\r?\n$/u, "");
  const actual = sha256(vsixPath);
  if (checksum !== checksumRecord(actual, vsixPath)) {
    const [expectedDigest] = checksum.split(/\s+/u, 1);
    if (expectedDigest === actual) {
      throw new Error(`VSIX checksum mismatch: expected a single checksum record naming ${JSON.stringify(basename(vsixPath))}`);
    }
    throw new Error(`VSIX checksum mismatch: expected ${expectedDigest || "missing"}, received ${actual}`);
  }
  const stem = vsixPath.endsWith(".vsix") ? vsixPath.slice(0, -5) : vsixPath;
  const manifest = JSON.parse(readFileSync(`${stem}.artifact-set.json`, "utf8"));
  if (manifest.schemaVersion !== 2) {
    throw new Error(`Unsupported artifact-set schema: expected 2, received ${manifest.schemaVersion ?? "missing"}`);
  }
  const component = manifest.components?.find((entry) => entry.kind === "vscode-extension");
  const recorded = component?.artifact?.sha256;
  if (recorded !== actual || component?.artifact?.file !== basename(vsixPath)) {
    throw new Error(`Artifact-set manifest checksum mismatch: expected ${recorded ?? "missing"}, received ${actual}`);
  }
  if (expected.commit && manifest.source?.commit !== expected.commit) {
    throw new Error(`Artifact-set commit mismatch: expected ${expected.commit}, received ${manifest.source?.commit ?? "missing"}`);
  }
  if (expected.version && component?.version !== expected.version) {
    throw new Error(`Artifact-set version mismatch: expected ${expected.version}, received ${component?.version ?? "missing"}`);
  }
  const sbomFile = component?.sbom?.file;
  const sbomPath = resolve(dirname(vsixPath), sbomFile ?? "");
  const sbomDigest = component?.sbom?.sha256;
  if (!sbomFile || sbomFile !== basename(sbomFile) || !sbomDigest || sha256(sbomPath) !== sbomDigest) {
    throw new Error("Artifact-set SBOM checksum mismatch");
  }
  assertRequiredSbomComponents(JSON.parse(readFileSync(sbomPath, "utf8")));
  return actual;
}

export async function createReleaseArtifact(requestedPath) {
  const packageJson = JSON.parse(readFileSync(PACKAGE_PATH, "utf8"));
  const paths = pathsFor(packageJson.version, requestedPath);
  const commit = releaseCommit();
  mkdirSync(dirname(paths.vsixPath), { recursive: true });

  const listed = listedPackageFiles(capture("vsce", ["ls", "--no-dependencies"]));
  assertPackageContents(listed, expectedContents());
  console.log(`package contents: ${listed.length} expected files`);

  // The artifact set is all-or-nothing: a failure mid-write must not leave a
  // VSIX without its checksum and manifest, or --verify and the smoke test
  // start from a half-built dist.
  try {
    await packageVsix(paths.vsixPath);
    const digest = sha256(paths.vsixPath);
    const sbom = productionSbom();
    writeFileSync(paths.sbomPath, `${JSON.stringify(sbom, null, 2)}\n`);
    const sbomDigest = sha256(paths.sbomPath);
    writeFileSync(paths.checksumPath, `${checksumRecord(digest, paths.vsixPath)}\n`);
    writeFileSync(
      paths.manifestPath,
      `${JSON.stringify(artifactSet({
        packageJson,
        commit,
        vsixPath: paths.vsixPath,
        digest,
        sbomPath: paths.sbomPath,
        sbomDigest,
      }), null, 2)}\n`
    );
    console.log(`sha256: ${digest}`);
  } catch (error) {
    for (const partial of [paths.vsixPath, paths.sbomPath, paths.checksumPath, paths.manifestPath]) {
      rmSync(partial, { force: true });
    }
    throw error;
  }

  console.log(`release artifact: ${paths.vsixPath}`);
  return paths;
}

// Node resolves symlinks in import.meta.url but not in process.argv.
export function isEntryPoint(moduleUrl) {
  const invoked = process.argv[1];
  return Boolean(invoked) && existsSync(invoked) && realpathSync(invoked) === realpathSync(fileURLToPath(moduleUrl));
}

function settingName(name) {
  return name.toLowerCase().replaceAll(/[-_]/gu, "");
}

// npm keeps a flag given before `--`, or set in its config, and exposes it only as
// npm_config_<name>. It leaves the case and separators as they were written.
function refuseKeptFlags(argv, options, env) {
  const kept = Object.entries(env).flatMap(([setting, value]) => {
    const spelling = /^npm_config_(.+)$/iu.exec(setting)?.[1] ?? "";
    const name = Object.keys(options).find((option) => settingName(option) === settingName(spelling));
    return name ? [{ setting, name, value }] : [];
  });
  if (kept.length === 0) return;

  const settings = kept.map(({ setting, value }) => `${setting}=${value}`).join(", ");
  const notes = new Set();
  const flags = new Set();
  for (const { name, value } of kept) {
    // The script would refuse a second copy of a flag, so do not ask for one.
    if (argv.some((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`))) {
      notes.add(` The script already receives its own --${name}.`);
    } else {
      // For `--date 2026-10-11` npm records "true" and passes the value on separately.
      flags.add(options[name].type === "boolean" ? `--${name}` : `--${name}=${value === "true" ? "<value>" : value}`);
    }
  }
  // Name only the flags to add: a full command could drop one the person already typed after --.
  const addition = flags.size > 0 ? `, and add after --: ${[...flags].join(" ")}` : ".";
  throw new Error(`npm kept ${settings}.${[...notes].join("")} Remove ${kept.length > 1 ? "them" : "it"} from before --, npm config and the environment${addition}`);
}

function parseStrictly(config) {
  try {
    return parseArgs(config);
  } catch (error) {
    // Node adds hints about positional arguments, which these scripts refuse too.
    throw new TypeError(error.message.split(/\.\s/u, 1)[0]);
  }
}

export function parseFlags(argv, options, env = process.env) {
  refuseKeptFlags(argv, options, env);

  const { values, positionals: [stray], tokens } = parseStrictly({ args: argv, options, allowPositionals: true, tokens: true });
  if (stray !== undefined) {
    throw new TypeError(`Unexpected argument '${stray}'. With npm, add after --: --<flag> ${stray}`);
  }
  const names = tokens.map(({ name }) => name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated) {
    throw new Error(`--${repeated} was given more than once`);
  }
  return values;
}

export function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function parseArtifactArgs(argv) {
  const values = parseFlags(argv, {
    verify: { type: "boolean" },
    out: { type: "string" },
    commit: { type: "string" },
    version: { type: "string" },
  });
  // An unset shell variable must not switch off the commit or version check.
  const empty = Object.keys(values).find((name) => values[name] === "");
  if (empty) {
    throw new Error(`--${empty} needs a value`);
  }
  const binding = ["commit", "version"].find((name) => values[name] !== undefined);
  if (!values.verify && binding) {
    throw new Error(`--${binding} requires --verify`);
  }
  return values;
}

async function main() {
  const { verify, out: requestedPath, commit, version } = parseArtifactArgs(process.argv.slice(2));
  const packageJson = JSON.parse(readFileSync(PACKAGE_PATH, "utf8"));
  const { vsixPath } = pathsFor(packageJson.version, requestedPath);
  if (verify) {
    const digest = verifyReleaseArtifact(vsixPath, { commit, version });
    console.log(`verified sha256: ${digest} (commit ${commit ?? "not checked"}, version ${version ?? "not checked"})`);
    return;
  }
  await createReleaseArtifact(requestedPath);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
