import { describe, it, expect } from "vitest";
import { MarkdownSlugger } from "../../exporters/markdown-slugger";

describe("MarkdownSlugger", () => {
  it("lowercases and hyphenates spaces", () => {
    expect(new MarkdownSlugger().slug("Step Definitions")).toBe("step-definitions");
  });

  it("keeps word chars, digits, underscores, and hyphens", () => {
    expect(new MarkdownSlugger().slug("A-b_c 9")).toBe("a-b_c-9");
  });

  it("strips angle brackets, slashes, and parens", () => {
    expect(new MarkdownSlugger().slug("Auth (<user>/<role>)")).toBe("auth-userrole");
  });

  it("strips dots so file paths collapse into one token", () => {
    expect(new MarkdownSlugger().slug("features/broken.feature")).toBe("featuresbrokenfeature");
  });

  it("suffixes duplicates with -1, -2 in call order", () => {
    const s = new MarkdownSlugger();
    expect(s.slug("Checkout")).toBe("checkout");
    expect(s.slug("Checkout")).toBe("checkout-1");
    expect(s.slug("Checkout")).toBe("checkout-2");
  });

  it("keeps Unicode and skips every natural or generated suffix", () => {
    const slugger = new MarkdownSlugger();
    expect(["A", "A", "A-1", "A", "A-3", "A", "登录", "Été", "はじめに"].map((h) => slugger.slug(h)))
      .toEqual(["a", "a-1", "a-1-1", "a-2", "a-3", "a-4", "登录", "été", "はじめに"]);
  });

  it("escapes literal Markdown and gives renderer-sensitive titles distinct explicit destinations", () => {
    const slugger = new MarkdownSlugger();
    expect(slugger.slug("Area m²")).toBe("area-m");
    expect(slugger.slug("specwright-area-m-1")).toBe("specwright-area-m-1");
    for (const [title, text, target] of [
      ["Area m²", "Area m²", "specwright-area-m-1-1"],
      ["__Login__", "\\_\\_Login\\_\\_", "specwright-__login__"],
      ["Card] details", "Card\\] details", "specwright-card-details"],
    ] as const) {
      expect(slugger.linkedHeading("##", title)).toEqual({
        heading: `<a id="${target}"></a>\n\n## ${text}`,
        link: `[${text}](#${target})`,
      });
    }
  });

  it("tracks distinct headings independently", () => {
    const s = new MarkdownSlugger();
    expect(s.slug("Given")).toBe("given");
    expect(s.slug("When")).toBe("when");
    expect(s.slug("Given")).toBe("given-1");
  });
});
