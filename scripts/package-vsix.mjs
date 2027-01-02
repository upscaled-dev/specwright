#!/usr/bin/env node
// Dev packaging: bumps the patch version on every run, then wraps `vsce package`
// with a filename that identifies the exact source state:
//
//   specwright-<version>-g<sha>.vsix         (clean working tree)
//   specwright-<version>-g<sha>-dirty.vsix   (uncommitted changes)
//
// The patch bump (`npm version patch --no-git-tag-version`, updates package.json
// and package-lock.json, no commit/tag) makes every packaged build carry a unique
// version, so successive packages are trackable; the sha records provenance.
//
// Output goes to packages/ (git-ignored), NOT dist/ — `npm run clean` wipes dist/
// at the start of every package run, which is exactly why version history was
// untrackable before. Release candidates use dist/specwright-<version>.vsix.
//
// Usage: node scripts/package-vsix.mjs   (invoked by `npm run package:vsix`)

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { capture, isEntryPoint, packageVsix, run } from "./release-artifact.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const OUT_DIR = resolve(REPO_ROOT, "packages");

function log(msg) { console.log(`▸ ${msg}`); }
function die(msg) { console.error(`✗ ${msg}`); process.exit(1); }

function sourceSuffix(read) {
  try {
    const sha = read("git", ["rev-parse", "--short", "HEAD"]);
    return read("git", ["status", "--porcelain"]) === "" ? `-g${sha}` : `-g${sha}-dirty`;
  } catch {
    log("not a git repository (or git unavailable), tagging build as 'nogit'");
    return "-gnogit";
  }
}

export function bumpAndName(commands = { capture, run }) {
  // Read the source state first: the bump itself dirties the tree.
  const suffix = sourceSuffix(commands.capture);
  log("bumping patch version");
  commands.run("npm", ["version", "patch", "--no-git-tag-version"]);

  const { version } = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8"));
  if (!version) { die("package.json has no version"); }
  return resolve(OUT_DIR, `specwright-${version}${suffix}.vsix`);
}

async function main() {
  const outPath = bumpAndName();
  mkdirSync(OUT_DIR, { recursive: true });
  log(`packaging ${outPath}`);
  const staging = mkdtempSync(resolve(OUT_DIR, ".package-"));
  try {
    const candidate = resolve(staging, basename(outPath));
    await packageVsix(candidate);
    renameSync(candidate, outPath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  log(`done: ${outPath}`);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => die(error instanceof Error ? error.message : String(error)));
}
