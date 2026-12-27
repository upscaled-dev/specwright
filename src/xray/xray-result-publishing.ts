import {
  ExecutionRef,
  NotSupportedError,
  PublishOutcome,
  PublishRequest,
  PublishTarget,
  ResultPublishingCapability,
  RunArtifact,
} from "../traceability/contracts";
import { hasExecutionRef, publishableResults, PublishableResult, summarizePublishable } from "../traceability/publish-core";
import {
  EmbeddedEvidence,
  EvidenceEmbedder,
  EvidenceFs,
  EvidenceSkip,
  evidenceRoots,
  nodeEvidenceFs,
  resolveEvidencePath,
  summarizeEvidenceSkips,
} from "../traceability/evidence-resolution";
import { normalizePathKey } from "../utils/playwright-json-parser";
import { Logger } from "../utils/logger";
import { XrayJiraCredentials } from "./xray-credential-store";
import {
  CucumberMultipartImporter,
  EvidenceForResult,
  ExecutionImportResponse,
  ImportTransport,
  StepResolver,
  XrayJsonImporter,
} from "./execution-importers";
import { RemoteOutcomeUnknownError } from "../core/workspace-trust";
import { randomUUID } from "node:crypto";
import { JiraIssueKind, searchJiraIssues, JiraIssueSearchResult } from "./jira-issue-search";
import { IssueTypeResolution, resolveExecutionIssueType } from "./jira-issue-types";
import { JiraProjectSearchResult, searchJiraProjects } from "./jira-project-search";
import { canonicalizeXrayKey, JIRA_KEY_SHAPE } from "./xray-adapter";
import type { XrayClient } from "./xray-client";

export type AttachTo = "evidence" | "issue" | "both";

export type IssueSearcher = (deps: {
  site: string;
  credentials: XrayJiraCredentials;
  kind: JiraIssueKind;
  query: string;
  executionIssueType: string;
  logger: Logger;
  signal?: AbortSignal | undefined;
}) => Promise<JiraIssueSearchResult>;

export type ProjectSearcher = (deps: {
  site: string;
  credentials: XrayJiraCredentials;
  query: string;
  logger: Logger;
  signal?: AbortSignal | undefined;
}) => Promise<JiraProjectSearchResult>;

export type IssueTypeResolver = (deps: {
  site: string;
  credentials: XrayJiraCredentials;
  projectKey: string;
  executionIssueType: string;
  logger: Logger;
  signal?: AbortSignal | undefined;
}) => Promise<IssueTypeResolution>;

export interface XrayResultPublishingDeps {
  transport: ImportTransport;
  resolveTestContainer: XrayClient["resolveTestContainer"];
  // Read fresh each call (never snapshotted): the normalized site host and its optional Jira creds.
  site: () => string;
  jiraCredentials: () => Promise<XrayJiraCredentials | undefined>;
  // Create-mode source resolution + the owning workspace root (per feature, multi-root aware) for the
  // cucumber `uri` relativization AND for resolving evidence refs against their shard's run folder.
  createStepResolver: () => StepResolver;
  workspaceRootFor: (filePath: string) => string | undefined;
  // Where per-result evidence goes: `evidence` = in the payload, `issue` = uploaded to the execution
  // issue, `both`. Read fresh each publish so a settings change mid-session is honored.
  attachTo: () => AttachTo;
  // The work type name this site maps to Xray's Test Execution entity, read fresh for the same reason.
  executionIssueType: () => string;
  logger: Logger;
  // Injectable for tests; default to the live fs / Jira issue search.
  evidenceFs?: EvidenceFs | undefined;
  searchIssues?: IssueSearcher | undefined;
  searchProjects?: ProjectSearcher | undefined;
  resolveIssueType?: IssueTypeResolver | undefined;
}

const cucumberImporter = new CucumberMultipartImporter();
const xrayJsonImporter = new XrayJsonImporter();

// The execution this publish landed on. An append falls back to the key it addressed, so only a create
// whose response carries neither field can come back empty, and nothing here invents one: "" is the
// unknown reference every surface downstream reads as "no execution to point at".
function executionKeyOf(response: ExecutionImportResponse, request: PublishRequest): string {
  if (response.key !== undefined) {
    return response.key;
  }
  if (request.mode === "append") {
    return request.executionKey;
  }
  return response.id ?? "";
}

function toPublishTarget(issue: { key: string; summary: string }): PublishTarget {
  return { id: issue.key, label: `${issue.key} · ${issue.summary}`, ref: { key: issue.key } };
}

