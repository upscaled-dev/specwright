import {
  hasValidHostBody,
  isHostEnvelopeHeader,
  WEBVIEW_PROTOCOL_VERSION,
  type BoardClientMessage,
  type BoardHostMessage,
  type HostMessage,
  type HostMessageBySurface,
  type SurfaceName,
} from "../protocol";

const boardRefreshActions = new Set<BoardClientMessage["type"]>([
  "search", "columnSearch", "page", "pageSize", "scope", "sync", "selectSyncProjects",
]);

export function installRouter(): void {
  const vscode = acquireVsCodeApi();
  const session = document.body.dataset["session"] ?? "";
  const handlers = new Map<SurfaceName, (message: HostMessage) => void>();
  let shellHandler: ((message: HostMessageBySurface["shell"]) => void) | undefined;
  let revision = 0;
  let boardPainted = false;
  let warned = false;

  const post = (surface: SurfaceName | "shell", body: Record<string, unknown>): void => {
    if (surface === "board" && !boardPainted && !boardRefreshActions.has(body["type"] as BoardClientMessage["type"])) {return;}
    vscode.postMessage({ version: WEBVIEW_PROTOCOL_VERSION, session, revision, surface, body });
  };

  // Row actions name what is on screen, so they are open only while the last board body was painted.
  const paintBoard = (body: BoardHostMessage): void => {
    if (body.type !== "syncProgress") {boardPainted = false;}
    handlers.get("board")?.(body);
    if (body.type === "render") {boardPainted = true;}
  };

  window.__spec = {
    post: (surface, message) => post(surface, message),
    postShell: (message) => post("shell", message),
    register: (surface, handler) => handlers.set(surface, (message) => handler(message as HostMessageBySurface[typeof surface])),
    registerShell: (handler) => {shellHandler = handler;},
    state: () => vscode.getState() ?? {},
    saveState: (patch) => vscode.setState({ ...vscode.getState(), ...patch }),
  };

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (!isHostEnvelopeHeader(event.data, session, revision)) {return;}
    // Keep shell and other tabs current independently of whether the board's rows can be painted.
    revision = event.data.revision;
    if (!hasValidHostBody(event.data)) {
      const body = event.data.body as { type?: unknown } | null | undefined;
      if (!warned) {
        warned = true;
        window.console.warn("Coverage Board rejected a host message body.", { surface: event.data.surface, revision });
      }
      if (event.data.surface === "board" && body?.type !== "syncProgress") {paintBoard({ type: "stale" });}
      return;
    }
    if (event.data.surface === "shell") {shellHandler?.(event.data.body as HostMessageBySurface["shell"]);}
    else if (event.data.surface === "board") {paintBoard(event.data.body as BoardHostMessage);}
    else {handlers.get(event.data.surface)?.(event.data.body);}
  });
}
