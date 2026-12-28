import { JSDOM } from "jsdom";
import { marked } from "marked";
import { describe, it, expect, vi } from "vitest";
import { renderScenariosMarkdown } from "../../exporters/scenarios-markdown";
import { renderFooter, renderMasthead } from "../../exporters/brand";

const CHECKOUT = [
  "@feature",
  "Feature: Checkout",
  "",
  "  @smoke",
  "  Scenario: Empty cart",
  "    Given I am on the cart page",
  "    Then the cart is empty",
  "",
  "  @outline",
  "  Scenario Outline: Sign in",
  `    Given I sign in as "<user>"`,
  `    Then I land on "<page>"`,
  "",
  "    @block",
  "    Examples:",
  "      | user  | page      |",
  "      | admin | dashboard |",
  "      | guest | home      |",
].join("\n");

const PROFILE = [
  "Feature: Profile",
  "  Scenario: View profile",
  "    Given I am logged in",
  "    Then I see my profile",
].join("\n");

describe("renderScenariosMarkdown", () => {
  it("renders literal entities in prose and keeps the feature anchor and raw Examples code", async () => {
    const feature = "Cards & bills &amp; <detail>";
    const catalog = renderScenariosMarkdown([{ features: [{
      pathRel: "features/pay.feature",
      rawText: [
        `Feature: ${feature}`, "  Scenario: Tax & fees &copy;", "    Given I read &lt; & <raw>",
        "  Scenario Outline: Pay & report <currency>", "    Given I enter <currency>",
        "    Examples: Rates &copy;", "      | currency |", "      | &lt;EUR&gt; |",
      ].join("\n"),
    }] }]);
    const { window } = new JSDOM(await marked.parse(catalog));
    try {
      const { document } = window;
      const link = [...document.querySelectorAll("a")].find((item) => item.textContent === feature);
      expect(link?.getAttribute("href")).toBe("#specwright-cards--bills-amp-detail");
      expect(document.getElementById("specwright-cards--bills-amp-detail")).not.toBeNull();
      expect([...document.querySelectorAll("h2, summary strong, td")].filter((node) => node.textContent === feature))
        .toHaveLength(3);
      expect([...document.querySelectorAll("h3")].map((node) => node.textContent)).toEqual([
        "Scenario: Tax & fees &copy;", "Scenario Outline: Pay & report <currency>",
      ]);
      expect([...document.querySelectorAll("li")].map((node) => node.textContent)).toContain("Given I read &lt; & <raw>");
      expect([...document.querySelectorAll("p")].map((node) => node.textContent)).toContain("Examples: Rates &copy;");
      expect(document.querySelector("pre code")?.textContent).toBe("| currency |\n| &lt;EUR&gt; |\n");
    } finally {
      window.close();
    }
  });

  it("keeps inline code literal alongside escaped Markdown prose", async () => {
    const catalog = renderScenariosMarkdown([{ features: [{
      pathRel: "features/code.feature",
      rawText: [
        "Feature: Decode text",
        "  Scenario: Decode `a&b <token>` &copy;",
        "    Given I run `curl 'https://example.org/path?a=1&b=2'` and inspect &copy;",
        "    When an unmatched ``` precedes `` a`b &copy; <raw> `` and <outside>",
        "    Then an unclosed ` keeps &lt; and <unsafe> visible",
        "    And a literal \\` gives way to `a&b <inside>`",
      ].join("\n"),
    }] }]);
    const { window } = new JSDOM(await marked.parse(catalog));
    try {
      const { document } = window;
      expect(document.querySelector("h3")?.textContent).toBe("Scenario: Decode a&b <token> &copy;");
      expect([...document.querySelectorAll("h3 code, li code")].map((code) => code.textContent)).toEqual([
        "a&b <token>", "curl 'https://example.org/path?a=1&b=2'", "a`b &copy; <raw>", "a&b <inside>",
      ]);
      expect([...document.querySelectorAll("li")].map((node) => node.textContent)).toEqual(expect.arrayContaining([
        "Given I run curl 'https://example.org/path?a=1&b=2' and inspect &copy;",
        "When an unmatched ``` precedes a`b &copy; <raw> and <outside>",
        "Then an unclosed ` keeps &lt; and <unsafe> visible",
        "And a literal ` gives way to a&b <inside>",
      ]));
      expect(document.querySelector("token, raw, outside, unsafe, inside")).toBeNull();
    } finally {
      window.close();
    }
  });

  it("escapes placeholders between Markdown links and genuine code spans", async () => {
    const catalog = renderScenariosMarkdown([{ features: [{
      pathRel: "features/links.feature",
      rawText: [
        "Feature: Help",
        "  Scenario Outline: Select <user>",
        '    Given I select [backtick](help "Insert `") for <user> and type `A&B` .',
        '    And [probe](link "a `") <user> and ` .',
        '    And **[try `A&B <raw>`](help "Hint `")** for <user>',
        '    And [escaped \\[label\\] and `A&B <raw>`](help "Nested `")',
        '    And I read <script>no action</script> and `&lt;raw&gt;`',
        "    Examples:", "      | user |", "      | Ada |",
      ].join("\n"),
    }] }]);
    const { window } = new JSDOM(await marked.parse(catalog));
    try {
      const { document } = window;
      expect([...document.querySelectorAll("li")].slice(-5).map((item) => item.textContent)).toEqual([
        "Given I select backtick for <user> and type A&B .",
        "And probe <user> and ` .",
        "And try A&B <raw> for <user>",
        "And escaped [label] and A&B <raw>",
        "And I read <script>no action</script> and &lt;raw&gt;",
      ]);
      const links = [...document.querySelectorAll("li a")].filter((link) => link.hasAttribute("title"));
      expect(links.map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("title")])).toEqual([
        ["backtick", "help", "Insert `"], ["probe", "link", "a `"], ["try A&B <raw>", "help", "Hint `"],
        ["escaped [label] and A&B <raw>", "help", "Nested `"],
      ]);
      expect([...document.querySelectorAll("li code")].map((code) => code.textContent))
        .toEqual(["A&B", "A&B <raw>", "A&B <raw>", "&lt;raw&gt;"]);
      expect(document.querySelector("li user, li raw, li script")).toBeNull();
    } finally {
      window.close();
    }
  });

  it("preserves inline code in Examples labels, the summary note, and Markdown cells", async () => {
    const title = "Inspect `a&b <table>|raw` &copy;";
    const catalog = renderScenariosMarkdown([{ features: [{
      pathRel: "features/example.feature",
      rawText: [
        `Feature: ${title}`, "  @kind`A&B`x", "  Scenario Outline: Check <code>",
        "    Given I enter <code>", "    Examples: Rates `EUR&USD <currency>` &copy;",
        "      | code |", "      | &amp; |",
      ].join("\n"),
    }] }], { filterNote: "Selected `a&b <filter>` &copy;" });
    const { window } = new JSDOM(await marked.parse(catalog));
    try {
      const { document } = window;
      expect([...document.querySelectorAll("p code")].map((code) => code.textContent))
        .toEqual(["a&b <filter>", "features/example.feature", "A&B", "EUR&USD <currency>"]);
      expect([...document.querySelectorAll("td code")].map((code) => code.textContent))
        .toEqual(["a&b <table>|raw", "A&B"]);
      expect([...document.querySelectorAll("summary strong")].map((label) => label.textContent)).toContain(title);
      expect(document.querySelector("pre code")?.textContent).toBe("| code |\n| &amp; |\n");
      expect(document.querySelector("table table, filter, currency")).toBeNull();
    } finally {
      window.close();
    }
  });

  it("writes the same catalog on every host locale and path style", () => {
    const feature = (tag: string) => `Feature: F\n  ${tag}\n  Scenario: S\n    Given x\n`;
    const render = (separator: string) => renderScenariosMarkdown([{ features: ["zebra", "ärende", "apple"].map((name) => ({
      pathRel: ["features", `${name}.feature`].join(separator), rawText: feature(`@${name}`),
    })) }]);
    const catalog = render("/");
    expect(catalog.match(/`features.*`/g)).toEqual(["`features/apple.feature`", "`features/ärende.feature`", "`features/zebra.feature`"]);
    expect(catalog.match(/^- \*\*@.*$/gm)).toEqual(["- **@apple**", "- **@ärende**", "- **@zebra**"]);
    const swedish = new Intl.Collator("sv");
    const host = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, other) {
      return swedish.compare(String(this), other);
    });
    try {expect(render("\\")).toBe(catalog);}
    finally {host.mockRestore();}
  });

  it("fences a feature path that contains backticks", () => {
    const md = renderScenariosMarkdown([{ features: [{ pathRel: "a`b.feature", rawText: PROFILE }] }]);
    expect(md).toContain("\n``a`b.feature``\n");
  });

  it("renders a single-root catalog with summary, contents, collapsible features, and a verbatim example table", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] },
    ]);

    const stats = ["1 feature", "3 scenarios", "4 tags"];
    expect(md).toBe(
      [
        ...renderMasthead("Feature Catalog", { stats }),
        "",
        "## Contents",
        "- [Checkout](#checkout)",
        "",
        "<details open>",
        "<summary><strong>Summary</strong></summary>",
        "",
        "## Summary",
        "| Feature | Regular | Outlines | Example rows | Total |",
        "|---|---:|---:|---:|---:|",
        "| Checkout | 1 | 1 | 2 | 3 |",
        "| **Total** | **1** | **1** | **2** | **3** |",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Tags</strong></summary>",
        "",
        "## Tags",
        "| Tag | Count | Tag | Count |",
        "|---|---:|---|---:|",
        "| @feature | 3 | @block | 2 |",
        "| @outline | 2 | @smoke | 1 |",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Browse by tag</strong></summary>",
        "",
        "## Browse by tag",
        "- **@feature**",
        "  - [Checkout](#checkout)",
        "- **@block**",
        "  - [Checkout](#checkout)",
        "- **@outline**",
        "  - [Checkout](#checkout)",
        "- **@smoke**",
        "  - [Checkout](#checkout)",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Checkout</strong>: 2 scenarios</summary>",
        "",
        "## Checkout",
        "`features/checkout.feature`",
        "",
        "### Scenario: Empty cart",
        "Tags: @feature @smoke",
        "- Given I am on the cart page",
        "- Then the cart is empty",
        "",
        "### Scenario Outline: Sign in",
        "Tags: @feature @outline",
        `- Given I sign in as "&lt;user&gt;"`,
        `- Then I land on "&lt;page&gt;"`,
        "",
        "Examples:",
        "```",
        "| user  | page      |",
        "| admin | dashboard |",
        "| guest | home      |",
        "```",
        "",
        "</details>",
        "",
        ...renderFooter(stats),
        "",
      ].join("\n")
    );
  });

  it("filters scenarios by any-of tag and renders the filter note", () => {
    const md = renderScenariosMarkdown(
      [{ features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] }],
      { tagFilter: ["@smoke"], filterNote: "Filtered by tag @smoke: 1 of 1 features included." }
    );

    const stats = ["1 feature", "1 scenario", "2 tags"];
    expect(md).toBe(
      [
        ...renderMasthead("Feature Catalog", { stats }),
        "",
        "## Contents",
        "- [Checkout](#checkout)",
        "",
        "<details open>",
        "<summary><strong>Summary</strong></summary>",
        "",
        "## Summary",
        "_Filtered by tag @smoke: 1 of 1 features included._",
        "",
        "| Feature | Regular | Outlines | Example rows | Total |",
        "|---|---:|---:|---:|---:|",
        "| Checkout | 1 | 0 | 0 | 1 |",
        "| **Total** | **1** | **0** | **0** | **1** |",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Tags</strong></summary>",
        "",
        "## Tags",
        "| Tag | Count | Tag | Count |",
        "|---|---:|---|---:|",
        "| @feature | 1 | @smoke | 1 |",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Browse by tag</strong></summary>",
        "",
        "## Browse by tag",
        "- **@feature**",
        "  - [Checkout](#checkout)",
        "- **@smoke**",
        "  - [Checkout](#checkout)",
        "",
        "</details>",
        "",
        "<details open>",
        "<summary><strong>Checkout</strong>: 1 scenario</summary>",
        "",
        "## Checkout",
        "`features/checkout.feature`",
        "",
        "### Scenario: Empty cart",
        "Tags: @feature @smoke",
        "- Given I am on the cart page",
        "- Then the cart is empty",
        "",
        "</details>",
        "",
        ...renderFooter(stats),
        "",
      ].join("\n")
    );
  });

  it("omits features with no matching scenarios but keeps the ratio in the note", () => {
    const md = renderScenariosMarkdown(
      [
        {
          features: [
            { pathRel: "features/checkout.feature", rawText: CHECKOUT },
            { pathRel: "features/profile.feature", rawText: PROFILE },
          ],
        },
      ],
      { tagFilter: ["@smoke"], filterNote: "Filtered by tag @smoke: 1 of 2 features included." }
    );

    expect(md).toContain("_Filtered by tag @smoke: 1 of 2 features included._");
    expect(md).toContain("| Checkout | 1 | 0 | 0 | 1 |");
    expect(md).toContain("## Checkout");
    expect(md).not.toContain("Profile");
    expect(md).not.toContain("View profile");
  });

  it("sorts features by pathRel within a section", () => {
    const md = renderScenariosMarkdown([
      {
        features: [
          { pathRel: "features/profile.feature", rawText: PROFILE },
          { pathRel: "features/checkout.feature", rawText: CHECKOUT },
        ],
      },
    ]);
    expect(md.indexOf("## Checkout")).toBeLessThan(md.indexOf("## Profile"));
    expect(md.indexOf("- [Checkout](#checkout)")).toBeLessThan(md.indexOf("- [Profile](#profile)"));
  });

  it.each([false, true])("links each folder and feature after earlier scenario headings, with tags: %s", (tagged) => {
    const titles = ["Tags", "Browse by tag", "Scenario: Pay", "A", "A", "A-1", "登录"];
    const features = titles.map((title, i) => ({
      pathRel: `${i}.feature`,
      rawText: `${tagged ? "@shop\n" : ""}Feature: ${title}\n  Scenario: Pay\n    Given card`,
    }));
    const md = renderScenariosMarkdown([
      { folderName: "Summary", features },
      { folderName: "登录", features: [] },
    ]);
    const targets = [...md.matchAll(/^ *- \[([^\]]+)\]\(#([^)]+)\)$/gm)].map((match) => [match[1], match[2]]);
    const links = [
      ["Tags", tagged ? "tags-1" : "tags"], ["Browse by tag", tagged ? "browse-by-tag-1" : "browse-by-tag"],
      ["Scenario: Pay", "scenario-pay-2"], ["A", "a"], ["A", "a-1"], ["A-1", "a-1-1"], ["登录", "登录"],
    ];
    expect(targets).toEqual([["Summary", "summary-1"], ...links, ["登录", "登录-1"], ...(tagged ? links : [])]);
    expect(md).toContain('<a id="a-1-1"></a>\n\n### A-1');
    expect(md.match(/^### .+$/gm)).toEqual(titles.map((title) => `### ${title}`));
  });

  it.each([false, true])("keeps mixed definitions and their example tables in source order, filtered: %s", (filtered) => {
    const groups = Array.from({ length: 200 }, (_, i) => [
      `  Scenario: Regular ${i}`, "    Given a basket", "  @shop",
      `  Scenario Outline: Order ${i}`, "    When I buy <item>", "    Examples:", "      | item |",
      `      | apple-${i} |`, `      | pear-${i} |`,
    ].join("\n"));
    const rawText = ["Feature: Shopping", ...groups].join("\n");
    const md = renderScenariosMarkdown([{ features: [{ pathRel: "shop.feature", rawText }] }],
      filtered ? { tagFilter: ["@shop"] } : {});
    expect(md.match(/^### .+$/gm)).toEqual(groups.flatMap((_, i) => [
      ...(filtered ? [] : [`### Scenario: Regular ${i}`]), `### Scenario Outline: Order ${i}`,
    ]));
    expect(md.match(/^\| (?:apple|pear)-\d+ \|$/gm)).toEqual(groups.flatMap((_, i) => [
      `| apple-${i} |`, `| pear-${i} |`,
    ]));
    expect(md).toContain("| @shop | 400 |");
  });

  it("suffixes duplicate feature anchors in document order", () => {
    const other = ["Feature: Checkout", "  Scenario: Alt", "    Given y"].join("\n");
    const md = renderScenariosMarkdown([
      {
        features: [
          { pathRel: "features/a.feature", rawText: CHECKOUT },
          { pathRel: "features/b.feature", rawText: other },
        ],
      },
    ]);
    expect(md).toContain("- [Checkout](#checkout)\n- [Checkout](#checkout-1)");
  });

  it("slugs anchors GitHub-style for titles with punctuation", () => {
    const raw = ["Feature: Auth (<user>/<role>)", "  Scenario: S", "    Given x"].join("\n");
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/auth.feature", rawText: raw }] },
    ]);
    // Link text and headings are entity-escaped so the rendered doc shows the literal
    // placeholders; the anchor comes from slugging the RAW title (GitHub slugs rendered text).
    expect(md).toContain("- [Auth (&lt;user&gt;/&lt;role&gt;)](#auth-userrole)");
    expect(md).toContain("## Auth (&lt;user&gt;/&lt;role&gt;)");
  });

  it("keeps a blank line after <summary> and before </details> so inner Markdown renders", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/profile.feature", rawText: PROFILE }] },
    ]);
    expect(md).toContain("<summary><strong>Profile</strong>: 1 scenario</summary>\n\n## Profile");
    expect(md).toContain("- Then I see my profile\n\n</details>");
  });

  it("renders an OutlineStub with a _No examples_ note", () => {
    const stub = [
      "Feature: Stubby",
      "  Scenario Outline: No data",
      "    Given I do <thing>",
    ].join("\n");
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/stub.feature", rawText: stub }] },
    ]);
    expect(md).toContain("### Scenario Outline: No data");
    expect(md).toContain("- Given I do &lt;thing&gt;");
    expect(md).toContain("_No examples_");
    expect(md).toContain("| Stubby | 0 | 1 | 0 | 0 |");
  });

  it("notes an unparsable feature under its path instead of omitting it", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/broken.feature", rawText: "this is not gherkin" }] },
    ]);
    expect(md).toContain("- [features/broken.feature](#featuresbrokenfeature)");
    expect(md).toContain("## features/broken.feature");
    expect(md).toContain("_Could not parse_");
    expect(md).toContain("| features/broken.feature | 0 | 0 | 0 | 0 |");
  });

  it("drops unparsable features when a tag filter is active", () => {
    const md = renderScenariosMarkdown(
      [{ features: [{ pathRel: "features/broken.feature", rawText: "this is not gherkin" }] }],
      { tagFilter: ["@smoke"] }
    );
    expect(md).not.toContain("_Could not parse_");
    expect(md).toContain("| **Total** | **0** | **0** | **0** | **0** |");
  });

  it("renders the brand line as a small caption in the masthead, above the body", () => {
    const brand = "Generated by Specwright v0.2.3 on 2026-07-17 22:41";
    const stats = ["1 feature", "1 scenario"];
    const md = renderScenariosMarkdown(
      [{ features: [{ pathRel: "features/profile.feature", rawText: PROFILE }] }],
      { brandLine: brand }
    );
    expect(md.startsWith(
      [...renderMasthead("Feature Catalog", { brandLine: brand, stats }), "", "## Contents"].join("\n")
    )).toBe(true);
  });

  it("omits the brand line when options do not include it", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/profile.feature", rawText: PROFILE }] },
    ]);
    expect(md.startsWith(
      [...renderMasthead("Feature Catalog", { stats: ["1 feature", "1 scenario"] }), "", "## Contents"].join("\n")
    )).toBe(true);
  });

  it("shifts heading levels and nests the contents under folder entries in multi-root mode", () => {
    const md = renderScenariosMarkdown([
      { folderName: "web", features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] },
      { folderName: "api", features: [{ pathRel: "features/profile.feature", rawText: PROFILE }] },
    ]);
    expect(md).toContain("- [web](#web)\n  - [Checkout](#checkout)");
    expect(md).toContain("- [api](#api)\n  - [Profile](#profile)");
    expect(md).toContain("## web");
    expect(md).toContain("## api");
    expect(md).toContain("### Checkout");
    expect(md).toContain("#### Scenario: Empty cart");
    expect(md).toContain("#### Scenario: View profile");
  });

  it("indexes features under each tag in a Browse by tag section", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] },
    ]);
    expect(md).toContain("## Browse by tag");
    expect(md).toContain("- **@smoke**\n  - [Checkout](#checkout)");
  });

  it("counts features, scenarios, and tags in the masthead and footer", () => {
    const md = renderScenariosMarkdown([
      { features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] },
    ]);
    expect(md).toContain("<sub>1 feature · 3 scenarios · 4 tags</sub>");
    expect(md).toContain("<sub>Specwright · 1 feature · 3 scenarios · 4 tags</sub>");
  });

  it("renders every collapsible section collapsed when collapsed is set", () => {
    const md = renderScenariosMarkdown(
      [{ features: [{ pathRel: "features/checkout.feature", rawText: CHECKOUT }] }],
      { collapsed: true }
    );
    expect(md).not.toContain("<details open>");
    expect(md).toContain("<details>");
  });
});

