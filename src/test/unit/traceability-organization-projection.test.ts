import { describe, expect, it } from "vitest";
import {
  ORGANIZATION_DISPLAY_LIMIT,
  REPOSITORY_FOLDER_DEPTH_LIMIT,
  REPOSITORY_FOLDER_NODE_LIMIT,
  projectTraceabilityOrganization,
  resolveRepositoryFolderPreview,
} from "../../traceability/traceability-organization-projection";
import type { OrganizationProjection } from "../../traceability/traceability-organization-projection";
import type { OrganizationSnapshot } from "../../traceability/contracts";
import type { TraceabilitySnapshot } from "../../traceability/traceability-model";

const scenario = { filePath: "/ws/a.feature", line: 3, name: "Mapped", kind: "scenario" as const };
const mapped: TraceabilitySnapshot = {
  links: [{ testKey: "SHOP-1", scenario, reqKeys: [] }],
  untraced: [], orphans: [], stale: false, completeProjects: ["SHOP"], errors: [],
};

function organization(over: Partial<OrganizationSnapshot> = {}): OrganizationSnapshot {
  return { repositories: [], testSetProjects: [], stale: false, omittedTestSetProjectCount: 0, omittedRepositoryProjectCount: 0, ...over };
}

function folderRows(projection: OrganizationProjection): { path: string; description: string | undefined }[] {
  return projection.rows.filter((row) => row.icon === "folder-library").map((row) => {
    const node = projection.nodes.get(row.id);
    return { path: node?.kind === "repositoryFolder" ? node.folderPath : row.label, description: row.description };
  });
}

function repository(tests: OrganizationSnapshot["repositories"][number]["tests"]): OrganizationSnapshot {
  return organization({ repositories: [{ projectKey: "SHOP", tests, complete: true, truncated: false, errors: [] }] });
}

