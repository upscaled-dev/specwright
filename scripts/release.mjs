#!/usr/bin/env node
// Release script: bump version, update CHANGELOG, run pipeline, package .vsix,
// commit, and tag. Stops before pushing — you push manually after a final review.
//
// Usage:
//   node scripts/release.mjs                       # default: patch bump
//   node scripts/release.mjs --type patch          # explicit patch
//   node scripts/release.mjs --type minor          # 0.1.5 -> 0.2.0
//   node scripts/release.mjs --type major          # 0.1.5 -> 1.0.0
//   node scripts/release.mjs --version 0.2.0       # explicit version
//   node scripts/release.mjs --type patch --dry-run
//   node scripts/release.mjs --type patch --date 2026-10-11
//
// Exit codes:
//   0 success
//   1 generic failure
//   2 git working tree dirty
//   3 invalid args
//   4 tag already exists

import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defaults, Lexer, Parser, Tokenizer } from "marked";
import { isEntryPoint, parseFlags } from "./release-artifact.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const CHANGELOG_PATH = resolve(REPO_ROOT, "CHANGELOG.md");

const RELEASE_FILES = ["package.json", "package-lock.json", "CHANGELOG.md"];
const RESTORE_COMMAND = `git restore --source=HEAD --staged --worktree ${RELEASE_FILES.join(" ")}`;
const MANUAL_RESTORE = `Save any edits you want to keep, then run: ${RESTORE_COMMAND}`;
const UNRELEASED_HEADER = /^ {0,3}##[ \t]+(?:Unreleased|\[Unreleased\])(?:[ \t]+#+)?\s*$/u;
const require = createRequire(import.meta.url);

let args = {};
// Only main() may turn this off, so importing this module can never change the repository.
let isDryRun = true;

export function parseReleaseArgs(argv, env) {
  const values = parseFlags(argv, {
    type: { type: "string" },
    version: { type: "string" },
    date: { type: "string" },
    "dry-run": { type: "boolean" },
  }, env);
  if (values.version !== undefined && !/^\d+\.\d+\.\d+$/.test(values.version)) {
    throw new Error(`--version must be X.Y.Z, got '${values.version}'`);
  }
  return values;
}

function log(msg) { console.log(`▸ ${msg}`); }
function warn(msg) { console.warn(`! ${msg}`); }
function die(code, msg) { console.error(`✗ ${msg}`); process.exit(code); }

function run(cmd, opts = {}) {
  log(`$ ${cmd}`);
  if (isDryRun && opts.allowInDryRun !== true) return "";
  return execSync(cmd, { stdio: "inherit", cwd: REPO_ROOT, ...opts });
}

function runCapture(cmd) {
  return execSync(cmd, { cwd: REPO_ROOT, encoding: "utf-8" }).trim();
}

