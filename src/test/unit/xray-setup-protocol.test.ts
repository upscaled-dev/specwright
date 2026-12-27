import { describe, expect, it } from "vitest";
import { parseClientEnvelope } from "../../webview/protocol";
import {
  isSetupHostEnvelope,
  parseSetupClientEnvelope,
  type SetupEnvelope,
  type SetupHostMessage,
} from "../../webview/setup-protocol";

const DOCUMENT = "1".repeat(32);
const PREVIOUS_DOCUMENT = "2".repeat(32);

function client(body: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    session: "session-1",
    document: DOCUMENT,
    revision: 0,
    surface: "setup",
    body,
    ...overrides,
  };
}

function save(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "save",
    site: "acme.atlassian.net",
    region: "global",
    clientId: "id",
    clientSecret: "secret",
    jiraEmail: "",
    jiraToken: "",
    test: true,
    ...overrides,
  };
}

function host(body: SetupHostMessage, revision = 1): SetupEnvelope<SetupHostMessage> {
  return { version: 1, session: "session-1", document: DOCUMENT, revision, surface: "setup", body };
}

describe("Xray setup webview protocol", () => {
  it("rejects an invalid document token before accepting setup actions", () => {
    expect(parseSetupClientEnvelope(client({ type: "ready" }, { document: "wrong" }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save(), { session: "" }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save({ test: "yes" })))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save({ jiraToken: "x".repeat(8_193) })))).toBeUndefined();
  });

  it("validates host feedback before showing credential and connection state", () => {
    const accepts = (body: SetupHostMessage | object): boolean => isSetupHostEnvelope(host(body as SetupHostMessage), "session-1", DOCUMENT, 0);
    expect(accepts({ type: "busy", busy: true, testing: false })).toBe(true);
    expect(accepts({ type: "validation", errors: { site: "Enter an Atlassian site", clientSecret: "Enter a secret" } })).toBe(true);
    expect(accepts({ type: "test-result", ok: false, message: "Xray rejected the credentials" })).toBe(true);
    expect(accepts({ type: "error", message: "Connection failed" })).toBe(true);
    expect(accepts({ type: "conn-state", state: "checking", label: "Checking connection" })).toBe(true);
    expect(accepts({ type: "validation", errors: { password: "Unexpected field" } })).toBe(false);
    expect(accepts({ type: "validation", errors: null })).toBe(false);
    expect(accepts({ type: "validation", errors: { site: 12 } })).toBe(false);
    expect(accepts({ type: "busy", busy: "yes", testing: false })).toBe(false);
    expect(accepts({ type: "conn-state", state: "authenticated", label: "Ready" })).toBe(false);
    expect(accepts({ type: "test-result", ok: true, message: "x".repeat(513) })).toBe(false);
  });

  it("accepts probed project summaries and rejects unreliable counts and site flags", () => {
    const body = {
      type: "project-view" as const, hasJira: true, jiraProjects: [{ key: "CALC", name: "Calculator" }],
      jiraTruncated: false, probed: [{ project: "CALC", totalTests: 43, existsOnSite: true }],
      jiraError: "A second project could not be read",
    };
    const accepts = (view: object): boolean => isSetupHostEnvelope(host(view as SetupHostMessage), "session-1", DOCUMENT, 0);
    expect(accepts(body)).toBe(true);
    expect(accepts({ ...body, probed: [{ project: "CALC", totalTests: -1, existsOnSite: true }] })).toBe(false);
    expect(accepts({ ...body, probed: [{ project: "CALC", totalTests: 43, existsOnSite: "yes" }] })).toBe(false);
    expect(accepts({ ...body, probed: Array(4).fill(body.probed[0]) })).toBe(false);
    expect(accepts({ ...body, jiraError: 12 })).toBe(false);
  });
  it("accepts only exact bounded setup save and ready envelopes", () => {
    expect(parseSetupClientEnvelope(client({ type: "ready" }))).toBeDefined();
    expect(parseSetupClientEnvelope(client({ type: "ready", previousDocument: PREVIOUS_DOCUMENT }))).toBeDefined();
    expect(parseSetupClientEnvelope(client({ type: "ready", previousDocument: undefined }))).toBeDefined();
    expect(parseSetupClientEnvelope(client({ type: "ready", previousDocument: null }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(Object.create({ type: "ready" }) as Record<string, unknown>))).toBeUndefined();
    expect(parseSetupClientEnvelope(client({ type: "ready", unexpected: true }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client({ type: "ready", previousDocument: "x".repeat(129) }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save()))).toBeDefined();
    expect(parseSetupClientEnvelope(client(save({ site: "x".repeat(512), clientSecret: "x".repeat(8_192) }), {
      session: "s".repeat(128),
    }))).toBeDefined();
    expect(parseSetupClientEnvelope(client(save(), { session: "s".repeat(129) }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client({ ...save(), extra: true }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save({ region: "moon" })))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save({ clientSecret: "x".repeat(8_193) })))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save(), { version: 2 }))).toBeUndefined();
    expect(parseSetupClientEnvelope(client(save(), { surface: "board" }))).toBeUndefined();
  });

  it("keeps setup isolated from the board surface router", () => {
    expect(parseClientEnvelope(client({ type: "ready" }))).toBeUndefined();
  });

  it("accepts only current-session, increasing, fully validated host messages", () => {
    const valid = host({ type: "saved", site: "acme.atlassian.net", region: "au", jira: true }, 3);
    expect(isSetupHostEnvelope(valid, "session-1", DOCUMENT, 2)).toBe(true);
    expect(isSetupHostEnvelope(valid, "foreign", DOCUMENT, 2)).toBe(false);
    expect(isSetupHostEnvelope(valid, "session-1", "f".repeat(32), 2)).toBe(false);
    expect(isSetupHostEnvelope(valid, "session-1", DOCUMENT, 3)).toBe(false);
    expect(isSetupHostEnvelope({ ...valid, version: 2 }, "session-1", DOCUMENT, 2)).toBe(false);
    expect(isSetupHostEnvelope(
      { ...valid, body: { ...valid.body, secret: "echo" } },
      "session-1",
      DOCUMENT,
      2
    )).toBe(false);
    expect(isSetupHostEnvelope(host({
      type: "form-state",
      site: "acme.atlassian.net",
      region: "au",
      credentials: true,
      jira: false,
    }), "session-1", DOCUMENT, 0)).toBe(true);
    expect(isSetupHostEnvelope(host({
      type: "form-state",
      site: "x".repeat(513),
      region: "au",
      credentials: true,
      jira: false,
    }), "session-1", DOCUMENT, 0)).toBe(false);
  });

  it("bounds host project collections and nested text before DOM mutation", () => {
    const projects = Array.from({ length: 201 }, (_, index) => ({ key: `P${index}`, name: `Project ${index}` }));
    const body: SetupHostMessage = {
      type: "project-view",
      hasJira: true,
      jiraProjects: projects,
      jiraTruncated: true,
      probed: [],
    };
    expect(isSetupHostEnvelope(host(body), "session-1", DOCUMENT, 0)).toBe(false);
    expect(isSetupHostEnvelope(
      host({ ...body, jiraProjects: projects.slice(0, 200) }),
      "session-1",
      DOCUMENT,
      0
    )).toBe(true);
    expect(isSetupHostEnvelope(host({
      ...body,
      jiraProjects: [{ key: "CALC", name: "x".repeat(512) }],
    }), "session-1", DOCUMENT, 0)).toBe(true);
    expect(isSetupHostEnvelope(host({
      ...body,
      jiraProjects: [{ key: "CALC", name: "x".repeat(513) }],
    }), "session-1", DOCUMENT, 0)).toBe(false);
  });

  it("rejects sparse and inherited-hole project collections", () => {
    const sparseJira = new Array<{ key: string; name: string }>(1);
    const inheritedProbed = new Array<{ project: string; totalTests: number }>(1);
    const prototype = Object.create(Array.prototype) as Record<number, unknown>;
    prototype[0] = { project: "CALC", totalTests: 1 };
    Object.setPrototypeOf(inheritedProbed, prototype);
    const body = {
      type: "project-view" as const,
      hasJira: true,
      jiraProjects: sparseJira,
      jiraTruncated: false,
      probed: [],
    };

    expect(isSetupHostEnvelope(host(body), "session-1", DOCUMENT, 0)).toBe(false);
    expect(isSetupHostEnvelope(
      host({ ...body, jiraProjects: [], probed: inheritedProbed }),
      "session-1",
      DOCUMENT,
      0
    )).toBe(false);
  });
});
