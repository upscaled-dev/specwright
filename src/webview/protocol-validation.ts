export const WEBVIEW_SESSION_LIMIT = 128;
export const WEBVIEW_TEXT_LIMIT = 512;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

export function exactOrOptional(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

export function boundedText(value: unknown, limit = WEBVIEW_TEXT_LIMIT): value is string {
  return typeof value === "string" && value.length <= limit;
}

export function nonEmptyText(value: unknown, limit = WEBVIEW_TEXT_LIMIT): value is string {
  return boundedText(value, limit) && value !== "";
}
