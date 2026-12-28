import { randomUUID } from "node:crypto";
import type { RemoteOperationName as CoreRemoteOperationName } from "../core/remote-operation-name";
import { RemoteOutcomeUnknownError } from "../core/workspace-trust";
import type { Logger } from "../utils/logger";
import { plural } from "../utils/text";

export type RemoteOperationClass = "read" | "idempotent-write" | "non-idempotent-write";
export type RetryBudget = "authentication" | "read" | "write";
export type OutcomeCertainty = "confirmed" | "failed" | "unknown";

export type RemoteOperationName = CoreRemoteOperationName;

export interface RemoteOperationPolicy {
  readonly class: RemoteOperationClass;
  readonly budget: RetryBudget;
  readonly attempts: number;
  readonly idempotencyKey: boolean;
}

const READ: RemoteOperationPolicy = { class: "read", budget: "read", attempts: 4, idempotencyKey: false };

// This is the audit seam for every production request made by the Xray/Jira integration. Mutation
// entries without a provider idempotency key deliberately have one attempt. A caller may only retry
// one after a provider-specific reconciliation has proved that the first attempt did not commit.
export const REMOTE_OPERATION_POLICY: Readonly<Record<RemoteOperationName, RemoteOperationPolicy>> = {
  "xray.authenticate": { class: "read", budget: "authentication", attempts: 2, idempotencyKey: false },
  "xray.graphql.read": READ,
  "xray.test.create": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.test-set.create": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.test-plan.create": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.test-set.add-tests": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.test-plan.add-tests": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.execution.create": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.gherkin.update": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.execution.import-json": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "xray.execution.import-cucumber": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "jira.attachment-meta.read": READ,
  "jira.attachment.upload": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "jira.issue-types.read": READ,
  "jira.issues.read": READ,
  "jira.projects.read": READ,
  "jira.profile.read": READ,
  "jira.issue.create": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "jira.issue.labels.update": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
  "jira.issue.transition": { class: "non-idempotent-write", budget: "write", attempts: 1, idempotencyKey: false },
};

export interface OperationIdentity {
  readonly id: string;
  readonly name: RemoteOperationName;
}

export function operationIdentity(name: RemoteOperationName, id: string = randomUUID()): OperationIdentity {
  return { id, name };
}

export class RetryableRemoteError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs?: number,
    public readonly status?: number
  ) {
    super(message);
    this.name = "RetryableRemoteError";
  }
}

// Enough for a 4 Mbit/s uplink. An import can carry 33 MiB of evidence.
const UPLOAD_MS_PER_MIB = 2_000;

/** `baseMs` plus an allowance for each whole MiB sent, so a small request keeps its usual timeout. */
export function uploadTimeoutMs(baseMs: number, bytes: number): number {
  return baseMs + Math.floor(bytes / 1024 / 1024) * UPLOAD_MS_PER_MIB;
}

export function retryAfterMilliseconds(value: string | null, now = Date.now()): number | undefined {
  if (value === null) {return undefined;}
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {return Math.ceil(seconds * 1000);}
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function abortableRemoteSleep(
  ms: number,
  signal?: AbortSignal,
  rejection: () => unknown = () => signal?.reason ?? new Error("Aborted")
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {reject(rejection()); return;}
    const onAbort = (): void => {clearTimeout(timer); reject(rejection());};
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const BACKOFF_BASE_MS = 300;
const BACKOFF_CAP_MS = 8_000;
// A server asking for a longer pause gets no retry: the read fails and names the wait instead.
const RETRY_AFTER_CAP_MS = 60_000;

function delayFor(attempt: number, random: () => number, retryAfterMs?: number): number {
  const exponential = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.max(retryAfterMs ?? 0, exponential + Math.floor(random() * BACKOFF_BASE_MS));
}

function retryAdvice(retryAfterMs: number | undefined): string {
  if (!retryAfterMs || !Number.isFinite(retryAfterMs)) {return "try again later";}
  const minutes = Math.ceil(retryAfterMs / 60_000);
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : [Math.ceil(minutes / 60), "hour"];
  return `try again in ${count} ${plural(count, unit)}`;
}

// The wording a surface shows if this refusal is the last answer. A write comes here only for a 429,
// which means the server took nothing. Any other retryable status leaves its outcome unknown.
export function describeRefusal(name: RemoteOperationName, status: number, retryAfterMs: number | undefined): string {
  const service = name.startsWith("jira.") ? "Jira" : "Xray";
  const limited = REMOTE_OPERATION_POLICY[name].class === "read"
    ? "rate-limited the request" : "refused the write because of rate limiting";
  const problem = status === 429 ? limited : "is temporarily unavailable";
  return `${service} ${problem} (HTTP ${status}): ${retryAdvice(retryAfterMs)}.`;
}

export interface RunRemoteOperationDeps {
  readonly identity: OperationIdentity;
  readonly logger?: Logger | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random: () => number;
  readonly abortError: () => Error;
}

export async function runRemoteOperation<T>(
  run: (attempt: number) => Promise<T>,
  deps: RunRemoteOperationDeps
): Promise<T> {
  const policy = REMOTE_OPERATION_POLICY[deps.identity.name];
  for (let attempt = 1; ; attempt += 1) {
    if (deps.signal?.aborted) {throw deps.abortError();}
    try {
      const result = await run(attempt);
      deps.logger?.info("Remote operation completed", {
        operationId: deps.identity.id,
        operation: deps.identity.name,
        operationClass: policy.class,
        attempt,
        outcomeCertainty: "confirmed" satisfies OutcomeCertainty,
      });
      return result;
    } catch (error) {
      const retryable = error instanceof RetryableRemoteError;
      if (error instanceof RemoteOutcomeUnknownError || (retryable && policy.class !== "read" && !policy.idempotencyKey)) {
        deps.logger?.warn("Remote operation outcome is unknown", {
          operationId: deps.identity.id,
          operation: deps.identity.name,
          operationClass: policy.class,
          attempt,
          outcomeCertainty: "unknown" satisfies OutcomeCertainty,
        });
        throw error instanceof RemoteOutcomeUnknownError ? error : new RemoteOutcomeUnknownError(
          deps.identity.name,
          deps.identity.id,
          "The response did not prove whether the operation committed."
        );
      }
      if (retryable && error.status !== undefined) {
        // requestJira keeps this same object as its deadline's abort reason, so it reports the new message too.
        error.message = describeRefusal(deps.identity.name, error.status, error.retryAfterMs);
      }
      if (!retryable || attempt >= policy.attempts || deps.signal?.aborted
        || (error.retryAfterMs ?? 0) > RETRY_AFTER_CAP_MS) {
        deps.logger?.warn("Remote operation failed", {
          operationId: deps.identity.id,
          operation: deps.identity.name,
          operationClass: policy.class,
          attempt,
          outcomeCertainty: "failed" satisfies OutcomeCertainty,
        });
        throw error;
      }
      const backoffMs = delayFor(attempt, deps.random, error.retryAfterMs);
      deps.logger?.info("Remote operation retry scheduled", {
        operationId: deps.identity.id,
        operation: deps.identity.name,
        operationClass: policy.class,
        attempt,
        backoffMs,
        outcomeCertainty: "failed" satisfies OutcomeCertainty,
      });
      await deps.sleep(backoffMs, deps.signal);
    }
  }
}
