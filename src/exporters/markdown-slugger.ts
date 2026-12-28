import { escapeHtml } from "./html-escape";

/** Allocate GitHub heading IDs in document order, including generated suffixes. */
export class MarkdownSlugger {
  private readonly seen = new Map<string, number>();
  private readonly occurrences = new Map<string, number>();

  public slug(heading: string): string {
    return this.allocate(heading).slug;
  }

  public linkedHeading(level: string, title: string): { heading: string; link: string } {
    const { slug, explicit } = this.allocate(title);
    const escaped = escapeHtml(title);
    const text = escaped.replaceAll(/[\\`*_[\]~#]/g, "\\$&");
    // Preserve literal Markdown in the heading and link label. Reserve a separate target if
    // inline formatting or Unicode normalization could change a renderer's automatic ID.
    const special = text !== escaped || title.includes("&") || /\p{No}/u.test(title);
    const target = special ? this.claim(`specwright-${slug}`) : slug;
    const anchor = explicit || special ? `<a id="${target}"></a>\n\n` : "";
    return { heading: `${anchor}${level} ${text}`, link: `[${text}](#${target})` };
  }

  private allocate(heading: string) {
    const normalized = heading.trim().toLowerCase()
      .replaceAll(/[^\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc} -]/gu, "")
      .replaceAll(" ", "-");
    const base = normalized || "section";
    const count = this.occurrences.get(base) ?? 0;
    this.occurrences.set(base, count + 1);
    const slug = this.claim(base);
    // VS Code numbers repeated base titles without reserving generated IDs.
    return { slug, explicit: !normalized || slug !== (count ? `${base}-${count}` : base) };
  }

  private claim(base: string): string {
    let suffix = this.seen.get(base) ?? 0;
    let slug = base;
    while (this.seen.has(slug)) {slug = `${base}-${++suffix}`;}
    this.seen.set(base, suffix);
    this.seen.set(slug, 0);
    return slug;
  }
}
