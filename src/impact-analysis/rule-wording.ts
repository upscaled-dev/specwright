const negations = ["cannot", "not", "no", "never", "without"];
const shortExceptions = ["except", "exception", "exceptions"];
const unless = "unless";
const provided = "provided";
const ifWord = "if";
const whenWord = "when";
export const guardWords = `(?:${ifWord}|${whenWord})`;

const orderUnsupported = new Set([...negations, unless, "until", ifWord, "or", "and", "before", "after"]);
const workflowUnsupported = new Set([
  "but", ...shortExceptions, "otherwise", "else", "either", "neither", "nor",
  "then", whenWord, "whenever", "where", "wherever", "while", provided, "assuming", "once", "although",
]);

export function blocksActionOrder(word: string, workflow: boolean): boolean {
  return orderUnsupported.has(word) || (workflow && workflowUnsupported.has(word));
}

const scopeGap = String.raw`(?:\s*-\s*|\s+)`;
const scopeExclusions = String.raw`out${scopeGap}of${scopeGap}scope|outside\s+(?:of\s+)?(?:the\s+)?scope`;
const qualificationTokens = new RegExp(
  String.raw`"[^"]*(?:"|$)|“[^”]*(?:”|$)|(?<![\p{L}\p{N}])'[^']*(?:'|$)|‘[^’]*(?:’|$)|(\b(?:${unless}|${shortExceptions.join("|")}|excepting|exempt(?:s|ing|ions?|ed)?|excluding|other\s+than|subject\s+to|${provided}\s+that)\b)|(\b(?:${scopeExclusions})\b)`, "giu",
);

export function exceptionIn(text: string, { includeScope = false } = {}) {
  for (const match of text.matchAll(qualificationTokens)) {
    if (match[1] || (includeScope && match[2])) {return match;}
  }
  return undefined;
}

const negativeWording = new RegExp(String.raw`n['‘’ʼʻ＇]t\b|\b(?:${negations.join("|")})\b`, "i");
const otherRestrictions = new RegExp(String.raw`[\d<>≤≥=]|\b(?:exclude\w*|waiv\w*|skip\w*|override\w*|ignore\w*|${guardWords}|below|above|under|over|minimum|maximum)\b`, "i");

// An unchanged exemption can still exclude the amount that changed.
export function restrictionIn(text: string): boolean {
  return !!exceptionIn(text, { includeScope: true }) || negativeWording.test(text)
    || otherRestrictions.test(text);
}
