import { describe, it, expect, vi } from "vitest";
import { LinkSurface } from "../../traceability/link-picker-panel";
import { LinkedRow, LinkPickerRow, LinkPickerUi, runLinkPickerFlow } from "../../traceability/link-picker-flow";
import { SurfaceHost, SurfaceName } from "../../traceability/webview-host";
import type { LinkClientMessage } from "../../webview/protocol";

// A fake SurfaceHost driving LinkSurface in isolation: `receive` delivers an inbound (webview) message
// to the surface's handler, `posted` records outbound ones, `tabVisible` records setTabVisible calls,
// `activations` records `activate` targets, and `dispose` fires the onDidDispose seam.
interface FakeHost {
  host: SurfaceHost<"link">;
  posted: Array<{ type: string; [key: string]: unknown }>;
  tabVisible: Array<{ visible: boolean; title: string | undefined }>;
  activations: Array<SurfaceName | undefined>;
  receive: (message: LinkClientMessage) => void;
  dispose: () => void;
}

function fakeHost(): FakeHost {
  let messageHandler: ((message: LinkClientMessage) => void) | undefined;
  let disposeHandler: (() => void) | undefined;
  let disposed = false;
  const posted: Array<{ type: string; [key: string]: unknown }> = [];
  const tabVisible: Array<{ visible: boolean; title: string | undefined }> = [];
  const activations: Array<SurfaceName | undefined> = [];
  const host: SurfaceHost<"link"> = {
    post: (message) => posted.push(message as { type: string }),
    onMessage: (handler) => {
      messageHandler = handler;
    },
    activate: (surface) => activations.push(surface),
    onDidDispose: (handler) => {
      disposeHandler = handler;
    },
    isDisposed: () => disposed,
    setTabVisible: (visible, title) => tabVisible.push({ visible, title }),
  };
  return {
    host,
    posted,
    tabVisible,
    activations,
    receive: (message) => messageHandler?.(message),
    dispose: () => {
      disposed = true;
      disposeHandler?.();
    },
  };
}

const OPTS = { title: "Link scenario to Xray test", searchPlaceholder: "Search Xray tests" };
const ROW: LinkPickerRow = { id: "CALC-1", key: "CALC-1", summary: "Login", kind: "test" };
const LINKED: LinkedRow[] = [{ key: "CALC-1", summary: "Login" }, { key: "CALC-2", remoteMissing: true }];

function begin(rig: FakeHost): { surface: LinkSurface; ui: LinkPickerUi } {
  const surface = new LinkSurface(rig.host);
  const ui = surface.begin(OPTS);
  return { surface, ui };
}

function pendingUnlink(rig: FakeHost) {
  const { surface, ui } = begin(rig);
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const unlink = new Promise<boolean>((yes, no) => {resolve = () => yes(false); reject = no;});
  const linkExisting = vi.fn().mockResolvedValue(undefined);
  const logUnlinkError = vi.fn();
  const flow = runLinkPickerFlow({
    ui,
    linkedTests: [{ key: "CALC-2" }],
    orphanSuggestions: [ROW],
    localCandidates: [ROW],
    syncedKeys: new Set([ROW.id]),
    unlink: () => unlink,
    linkExisting,
    createNew: vi.fn(),
    openLinked: vi.fn(),
    logUnlinkError,
    logSearchError: vi.fn(),
  });
  rig.receive({ type: "unlink", key: "CALC-2" });
  rig.receive({ type: "confirm", id: ROW.id });
  return { surface, unlink: { resolve, reject }, linkExisting, logUnlinkError, flow };
}

