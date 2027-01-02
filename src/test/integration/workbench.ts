import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";
import { createServer } from "node:net";

export async function availablePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate the workbench inspection port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

// Extension test mode suppresses confirmation dialogs. Use a separate profile and let the
// harness click the same modal as a user before reporting the outcome and quitting.
export async function runWorkbench({
  executable, port, profile, extensionsDir, development, workspace, result,
}: {
  executable: string;
  port: number;
  profile: string;
  extensionsDir: string;
  development: string[];
  workspace: string;
  result: string;
}): Promise<void> {
  await promisify(execFile)(executable, [
    `--user-data-dir=${profile}`, `--extensions-dir=${extensionsDir}`, "--skip-welcome", "--skip-release-notes",
    "--disable-workspace-trust", ...(process.platform === "linux" ? ["--no-sandbox", "--disable-gpu-sandbox"] : []),
    "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${port}`,
    ...development.map((folder) => `--extensionDevelopmentPath=${folder}`), workspace,
  ], {
    timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, SPECWRIGHT_WORKBENCH_PORT: String(port), SPECWRIGHT_WORKBENCH_RESULT: result, npm_config_offline: "true" },
  });
  const outcome = fs.readFileSync(result, "utf8");
  if (outcome !== "passed") {throw new Error(outcome);}
}
