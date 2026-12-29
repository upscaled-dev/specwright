import * as path from "node:path";
import * as vscode from "vscode";
import type { ExtensionConfig } from "../core/extension-config";
import { RuntimeObservationCapture, runtimeObservationRequest } from "../core/runtime-observation-capture";
import { SuiteBenchmarkTrial } from "../core/suite-benchmark-trial";
import { captureDefectFile, readDefectFile } from "../defects/defect-evidence";
import type { FrameworkScan } from "../framework-map/scan";
import { portablePath } from "../framework-map/storage";
import { verifyCommittedSources } from "../impact-analysis/checkout";
import { readHistory } from "../impact-analysis/defect-input";
import { benchmarkRanking, compareBenchmark } from "../impact-analysis/suite-benchmark";
import { bindSuiteBenchmarkRequest } from "../test-providers/test-explorer-run-plan";
import { PLAYWRIGHT_CONFIG_NAMES } from "../utils/working-dir";
import type { BenchmarkAction, BenchmarkView } from "../webview/impact-benchmark-protocol";
import { withCancellableProgress } from "./cancellable-progress";
import { verifyImpactCheckout, verifyImpactSourceVersions, type ChangeReview } from "./impact-change-review";

const unavailable = (message: string): BenchmarkView => ({ state: "unavailable", message });
const maxHistoryBytes = 4 * 1024 * 1024;

async function benchmarkFile(root: string, file: string, maxBytes: number, signal: AbortSignal) {
  const ref = await captureDefectFile(path.join(root, file), root);
  const bytes = ref && await readDefectFile(ref, maxBytes, signal);
  if (!ref || !bytes) {return undefined;}
  return { ref, text: bytes.toString("utf8") };
}

function unfiltered(config: ExtensionConfig): boolean {
  return config.playwrightCommand.trim() === "npx playwright test" && config.bddgenCommand.trim() === "npx bddgen" &&
    !config.tags.trim() && !config.preRunCommand.trim() && !config.workingDirectory.trim() && !config.dryRun;
}

async function historyAt(root: string, file: string | undefined, signal: AbortSignal) {
  if (file === undefined) {return undefined;}
  if (!portablePath(file) || !file.toLowerCase().endsWith(".json")) {throw new Error("Expected a workspace-relative JSON file.");}
  const source = await benchmarkFile(root, file, maxHistoryBytes, signal);
  if (!source) {throw new Error("The workspace defect export could not be read.");}
  return readHistory(JSON.parse(source.text) as unknown);
}

export async function runImpactBenchmark(config: ExtensionConfig, profile: vscode.TestRunProfile | undefined,
  change: ChangeReview, action: BenchmarkAction, rank: Parameters<typeof benchmarkRanking>[0],
  scanCurrent: (signal: AbortSignal) => Promise<FrameworkScan>, active: () => boolean,
  lifetime: AbortSignal): Promise<BenchmarkView | undefined> {
  if (!profile || !active()) {return unavailable("Wait for Testing to finish and review the committed change again.");}
  if (!unfiltered(config)) {return unavailable("The full-suite benchmark needs the standard unfiltered Playwright and bddgen commands.");}
  const root = change.checkout.root;
  const preparing = await withCancellableProgress({
    title: "Checking the benchmark checkout and inputs", location: vscode.ProgressLocation.Notification, cancellable: true,
  }, async (_, cancel) => {
    const signal = AbortSignal.any([cancel, lifetime]);
    try {
      const scan = await scanCurrent(signal);
      const configs: FrameworkScan["sources"] = new Map();
      for (const file of PLAYWRIGHT_CONFIG_NAMES) {
        const source = await benchmarkFile(root, file, maxHistoryBytes, signal);
        if (source) {configs.set(file, source);}
      }
      const configFile = configs.keys().next().value;
      if (!configFile || configs.size !== 1) {return { problem: "Keep one readable committed Playwright configuration at the checkout root." };}
      await verifyCommittedSources(change.checkout, configs, signal);
      const versions = new Map([...configs].map(([file, { ref }]) => [file, ref.version]));
      verifyImpactSourceVersions(root, versions);
      const history = await historyAt(root, action.history, signal);
      if (history && ((config.defectsSuiteId && history.scope.suite !== config.defectsSuiteId) ||
          (config.defectsProjects.length && !config.defectsProjects.includes(history.scope.project)))) {
        return { problem: "The defect export is outside this workspace's configured defect project or suite." };
      }
      return { scan, history, versions, configFile: path.join(root, configFile) };
    } catch {
      return signal.aborted ? undefined : { problem: "The checkout, Playwright configuration or defect history could not be verified." };
    }
  });
  if (!preparing) {return unavailable("The full-suite benchmark was canceled before any tests ran.");}
  if (!active() || lifetime.aborted) {return undefined;}
  if ("problem" in preparing) {return unavailable(preparing.problem);}
  const prediction = benchmarkRanking(rank, preparing.history);
  const historyScope = prediction.withHistory?.scope;
  const scope = historyScope ? `\nDefect history ${historyScope.site} · ${historyScope.project} · ${historyScope.suite}` : "";
  const approved = await vscode.window.showInformationMessage("Run the full suite twice at the reviewed checkout?", {
    modal: true, detail: `Commit ${change.checkout.revision.head}\nOne untraced run, then one traced run.${scope}`,
  }, "Run benchmark");
  if (approved !== "Run benchmark") {return unavailable("The full-suite benchmark was canceled before any tests ran.");}
  if (!active() || lifetime.aborted) {return undefined;}
  return withCancellableProgress({
    title: "Benchmarking the full suite", location: vscode.ProgressLocation.Notification, cancellable: true,
  }, async (progress, cancel) => {
    const signal = AbortSignal.any([cancel, lifetime]);
    const token = new vscode.CancellationTokenSource();
    const stop = () => token.cancel();
    signal.addEventListener("abort", stop, { once: true });
    const verify = async (execution: AbortSignal): Promise<void> => {
      const checking = AbortSignal.any([signal, execution]);
      checking.throwIfAborted();
      if (!unfiltered(config)) {throw new Error("The full-suite command changed.");}
      await verifyImpactCheckout(change, root, checking);
      verifyImpactSourceVersions(root, change.versions);
      verifyImpactSourceVersions(root, preparing.versions);
    };
    const run = async (runtime?: RuntimeObservationCapture) => {
      signal.throwIfAborted();
      const trial = new SuiteBenchmarkTrial(root, preparing.configFile, prediction.cases, verify, runtime);
      const request = new vscode.TestRunRequest(undefined, undefined, profile);
      bindSuiteBenchmarkRequest(request, trial);
      await profile.runHandler(request, token.token);
      return trial.sample;
    };
    try {
      progress.report({ message: "Running the untraced suite" });
      const untraced = await run();
      if (signal.aborted) {return unavailable("The full-suite benchmark was canceled.");}
      if (!untraced || !active()) {return unavailable("The untraced run did not produce a verified complete suite report.");}
      progress.report({ message: "Running the traced suite" });
      const runtime = new RuntimeObservationCapture(runtimeObservationRequest(action.environment, preparing.scan.sources), root, prediction.cases);
      const traced = await run(runtime);
      if (signal.aborted) {return unavailable("The full-suite benchmark was canceled.");}
      return compareBenchmark(prediction, change.checkout.revision.head, action.environment, untraced, traced);
    } catch {
      return unavailable(signal.aborted ? "The full-suite benchmark was canceled." : "A verified complete suite report could not be saved.");
    } finally {
      signal.removeEventListener("abort", stop);
      token.dispose();
    }
  });
}
