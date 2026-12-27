import type { WorkspaceTrust } from "../core/workspace-trust";
import type {
  AttachmentCapability,
  AutomationBindingCapability,
  ConnectionCapability,
  CoverageCapability,
  MetadataCapability,
  OrganizationCapability,
  ProjectDirectoryCapability,
  RemoteSearchCapability,
  ResultPublishingCapability,
  TestAuthoringCapability,
  TraceabilityAdapter,
} from "./contracts";

interface AdapterAccess extends Pick<WorkspaceTrust, "available" | "run"> {
  read<T>(operation: () => T): T;
}

function connectionOf(
  capability: ConnectionCapability | undefined,
  trust: AdapterAccess
): ConnectionCapability | undefined {
  if (!capability) {return undefined;}
  const verify = capability.verify?.bind(capability);
  return {
    onDidChange: capability.onDidChange,
    get label() {return trust.read(() => capability.label);},
    isConnected: () => {
      return trust.available
        ? trust.run(() => capability.isConnected())
        : Promise.resolve(false);
    },
    ...(verify
      ? { verify: (signal?: AbortSignal) =>
          trust.run((trustedSignal) => verify(trustedSignal), signal) }
      : {}),
  };
}

function metadataOf(
  capability: MetadataCapability | undefined,
  trust: AdapterAccess
): MetadataCapability | undefined {
  if (!capability) {return undefined;}
  return {
    onDidChange: capability.onDidChange,
    snapshot: () => trust.read(() => capability.snapshot()),
    sync: (scope, signal, progress) =>
      trust.run((trustedSignal) => capability.sync(scope, trustedSignal, progress), signal),
  };
}

function coverageOf(
  capability: CoverageCapability | undefined,
  trust: AdapterAccess
): CoverageCapability | undefined {
  return capability
    ? { coverageFor: (ref, signal) => trust.run((trusted) => capability.coverageFor(ref, trusted), signal) }
    : undefined;
}

function bindingOf(
  capability: AutomationBindingCapability | undefined,
  trust: AdapterAccess
): AutomationBindingCapability | undefined {
  return capability
    ? {
        classify: (meta) => capability.classify(meta),
        bind: (ref, signal) => trust.run((trusted) => capability.bind(ref, trusted), signal),
      }
    : undefined;
}

function searchOf(
  capability: RemoteSearchCapability | undefined,
  trust: AdapterAccess
): RemoteSearchCapability | undefined {
  return capability
    ? {
        search: (query, signal) => trust.run((trusted) => capability.search(query, trusted), signal),
        mergeKeys: (keys, signal) => trust.run((trusted) => capability.mergeKeys(keys, trusted), signal),
      }
    : undefined;
}

function projectsOf(
  capability: ProjectDirectoryCapability | undefined,
  trust: AdapterAccess
): ProjectDirectoryCapability | undefined {
  return capability
    ? {
        cached: () => {
          const cached = trust.read(() => capability.cached());
          if (trust.available) {
            trust.run((signal) => capability.list(signal)).catch(() => undefined);
          }
          return cached;
        },
        list: (signal) => trust.run((trusted) => capability.list(trusted), signal),
      }
    : undefined;
}

function organizationOf(
  capability: OrganizationCapability | undefined,
  trust: AdapterAccess
): OrganizationCapability | undefined {
  return capability
    ? {
        onDidChange: capability.onDidChange,
        snapshot: () => trust.read(() => capability.snapshot()),
        sync: (projects, signal) => trust.run((trusted) => capability.sync(projects, trusted), signal),
        refreshTestSet: (key, signal) => trust.run((trusted) => capability.refreshTestSet(key, trusted), signal),
      }
    : undefined;
}

