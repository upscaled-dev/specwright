import type { Memento } from "vscode";
import { ConnectionVerifyResult, MetadataCapability, TestAuthoringCapability } from "../traceability/contracts";
import { TraceabilityAdapterFactory } from "../traceability/adapter-registry";
import { canonicalizeXrayKey, normalizeSiteUrl, projectFromKey, XrayAdapter } from "./xray-adapter";
import { XrayClient } from "./xray-client";
import { JiraProjectSearchResult, searchJiraProjects } from "./jira-project-search";
import { XrayMetadataCapability } from "./xray-metadata";
import { xrayMetadataCacheIdentity, XrayMetadataCache } from "./xray-metadata-cache";
import { parseXrayRegion } from "./xray-region";
import { XrayCredentialStore } from "./xray-credential-store";
import type { XrayConnectionOutcome, XrayProbe } from "./xray-connection-test";
import { StepResolver } from "./execution-importers";
import { createXrayResultPublishing } from "./xray-result-publishing";
import type { WorkspaceTrust } from "../core/workspace-trust";
import { trustedAdapter } from "../traceability/trusted-adapter";
import { currentAdapterVersions } from "../traceability/adapter-contract";
import { normalizeProjectKeys } from "../traceability/project-scope";
import {
  XrayOrganizationCache,
  XrayOrganizationCapability,
  XrayOrganizationReader,
} from "./xray-organization";

// The extension-side wiring the publish capability's create path needs: resolve a scenario's current
// step text (FeatureParser) and the owning workspace root for the cucumber `uri` relativization.
export interface XrayPublishSupport {
  createStepResolver: () => StepResolver;
  workspaceRootFor: (filePath: string) => string | undefined;
}

// An auth-only probe can only land in the ok/auth/network stages: ok is a verified handshake,
// network means the site was unreachable, and every other stage is an authentication failure.
function toVerifyResult(outcome: XrayConnectionOutcome): ConnectionVerifyResult {
  if (outcome.ok) {
    return { status: "ok", message: outcome.message };
  }
  if (outcome.stage === "network") {
    return { status: "unreachable", message: outcome.message };
  }
  return { status: "auth-failed", message: outcome.message };
}

/**
 * Wires the Xray adapter's live capabilities: the region-aware client, the namespaced persistent
 * cache, and the metadata capability. Kept out of `xray-adapter.ts` so the connection-test module
 * (which the client's allowlist helpers live in) never forms an import cycle with the adapter.
 * `probe` and `memento` are injected the same way the verify probe went in.
 */