function tryCapture(cmd) {
  try {
    return execSync(cmd, { cwd: REPO_ROOT, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch { return undefined; }
}

// 1. Validate git state
function ensureCleanTree() {
  const status = tryCapture("git status --porcelain");
  if (status === undefined) {
    die(1, "git is not initialized in this directory (or not on PATH).");
  }
  if (status.length > 0) {
    if (isDryRun) {
      warn("git working tree is dirty (would fail on a real run; continuing for dry-run only).");
    } else {
      die(2, `git working tree is dirty. Commit or stash first.\n${status}`);
    }
  }
  const branch = tryCapture("git rev-parse --abbrev-ref HEAD");
  if (branch === undefined) {
    // Repo has no commits yet — releases require at least one commit.
    if (isDryRun) {
      warn("repo has no commits yet (would fail on a real run; continuing for dry-run only).");
      return;
    }
    die(1, "repo has no commits yet. Make an initial commit before releasing.");
  }
  if (branch !== "main" && branch !== "master") {
    warn(`On branch '${branch}' (not main/master). Continue? Press Ctrl+C to abort, Enter to proceed.`);
    if (process.stdin.isTTY && !isDryRun) {
      execSync("read _", { stdio: "inherit", shell: "/bin/bash" });
    }
  }
}

// 2. Compute next version
function bumpVersion(current, type) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  if (!m) die(3, `current version '${current}' is not X.Y.Z`);
  let [, major, minor, patch] = m.map(Number);
  if (type === "patch") patch += 1;
  else if (type === "minor") { minor += 1; patch = 0; }
  else if (type === "major") { major += 1; minor = 0; patch = 0; }
  else die(3, `invalid --type '${type}' (expected patch|minor|major)`);
  return `${major}.${minor}.${patch}`;
}

function resolveNewVersion(currentVersion) {
  return args.version ?? bumpVersion(currentVersion, args.type ?? "patch");
}

function resolveReleaseDate() {
  if (!Object.hasOwn(args, "date")) return new Date().toISOString().slice(0, 10);
  const value = args.date;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    die(3, `--date must be a valid YYYY-MM-DD date, got '${value}'`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    die(3, `--date must be a valid YYYY-MM-DD date, got '${value}'`);
  }
  return value;
}

// 3. Tag pre-check
function ensureTagFree(newVersion) {
  const tag = `v${newVersion}`;
  const existing = tryCapture(`git tag -l ${tag}`);
  if (existing === tag) die(4, `tag '${tag}' already exists`);
}

function hidesContents(style) {
  return style.display === "none" || style.contentVisibility === "hidden";
}

function showsText(style) {
  return style.visibility !== "hidden" && style.visibility !== "collapse";
}

function hasEntryAfter(heading, window) {
  const pending = [heading.nextSibling];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) continue;
    pending.push(node.nextSibling);
    if (node.nodeType === node.TEXT_NODE && /[^\s\p{Default_Ignorable_Code_Point}]/u.test(node.textContent)
      && showsText(window.getComputedStyle(node.parentElement))) return true;
    // The inert parser shows noscript fallback text, which the Markdown preview hides.
    if (node.nodeType !== node.ELEMENT_NODE || node.localName === "noscript") continue;
    const style = window.getComputedStyle(node);
    if (hidesContents(style)) continue;
    if (node.matches("h1, h2") && showsText(style)) return false;
    if (!node.matches("h1, h2, h3, h4, h5, h6")) pending.push(node.firstChild);
  }
  return false;
}

function inspectChangelog(changelog) {
  const missing = { problem: "CHANGELOG.md has no '## Unreleased' or '## [Unreleased]' section." };
  const marker = `data-release-${randomUUID()}`;
  const source = changelog.replace(/\r\n?/gu, "\n");
  const offsets = new Map();
  const tokenizer = new Tokenizer();
  const tokenizeHeading = tokenizer.heading.bind(tokenizer);
  tokenizer.heading = (remainder) => {
    const token = tokenizeHeading(remainder);
    if (token?.depth === 2 && UNRELEASED_HEADER.test(token.raw)) {
      // The lexer can omit tokens, so read the source position before it does.
      offsets.set(token, source.length - remainder.length);
    }
    return token;
  };
  let found = false;
  const tokens = Lexer.lex(source, { ...defaults, tokenizer }).map((token) => {
    const offset = offsets.get(token);
    if (offset === undefined) return token;
    found = true;
    // Carry the source position into the rendered heading to rule out HTML wrappers.
    return { type: "html", text: `<h2 ${marker}="${offset}">Unreleased</h2>\n` };
  });
  if (!found) return missing;

  // JSDOM's default options keep script execution and resource loading disabled.
  const { JSDOM } = require("jsdom");
  const { window } = new JSDOM();
  try {
    const { body } = window.document;
    body.innerHTML = Parser.parse(tokens);
    const heading = Array.from(body.children).find((element) => {
      if (!element.hasAttribute(marker)) return false;
      const style = window.getComputedStyle(element);
      return !hidesContents(style) && showsText(style);
    });
    if (!heading) return missing;

    const offset = Number(heading.getAttribute(marker));
    const headingLine = source.slice(0, offset).split("\n").length - 1;
    return hasEntryAfter(heading, window) ? { headingLine } : { headingLine, problem: "CHANGELOG.md has no entries under Unreleased." };
  } finally {
    window.close();
  }
}

