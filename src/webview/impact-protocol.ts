import { exact, nonEmptyText, record, WEBVIEW_SESSION_LIMIT } from "./protocol-validation";

export type ImpactAction =
  | { type: "analyze"; instance: string; folder: number; text: string }
  | { type: "review"; instance: string; revision: number; indexes: number[] };

export type ImpactView =
  | { type: "results"; revision: number; rows: { label: string; description: string; detail: string; available: boolean }[]; warnings: string[] }
  | { type: "notice"; message: string }
  | { type: "idle" };

export const impactTextLimit = 2048;

function index(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isImpactAction(value: unknown): value is ImpactAction {
  if (!record(value) || !nonEmptyText(value["instance"], WEBVIEW_SESSION_LIMIT)) {return false;}
  if (value["type"] === "analyze") {
    return exact(value, ["type", "instance", "folder", "text"]) && index(value["folder"]) &&
      nonEmptyText(value["text"], impactTextLimit) && !!value["text"].trim();
  }
  const indexes = value["indexes"];
  return value["type"] === "review" && exact(value, ["type", "instance", "revision", "indexes"]) &&
    index(value["revision"]) && Array.isArray(indexes) && indexes.length > 0 && indexes.length <= 50_000 &&
    indexes.every(index) && new Set(indexes).size === indexes.length;
}