describe("LinkSurface", () => {
  it.each(["escape", "dispose", "replace"] as const)("cancels a queued confirmation on %s", async (action) => {
    const rig = fakeHost();
    const { surface, unlink, linkExisting, flow } = pendingUnlink(rig);
    if (action === "escape") {rig.receive({ type: "cancel" });}
    if (action === "dispose") {rig.dispose();}
    if (action === "replace") {surface.begin({ ...OPTS, title: "Link Checkout" });}

    unlink.resolve();
    await flow;
    expect(linkExisting).not.toHaveBeenCalled();
    expect(rig.tabVisible.at(-1)?.visible).toBe(action === "replace");
  });

  it.each(["confirm again", "escape"] as const)("allows %s after the unlink before a confirmation fails", async (action) => {
    const rig = fakeHost();
    const { unlink, linkExisting, logUnlinkError, flow } = pendingUnlink(rig);
    const completed = vi.fn();
    flow.then(completed).catch(() => undefined);
    const failure = new Error("save refused");
    unlink.reject(failure);
    await vi.waitFor(() => expect(logUnlinkError).toHaveBeenCalledWith(failure));
    expect(rig.tabVisible.at(-1)?.visible).toBe(true);
    expect(completed).not.toHaveBeenCalled();
    expect(linkExisting).not.toHaveBeenCalled();

    if (action === "confirm again") {rig.receive({ type: "confirm", id: ROW.id });}
    else {rig.receive({ type: "cancel" });}
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce(), { timeout: 250 });
    expect(linkExisting).toHaveBeenCalledTimes(action === "confirm again" ? 1 : 0);
    expect(rig.tabVisible.at(-1)?.visible).toBe(false);
  });

  it("keeps a newer session active when an older cancelled session closes late", () => {
    const rig = fakeHost();
    const surface = new LinkSurface(rig.host);
    const old = surface.begin(OPTS);
    old.onCancel(() => undefined);
    const current = surface.begin({ ...OPTS, title: "Link Checkout" });
    old.close();
    expect(rig.tabVisible.at(-1)).toEqual({ visible: true, title: "Link Checkout" });
    current.setRows([ROW, { id: "hint", key: "No matches", kind: "hint" }]);
    const confirmed: string[] = [];
    current.onConfirm(id => confirmed.push(id));
    rig.receive({ type: "confirm", id: "hint" });
    expect(confirmed).toEqual([]);
    rig.receive({ type: "confirm", id: ROW.id });
    expect(confirmed).toEqual([ROW.id]);
  });

  it("posts no session state into a disposed host", () => {
    const rig = fakeHost();
    rig.dispose();
    const { surface, ui } = begin(rig);
    ui.setRows([ROW]);
    ui.setLinked(LINKED);
    surface.rehydrate();
    expect(rig.posted).toEqual([]);
    expect(rig.tabVisible).toEqual([]);
  });
  it("reveals the Link tab, resets the pane, and activates the Link tab on begin", () => {
    const rig = fakeHost();
    begin(rig);

    expect(rig.tabVisible).toContainEqual({ visible: true, title: OPTS.title });
    expect(rig.posted).toContainEqual({ type: "reset", title: OPTS.title, searchPlaceholder: OPTS.searchPlaceholder });
    expect(rig.activations).toContain(undefined);
  });

  it("forwards search/confirm/cancel webview messages to the registered handlers", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    const searches: string[] = [];
    const confirms: string[] = [];
    let cancels = 0;
    ui.onSearch((value) => searches.push(value));
    ui.onConfirm((id) => confirms.push(id));
    ui.onCancel(() => { cancels += 1; });
    ui.setRows([ROW]);

    rig.receive({ type: "search", value: "CAL" });
    rig.receive({ type: "confirm", id: "CALC-1" });

    expect(searches).toEqual(["CAL"]);
    expect(confirms).toEqual(["CALC-1"]);

    // The handlers own settlement. Until the flow closes, the surface can still forward cancel.
    rig.receive({ type: "cancel" });
    expect(cancels).toBe(1);
  });

  it("posts row, linked, and busy updates to the webview", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    ui.setRows([ROW]);
    ui.setLinked(LINKED);
    ui.setBusy(true);

    expect(rig.posted).toContainEqual({ type: "rows", rows: [ROW] });
    expect(rig.posted).toContainEqual({ type: "linked", rows: LINKED });
    expect(rig.posted).toContainEqual({ type: "busy", busy: true });
  });

  it("forwards openLinked and unlink webview messages to their handlers", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    const opened: string[] = [];
    const unlinked: string[] = [];
    ui.onOpenLinked((key) => opened.push(key));
    ui.onUnlink((key) => unlinked.push(key));
    ui.setLinked(LINKED);

    rig.receive({ type: "openLinked", key: "CALC-1" });
    rig.receive({ type: "unlink", key: "CALC-2" });

    expect(opened).toEqual(["CALC-1"]);
    expect(unlinked).toEqual(["CALC-2"]);
  });

  it("keeps the session live after a linked-row action (open/unlink never settle it)", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    const searches: string[] = [];
    ui.onSearch((value) => searches.push(value));
    ui.onOpenLinked(() => { /* informational */ });
    ui.onUnlink(() => { /* informational */ });
    ui.setLinked(LINKED);

    rig.receive({ type: "openLinked", key: "CALC-1" });
    rig.receive({ type: "unlink", key: "CALC-2" });
    rig.receive({ type: "search", value: "still typing" });

    expect(searches).toEqual(["still typing"]);
  });

  it("close hides the Link tab and drops the session; it is idempotent and stops posting", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    ui.setRows([ROW]);
    const count = rig.posted.length;

    ui.close();
    expect(rig.tabVisible).toContainEqual({ visible: false, title: undefined });

    ui.setRows([ROW]);
    expect(rig.posted).toHaveLength(count);
    expect(() => ui.close()).not.toThrow();
  });

  it("re-begin supersedes a live session by firing its cancel, then reveals a fresh tab", () => {
    const rig = fakeHost();
    const surface = new LinkSurface(rig.host);
    const first = surface.begin(OPTS);
    let firstCancelled = 0;
    // The flow's onCancel settles then closes; mirror that so the supersede path can settle the tab.
    first.onCancel(() => { firstCancelled += 1; first.close(); });

    surface.begin({ title: "Link scenario to Jira test", searchPlaceholder: "Search Jira tests" });

    expect(firstCancelled).toBe(1);
    expect(rig.tabVisible).toContainEqual({ visible: true, title: "Link scenario to Jira test" });
  });

  it("fires the active session's cancel when the panel is disposed", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    let cancels = 0;
    ui.onCancel(() => { cancels += 1; });

    rig.dispose();

    expect(cancels).toBe(1);
  });

  it("disposes a live flow once and leaves a subsequent rehydration idle", () => {
    const rig = fakeHost();
    const { surface, ui } = begin(rig);
    let cancels = 0;
    ui.onCancel(() => {cancels += 1; ui.close();});
    surface.dispose();
    surface.dispose();
    const count = rig.posted.length;
    surface.rehydrate();
    expect(cancels).toBe(1);
    expect(rig.tabVisible.at(-1)).toEqual({ visible: false, title: undefined });
    expect(rig.posted).toHaveLength(count);
  });

  it("drops webview messages after a terminal confirm (settle-safety)", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    const searches: string[] = [];
    ui.onSearch((value) => searches.push(value));
    ui.onConfirm(() => ui.close());
    ui.setRows([ROW]);

    rig.receive({ type: "confirm", id: "CALC-1" });
    rig.receive({ type: "search", value: "late" });

    expect(searches).toEqual([]);
  });

  it("rejects confirm/open/unlink ids that are not in the currently painted rows", () => {
    const rig = fakeHost();
    const { ui } = begin(rig);
    const confirms: string[] = [];
    const opened: string[] = [];
    const unlinked: string[] = [];
    ui.onConfirm((id) => confirms.push(id));
    ui.onOpenLinked((key) => opened.push(key));
    ui.onUnlink((key) => unlinked.push(key));
    ui.setRows([ROW]);
    ui.setLinked(LINKED);

    rig.receive({ type: "confirm", id: "FORGED-1" });
    rig.receive({ type: "openLinked", key: "FORGED-2" });
    rig.receive({ type: "unlink", key: "FORGED-3" });

    expect(confirms).toEqual([]);
    expect(opened).toEqual([]);
    expect(unlinked).toEqual([]);
    rig.receive({ type: "confirm", id: ROW.id });
    expect(confirms).toEqual([ROW.id]);
  });

  it("exposes the Link fragment (title/placeholder scaffolding) for the shell document", () => {
    // The pane is hydrated on begin, so the static skeleton carries the section scaffolding, not the
    // dialog text; the title and placeholder ride the reset message instead.
    const rig = fakeHost();
    begin(rig);
    expect(rig.posted[0]).toMatchObject({ type: "reset", title: OPTS.title, searchPlaceholder: OPTS.searchPlaceholder });
  });
});