export function changelogProblem(changelog) {
  return inspectChangelog(changelog).problem;
}

function ensureChangelogEntries(problem) {
  if (problem === undefined) return;
  if (!isDryRun) die(1, problem);
  warn(`${problem} (would fail on a real run; continuing for dry-run only).`);
}

// 4. Update package.json AND package-lock.json in lockstep.
// `npm version --no-git-tag-version` bumps the version in both files (and only the
// package's own version fields — never a dependency that happens to share the string)
// without touching git. Hand-editing package.json alone was the root cause of repeated
// lockfile drift: the lockfile kept the old version, so the next `npm ci`/install dirtied
// the tree right after a release commit.
function updatePackageVersion(newVersion) {
  if (isDryRun) {
    log(`(dry-run) would run 'npm version --no-git-tag-version ${newVersion}' (package.json + package-lock.json → ${newVersion})`);
    return;
  }
  run(`npm version --no-git-tag-version ${newVersion}`);
  log(`package.json + package-lock.json version → ${newVersion}`);
}

// 5. Update CHANGELOG: move ## [Unreleased] content into a dated header,
//    leave a fresh empty ## [Unreleased] above for the next round.
function updateChangelog(prepared, newVersion, releaseDate) {
  if (isDryRun) {
    if (prepared.before["CHANGELOG.md"] !== prepared.bumped["CHANGELOG.md"]) log(`(dry-run) would insert '## [${newVersion}] - ${releaseDate}' below the Unreleased header`);
    return;
  }
  // An edit saved during the version bump stays as it is; filesNotReadyToCommit reports it.
  if (!holds("CHANGELOG.md", prepared.before)) return;
  writeFileSync(CHANGELOG_PATH, prepared.bumped["CHANGELOG.md"]);
  log(`CHANGELOG.md → new section '## [${newVersion}] - ${releaseDate}'`);
}

// 6. Run source and contract gates before creating the release commit.
function runPipeline() {
  run("npm run check-types");
  run("npm run lint");
  run("npm run test:coverage");
  run("npm run test:contracts");
}

function readReleaseFiles() {
  return Object.fromEntries(RELEASE_FILES.map((file) => [file, readFileSync(resolve(REPO_ROOT, file), "utf-8")]));
}

// What each release file should say once this run has bumped it.
function bumpedFiles(before, next, releaseDate, headingLine) {
  const withVersion = (text) => {
    const json = JSON.parse(text);
    json.version = next;
    if (json.packages?.[""]) json.packages[""].version = next;
    return JSON.stringify(json);
  };
  const changelog = before["CHANGELOG.md"].split(/(\r\n?|\n)/u);
  if (headingLine !== undefined) {
    const afterHeading = headingLine * 2 + 1;
    const newline = changelog[afterHeading] ?? "\n";
    changelog.splice(afterHeading, 0, `${newline}${newline}## [${next}] - ${releaseDate}`);
  }
  return {
    "package.json": withVersion(before["package.json"]),
    "package-lock.json": withVersion(before["package-lock.json"]),
    "CHANGELOG.md": changelog.join(""),
  };
}

function holds(file, expected) {
  // npm version rewrites a whole JSON file, so its formatting says nothing about who changed it.
  const content = (text) => (file.endsWith(".json") ? JSON.stringify(JSON.parse(text)) : text);
  try {
    return content(readFileSync(resolve(REPO_ROOT, file), "utf-8")) === content(expected[file]);
  } catch {
    return false; // Missing, unreadable or cut short.
  }
}

