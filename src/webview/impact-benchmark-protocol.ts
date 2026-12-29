export type BenchmarkAction = {
  type: "benchmark";
  instance: string;
  revision: number;
  environment: string;
  history?: string;
};

export type BenchmarkRow = {
  readonly file: string;
  readonly line: number;
  readonly label: string;
  readonly failingProjects?: readonly string[];
};

export type BenchmarkMiss = BenchmarkRow & {
  readonly cause: "ranking-miss" | "missing-map-connection" | "unknown";
};

export type BenchmarkView =
  | { readonly state: "unavailable"; readonly message: string }
  | {
      readonly state: "complete";
      readonly revision: string;
      readonly environment: string;
      readonly workers: number;
      readonly population: number;
      readonly rankingMs: number;
      readonly untracedMs: number;
      readonly tracedMs: number;
      readonly additionalMs: number;
      readonly observations: number;
      readonly traceIncomplete: boolean;
      readonly baseline: readonly BenchmarkRow[];
      readonly failures: readonly BenchmarkRow[];
      readonly misses: readonly BenchmarkMiss[];
      readonly changedOutcomes: readonly BenchmarkRow[];
      readonly history?: {
        readonly scope: { readonly site: string; readonly project: string; readonly suite: string };
        readonly rankingMs: number | null;
        readonly added: readonly BenchmarkRow[];
        readonly removed: readonly BenchmarkRow[];
      };
    };
