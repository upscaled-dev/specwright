import {
  hasValidHostBody,
  isHostEnvelopeHeader,
  WEBVIEW_PROTOCOL_VERSION,
  type HostMessage,
  type HostMessageBySurface,
  type SurfaceName,
} from "../protocol";

export function installRouter(): void {
  const vscode = acquireVsCodeApi();
  const session = document.body.dataset["session"] ?? "";
  const handlers = new Map<SurfaceName, (message: HostMessage) => void>();
  let shellHandler: ((message: HostMessageBySurface["shell"]) => void) | undefined;
  let revision = 0;
  let warned = false;

  const post = (surface: SurfaceName | "shell", body: Record<string, unknown>): void => {
    vscode.postMessage({ version: WEBVIEW_PROTOCOL_VERSION, session, revision, surface, body });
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
    // The host checks input against its latest revision even when that message cannot be painted.
    revision = event.data.revision;
    if (!hasValidHostBody(event.data)) {
      if (!warned) {
        warned = true;
        window.console.warn("Coverage Board rejected a host message body.", { surface: event.data.surface, revision });
      }
      return;
    }
    if (event.data.surface === "shell") {shellHandler?.(event.data.body as HostMessageBySurface["shell"]);}
    else {handlers.get(event.data.surface)?.(event.data.body);}
  });
}
