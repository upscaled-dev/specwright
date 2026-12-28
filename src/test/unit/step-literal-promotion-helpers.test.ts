import { describe, it, expect } from "vitest";
import {
  captureCount,
  findLiteralCandidates,
  placeLiterals,
} from "../../providers/step-literal-promotion-helpers";

describe("findLiteralCandidates", () => {
  it("returns nothing for a literal-free step", () => {
    expect(findLiteralCandidates("I am on the home page")).toEqual([]);
  });

  it("detects a double-quoted string literal", () => {
    const result = findLiteralCandidates(`I press "login"`);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      kind: "string",
      text: `"login"`,
      placeholder: "{string}",
      stepStart: 8,
      stepEnd: 15,
    });
  });

  it("detects a single-quoted string literal", () => {
    const result = findLiteralCandidates(`I press 'login'`);
    expect(result).toHaveLength(1);
    expect(result[0]?.text).toBe(`'login'`);
    expect(result[0]?.placeholder).toBe("{string}");
  });

  it("detects an integer literal", () => {
    const result = findLiteralCandidates("I have 42 items");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      kind: "int",
      text: "42",
      placeholder: "{int}",
      stepStart: 7,
      stepEnd: 9,
    });
  });

  it("detects a float literal", () => {
    const result = findLiteralCandidates("the price is 3.14 dollars");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      kind: "float",
      text: "3.14",
      placeholder: "{float}",
    });
  });

  it("surfaces multiple literals on the same line in source order", () => {
    const result = findLiteralCandidates(`I add 5 items to "cart" with weight 2.5`);
    expect(result.map((c) => c.text)).toEqual(["5", `"cart"`, "2.5"]);
    for (let i = 1; i < result.length; i++) {
      expect(result[i]!.stepStart).toBeGreaterThan(result[i - 1]!.stepStart);
    }
  });

  it("ignores digits that appear inside a string literal", () => {
    const result = findLiteralCandidates(`I see "order 42 confirmed"`);
    expect(result).toHaveLength(1);
    expect(result[0]?.kind).toBe("string");
  });

  it("ignores numbers attached to identifiers (e.g. v2, abc123)", () => {
    expect(findLiteralCandidates("I open page v2")).toEqual([]);
    expect(findLiteralCandidates("user abc123")).toEqual([]);
  });

  it("treats an integer adjacent to a float correctly", () => {
    const result = findLiteralCandidates("values 1 and 2.5");
    expect(result.map((c) => c.kind)).toEqual(["int", "float"]);
  });
});

describe("placeLiterals", () => {
  async function find(step: string, literal: string, pattern: string, from = 0): Promise<string | undefined> {
    const candidate = findLiteralCandidates(step).find((c) => c.text === literal && c.stepStart >= from)!;
    const [at] = await placeLiterals(step, [candidate], pattern);
    return at && `${pattern.slice(0, at.start)}[${pattern.slice(at.start, at.end)}]${pattern.slice(at.end)}`;
  }

  it.each([
    ["a plain pattern", 'I press "login"', '"login"', 'I press "login"', 'I press ["login"]'],
    ["text after a placeholder", 'I see "tea" 42 times', "42", "I see {string} 42 times", "I see {string} [42] times"],
    ["text after a custom parameter type", "I paint red 42 times", "42", "I paint {color} 42 times", "I paint {color} [42] times"],
    ["a value separated from a capture by a minus sign", "I move 9-42", "42", "I move {int}-42", "I move {int}-[42]"],
    ["text after escaped braces", "I see {a} and 42 items", "42", String.raw`I see \\{a\\} and 42 items`, String.raw`I see \\{a\\} and [42] items`],
    ["text before an alternative, past an emoji", "\u{1F600}\u{1F600} 42 a", "42", "\u{1F600}\u{1F600} 42 a/b", "\u{1F600}\u{1F600} [42] a/b"],
    ["text beside a greedy placeholder", "I see 2 2 2", "2", "I see {} 2", undefined],
  ])("aligns the step with %s", async (_name, step, literal, pattern, expected) => {
    expect(await find(step, literal, pattern)).toBe(expected);
  });

  it("tells repeated literals apart by their place in the step", async () => {
    expect(await find("I move 5 by 5", "5", "I move 5 by 5")).toBe("I move [5] by 5");
    expect(await find("I move 5 by 5", "5", "I move 5 by 5", 8)).toBe("I move 5 by [5]");
    expect(await find("I move 5 by 5", "5", "I move {int} by 5")).toBeUndefined();
    expect(await find("I move 5 by 5", "5", "I move {int} by 5", 8)).toBe("I move {int} by [5]");
  });

  it.each([
    ["captured", "I have 2 apples and 12 pears", "2", "I have {int} apples and 12 pears"],
    ["optional", "I have 42 items", "42", "I have (42) items"],
    ["quoted around a placeholder", 'I send body "{}"', '"{}"', 'I send body "{}"'],
    ["joined to a greedy placeholder", "I see #42 times", "42", "I see {}42 times"],
    ["the start of a longer number between greedy placeholders", "I list 422 42", "42", "I list {}422{}"],
    ["in a pattern the library rejects", "I see 5 a", "5", "I see 5 a/"],
    ["between greedy placeholders", "a 2 b 3 c", "2", "{} 2 {}"],
    ["an alternative before a greedy placeholder", "I pick a:2", "2", "I pick a:/b:2{}"],
    ["an alternative that ends in optional text", "I pick b:2-x", "2", "I pick b:2-x(s)/a"],
    ["an alternative joined to text", "I pay A:42 now", "42", "I pay A:42/43 now"],
    ["an alternative", "I have 42 items", "42", "I have 42/43 items"],
  ])("finds nothing when the literal is %s", async (_name, step, literal, pattern) => {
    expect(await find(step, literal, pattern)).toBeUndefined();
  });
});

describe("captureCount", () => {
  it.each([
    ["I have 42 items", 0],
    ["I add {string} {int} times", 2],
    [String.raw`I see \\{a\\} and {int}`, 1],
    [String.raw`I see \\\\{int}`, 1],
    ["I send {unfinished", 0],
  ])("counts the values %j passes on", (pattern, count) => {
    expect(captureCount(pattern)).toBe(count);
  });
});
