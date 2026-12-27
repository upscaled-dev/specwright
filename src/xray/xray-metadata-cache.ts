import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { TestCaseMetadata } from "../traceability/contracts";
import type { Logger } from "../utils/logger";
import { XrayCachePage } from "./xray-client";
import { xrayBaseUrl, type XrayRegion } from "./xray-region";

// Bump to invalidate every persisted snapshot when the stored shape changes. It is the last segment
// of the storage key, so old-schema entries become unreachable rather than mis-parsed.
// Version 5 could claim complete coverage after skipping a short page.
export const CACHE_SCHEMA_VERSION = 6;

export interface CachedMetadata {
  schemaVersion: number;
  syncedAt: number;
  fetchedScopes: string[];
  catalogueProjects: string[];
  completeProjects: string[];
  verifiedAbsentKeys: string[];
  // Optional because it landed without a schema bump: entries written by an earlier build of this
  // version carry no flag, and an absent one reads as "not truncated".
  truncated?: boolean | undefined;
  errors: string[];
  // Stored as an array (each entry carries its own key) so a plain Memento round-trips it as JSON.
  tests: TestCaseMetadata[];
  pages: XrayCachePage[];
}

export interface XrayCacheIdentity {
  // The Xray region host and, for live adapters, the normalized Jira site.
  readonly endpoint: string;
  // A non-secret account identifier (the Xray client id). Never derived by hashing a secret.
  readonly account: () => Promise<string | undefined>;
  readonly workspaceId: string;
}

/** One cache identity shape for both the live adapter and read-only connection status. */
export function xrayMetadataCacheIdentity(
  region: XrayRegion,
  site: string,
  account: () => Promise<string | undefined>,
): XrayCacheIdentity {
  const endpoint = `${new URL(xrayBaseUrl(region)).host}/${encodeURIComponent(site)}`;
  return { endpoint, account, workspaceId: currentWorkspaceId() };
}

// §7 identity: traceability:{namespace}:{endpoint}:{account}:{workspace}:{schemaVersion}. Keying on
// site, account and region keeps each connection's cache separate, so
// no account means no key at all: the caller stores and reads nothing. Each namespace carries its own
// schema version, since the payloads version independently.
export function cacheStorageKey(
  identity: XrayCacheIdentity,
  namespace: string,
  schemaVersion: number,
  account: string | undefined
): string | undefined {
  return account
    ? `traceability:${namespace}:${identity.endpoint}:${account}:${identity.workspaceId}:${schemaVersion}`
    : undefined;
}

/**
 * Deletes what this account and workspace stored under the region host alone, before the endpoint named
 * the site. Any site on the host could have written those entries, so none can be trusted for this one.
 */
export function removeSitelessEntries(
  memento: vscode.Memento,
  identity: XrayCacheIdentity,
  namespace: string,
  account: string | undefined,
  logger?: Logger
): void {
  const [host, site] = identity.endpoint.split("/");
  if (!host || site === undefined || !account) {return;}
  const prefix = `traceability:${namespace}:${host}:${account}:${identity.workspaceId}:`;
  for (const key of memento.keys()) {
    if (!key.startsWith(prefix)) {continue;}
    // A removal that fails is tried again on the next load.
    memento.update(key, undefined).then(undefined, (error) => {
      logger?.debug(`Removing an outdated ${namespace} cache entry failed: ${String(error)}`);
    });
  }
}

// A stable per-workspace segment from the folder paths (not secret, a plain hash keeps the key
// bounded and separator-safe). No folders open → a fixed sentinel.
export function currentWorkspaceId(): string {
  const paths = (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => folder.uri.fsPath)
    .sort((a, b) => a.localeCompare(b));
  if (paths.length === 0) {
    return "no-workspace";
  }
  return createHash("sha1").update(paths.join("|")).digest("hex").slice(0, 16);
}

export class XrayMetadataCache {
  constructor(
    private readonly memento: vscode.Memento,
    private readonly identity: XrayCacheIdentity
  ) {}

  private keyFor(account: string | undefined): string | undefined {
    return cacheStorageKey(this.identity, "xray", CACHE_SCHEMA_VERSION, account);
  }

  public async load(logger?: Logger): Promise<CachedMetadata | undefined> {
    const account = await this.identity.account();
    removeSitelessEntries(this.memento, this.identity, "xray", account, logger);
    const key = this.keyFor(account);
    if (!key) {
      return undefined;
    }
    const stored = this.memento.get<CachedMetadata>(key);
    if (stored?.schemaVersion !== CACHE_SCHEMA_VERSION) {
      return undefined;
    }
    return stored;
  }

  public save(data: CachedMetadata): Promise<void> {
    return this.identity.account().then((account) => this.saveForAccount(account, data));
  }

  // Writes under an explicitly-supplied account, never a live read; the caller captures the account
  // at the start of its work so a cross-window rotation mid-write can't retarget the key (§7 TOCTOU).
  public async saveForAccount(account: string | undefined, data: CachedMetadata): Promise<void> {
    const key = this.keyFor(account);
    if (!key) {
      return;
    }
    await this.memento.update(key, data);
  }
}