// To be restored, a file may hold its original content or this run's: neither is anyone's edit.
function filesWithOtherEdits({ before, bumped }, read) {
  const [staged, unstaged] = [
    `git diff --cached --name-status --no-renames -- ${RELEASE_FILES.join(" ")}`,
    "git diff --name-only",
  ].map((command) => read(command)?.split("\n"));
  // When git cannot answer, treat every file as edited.
  if (!staged || !unstaged) return RELEASE_FILES;
  return RELEASE_FILES.filter((file) => {
    if (!holds(file, before) && !holds(file, bumped)) return true;
    const change = staged.find((entry) => entry.endsWith(`\t${file}`));
    // The release only stages modifications that match the files on disk.
    return change !== undefined && (change !== `M\t${file}` || unstaged.includes(file));
  });
}

// To be committed, a file must hold this run's version, on disk and staged, and nothing else may be staged.
function filesNotReadyToCommit({ bumped }) {
  const staged = runCapture("git diff --cached --name-only").split("\n").filter(Boolean);
  const unstaged = runCapture("git diff --name-only").split("\n");
  return [
    ...RELEASE_FILES.filter((file) => !holds(file, bumped) || unstaged.includes(file)),
    ...staged.filter((file) => !RELEASE_FILES.includes(file)),
  ];
}

function isCheckedOut(commit, branch, read = tryCapture) {
  return read("git rev-parse HEAD") === commit && read("git symbolic-ref HEAD") === branch;
}

function unchangedBump(prepared, read = tryCapture) {
  return isCheckedOut(prepared.parent, prepared.branch, read)
    && read("git write-tree") === prepared.tree
    && read("git diff --name-only") === "";
}

function restoreBlocker(prepared, read) {
  if (!isCheckedOut(prepared.parent, prepared.branch, read)) return "HEAD or the branch changed";
  const edited = filesWithOtherEdits(prepared, read);
  if (edited.length > 0) return `Other changes in ${edited.join(", ")}`;
  const frozen = prepared.tree !== undefined;
  return frozen && !unchangedBump(prepared, read) ? "The checkout changed during the source gates" : undefined;
}

export function rollbackVersionBump(prepared, git = { read: tryCapture, run }) {
  const blocker = restoreBlocker(prepared, git.read);
  if (blocker) {
    warn(`${blocker}. Nothing was restored. ${MANUAL_RESTORE}`);
    return;
  }
  try {
    git.run(RESTORE_COMMAND, { stdio: "pipe" });
  } catch (error) {
    const [reason] = String(error.stderr || error.message).trim().split("\n");
    warn(`Restore failed: ${reason} ${MANUAL_RESTORE}`);
    return;
  }
  warn(`Release was not committed. Restored ${RELEASE_FILES.join(", ")}.`);
}

// 7. Commit the exact source state that the artifact identifies.
function commitRelease(newVersion) {
  run(`git commit -m "chore(release): v${newVersion}"`);
}

// 8. Build once, package once, and test that exact VSIX.
function packageAndTest(newVersion, release) {
  run("npm run build:release");
  run("npm run package:release");
  run("npm run test:integration:built");
  run("npm run test:vsix:built");
  run(`npm run verify:release -- --commit ${release.sha} --version ${newVersion}`);
}

// Never change a different checkout or discard edits made while the artifact gates ran.
function unchangedRelease(release) {
  return isCheckedOut(release.sha, release.branch) && tryCapture("git status --porcelain") === "";
}

function tagRelease(newVersion, release) {
  if (!isDryRun && !unchangedRelease(release)) {
    die(2, "Checkout changed during artifact tests. No tag was created.");
  }
  run(`git tag -a v${newVersion} ${release.sha} -m "Release v${newVersion}"`);
}

function rollbackReleaseCommit(release) {
  if (!unchangedRelease(release)) {
    warn(`Checkout changed during artifact tests. Leaving untagged commit ${release.sha} and local edits intact.`);
    return;
  }
  run(`git reset --keep ${release.parent}`);
  warn("Artifact gate failed. Removed the release commit and version bump.");
}

