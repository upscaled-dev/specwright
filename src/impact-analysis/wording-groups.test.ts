import { expect, it } from "vitest";
import { groupByWording } from "./wording-groups";

const group = (titles: string[]) => groupByWording(titles.map((title) => ({ node: { title } })));

it("matches the first qualifying leader even when a later one has higher similarity", () => {
  const grouped = group([
    "a b c d e f g h", "b c d e f g h i j k", "b c d e f g h i", "B C D E F G H I.", "b c d e f g h i j k",
  ])!;
  expect(grouped.summary).toEqual({ status: "available", groups: 2, comparisons: 2, skipped: { empty: 0, overlong: 0 } });
  expect([0, 1, 2, 3, 4].map(grouped.at)).toEqual([
    { leaderRank: 1, size: 3, similarity: 1 }, { leaderRank: 2, size: 2, similarity: 1 },
    { leaderRank: 1, size: 3, similarity: 0.75 }, { leaderRank: 1, size: 3, similarity: 0.75 },
    { leaderRank: 2, size: 2, similarity: 1 },
  ]);
});

it("keeps a later title separate when it only matches a member of an earlier group", () => {
  const grouped = group(["a b c d e f g h", "b c d e f g h i", "b c d e f g h i j k"])!;
  expect([0, 1, 2].map(grouped.at)).toEqual([
    { leaderRank: 1, size: 2, similarity: 1 }, { leaderRank: 1, size: 2, similarity: 0.75 }, undefined,
  ]);
});

it("uses distinct bigrams, matches one token exactly, and skips empty or lossy wording", () => {
  const long = `check ${"x".repeat(65)} refund`;
  const grouped = group(["a b a b a b", "a b a", "Refund", "(REFUND).", "refund check", "()", "", long, long])!;
  expect(grouped.summary).toEqual({ status: "available", groups: 2, comparisons: 1, skipped: { empty: 2, overlong: 2 } });
  expect(Array.from({ length: 9 }, (_, index) => grouped.at(index))).toEqual([
    { leaderRank: 1, size: 2, similarity: 1 }, { leaderRank: 1, size: 2, similarity: 1 },
    { leaderRank: 3, size: 2, similarity: 1 }, { leaderRank: 3, size: 2, similarity: 1 },
    undefined, undefined, undefined, undefined, undefined,
  ]);
});

it("withholds all groups when distinct titles exceed the retained term limit", () => {
  const dense = Array.from({ length: 4_000 }, (_, i) => `item${i} `.repeat(126));
  expect(group(["Refund", "refund", ...dense])).toBeUndefined();
});

it("ignores an ineligible short leader when choosing rare shingles for longer titles", () => {
  const titles = Array.from({ length: 10_000 }, (_, i) =>
    `refund invoice${Math.floor(i / 10)} to the original card on file type${i % 10}`);
  const grouped = group(["refund credit", ...titles])!;
  expect(grouped.summary).toEqual({ status: "available", groups: 1_000, comparisons: 9_000, skipped: { empty: 0, overlong: 0 } });
  expect(grouped.at(0)).toBeUndefined();
  expect(grouped.at(10)).toEqual({ leaderRank: 2, size: 10, similarity: 7 / 9 });
  expect(grouped.at(10_000)).toEqual({ leaderRank: 9_992, size: 10, similarity: 7 / 9 });
});
