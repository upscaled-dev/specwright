import type * as t from "@babel/types";
import type { MapNode } from "../webview/framework-map-protocol";
import type { SourceBindings } from "./bindings";
import { frameworkMapLabel, REDACTED } from "./presentation";

const REQUEST_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
// A private-use character survives URL parsing in a path and invalidates a host or port.
const DYNAMIC = "\uE000";
// The label has no letters or digits, so text search finds no word in it.
const DYNAMIC_LABEL = "[...]";

function requestPath(node: t.Node | undefined): string | undefined {
  if (node?.type === "StringLiteral") {return node.value;}
  if (node?.type !== "TemplateLiteral" || !node.quasis[0]?.value.cooked) {return undefined;}
  return node.quasis.map(({ value }) => value.cooked).join(DYNAMIC);
}

function decodeUrlText(text: string): string {
  // Decode percent escapes even when a different escape is malformed. Keep literal + and &.
  return new URLSearchParams(`text=${text.replaceAll("+", "%2B").replaceAll("&", "%26")}`).get("text") ?? text;
}

function losesProtectedText(input: string, pathname: string, route: string, redact: (text: string) => string): boolean {
  let visible: string | undefined;
  const losesPathText = (path: string, masked: string) => masked !== path && masked !== (visible ??= redact(route));
  if (pathname !== route && losesPathText(pathname, redact(pathname))) {return true;}
  if (input === pathname) {return false;}

  const authority = /^\s*(?:https?:)?[/\\]{2,}[^/\\?#]*/i.exec(input)?.[0] ?? "";
  const target = input.slice(authority.length);
  const pathEnd = target.search(/[?#]/);
  const path = pathEnd < 0 ? target : target.slice(0, pathEnd);
  const suffix = target.slice(path.length);
  const losesRouteText = (authority: string, path: string, suffix: string) => {
    const masked = redact(path);
    // A protected value can cross the discarded authority or query/fragment boundary.
    return losesPathText(path, masked) || (path !== "" && (authority !== "" || suffix !== "")
      && redact(authority + path + suffix) !== redact(authority) + masked + redact(suffix));
  };
  return losesRouteText(authority, path, suffix) || (input.includes("%")
    && losesRouteText(decodeUrlText(authority), decodeUrlText(path), decodeUrlText(suffix)));
}

export function requestNode(
  file: string, call: t.CallExpression, { object, name }: { object: t.Expression; name: string },
  local?: SourceBindings, classScope?: SourceBindings["writes"], redact?: (text: string) => string,
): MapNode | undefined {
  const loc = call.loc?.start;
  if (!loc || !REQUEST_METHODS.has(name)) {return undefined;}
  const fixture = object.type === "Identifier" && local?.bindings.get(object.name)?.kind === "request"
    && !local.writes.hasMember(object.name, name);
  const property = !local && object.type === "MemberExpression" && !object.computed && object.object.type === "ThisExpression"
    && object.property.type === "Identifier" && object.property.name === "request"
    && !classScope?.hasMember("this", "request") && !classScope?.hasMember("this.request", name);
  if (!fixture && !property) {return undefined;}
  const input = requestPath(call.arguments[0]);
  if (!input || input.length > 2048) {return undefined;}
  try {
    const url = new URL(input, "https://specwright.invalid");
    if (url.protocol !== "http:" && url.protocol !== "https:") {return undefined;}
    const parts = url.pathname.split("/").map(decodeURIComponent);
    const route = parts.map((part, index) => {
      const previous = parts[index - 1] ?? "";
      if (/^(?:(?:access|refresh)[-_]?)?token$|^(?:(?:client[-_]?)?secret|password|api[-_]?key)$/i.test(previous)
        || /^[A-Za-z\d_~.-]{24,}$/.test(part)) {
        return REDACTED;
      }
      if (part.includes(DYNAMIC)) {return DYNAMIC_LABEL;}
      return /^[A-Za-z\d_.~-]*$/.test(part) ? part : REDACTED;
    }).join("/");
    const title = redact && losesProtectedText(input, parts.join("/"), route, redact)
      ? REDACTED : frameworkMapLabel(`${name.toUpperCase()} ${route}`, redact);
    return { type: "API request", id: `request:${file}:${loc.line}:${loc.column}`, file, title, line: loc.line };
  } catch {
    return undefined;
  }
}