describe("traceability organization projection", () => {
  it("emits each folder's tests directly under their own folder row", () => {
    const snapshot = organization({ repositories: [{
      projectKey: "SHOP",
      tests: [
        { key: "SHOP-2", repositoryFolder: { name: "B", path: "/B" } },
        { key: "SHOP-1", repositoryFolder: { name: "A", path: "/A" } },
      ],
      complete: true, truncated: false, errors: [],
    }] });

    const rows = projectTraceabilityOrganization(snapshot, mapped).rows.filter((row) => row.view === "repository");

    expect(rows.map((row) => row.label)).toEqual(["SHOP", "A", "SHOP-1", "B", "SHOP-2"]);
    expect(rows[2]?.parentId).toBe(rows[1]?.id);
    expect(rows[4]?.parentId).toBe(rows[3]?.id);
  });

  it("orders a folder's tests by issue number", () => {
    const rows = projectTraceabilityOrganization(repository([{ key: "SHOP-10" }, { key: "SHOP-2" }]), mapped).rows;
    expect(rows.filter((row) => row.icon === "beaker").map((row) => row.label)).toEqual(["SHOP-2", "SHOP-10"]);
  });

  it("keeps a folder named Unfiled apart from the tests that sit in no folder", () => {
    const snapshot = repository([
      { key: "SHOP-1", repositoryFolder: { name: "Unfiled", path: "/Unfiled" } },
      { key: "SHOP-2" },
      { key: "SHOP-3", repositoryFolder: { name: "Zebra", path: "/Zebra" } },
    ]);

    const projection = projectTraceabilityOrganization(snapshot, mapped);

    // The bucket of unfoldered tests sorts after every real folder, not where its key's punctuation
    // happens to land it.
    expect(folderRows(projection)).toEqual([
      { path: "/Unfiled", description: "1 remote test · 1 mapped locally" },
      { path: "/Zebra", description: "1 remote test · 0 mapped locally" },
      { path: "Unfiled", description: "1 remote test · 0 mapped locally" },
    ]);
    expect(projection.rows.filter((row) => row.icon === "folder-library").map((row) => row.label))
      .toEqual(["Unfiled", "Zebra", "Unfiled"]);
    expect(resolveRepositoryFolderPreview(snapshot, mapped, "SHOP", "/Unfiled")?.members.map((member) => member.label))
      .toEqual(["SHOP-1"]);
  });

  it("resolves traversal and empty segments to the folder key the clean path would take", () => {
    const snapshot = repository([
      { key: "SHOP-1", repositoryFolder: { name: "B", path: "/A/B" } },
      { key: "SHOP-2", repositoryFolder: { name: "B", path: "A/./B" } },
      { key: "SHOP-3", repositoryFolder: { name: "B", path: "A//B\\" } },
      { key: "SHOP-4", repositoryFolder: { name: "B", path: "A/../B" } },
    ]);

    expect(folderRows(projectTraceabilityOrganization(snapshot, mapped))).toEqual([
      { path: "/A", description: "3 remote tests · 1 mapped locally" },
      { path: "/A/B", description: "3 remote tests · 1 mapped locally" },
      { path: "/B", description: "1 remote test · 0 mapped locally" },
    ]);
  });

  it("dates the catalogue on the project row of both tabs", () => {
    const snapshot = organization({
      repositories: [{ projectKey: "SHOP", tests: [{ key: "SHOP-1" }], complete: true, truncated: false, errors: [] }],
      testSetProjects: [{ projectKey: "SHOP", testSets: [], complete: true, truncated: false, errors: [] }],
      syncedAt: Date.now() - 120_000,
    });

    const rows = projectTraceabilityOrganization(snapshot, mapped).rows.filter((row) => row.icon === "project");

    expect(rows.map((row) => row.description)).toEqual([
      "1 remote test · complete · synced 2m ago",
      "0 Test Sets · synced 2m ago",
    ]);
  });

  it("marks a stale catalogue on the project row of both tabs in the connection row's words", () => {
    const snapshot = organization({
      repositories: [{ projectKey: "SHOP", tests: [{ key: "SHOP-1" }, { key: "SHOP-2" }], complete: true, truncated: false, errors: [] }],
      testSetProjects: [{ projectKey: "SHOP", testSets: [], complete: true, truncated: true, errors: [] }],
      syncedAt: Date.now() - 3_600_000, stale: true,
    });

    const rows = projectTraceabilityOrganization(snapshot, mapped).rows.filter((row) => row.icon === "project");

    expect(rows.map((row) => row.description)).toEqual([
      "2 remote tests · complete · synced 1h ago (stale)",
      "0 Test Sets · truncated · synced 1h ago (stale)",
    ]);
  });

  it("says a tracker without an organization capability has no Repository or Test Sets", () => {
    expect(projectTraceabilityOrganization("absent", mapped).rows.map((row) => row.label)).toEqual([
      "This tracker does not provide a Test Repository.",
      "This tracker does not provide Test Sets.",
    ]);
  });

  it("keeps the sync prompt for a cached catalogue that is empty or unreadable", () => {
    const prompts = [
      "No complete Test Repository catalogue is cached. Sync Traceability to load it.",
      "No Test Sets are cached. Sync Traceability to load them.",
    ];
    expect(projectTraceabilityOrganization(organization(), mapped).rows.map((row) => row.label)).toEqual(prompts);
    expect(projectTraceabilityOrganization(undefined, mapped).rows.map((row) => row.label)).toEqual(prompts);
  });

  it("scopes a folder run to that folder, not to a sibling whose name it prefixes", () => {
    const snapshot = repository([
      { key: "SHOP-1", repositoryFolder: { name: "A", path: "/A" } },
      { key: "SHOP-2", repositoryFolder: { name: "AB", path: "/AB" } },
    ]);

    expect(resolveRepositoryFolderPreview(snapshot, mapped, "SHOP", "/A")?.members.map((member) => member.label))
      .toEqual(["SHOP-1"]);
  });
});

