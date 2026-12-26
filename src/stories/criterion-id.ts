const CODE = "[A-Z0-9_]{1,48}";
const NUMBERED_ID = String.raw`AC[ \t]?[0-9]{1,48}`;
const EXPLICIT_ID = `(?:AC-${CODE}|${NUMBERED_ID})`;
const definition = new RegExp(`^\\s*(${EXPLICIT_ID})\\s*:\\s*(.*)$`, "i");
const numberedDefinition = new RegExp(`^\\s*(${NUMBERED_ID})[ \\t]*-(?=[ \\t]|$)\\s*(.*)$`, "i");
const explicitId = new RegExp(`^${EXPLICIT_ID}$`, "i");
const bareId = new RegExp(`^${CODE}$`, "i");
const tagPattern = new RegExp(`^@?AC_(.+-\\d+)_(${CODE})$`, "i");

function codeId(code: string): string {
  return `AC-${/^\d+$/.test(code) ? code.replace(/^0+(?=\d)/, "") : code.toUpperCase()}`;
}

function definitionId(id: string): string {
  return codeId(id.slice(2).replace(/^[- \t]/, ""));
}

export function criterionDefinition(line: string) {
  const [, displayId, label] = definition.exec(line) ?? numberedDefinition.exec(line) ?? [];
  return displayId && label !== undefined ? { id: definitionId(displayId), displayId, label } : undefined;
}

export function localCriterionId(input: string): string | undefined {
  const id = input.trim();
  if (explicitId.test(id)) {return definitionId(id);}
  return bareId.test(id) ? codeId(id) : undefined;
}

export function criterionTag(tag: string) {
  const [, key, code] = tagPattern.exec(tag) ?? [];
  return key && code ? { key: key.toUpperCase(), id: codeId(code) } : undefined;
}
