export function element<Tag extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: Tag, text?: string): HTMLElementTagNameMap[Tag] {
  const child = document.createElement(tag);
  if (text !== undefined) {child.textContent = text;}
  parent.append(child);
  return child;
}

export function impactEvidenceSection(parent: HTMLElement, evidence: string, heading: string,
  level: "h3" | "h4" | "h5" = "h3"): HTMLElement {
  const section = element(parent, "section");
  section.dataset["evidence"] = evidence;
  element(section, level, heading);
  return section;
}