describe("traceability organization projection bounds", () => {
  it("shows only loaded membership facts when a Test Set is incomplete", () => {
    const result = projectTraceabilityOrganization(organization({
      testSetProjects: [{
        projectKey: "SHOP", complete: true, truncated: false, errors: [],
        testSets: [{
          key: "SHOP-301", issueId: "301", members: Array.from({ length: 50 }, (_, index) => ({ key: `SHOP-${index + 1}` })),
          remoteMemberCount: 100, membershipComplete: false, truncated: true, errors: ["membership incomplete"],
        }],
      }],
    }), mapped);
    const row = result.rows.find((candidate) => candidate.label === "SHOP-301");

    expect(row?.description).toContain("100 remote members · 50 loaded · membership incomplete");
    expect(row?.description).not.toContain("runnable locally");
    expect(row?.description).not.toContain("remote only");
  });

  it("caps amplified folder hierarchies and advertises no run from a truncated project", () => {
    const tests = Array.from({ length: REPOSITORY_FOLDER_NODE_LIMIT + 1 }, (_, index) => ({
      key: `SHOP-${index + 1}`, repositoryFolder: { name: `F${index}`, path: `/F${index}` },
    }));
    const snapshot = organization({
      repositories: [{ projectKey: "SHOP", tests, complete: true, truncated: false, errors: [] }],
    });

    const result = projectTraceabilityOrganization(snapshot, mapped);
    const folders = result.rows.filter((row) => row.icon === "folder-library");

    expect(folders).toHaveLength(REPOSITORY_FOLDER_NODE_LIMIT);
    expect(result.rows.find((row) => row.label === "SHOP")?.description).toContain("hierarchy truncated");
    expect(folders.every((row) => row.actions.every((action) => action.id !== "preview-run"))).toBe(true);
    expect(resolveRepositoryFolderPreview(snapshot, mapped, "SHOP", "/F0")).toBeUndefined();
    expect(result.nodes.get(folders[0]!.id)).not.toHaveProperty("selection");
  });

  it("fails closed when a repository path exceeds the depth limit", () => {
    const path = Array.from({ length: REPOSITORY_FOLDER_DEPTH_LIMIT + 1 }, (_, index) => `L${index}`).join("/");
    const snapshot = organization({ repositories: [{
      projectKey: "SHOP",
      tests: [{ key: "SHOP-1", repositoryFolder: { name: "deep", path } }],
      complete: true, truncated: false, errors: [],
    }] });

    const result = projectTraceabilityOrganization(snapshot, mapped);

    expect(result.rows.find((row) => row.label === "SHOP")?.description).toContain("hierarchy truncated");
    expect(result.rows.some((row) => row.actions.some((action) => action.id === "preview-run"))).toBe(false);
  });

  it("hard-caps browser organization rows and renders an omission warning", () => {
    const members = Array.from({ length: ORGANIZATION_DISPLAY_LIMIT + 100 }, (_, index) => ({ key: `SHOP-${index}` }));
    const result = projectTraceabilityOrganization(organization({ testSetProjects: [{
      projectKey: "SHOP", complete: false, truncated: true, errors: ["bounded"],
      testSets: [{ key: "SHOP-301", issueId: "301", members, remoteMemberCount: members.length, membershipComplete: true, truncated: false, errors: [] }],
    }] }), mapped);

    expect(result.rows.filter((row) => row.view === "test-sets")).toHaveLength(ORGANIZATION_DISPLAY_LIMIT);
    expect(result.rows.at(-1)?.label).toContain("Test Sets display reached");
  });

  it("keeps Test Sets whole and unblamed when the Repository tab reaches its limit", () => {
    const tests = Array.from({ length: ORGANIZATION_DISPLAY_LIMIT }, (_, index) => ({
      key: `SHOP-${index}`, repositoryFolder: { name: "Bulk", path: "/Bulk" },
    }));
    const result = projectTraceabilityOrganization(organization({ repositories: [{
      projectKey: "SHOP", tests, complete: true, truncated: false, errors: [],
    }], testSetProjects: [{
      projectKey: "SHOP", complete: true, truncated: false, errors: [],
      testSets: ["SHOP-90010", "SHOP-90002"].map((key) => ({
        key, issueId: key, members: [{ key: "SHOP-1" }], remoteMemberCount: 1, membershipComplete: true, truncated: false, errors: [],
      })),
    }] }), mapped);

    expect(result.rows.filter((row) => row.view === "test-sets").map((row) => row.label))
      .toEqual(["SHOP", "SHOP-90002", "SHOP-1", "SHOP-90010", "SHOP-1"]);
    expect(result.rows.filter((row) => row.view === "repository")).toHaveLength(ORGANIZATION_DISPLAY_LIMIT);
    expect(result.rows.find((row) => row.view === "repository" && row.label.includes("Repository display reached"))).toBeDefined();
  });
});