function authoringOf(
  capability: TestAuthoringCapability | undefined,
  trust: AdapterAccess
): TestAuthoringCapability | undefined {
  if (!capability) {return undefined;}
  const createTestSet = capability.createTestSet?.bind(capability);
  const createTestPlan = capability.createTestPlan?.bind(capability);
  const resolveTestContainer = capability.resolveTestContainer?.bind(capability);
  const addTestsToContainer = capability.addTestsToContainer?.bind(capability);
  const createTestExecution = capability.createTestExecution?.bind(capability);
  const pushGherkin = capability.pushGherkin?.bind(capability);
  return {
    createTest: (spec, signal) => trust.run((trusted) => capability.createTest(spec, trusted), signal),
    ...(createTestSet
      ? { createTestSet: (spec, signal) => trust.run((trusted) => createTestSet(spec, trusted), signal) }
      : {}),
    ...(createTestPlan
      ? { createTestPlan: (spec, signal) => trust.run((trusted) => createTestPlan(spec, trusted), signal) }
      : {}),
    ...(resolveTestContainer
      ? { resolveTestContainer: (kind, key, signal) =>
          trust.run((trusted) => resolveTestContainer(kind, key, trusted), signal) }
      : {}),
    ...(addTestsToContainer
      ? { addTestsToContainer: (kind, issueId, testIssueIds, signal) =>
          trust.run((trusted) => addTestsToContainer(kind, issueId, testIssueIds, trusted), signal) }
      : {}),
    ...(createTestExecution
      ? { createTestExecution: (spec, signal) => trust.run((trusted) => createTestExecution(spec, trusted), signal) }
      : {}),
    ...(pushGherkin
      ? { pushGherkin: (id, gherkin, signal) => trust.run((trusted) => pushGherkin(id, gherkin, trusted), signal) }
      : {}),
  };
}

function publishingOf(
  capability: ResultPublishingCapability | undefined,
  trust: AdapterAccess
): ResultPublishingCapability | undefined {
  return capability
    ? {
        searchTargets: (kind, query, signal) =>
          trust.run((trusted) => capability.searchTargets(kind, query, trusted), signal),
        publish: (artifact, request, signal) =>
          trust.run((trusted) => capability.publish(artifact, request, trusted), signal),
      }
    : undefined;
}

function attachmentsOf(
  capability: AttachmentCapability | undefined,
  trust: AdapterAccess
): AttachmentCapability | undefined {
  return capability
    ? { attach: (target, files, signal) => trust.run((trusted) => capability.attach(target, files, trusted), signal) }
    : undefined;
}

/**
 * Admits every remote call through workspace trust. Cached reads need no trust, but they and the remote
 * calls both throw once `requireCurrent` does, so an adapter kept past a site switch serves nothing.
 */
export function trustedAdapter(
  adapter: TraceabilityAdapter,
  trust: WorkspaceTrust,
  requireCurrent: () => void = () => undefined
): TraceabilityAdapter {
  const access: AdapterAccess = {
    get available() {return trust.available;},
    read: (operation) => {
      requireCurrent();
      return operation();
    },
    run: (operation, signal) => trust.run(
      (trustedSignal) => access.read(() => operation(trustedSignal)),
      signal
    ),
  };
  return {
    id: adapter.id,
    label: adapter.label,
    get keyGrammar() {return adapter.keyGrammar;},
    browseUrl: (ref) => access.read(() => adapter.browseUrl(ref)),
    connection: connectionOf(adapter.connection, access),
    metadata: metadataOf(adapter.metadata, access),
    coverage: coverageOf(adapter.coverage, access),
    automationBinding: bindingOf(adapter.automationBinding, access),
    remoteSearch: searchOf(adapter.remoteSearch, access),
    projectDirectory: projectsOf(adapter.projectDirectory, access),
    organization: organizationOf(adapter.organization, access),
    testAuthoring: authoringOf(adapter.testAuthoring, access),
    resultPublishing: publishingOf(adapter.resultPublishing, access),
    attachments: attachmentsOf(adapter.attachments, access),
    dispose: () => adapter.dispose?.(),
  };
}