export function createXrayAdapterFactory(
  credentialStore: XrayCredentialStore,
  probe: XrayProbe,
  memento: Memento,
  publishSupport: XrayPublishSupport,
  workspaceTrust: WorkspaceTrust
): TraceabilityAdapterFactory {
  return {
    id: "xray",
    ...currentAdapterVersions(
      "connection",
      "metadata",
      "automationBinding",
      "remoteSearch",
      "projectDirectory",
      "organization",
      "testAuthoring",
      "resultPublishing"
    ),
    create: (ctx) => {
      const region = parseXrayRegion(ctx.config.xrayApiRegion);
      const site = normalizeSiteUrl(ctx.config.xraySiteUrl);
      const requireCurrent = (): void => {
        if (normalizeSiteUrl(ctx.config.xraySiteUrl) !== site) {
          throw new Error("The Xray site changed. Reopen the action for the current connection.");
        }
      };
      const credentials = () => (site ? credentialStore.getCredentials(site) : Promise.resolve(undefined));
      const jiraCredentials = () => (site ? credentialStore.getJiraCredentials(site) : Promise.resolve(undefined));
      const verify = (signal?: AbortSignal): Promise<ConnectionVerifyResult> =>
        probe(
          {
            site,
            region,
            credentialStore,
            logger: ctx.logger,
            knownTestKeys: () => [],
          },
          { authOnly: true },
          signal
        ).then(toVerifyResult);
      const client = new XrayClient({
        region,
        logger: ctx.logger,
        credentials,
        requireCurrent,
      });
      // Account = the non-secret client id, read from SecretStorage per §7 (never a hashed secret).
      const account = async (): Promise<string | undefined> =>
        (await credentials())?.clientId;
      const cacheIdentity = xrayMetadataCacheIdentity(region, site, account);
      const cache = new XrayMetadataCache(memento, cacheIdentity);
      // The project directory rides the Jira REST credentials, which are optional: without them the
      // connection can still read Xray, so "no Jira access" is an empty directory, not a failure.
      const listProjects = async (signal?: AbortSignal): Promise<JiraProjectSearchResult | undefined> => {
        const credentials = await jiraCredentials();
        if (!credentials) {
          return undefined;
        }
        requireCurrent();
        return searchJiraProjects({ site, credentials, logger: ctx.logger, ...(signal ? { signal } : {}) });
      };
      const baseMetadata = new XrayMetadataCapability({
        client,
        cache,
        config: ctx.config,
        logger: ctx.logger,
        account,
        // Every credential change drops the JWT and re-stamps/reloads state for the current account,
        // so a same-site account switch never serves the prior account's data.
        onCredentialsChange: credentialStore.onDidChange,
        listProjects,
        canonicalizeKey: canonicalizeXrayKey,
      });
      const organization = new XrayOrganizationCapability({
        reader: new XrayOrganizationReader(client),
        metadata: baseMetadata,
        cache: new XrayOrganizationCache(memento, cacheIdentity),
        config: ctx.config,
        logger: ctx.logger,
        account,
        onCredentialsChange: credentialStore.onDidChange,
        projectOf: projectFromKey,
      });
      const metadata: MetadataCapability & { dispose(): Promise<void> } = {
        onDidChange: baseMetadata.onDidChange,
        snapshot: () => baseMetadata.snapshot(),
        sync: async (scope, signal, progress) => {
          await baseMetadata.sync(scope, signal, progress);
          const catalogued = baseMetadata.snapshot().catalogueProjects;
          const requested = new Set(normalizeProjectKeys(scope.projectKeys ?? []));
          const projects = normalizeProjectKeys(catalogued).filter((key) => requested.has(key));
          // The organization catalogue rides along with the metadata sync it follows. Its failure is
          // reported and left unsynced rather than failing a sync whose metadata already committed.
          if (!signal?.aborted && projects.length > 0) {
            await organization.sync(projects, signal).catch((error: unknown) => {
              ctx.logger.warn(`Xray organization sync failed: ${String(error)}`);
            });
          }
        },
        dispose: () => baseMetadata.dispose(),
      };
      const resultPublishing = createXrayResultPublishing({
        transport: client,
        resolveTestContainer: (kind, key, signal) => client.resolveTestContainer(kind, key, signal),
        site: () => {
          requireCurrent();
          return site;
        },
        jiraCredentials,
        createStepResolver: publishSupport.createStepResolver,
        workspaceRootFor: publishSupport.workspaceRootFor,
        attachTo: () => ctx.config.xrayAttachTo,
        executionIssueType: () => ctx.config.xrayExecutionIssueType,
        logger: ctx.logger,
      });
      // A thin wrapper over the client's authoring mutations, with no cache/account state: each one
      // reads its result back inline and the subsequent `mergeKeys` (on the metadata capability) owns
      // persistence and its account guards.
      const testAuthoring: TestAuthoringCapability = {
        createTest: (spec, signal) => client.createTest(spec, signal),
        createTestSet: (spec, signal) => client.createTestSet(spec.project, spec.summary, spec.testIssueIds, signal),
        createTestPlan: (spec, signal) => client.createTestPlan(spec.project, spec.summary, spec.testIssueIds, signal),
        resolveTestContainer: (kind, key, signal) => client.resolveTestContainer(kind, key, signal),
        addTestsToContainer: (kind, issueId, testIssueIds, signal) =>
          client.addTestsToContainer(kind, issueId, testIssueIds, signal),
        createTestExecution: (spec, signal) => client.createTestExecution(spec.project, spec.summary, signal),
        pushGherkin: (issueId, gherkin, signal) => client.updateGherkinTestDefinition(issueId, gherkin, signal),
      };
      // The capability implements metadata, remote search, and the project directory over the same
      // client/state, so it fills all three adapter slots. The linkScenario picker's remote-search
      // section is thereby gated on the live (synced) adapter, never the browse-only instance.
      // Authoring rides the same live client, so the "create a new test" entry is gated the same way.
      const adapter = new XrayAdapter(ctx.config, {
        site,
        credentialStore,
        verify,
        metadata,
        remoteSearch: baseMetadata,
        resultPublishing,
        testAuthoring,
        projectDirectory: baseMetadata,
        organization,
      });
      return trustedAdapter(adapter, workspaceTrust, requireCurrent);
    },
  };
}