describe("scenario catalog source boundaries", () => {
  it("renders named untagged example blocks and stops their table at the next scenario", () => {
    const rawText = [
      "Feature: Accounts", "  Scenario Outline: Role <role>", "    Given role <role>",
      "    Examples: Staff & guests", "      | role |", "      | staff |", "",
      "  Scenario: Finished", "    Then complete",
    ].join("\n");
    const md = renderScenariosMarkdown([{ features: [{ pathRel: "accounts.feature", rawText }] }]);
    expect(md).toContain("Examples: Staff &amp; guests\n```\n| role |\n| staff |\n```");
    expect(md).toContain("### Scenario: Finished");
    expect(md).not.toContain("Tags:");
  });

  it("retains an unnamed folder and unparsable path in a mixed-root catalog", () => {
    const md = renderScenariosMarkdown([
      { folderName: "Named", features: [{ pathRel: "valid.feature", rawText: PROFILE }] },
      { features: [{ pathRel: "broken.feature", rawText: "This has no feature" }] },
    ]);
    expect(md).toContain("broken.feature");
    expect(md).toContain("Profile");
    expect(md).toContain("Named");
  });
});


describe("catalog masthead", () => {
  it("renders a title without an empty caption when optional branding and statistics are absent", () => {
    const masthead = renderMasthead("Feature Catalog").join("\n");
    expect(masthead).toContain("Feature Catalog");
    expect(masthead).not.toContain("<sub>");
    expect(masthead).not.toContain("undefined");
  });
});
