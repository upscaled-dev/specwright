import { exportObservations } from "../impact-analysis/observation-exchange";
import { ObservationHistoryError, writeObservationExport, type ObservationImportStore } from "../impact-analysis/observation-import-store";
import type { RunArtifact } from "../traceability/contracts";
import type { ObservationAction } from "../webview/impact-observation-protocol";
import type { ImpactView } from "../webview/impact-protocol";

function issue(error: unknown): string {
  return error instanceof Error && !("code" in error) ? error.message : "The local runtime observation operation could not be completed.";
}

export async function handleObservationExport(root: string, artifact: RunArtifact, action: Extract<ObservationAction, { type: "observation-export" }>,
  signal: AbortSignal): Promise<ImpactView> {
  try {
    await writeObservationExport(root, action.path, exportObservations(artifact, action.origin), signal);
    return { type: "observation-exported", message: `Exported runtime observations to ${action.path}.` };
  } catch (error) {
    return { type: "observation-exported", message: issue(error) };
  }
}

export async function handleObservationLibrary(root: string, store: ObservationImportStore | undefined,
  action: Exclude<ObservationAction, { type: "observation-export" }>, signal: AbortSignal): Promise<ImpactView> {
  const { folder } = action;
  if (!store) {return { type: "observation-library", folder, message: "Private workspace storage is unavailable." };}
  try {
    if (action.type === "observation-history") {
      return { type: "observation-library", folder, library: await store.review(root, signal) };
    }
    const { duplicate, library } = await store.import(root, action.path, signal);
    return { type: "observation-library", folder, library,
      message: duplicate ? "This observation export is already in the private history." : "Imported runtime observations for local review." };
  } catch (error) {
    return { type: "observation-library", folder, message: issue(error), ...(error instanceof ObservationHistoryError && { clear: true as const }) };
  }
}
