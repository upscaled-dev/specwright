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

export function requestNode(
  file: string, call: t.CallExpression, { object, name }: { object: t.Expression; name: string },
  local?: SourceBindings, classScope?: SourceBindings["writes"],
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
    const title = frameworkMapLabel(`${name.toUpperCase()} ${route}`);
    return { type: "API request", id: `request:${file}:${loc.line}:${loc.column}`, file, title, line: loc.line };
  } catch {
    return undefined;
  }
}
