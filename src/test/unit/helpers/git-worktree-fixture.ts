import { execFileSync } from "node:child_process";
import * as path from "node:path";

export function fixtureGit(cwd: string, args: string[], input = ""): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
    "-c", `core.hooksPath=${path.join(cwd, "no-hooks")}`, ...args,
  ], { cwd, env, input, encoding: "utf8", timeout: 3_000 }).trim();
}

export function recordFixtureHead(cwd: string, content: string, message: string): string {
  const blob = fixtureGit(cwd, ["hash-object", "-w", "--stdin"], content);
  const tree = fixtureGit(cwd, ["mktree"], `100644 blob ${blob}\ttest.feature\n`);
  const revision = fixtureGit(cwd, ["commit-tree", tree, "-m", message]);
  fixtureGit(cwd, ["update-ref", "HEAD", revision]);
  return revision;
}
