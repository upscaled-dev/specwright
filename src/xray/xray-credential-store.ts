import * as vscode from "vscode";
import { normalizeSiteUrl } from "./xray-adapter";
import type { WorkspaceTrust } from "../core/workspace-trust";

export interface XrayCredentials {
  clientId: string;
  clientSecret: string;
}

// Optional Jira basic-auth pair (§6 reserved slots). Both-or-neither: the store never holds a lone
// half, so a project view either has real Jira access or falls back to tag-derived probes.
export interface XrayJiraCredentials {
  email: string;
  token: string;
}

const SECRET_KEY_PREFIX = "specwright.xray:";

type CredentialField = "clientId" | "clientSecret" | "jiraEmail" | "jiraToken";

// Plan §6: `specwright.xray:{siteUrl}:{field}`, site normalized so a pasted scheme/trailing slash
// resolves to the same entry as the bare host. An empty normalized host would produce a degenerate
// shared key (`specwright.xray::…`) that no command could ever address again; refuse it.
function credentialKey(siteUrl: string, field: CredentialField): string {
  const normalized = normalizeSiteUrl(siteUrl);
  if (normalized === "") {
    throw new Error("Xray site URL normalizes to an empty host");
  }
  return `${SECRET_KEY_PREFIX}${normalized}:${field}`;
}

export class XrayCredentialStore implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  // The credential store is the source of truth for connection state (§6); consumers reconcile off
  // this event instead of polling.
  public readonly onDidChange = this._onDidChange.event;
  private readonly secretsSubscription: vscode.Disposable | undefined;
  // Keys this store just wrote itself. An own write fires onDidChange directly; the bridged
  // SecretStorage event for the same key would double-fire, so we consume one bridged event per key.
  private readonly selfWrittenKeys = new Set<string>();

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly workspaceTrust: WorkspaceTrust
  ) {
    // Credential edits from another window arrive through SecretStorage; re-surface them as our own
    // change so every window's connection state stays in sync (own writes fire onDidChange directly).
    this.secretsSubscription = this.secrets.onDidChange?.((event) => {
      if (!event.key.startsWith(SECRET_KEY_PREFIX)) {
        return;
      }
      if (this.selfWrittenKeys.delete(event.key)) {
        return;
      }
      this._onDidChange.fire();
    });
  }

  // Bounded to the last write's keys; a coalescing host that never re-delivers per-key leaves at
  // most a handful of stale entries, cleared on the next write.
  private trackSelfWrites(...keys: string[]): void {
    if (!this.secretsSubscription) {
      return;
    }
    this.selfWrittenKeys.clear();
    for (const key of keys) {
      this.selfWrittenKeys.add(key);
    }
  }

  private async write(key: string, value: string | undefined): Promise<void> {
    if (value === undefined) {
      await this.secrets.delete(key);
    } else {
      await this.secrets.store(key, value);
    }
  }

  private async rollback(
    entries: ReadonlyArray<readonly [string, string | undefined]>,
    originalError: unknown
  ): Promise<never> {
    const results = await Promise.allSettled(entries.map(([key, value]) =>
      this.write(key, value)
    ));
    const recoveryErrors = results.flatMap((result) => {
      return result.status === "rejected" ? [result.reason as unknown] : [];
    });
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        [originalError, ...recoveryErrors],
        "Credential update failed and the previous values could not be fully restored. " +
          "Credentials may be incomplete; reconnect and re-enter or clear them."
      );
    }
    throw originalError;
  }

  public async getCredentials(siteUrl: string): Promise<XrayCredentials | undefined> {
    this.workspaceTrust.require();
    const clientId = await this.secrets.get(credentialKey(siteUrl, "clientId"));
    this.workspaceTrust.require();
    const clientSecret = await this.secrets.get(credentialKey(siteUrl, "clientSecret"));
    this.workspaceTrust.require();
    if (!clientId || !clientSecret) {
      return undefined;
    }
    return { clientId, clientSecret };
  }

  private async update(site: string, fields: readonly (readonly [CredentialField, string?])[]): Promise<void> {
    this.workspaceTrust.require();
    const entries = fields.map(([field, value]) => [credentialKey(site, field), value] as const);
    const previous: [string, string | undefined][] = [];
    for (const [key] of entries) {
      previous.push([key, await this.secrets.get(key)]);
      this.workspaceTrust.require();
    }
    this.trackSelfWrites(...entries.map(([key]) => key));
    let attempted = 0;
    try {
      for (const [key, value] of entries) {
        attempted++;
        await this.write(key, value);
        this.workspaceTrust.require();
      }
    } catch (error) {
      // A rejected storage operation may already have changed its key.
      this.selfWrittenKeys.clear();
      await this.rollback(previous.slice(0, attempted), error);
    } finally {
      this._onDidChange.fire();
    }
  }

  public setCredentials(siteUrl: string, clientId: string, clientSecret: string): Promise<void> {
    return this.update(siteUrl, [["clientId", clientId], ["clientSecret", clientSecret]]);
  }

  public clearCredentials(siteUrl: string): Promise<void> {
    return this.update(siteUrl, [["clientId"], ["clientSecret"], ["jiraEmail"], ["jiraToken"]]);
  }

  public async hasCredentials(siteUrl: string): Promise<boolean> {
    return (await this.getCredentials(siteUrl)) !== undefined;
  }

  public async getJiraCredentials(siteUrl: string): Promise<XrayJiraCredentials | undefined> {
    this.workspaceTrust.require();
    const email = await this.secrets.get(credentialKey(siteUrl, "jiraEmail"));
    this.workspaceTrust.require();
    const token = await this.secrets.get(credentialKey(siteUrl, "jiraToken"));
    this.workspaceTrust.require();
    if (!email || !token) {
      return undefined;
    }
    return { email, token };
  }

  public setJiraCredentials(siteUrl: string, email: string, token: string): Promise<void> {
    return this.update(siteUrl, [["jiraEmail", email], ["jiraToken", token]]);
  }

  public clearJiraCredentials(siteUrl: string): Promise<void> {
    return this.update(siteUrl, [["jiraEmail"], ["jiraToken"]]);
  }

  public async hasJiraCredentials(siteUrl: string): Promise<boolean> {
    return (await this.getJiraCredentials(siteUrl)) !== undefined;
  }

  public dispose(): void {
    this.secretsSubscription?.dispose();
    this._onDidChange.dispose();
  }
}
