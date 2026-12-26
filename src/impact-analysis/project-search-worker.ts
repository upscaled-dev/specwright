import { parentPort, workerData } from "node:worker_threads";
import type { ProjectIssue } from "./project-input";
import { ProjectSearch } from "./project-search";

export type WorkerReply = { type: "ready" } | { type: "result"; data: ReturnType<ProjectSearch["search"]> }
  | { type: "rejected" };

function serve(issues: ProjectIssue[]) {
  const port = parentPort;
  if (!port) {throw new Error("A search worker requires a parent port.");}
  const index = new ProjectSearch(issues);
  issues.length = 0;
  port.on("message", ({ query, page }: { query: string; page: number }) => {
    try {port.postMessage({ type: "result", data: index.search(query, page) } satisfies WorkerReply);}
    catch {port.postMessage({ type: "rejected" } satisfies WorkerReply);}
  });
  port.postMessage({ type: "ready" } satisfies WorkerReply);
}

serve(workerData as ProjectIssue[]);
