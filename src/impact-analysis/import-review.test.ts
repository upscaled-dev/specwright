import { expect, it } from "vitest";
import type { SourceChange } from "./changes";
import { reviewImports } from "./import-review";

const added = (file: string, after: string): SourceChange => ({ file, before: null, after });

it("finds components and preserves their real directed edges and first source lines", () => {
  const changes = [
    added("tail.ts", "import './tail';"),
    added("b.ts", "export * from './c';\nexport const live = 1;"),
    { file: "prior.ts", before: "export * from './prior';", after: null },
    added("c.ts", "export { type Marker, live } from './a';\nimport * as b from './b';"),
    added("a.ts", [
      "import './b.js';", "import './b';", "export { type Marker, live } from './b';", "import './tail';",
    ].join("\n")),
  ];
  const review = reviewImports(changes);
  expect(review.before.components).toEqual([{ files: ["prior.ts"], edges: [{ from: 0, to: 0, line: 1 }] }]);
  expect(review.after.components).toEqual([
    { files: ["a.ts", "b.ts", "c.ts"], edges: [
      { from: 0, to: 1, line: 1 }, { from: 1, to: 2, line: 1 }, { from: 2, to: 0, line: 1 }, { from: 2, to: 1, line: 2 },
    ] },
    { files: ["tail.ts"], edges: [{ from: 0, to: 0, line: 1 }] },
  ]);
  expect(review.after.unresolved).toEqual([]);
  expect(JSON.stringify(reviewImports([...changes].reverse()))).toBe(JSON.stringify(review));
});

it("limits cycles to resolvable value imports from the supplied source version", () => {
  const { after } = reviewImports([
    added("input.ts", [
      "import './pkg/';",
      "import './pkg';",
      "import './bad.js';",
      "import './broken'; import './broken.ts';",
      "import './unknown';",
      "import './unsupported.css';",
      "import './declaration.d.ts';",
      "import '../outside'; import '@alias/private'; import './input?raw';",
      "import type { Shape } from './type-import';",
      "import { type Shape as Aliased } from './type-specifier';",
      "export type * from './type-star';",
      "export { type Shape as Exported } from './type-export';",
      "type Query = typeof import('./type-query');",
      "void import('./dynamic'); const loader = () => import(getPath());",
      "require('./commonjs');",
    ].join("\n")),
    added("pkg.ts", "import './input';"),
    added("pkg/index.ts", "import '../input';"),
    added("bad.ts", "import './input';"),
    added("bad.js", "const ="),
    added("broken.ts", "import './input'; const ="),
    added("declaration.d.ts", "import './input';"),
    added("unsupported.css", "import './input';"),
    ...["type-import", "type-specifier", "type-star", "type-export", "type-query", "dynamic", "commonjs"]
      .map((name) => added(`${name}.ts`, "import './input';")),
  ]);
  expect(after).toEqual({
    scope: "supplied-source-pairs",
    components: [{ files: ["input.ts", "pkg/index.ts"], edges: [{ from: 0, to: 1, line: 1 }, { from: 1, to: 0, line: 1 }] }],
    unresolved: [{ file: "input.ts", counts: { ambiguous: 2, missing: 1, unsupported: 5, dynamic: 2, unparsed: 2 } }],
    skipped: [
      { file: "bad.js", reason: "unparsed" }, { file: "broken.ts", reason: "unparsed" },
      { file: "declaration.d.ts", reason: "unsupported" }, { file: "unsupported.css", reason: "unsupported" },
    ],
  });
  expect(JSON.stringify(after)).not.toContain("@alias/private");
});

it("counts nonempty import attributes without masking plain declarations of the same path", () => {
  const sideEffect = "import './b.js' with { type: 'json' };";
  const named = "export { default as settings } from './c.js' with { type: 'json' };";
  const star = "export * from './d.js' with { type: 'json' };";
  const namespace = "export * as flags from './e.js' with { flavor: 'settings' };";
  const typeOnly = [
    "import type { Marker } from './b.js' with { flavor: 'settings' };",
    "import { type Marker as Inline } from './c.js' with { flavor: 'settings' };",
    "export { type Marker as Exported } from './d.js' with { flavor: 'settings' };",
    "export type * from './e.js' with { flavor: 'settings' };",
  ];
  const { before, after } = reviewImports([
    {
      file: "a.ts",
      before: [sideEffect, named, star, namespace, ...typeOnly].join("\n"),
      after: [sideEffect, "import './b.js';", "import './c.js';", named, star, "import './d.js' with {};", namespace, ...typeOnly].join("\n"),
    },
    ...["b", "c", "d", "e"].map((name) => ({ file: `${name}.ts`, before: "import './a';", after: "import './a';" })),
  ]);
  expect(before.components).toEqual([]);
  for (const side of [before, after]) {
    expect(side.unresolved).toEqual([{ file: "a.ts", counts: { unsupported: 4 } }]);
    expect(side.skipped).toEqual([]);
  }
  expect(after.components).toEqual([{ files: ["a.ts", "b.ts", "c.ts", "d.ts"], edges: [
    { from: 0, to: 1, line: 2 }, { from: 0, to: 2, line: 3 }, { from: 0, to: 3, line: 6 },
    { from: 1, to: 0, line: 1 }, { from: 2, to: 0, line: 1 }, { from: 3, to: 0, line: 1 },
  ] }]);
});

it("keeps paths containing percent signs unresolved even when supplied filenames match", () => {
  const encoded = "import './x%20y.mjs';\nexport * from './sub%2Fentry.mjs';\nimport './100%.mjs';";
  const { before, after } = reviewImports([
    { file: "a.mjs", before: encoded, after: `${encoded}\nimport './x y.mjs';` },
    ...["x%20y.mjs", "sub%2Fentry.mjs", "100%.mjs", "x y.mjs"].map((file) => ({ file, before: "import './a.mjs';", after: "import './a.mjs';" })),
  ]);
  expect(before.components).toEqual([]);
  for (const side of [before, after]) {
    expect(side.unresolved).toEqual([{ file: "a.mjs", counts: { unsupported: 3 } }]);
  }
  expect(after.components).toEqual([{ files: ["a.mjs", "x y.mjs"], edges: [
    { from: 0, to: 1, line: 4 }, { from: 1, to: 0, line: 1 },
  ] }]);
});

it("bounds evidence when 50 long paths have repeated imports to every file", () => {
  const names = Array.from({ length: 50 }, (_, i) => `file${String(i).padStart(2, "0")}.ts`);
  const directory = `${"x".repeat(100)}/`.repeat(20);
  const imports = names.map((file) => `import './${file}';`).join("\n");
  const text = `${imports}\n${imports}`;
  const report = reviewImports(names.map((name) => ({ file: directory + name, before: text, after: text })));
  expect(report.after.components).toHaveLength(1);
  const [component] = report.after.components;
  expect(component?.files).toHaveLength(50);
  expect(component?.edges).toHaveLength(2500);
  expect(component?.edges[2499]).toEqual({ from: 49, to: 49, line: 50 });
  expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(400_000);
});
