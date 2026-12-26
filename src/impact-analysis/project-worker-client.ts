import { once } from "node:events";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { ProjectIssue } from "./project-input";
import type { WorkerReply } from "./project-search-worker";

// One index per snapshot. The replacement starts separately so cancellation
// during construction cannot destroy a complete, searchable snapshot.
export async function buildProjectIndex(
  issues: ProjectIssue[], signal: AbortSignal, file = path.join(__dirname, "project-search-worker.js"), timeoutMs = 15_000,
) {
  signal.throwIfAborted();
  const worker = new Worker(file, {
    workerData: issues, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  const lifetime = new AbortController();
  const dispose = () => {
    if (lifetime.signal.aborted) {return;}
    lifetime.abort();
    worker.terminate().catch(() => undefined);
  };
  worker.once("error", dispose);
  worker.once("exit", dispose);
  let busy = false;
  const receive = async (cancel: AbortSignal): Promise<WorkerReply> => {
    const timer = setTimeout(dispose, timeoutMs);
    try {
      const [reply] = await once(worker, "message", { signal: cancel });
      return reply as WorkerReply;
    } catch {
      dispose();
      throw new Error("Jira search is unavailable. Download the project again.");
    } finally {clearTimeout(timer);}
  };
  const ready = await receive(AbortSignal.any([signal, lifetime.signal]));
  if (ready.type !== "ready" || signal.aborted) {
    dispose();
    throw new Error("Jira indexing was interrupted.");
  }
  return {
    dispose,
    signal: lifetime.signal,
    async search(query: string, page: number) {
      if (busy || lifetime.signal.aborted) {throw new Error("Jira search is unavailable.");}
      busy = true;
      try {
        worker.postMessage({ query, page });
        const reply = await receive(lifetime.signal);
        if (reply.type !== "result") {throw new Error("Narrow the search terms.");}
        return reply.data;
      } finally {busy = false;}
    },
  };
}