interface EvidencePlan {
  readonly evidenceFor: EvidenceForResult;
  readonly issueFiles: readonly string[];
  readonly versions: Map<string, string>;
  readonly notes: readonly string[];
}

interface EvidenceStreams {
  readonly embed: boolean;
  readonly issue: boolean;
  readonly issueFallback: boolean;
}

function evidenceStreams(mode: AttachTo, jiraAvailable: boolean): EvidenceStreams {
  const wantsIssue = mode === "issue" || mode === "both";
  const issueFallback = wantsIssue && !jiraAvailable;
  return {
    embed: mode === "evidence" || mode === "both" || issueFallback,
    issue: wantsIssue && jiraAvailable,
    issueFallback,
  };
}

async function planEvidence(
  artifact: RunArtifact,
  results: readonly PublishableResult[],
  deps: XrayResultPublishingDeps,
  jiraAvailable: boolean,
  mode: PublishRequest["mode"],
  signal?: AbortSignal
): Promise<EvidencePlan> {
  const files = deps.evidenceFs ?? nodeEvidenceFs;
  const roots = evidenceRoots(artifact.shards.map((shard) => shard.workingDir), deps.workspaceRootFor);
  const streams = evidenceStreams(deps.attachTo(), jiraAvailable);
  const embedder = new EvidenceEmbedder(files);
  const perResult = new Map<PublishableResult, EmbeddedEvidence[]>();
  const issueFiles = new Set<string>();
  const versions = new Map<string, string>();
  const missing: EvidenceSkip[] = [];
  for (const result of results) {
    const root = result.evidenceRoot ?? deps.workspaceRootFor(result.scenario.filePath);
    const candidates = root ? roots.filter((candidate) => normalizePathKey(candidate) === normalizePathKey(root)) : roots;
    const rowRefs = mode === "create-new" && result.iterations?.length
      ? new Set(result.iterations.flatMap((row) => row.evidenceRefs ?? []))
      : undefined;
    const embeds: EmbeddedEvidence[] = [];
    for (const ref of result.evidenceRefs) {
      signal?.throwIfAborted();
      const abs = await resolveEvidencePath(ref, candidates, files.exists);
      if (!abs) {
        missing.push({ ref, reason: "missing" });
        continue;
      }
      const version = await files.version?.(abs);
      const captured = result.evidenceVersions?.[ref];
      if ((captured && captured !== version) || (files.version && !version)) {
        missing.push({ ref, reason: "changed" });
        continue;
      }
      if (streams.embed && (!rowRefs || rowRefs.has(ref))) {
        const embedded = await embedder.embed(ref, abs, version, signal);
        if (embedded) {embeds.push({ ...embedded, ref });}
      }
      if (streams.issue) {
        issueFiles.add(abs);
        if (version) {versions.set(abs, version);}
      }
    }
    perResult.set(result, embeds);
  }

  const notes: string[] = [];
  if (streams.issueFallback) {
    notes.push("Jira credentials missing: evidence embedded in the payload instead.");
  }
  const skipNote = summarizeEvidenceSkips([...embedder.skips, ...missing]);
  if (skipNote !== undefined) {
    notes.push(skipNote);
  }
  return { evidenceFor: (result) => perResult.get(result) ?? [], issueFiles: [...issueFiles], versions, notes };
}

// A successful createmeta listing that lacks the execution type is proof the create would 400
// (`issuetype: Specify a valid issue type`), so it fails fast with the project's actual types; an
// `unknown` resolution (transient fault) never blocks a publish that might still succeed. The
// excluded subtask types are named too: without them a project whose only execution type is a
// subtask reads as a project that has no such type at all.
function unavailableIssueTypeMessage(
  projectKey: string,
  executionIssueType: string,
  resolution: Extract<IssueTypeResolution, { kind: "unavailable" }>
): string {
  const { availableNames, subtaskNames, subtaskMatch, teamManaged } = resolution;
  const remedy = "Enable Xray for this project in Jira, or publish to a project that has the Xray issue types.";
  const teamManagedTail = "work type in its project settings, map it under Xray Settings > Work Types Mapping, then retry.";
  if (subtaskMatch !== undefined) {
    const subtaskLead = `Project ${projectKey} has a "${executionIssueType}" work type, but it is a subtask type, and a standalone execution cannot be created as a subtask.`;
    return teamManaged
      ? `${subtaskLead} Recreate "${executionIssueType}" as a standard-level ${teamManagedTail}`
      : `${subtaskLead} ${remedy}`;
  }
  if (availableNames.length === 0) {
    const lead =
      subtaskNames.length === 0
        ? `Project ${projectKey} has no "${executionIssueType}" issue type, and no issue types are available to your account in this project.`
        : `Project ${projectKey} has no "${executionIssueType}" issue type. The only issue types available to your account in this project are subtask types (cannot host a standalone execution): ${subtaskNames.join(", ")}.`;
    return `${lead} ${remedy}`;
  }
  const subtaskNote =
    subtaskNames.length === 0 ? "" : ` Subtask types (cannot host a standalone execution): ${subtaskNames.join(", ")}.`;
  if (teamManaged) {
    return `Project ${projectKey} has no "${executionIssueType}" issue type. Its issue types are: ${availableNames.join(", ")}.${subtaskNote} This is a team-managed project: create a "${executionIssueType}" ${teamManagedTail}`;
  }
  return `Project ${projectKey} has no "${executionIssueType}" issue type. Its issue types are: ${availableNames.join(", ")}.${subtaskNote} ${remedy}`;
}