// --- main ---

function main() {
  try {
    args = parseReleaseArgs(process.argv.slice(2));
  } catch (error) {
    die(3, error.message);
  }
  isDryRun = args["dry-run"] === true;

  log(`release.mjs ${isDryRun ? "(dry-run)" : ""}`);
  const releaseDate = resolveReleaseDate();

  // Read before the clean-tree check, so an edit saved after this point never counts as ours.
  const before = readReleaseFiles();
  const current = JSON.parse(before["package.json"]).version;
  const next = resolveNewVersion(current);
  log(`bumping ${current} → ${next}`);

  ensureCleanTree();
  ensureTagFree(next);
  const { headingLine, problem } = inspectChangelog(before["CHANGELOG.md"]);
  ensureChangelogEntries(problem);

  const parent = runCapture("git rev-parse HEAD");
  const branch = isDryRun ? "" : runCapture("git symbolic-ref HEAD");
  const prepared = { parent, branch, before, bumped: bumpedFiles(before, next, releaseDate, headingLine), tree: undefined };
  try {
    updatePackageVersion(next);
    updateChangelog(prepared, next, releaseDate);
    // git add would overwrite an edit that exists only in the index.
    if (!isDryRun && runCapture("git diff --cached --name-only")) {die(2, `Index changed during version bump. ${MANUAL_RESTORE}`);}
    // Freeze the release inputs before running the gates. Never stage changes made during testing.
    run(`git add ${RELEASE_FILES.join(" ")}`);
    prepared.tree = isDryRun ? "" : runCapture("git write-tree");
    // git add takes whatever is on disk by then, so check what it staged.
    const others = isDryRun ? [] : filesNotReadyToCommit(prepared);
    if (others.length > 0) {die(2, `Other changes in ${others.join(", ")} during the version bump. ${MANUAL_RESTORE}`);}
    runPipeline();
    if (!isDryRun && !unchangedBump(prepared)) {
      die(2, "Checkout or index changed before the release commit.");
    }
    commitRelease(next);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    rollbackVersionBump(prepared);
    process.exit(1);
  }
  const release = { parent, branch, sha: runCapture("git rev-parse HEAD") };
  if (!isDryRun && (runCapture("git rev-parse HEAD~1") !== parent
    || runCapture("git show -s --format=%T HEAD") !== prepared.tree || !unchangedRelease(release))) {
    die(2, "Unexpected release commit or local changes. No tag was created.");
  }
  try {
    packageAndTest(next, release);
  } catch (error) {
    rollbackReleaseCommit(release);
    die(1, error instanceof Error ? error.message : String(error));
  }
  tagRelease(next, release);

  log("");
  log(`✓ release ${next} prepared`);
  log("");
  log("Review what's about to be published:");
  log(`  git show v${next}`);
  log(`  ls -la dist/specwright-${next}.vsix`);
  log(`  cat dist/specwright-${next}.vsix.sha256`);
  log("");
  log("If everything looks right, build the hosted candidate before promoting it:");
  log("  git push origin main");
  log(`  wait for the successful main CI artifact named specwright-$(git rev-parse v${next}^{})`);
  log(`  git push origin v${next}`);
  log(`  wait for the tag workflow to verify, attest, and retain specwright-v${next}`);
  log("  then download that promoted artifact set (VSIX + checksum + SBOM + manifest) and verify it:");
  log(`  node scripts/release-artifact.mjs --verify --out <download>/specwright-${next}.vsix --commit "$(git rev-parse v${next}^{})" --version ${next}`);
  log("  publish that verified VSIX. The local .sha256 above identifies the local build only;");
  log("  vsce embeds timestamps, so local and CI digests differ by design.");
  log("");
  log("If something is wrong, remove the tag and the release commit:");
  log(`  git tag -d v${next}`);
  log(`  git revert ${release.sha}`);
}

if (isEntryPoint(import.meta.url)) {
  main();
}
