import { serverText } from "../utils/text";
import { describeShape } from "./xray-diagnostics";
import { readJira, type JiraConnection } from "./jira-request";

const MAX_PAGES = 10;
const MAX_RESULTS = 200;

// Resolution is a best-effort diagnosis, not a gate. A transient Jira failure must never block a
// publish that might still succeed, but a successful createmeta listing that lacks the type is
// authoritative proof the create would 400, so the caller can fail fast instead of guessing.
export type IssueTypeResolution =
  | { readonly kind: "resolved"; readonly name: string }
  | {
      readonly kind: "unavailable";
      readonly availableNames: string[];
      readonly subtaskNames: string[];
      // Display name of the subtask entry that matched the target, when one did. The match itself is
      // reported because it can hide behind a localized display name that subtaskNames alone cannot
      // reveal, so the caller must never re-derive it by comparing names.
      readonly subtaskMatch: string | undefined;
      readonly teamManaged: boolean;
    }
  | { readonly kind: "unknown" };

export interface IssueTypeResolverDeps extends JiraConnection {
  projectKey: string;
  // The work type name the project maps to Xray's Test Execution entity (`xray.executionIssueType`),
  // which is not always the Xray default: a team-managed project can map its own name instead.
  executionIssueType: string;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

interface IssueTypeEntry {
  identity: string;
  name: string;
  untranslatedName: string | undefined;
  subtask: boolean;
  projectScoped: boolean;
}

function parseIssueTypes(rows: readonly unknown[]): IssueTypeEntry[] {
  const entries: IssueTypeEntry[] = [];
  for (const entry of rows) {
    const name = readString((entry as { name?: unknown } | null)?.name);
    if (name === undefined) {
      continue;
    }
    const id = readString((entry as { id?: unknown } | null)?.id);
    entries.push({
      identity: id === undefined ? `name:${name.toLowerCase()}` : `id:${id}`,
      name,
      untranslatedName: readString((entry as { untranslatedName?: unknown } | null)?.untranslatedName),
      subtask: (entry as { subtask?: unknown } | null)?.subtask === true,
      projectScoped: readString((entry as { scope?: { type?: unknown } } | null)?.scope?.type) === "PROJECT",
    });
  }
  return entries;
}

// Subtask issue types can never host an execution, so they are excluded from the match and reported
// separately as subtaskNames plus the subtaskMatch fact: a project whose only execution work type is
// a subtask still fails, but the caller can say so instead of claiming the type is absent, and it can
// say so for a localized subtask entry too. The exact `name` is returned verbatim (the create payload
// must echo the project's own casing, not the canonical constant).
function resolveFrom(entries: IssueTypeEntry[], executionIssueType: string): IssueTypeResolution {
  const target = executionIssueType.toLowerCase();
  const matches = (entry: IssueTypeEntry): boolean =>
    entry.name.toLowerCase() === target || entry.untranslatedName?.toLowerCase() === target;
  const availableNames: string[] = [];
  const subtaskNames: string[] = [];
  let subtaskMatch: string | undefined;
  let teamManaged = false;
  for (const entry of entries) {
    if (entry.projectScoped) {
      teamManaged = true;
    }
    if (entry.subtask) {
      subtaskNames.push(entry.name);
      if (subtaskMatch === undefined && matches(entry)) {
        subtaskMatch = entry.name;
      }
      continue;
    }
    if (matches(entry)) {
      return { kind: "resolved", name: entry.name };
    }
    availableNames.push(entry.name);
  }
  return { kind: "unavailable", availableNames, subtaskNames, subtaskMatch, teamManaged };
}

/**
 * Resolves the Jira issue type name a Test Execution create must carry FOR THE TARGET PROJECT via
 * `GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes` (basic auth). Returns a total
 * {@link IssueTypeResolution}: `resolved` with the project's verbatim name when a non-subtask type
 * matches `deps.executionIssueType` case-insensitively (by `name` or `untranslatedName`),
 * `unavailable` with the project's non-subtask type names, the excluded subtask names plus the one
 * that matched the target (`subtaskMatch`), and a `teamManaged` flag (true when any listed type
 * carries a `PROJECT`-scoped entry) when the listing succeeds but lacks it, and `unknown` on any HTTP
 * error, network fault, timeout, or unparseable body. Never throws. A refused response is logged with
 * its body verbatim, masked by {@link jiraSecrets}, JWT-scrubbed and clipped at 300; a successful one
 * is logged as status/shape only.
 */
export async function resolveExecutionIssueType(deps: IssueTypeResolverDeps): Promise<IssueTypeResolution> {
  const path = `issue/createmeta/${encodeURIComponent(deps.projectKey)}/issuetypes?maxResults=${MAX_RESULTS}`;
  const entries: IssueTypeEntry[] = [];
  const identities = new Set<string>();
  let total: number | undefined;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const start = entries.length;
      const endpoint = start ? `${path}&startAt=${start}` : path;
      const result = await readJira(deps, endpoint, { operation: "jira.issue-types.read" }, ({ ok, status, data, refusal }) => {
        if (!ok) {
          deps.logger.warn(`Issue-type resolution failed (HTTP ${status}); response body:\n${serverText(refusal)}`);
          return undefined;
        }
        deps.logger.info(`GET /rest/api/3/issue/createmeta/{projectKey}/issuetypes → ${status}; body shape:\n${JSON.stringify(describeShape(data), null, 2)}`);
        return data as { startAt?: unknown; total?: unknown; issueTypes?: unknown; isLast?: unknown } | undefined;
      });
      if (!Array.isArray(result?.issueTypes)) {break;}
      const rows = parseIssueTypes(result.issueTypes);
      for (const row of rows) {
        if (identities.has(row.identity)) {return { kind: "unknown" };}
        identities.add(row.identity);
      }
      const match = resolveFrom(rows, deps.executionIssueType);
      if (match.kind === "resolved") {return match;}
      if (rows.length !== result.issueTypes.length || result.startAt !== start ||
        typeof result.total !== "number" || !Number.isSafeInteger(result.total) ||
        (total !== undefined && total !== result.total)) {break;}
      total = result.total;
      entries.push(...rows);
      if (entries.length === total && (result.isLast === undefined || result.isLast === true)) {return resolveFrom(entries, deps.executionIssueType);}
      if (rows.length === 0 || entries.length >= total || result.isLast === true) {break;}
    }
  } catch {
    deps.logger.warn("Issue-type resolution could not reach Jira.");
  }
  return { kind: "unknown" };
}