async function publishCreate(
  deps: XrayResultPublishingDeps,
  resolveIssueType: IssueTypeResolver,
  artifact: RunArtifact,
  results: readonly PublishableResult[],
  request: Extract<PublishRequest, { mode: "create-new" }>,
  signal: AbortSignal | undefined,
  credentials: XrayJiraCredentials | undefined,
  operationId: string
): Promise<PublishOutcome> {
  if (request.summary.trim() === "") {
    throw new Error("Enter a summary for the new execution before publishing.");
  }
  const testPlanKey = canonicalizeXrayKey(request.testPlanKey?.trim() ?? "");
  if (testPlanKey !== "") {
    if (!JIRA_KEY_SHAPE.test(testPlanKey)) {
      throw new Error("Enter an exact Test Plan issue key, such as CALC-123, or clear the optional Test Plan field.");
    }
    const target = await deps.resolveTestContainer("test-plan", testPlanKey, signal);
    signal?.throwIfAborted();
    if (target?.kind !== "test-plan" || target.key !== testPlanKey) {
      throw new Error(`No accessible Test Plan found for ${testPlanKey}. Check the key, issue type, and your Xray account's access, or clear the optional Test Plan field, then retry.`);
    }
  }
  request = { ...request, testPlanKey: testPlanKey || undefined };
  const executionIssueType = deps.executionIssueType();
  // The configured name is what the create carries unless the project's own createmeta names it
  // differently (its verbatim casing), so an unreachable Jira still publishes under the right type.
  let issueTypeName = executionIssueType;
  if (credentials !== undefined) {
    const resolution = await resolveIssueType({
      site: deps.site(),
      credentials,
      projectKey: request.project,
      executionIssueType,
      logger: deps.logger,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (resolution.kind === "unavailable") {
      throw new Error(unavailableIssueTypeMessage(request.project, executionIssueType, resolution));
    }
    if (resolution.kind === "resolved") {
      issueTypeName = resolution.name;
    }
  }
  const resolve = deps.createStepResolver();
  const resolutions = new Map(results.map((result) => [
    result.scenario, resolve(result.scenario, result.sourceVersion),
  ]));
  const accepted = results.filter((result) => resolutions.get(result.scenario) !== undefined);
  const dropped = results.length - accepted.length;
  const plan = await planEvidence(artifact, accepted, deps, credentials !== undefined, request.mode, signal);
  const payload = cucumberImporter.buildPayload({
    artifact,
    results: accepted,
    request,
    resolveSteps: (scenario) => resolutions.get(scenario),
    workspaceRootFor: deps.workspaceRootFor,
    evidenceFor: plan.evidenceFor,
    issueTypeName,
  });
  signal?.throwIfAborted();
  const response = await cucumberImporter.import(deps.transport, payload, signal, operationId);
  const ref: ExecutionRef = { kind: "execution", key: executionKeyOf(response, request) };
  const warnings: string[] = [];
  if (!hasExecutionRef(ref.key)) {
    // The import itself succeeded, so this is a note rather than a failure, but the results now sit in an
    // execution this session cannot name. Said once here, where the absence is first known, and with what
    // it costs: no browse link, and no issue for the attachment upload to reach.
    deps.logger.warn("The import response named no execution: no browse link, and attachments cannot upload", {
      project: request.project,
    });
  }
  if (dropped > 0) {
    warnings.push(`${dropped} scenario(s) changed since the run and were not published.`);
  }
  if (accepted.some((result) => (result.iterations ?? [result]).some((row) =>
    (row.outcome === "failed" || row.outcome === "timed-out") && !row.steps?.some((step) => step.status === "failed")))) {
    warnings.push("Some failures lacked step details. Their first step represents the scenario failure.");
  }
  if (accepted.some((result) => result.iterations?.length && result.evidenceRefs.length && !result.iterations.some((row) => row.evidenceRefs?.length))) {
    warnings.push("Skipped row embeddings without a known example. See the execution for any issue attachments.");
  }
  warnings.push(...plan.notes);
  const { passed, failed, skipped, total } = summarizePublishable({ publishable: accepted, excludedCount: 0, unmappedCount: 0 });
  return {
    ref, imported: total, counts: { passed, failed, skipped, total }, warnings,
    issueEvidenceFiles: plan.issueFiles, issueEvidenceVersions: plan.versions, operationId,
  };
}

async function publishAppend(
  deps: XrayResultPublishingDeps,
  artifact: RunArtifact,
  results: readonly PublishableResult[],
  request: Extract<PublishRequest, { mode: "append" }>,
  signal: AbortSignal | undefined,
  jiraAvailable: boolean,
  operationId: string
): Promise<PublishOutcome> {
  const plan = await planEvidence(artifact, results, deps, jiraAvailable, request.mode, signal);
  signal?.throwIfAborted();
  const payload = xrayJsonImporter.buildPayload({ results, request, evidenceFor: plan.evidenceFor });
  const response = await xrayJsonImporter.import(deps.transport, payload, signal, operationId);
  if (response.key && canonicalizeXrayKey(response.key) !== canonicalizeXrayKey(request.executionKey)) {
    throw new RemoteOutcomeUnknownError("Xray import", operationId, "Xray returned a different execution key.");
  }
  return {
    ref: { kind: "execution", key: executionKeyOf(response, request) },
    imported: results.length,
    warnings: [...plan.notes],
    issueEvidenceFiles: plan.issueFiles,
    issueEvidenceVersions: plan.versions,
    operationId,
  };
}

/**
 * The Xray `resultPublishing` capability: reconcile → importer → client. `searchTargets` needs Jira
 * credentials; without them it rejects with a
 * `NotSupportedError` and the dialog falls back to a plain key input. `publish` reconciles INSIDE
 * (importers never see an excluded/keyless result) and its single import POST creates the execution
 * WITH results; nothing runs remotely.
 */
export function createXrayResultPublishing(deps: XrayResultPublishingDeps): ResultPublishingCapability {
  const searchIssues = deps.searchIssues ?? searchJiraIssues;
  const searchProjects = deps.searchProjects ?? searchJiraProjects;
  const resolveIssueType = deps.resolveIssueType ?? resolveExecutionIssueType;
  return {
    async searchTargets(kind, query, signal): Promise<readonly PublishTarget[]> {
      const credentials = await deps.jiraCredentials();
      if (credentials === undefined) {
        throw new NotSupportedError(
          "Searching Jira needs credentials, add them in Xray setup, or type the key directly."
        );
      }
      // Projects have no JQL query: the endpoint's own `query` parameter narrows on key and name, so
      // the match happens server-side and a hit past the project cap is still found.
      if (kind === "project") {
        const result = await searchProjects({
          site: deps.site(),
          credentials,
          query,
          logger: deps.logger,
          ...(signal !== undefined ? { signal } : {}),
        });
        return result.projects.map((project) => toPublishTarget({ key: project.key, summary: project.name }));
      }
      const result = await searchIssues({
        site: deps.site(),
        credentials,
        kind,
        query,
        executionIssueType: deps.executionIssueType(),
        logger: deps.logger,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (result.truncated && result.issues.length === 0) {
        throw new Error("Jira returned no readable issues. Search again, or type the key directly.");
      }
      return result.issues.map(toPublishTarget);
    },
    async publish(artifact, request, signal): Promise<PublishOutcome> {
      signal?.throwIfAborted();
      const operationId = randomUUID();
      const results = publishableResults(artifact).publishable;
      // Jira creds are both the issue-attachment destination's only key AND the createmeta resolver's
      // credential, so the object itself (not just its presence) flows into the create path. `planEvidence`
      // still only needs presence, to fall the issue stream back to payload embedding (never a lost blob).
      const credentials = await deps.jiraCredentials();
      return request.mode === "create-new"
        ? publishCreate(deps, resolveIssueType, artifact, results, request, signal, credentials, operationId)
        : publishAppend(deps, artifact, results, request, signal, credentials !== undefined, operationId);
    },
  };
}
