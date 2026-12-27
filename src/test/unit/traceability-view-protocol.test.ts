import { describe, expect, it } from "vitest";
import {
  TRACEABILITY_CHUNK_BYTES,
  TRACEABILITY_DISPLAY_TEXT_LIMIT,
  TRACEABILITY_PREVIEW_MEMBER_LIMIT,
  TRACEABILITY_SELECTION_LIMIT,
  TRACEABILITY_VIEW_PROTOCOL_VERSION,
  TRACEABILITY_VIEW_TABS,
  parseTraceabilityClientEnvelope,
  parseTraceabilityHostEnvelope,
} from "../../webview/traceability-view-protocol";

function message(body: object, overrides: Record<string, unknown> = {}): object {
  return {
    version: TRACEABILITY_VIEW_PROTOCOL_VERSION,
    session: "trace-session",
    revision: 3,
    surface: "traceability",
    body,
    ...overrides,
  };
}

describe("traceability view protocol", () => {
  it("accepts preview cancellation and rejects stale or ambiguous actions", () => {
    expect(parseTraceabilityClientEnvelope(message({ type: "cancel-preview", generation: 4, previewId: "preview-1" }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "cancel-preview", generation: 4, previewId: "" }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 4, id: "CALC-1", action: "run", selection: ["CALC-1", "CALC-2"] }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 4, id: "CALC-1", action: "run", selection: ["CALC-1", 2] }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 4, id: "CALC-1", action: "run", selection: [], extra: true }))).toBeUndefined();
  });

  it("validates populated rows and completion messages before rendering", () => {
    const accepts = (body: object): boolean => parseTraceabilityHostEnvelope(message(body, { revision: 4 }), "trace-session", 3) !== undefined;
    const row = {
      id: "CALC-1", parentId: "suite-1", label: "Checkout completes", description: "Chrome run",
      tooltip: "Passed on the latest run", icon: "check", tone: "success", expandable: false,
      actions: [{ id: "open", label: "Open CALC-1", icon: "link-external" }],
      defaultAction: "open", view: "repository",
    };
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [row] })).toBe(true);
    expect(accepts({ type: "end", generation: 2 })).toBe(true);
    expect(accepts({ type: "focus-filter", generation: 2 })).toBe(true);
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [{ ...row, defaultAction: "delete" }] })).toBe(false);
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [{ ...row, actions: [{ ...row.actions[0], icon: "bad icon" }] }] })).toBe(false);
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [{ ...row, tone: "critical" }] })).toBe(false);
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [null] })).toBe(false);
    expect(accepts({ type: "chunk", generation: 2, offset: 0, rows: [{ id: "CALC-1", label: "Checkout completes", icon: "check", actions: [] }] })).toBe(false);
    expect(accepts({ type: "preview", generation: 2, preview: null })).toBe(false);
    expect(accepts({ type: "end", generation: -1 })).toBe(false);
    expect(parseTraceabilityHostEnvelope(message({ type: "end", generation: 2 }, { revision: 4, session: "other" }), "trace-session", 3)).toBeUndefined();
  });
  it("admits only exact bounded ready, focus, and action envelopes", () => {
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }, { session: "s".repeat(128) }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }, { session: "s".repeat(129) }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }, { session: "" }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "focused", generation: 2 }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "confirm-preview", generation: 2, previewId: "opaque" }))).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "confirm-preview", generation: 2, previewId: "opaque", memberKeys: ["SHOP-1"] }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 2, id: "row", action: "open", selection: ["row"] }))).toBeDefined();
    const maximumSelection = message({ type: "action", generation: 2, id: "row", action: "open", selection: Array(TRACEABILITY_SELECTION_LIMIT).fill("x".repeat(512)) });
    expect(new TextEncoder().encode(JSON.stringify(maximumSelection)).length).toBeLessThan(TRACEABILITY_CHUNK_BYTES);
    expect(parseTraceabilityClientEnvelope(maximumSelection)).toBeDefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 2, id: "x".repeat(513), action: "open", selection: [] }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 2, id: "row", action: "open", selection: Array(TRACEABILITY_SELECTION_LIMIT + 1).fill("row") }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: -1, id: "row", action: "open", selection: [] }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "ready", extra: true }))).toBeUndefined();
  });

  it("rejects foreign and oversized input before it reaches the host", () => {
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }, { version: 1 }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "ready" }, { surface: "board" }))).toBeUndefined();
    expect(parseTraceabilityClientEnvelope(message({ type: "action", generation: 2, id: "x".repeat(2_049), action: "open", selection: [] }))).toBeUndefined();
  });

  it("validates exact bounded host chunks before the browser commits them", () => {
    const begin = { version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: "trace-session", revision: 1, surface: "traceability", body: { type: "begin", generation: 1, state: "ready", total: 1 } };
    expect(parseTraceabilityHostEnvelope(begin, "trace-session", 0)).toBeDefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, body: { ...begin.body, state: "broken" } }, "trace-session", 0)).toBeUndefined();
    const row = { id: "row", label: "row", icon: "circle", expandable: false, actions: [] };
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "chunk", generation: 1, offset: 0, rows: [row] } }, "trace-session", 1)).toBeDefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "chunk", generation: 1, offset: 0, rows: Array(257).fill(row) } }, "trace-session", 1)).toBeUndefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 3 }, "trace-session", 1)).toBeUndefined();
    const unicode = { ...row, label: "😀".repeat(2_048) };
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "chunk", generation: 1, offset: 0, rows: Array(128).fill(unicode) } }, "trace-session", 1)).toBeUndefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "chunk", generation: 1, offset: 0, rows: [{ ...row, icon: "bad icon" }] } }, "trace-session", 1)).toBeUndefined();
    const preview = { previewId: "opaque", title: "SHOP-301", remoteMembers: 4, runnable: 3, remoteOnly: 1, members: [{ label: "SHOP-101", mapped: true }], displayTruncated: false };
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "preview", generation: 1, preview } }, "trace-session", 1)).toBeDefined();
    const maximumPreview = { ...preview, title: "t".repeat(TRACEABILITY_DISPLAY_TEXT_LIMIT), members: Array(TRACEABILITY_PREVIEW_MEMBER_LIMIT).fill({ label: "m".repeat(TRACEABILITY_DISPLAY_TEXT_LIMIT), mapped: true }) };
    const maximumEnvelope = { ...begin, revision: 2, body: { type: "preview", generation: 1, preview: maximumPreview } };
    expect(new TextEncoder().encode(JSON.stringify(maximumEnvelope)).length).toBeLessThan(TRACEABILITY_CHUNK_BYTES);
    expect(parseTraceabilityHostEnvelope(maximumEnvelope, "trace-session", 1)).toBeDefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "preview", generation: 1, preview: { ...preview, members: Array(TRACEABILITY_PREVIEW_MEMBER_LIMIT + 1).fill(preview.members[0]) } } }, "trace-session", 1)).toBeUndefined();
    expect(parseTraceabilityHostEnvelope({ ...begin, revision: 2, body: { type: "preview", generation: 1, preview: { ...preview, title: "x".repeat(TRACEABILITY_CHUNK_BYTES) } } }, "trace-session", 1)).toBeUndefined();
  });

  it("admits a row on every declared tab plus all, and no other view", () => {
    const begin = { version: TRACEABILITY_VIEW_PROTOCOL_VERSION, session: "trace-session", revision: 2, surface: "traceability" };
    const chunk = (view: string): object => ({ ...begin, body: { type: "chunk", generation: 1, offset: 0, rows: [{ id: "row", label: "row", icon: "circle", expandable: false, actions: [], view }] } });
    for (const view of [...TRACEABILITY_VIEW_TABS.map((tab) => tab.id), "all"]) {
      expect(parseTraceabilityHostEnvelope(chunk(view), "trace-session", 1)).toBeDefined();
    }
    expect(parseTraceabilityHostEnvelope(chunk("archive"), "trace-session", 1)).toBeUndefined();
  });
});