describe("organization preview availability", () => {
  it.each([false, true])("describes an incomplete repository (truncated %s) without offering a run", truncated => {
    const value = organization({ repositories: [{ projectKey: "SHOP", tests: [{ key: "SHOP-1" }], complete: false, truncated, errors: [] }] });
    const rows = projectTraceabilityOrganization(value, mapped).rows;
    expect(rows.find(row => row.label === "SHOP")?.description).toContain(truncated ? "truncated" : "partial");
    expect(rows.flatMap(row => row.actions).some(action => action.id === "preview-run")).toBe(false);
    expect(resolveRepositoryFolderPreview(value, mapped, "SHOP", "/")).toBeUndefined();
  });

  it("refuses a folder preview with no local mappings or no matching remote tests", () => {
    const value = repository([{ key: "SHOP-2", repositoryFolder: { path: "/Other", name: "Other" } }]);
    expect(resolveRepositoryFolderPreview(value, mapped, "SHOP", "/Other")).toBeUndefined();
    expect(resolveRepositoryFolderPreview(value, mapped, "SHOP", "/Missing")).toBeUndefined();
    expect(resolveRepositoryFolderPreview(value, mapped, "UNKNOWN", "/Other")).toBeUndefined();
  });

  it("deduplicates a scenario linked to more than one remote test in a folder preview", () => {
    const value = repository([
      { key: "SHOP-1", repositoryFolder: { path: "/A", name: "A" } },
      { key: "SHOP-2", repositoryFolder: { path: "/A", name: "A" } },
    ]);
    const local = { ...mapped, links: [mapped.links[0]!, mapped.links[0]!, { ...mapped.links[0]!, testKey: "SHOP-2" }] };
    const preview = resolveRepositoryFolderPreview(value, local, "SHOP", "/A");
    expect(preview?.selection.scenarios).toEqual([scenario]);
    expect(preview?.remoteTests).toBe(2);
  });

  it("shows omitted Test Set projects and leaves an empty set without a run action", () => {
    const value = organization({ omittedTestSetProjectCount: 2, testSetProjects: [{
      projectKey: "SHOP", complete: true, truncated: false, errors: [],
      testSets: [{ key: "SHOP-10", issueId: "10", members: [], remoteMemberCount: 0, membershipComplete: true, truncated: false, errors: [] }],
    }] });
    const rows = projectTraceabilityOrganization(value, mapped).rows;
    expect(rows.find(row => row.label === "SHOP-10")?.actions.map(action => action.id)).toEqual(["open", "copy"]);
    expect(rows.find(row => row.label === "SHOP-10")).toMatchObject({ description: "No tests", expandable: false });
    expect(rows.some(row => row.label.includes("2") && row.label.includes("project"))).toBe(true);
  });

  it("shows membership before a legacy generated Test Set summary", () => {
    const rows = projectTraceabilityOrganization(organization({ testSetProjects: [{
      projectKey: "APEX", complete: true, truncated: false, errors: [],
      testSets: [{
        key: "APEX-4", issueId: "4", summary: "APEX Test Set (2 tests)", members: [],
        remoteMemberCount: 0, membershipComplete: true, truncated: false, description: "Archived", errors: ["slow sync"],
      }, {
        key: "APEX-8", issueId: "8", summary: "APEX Test Set (2 tests)", members: [{ key: "SHOP-1" }],
        remoteMemberCount: 1, membershipComplete: true, truncated: false, errors: [],
      }, {
        key: "APEX-16", issueId: "16", summary: "APEX Test Set (3 tests)", members: [{ key: "SHOP-2" }],
        remoteMemberCount: 1, membershipComplete: true, truncated: false, errors: [],
      }, {
        key: "APEX-20", issueId: "20", summary: "Regression 2026 (2 tests)", members: [{ key: "SHOP-3" }],
        remoteMemberCount: 1, membershipComplete: true, truncated: false, errors: [],
      }],
    }] }), mapped).rows;

    expect(rows.find(row => row.label === "APEX-4")).toMatchObject({
      description: "No tests", tooltip: "APEX Test Set (2 tests)\nArchived\nslow sync", expandable: false,
      actions: [expect.objectContaining({ id: "open" }), expect.objectContaining({ id: "copy" })],
    });
    expect(rows.find(row => row.label === "APEX-8")?.description).toBe("1 remote member · 1 runnable locally · 0 remote only");
    expect(rows.find(row => row.label === "APEX-16")?.description).toBe("1 remote member · 0 runnable locally · 1 remote only");
    expect(rows.find(row => row.label === "APEX-20")?.description).toContain("Regression 2026 (2 tests)");
  });

  it("does not present incomplete zero membership as an empty Test Set", () => {
    const rows = projectTraceabilityOrganization(organization({ testSetProjects: [{
      projectKey: "APEX", complete: false, truncated: true, errors: [],
      testSets: [{
        key: "APEX-24", issueId: "24", members: [], remoteMemberCount: 0,
        membershipComplete: false, truncated: true, errors: [],
      }],
    }] }), mapped).rows;

    expect(rows.find(row => row.label === "APEX-24")).toMatchObject({
      description: "Membership incomplete", expandable: false,
    });
  });
});
