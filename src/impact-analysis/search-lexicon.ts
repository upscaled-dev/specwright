import { selectWords, wordGroups } from "../framework-map/search";

const maxTokenLength = 64;
export const identifiers = /(?<![\p{L}\p{M}\p{N}_-])(?:@?AC_[A-Z][A-Z0-9_-]*-\d+_[A-Z0-9_]{1,48}|id:\d+|AC-[A-Z0-9_]{1,48}|AC[ \t]?\d{1,48}|[A-Z][A-Z0-9_-]*-\d+)(?=-[ \t]|-$|[^\p{L}\p{M}\p{N}_-]|$)/giu;
const signedStart = String.raw`(?<![\p{L}\p{M}\p{N}_.])[+−-]?`;
const numberEnd = String.raw`(?![\p{L}\p{M}\p{N}_]|\.\d)`;
const decimal = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const word = String.raw`[\p{L}\p{M}\p{N}]+`;
const lexical = new RegExp(`([<>!=]=|[><=≥≤≠%$€£¥]|${signedStart}${decimal}${numberEnd})|${word}`, "gu");
const machinePart = String.raw`[\p{L}\p{M}\p{N}_]+`;
const phraseWord = String.raw`(?:ac[ \t]\d+(?![\p{L}\p{M}\p{N}_])|(?:@|id:)?${machinePart})(?:[-.]+${machinePart})*`;
const currency = String.raw`[$€£¥]`;
const currencyPrefix = String.raw`(?:[+−-]?${currency}[ \t]*|${currency}[ \t]*[+−-])`;
const magnitude = String.raw`(?:${decimal}|\.\d+)`;
const unit = String.raw`(?:\p{L}[\p{L}\p{M}]*|[ \t]*%)`;
// A spaced symbol introduces the next amount unless that amount already has a unit.
const undecoratedNext = String.raw`[ \t]*[+−-]?${magnitude}${numberEnd}(?![ \t]*[%$€£¥])`;
const currencySuffix = String.raw`(?:${currency}|[ \t]+${currency}(?!${undecoratedNext}))`;
const phraseQuantity = String.raw`(?:${currencyPrefix}${magnitude}${unit}?|${signedStart}${magnitude}(?:${unit}|${currencySuffix})?)${numberEnd}`;
const phraseLexical = new RegExp(
  String.raw`([<>!=]+|[≥≤≠]|${phraseQuantity})|(${phraseWord})|[^\s.,;:()"“”'’\[\]]`, "giu",
);
const fieldIdentifiers = new RegExp(String.raw`${identifiers.source}(?:\.\d+)*`, "giu");
const member = String.raw`\p{L}[\p{L}\p{M}\p{N}]*`;
const memberWords = new RegExp(`^${member}(?:\\.${member})*$`, "u");
const foldedLiteral = (token: string) => token.toLowerCase().replace(/([$€£¥])[ \t]+|[ \t]+(?=[%$€£¥]$)/g, "$1");

function canonicalQuantity(value: string): string {
  switch (value) {
    case "≥": return ">=";
    case "≤": return "<=";
    case "≠": return "!=";
    case "==": return "=";
  }
  if (!/\d/.test(value)) {return value;}
  const negative = value.startsWith("-") || value.startsWith("−");
  const [integer = "", fraction = ""] = value.replace(/[+,−-]/g, "").split(".");
  const whole = integer.replace(/^0+(?=\d)/, "");
  const decimal = fraction.replace(/0+$/, "");
  const sign = negative && (whole !== "0" || decimal) ? "-" : "";
  return decimal ? `${sign}${whole}.${decimal}` : `${sign}${whole}`;
}

function* lexicalTerms(text: string, select?: Parameters<typeof selectWords>[1]) {
  for (const match of text.matchAll(lexical)) {
    const quantity = match[1];
    const offset = match.index;
    if (quantity !== undefined) {
      if (quantity.length > maxTokenLength) {continue;}
      yield { term: canonicalQuantity(quantity), offset };
      continue;
    }
    for (const term of selectWords(wordGroups(match[0]), select)) {
      if (term.length <= maxTokenLength) {yield { term, offset };}
    }
  }
}

export function* sourceTerms(text: string, select?: Parameters<typeof selectWords>[1]) {
  for (const { term } of lexicalTerms(text.normalize("NFKC"), select)) {yield term;}
}

export function firstSourceTermOffset(text: string, wanted: ReadonlySet<string>): number | undefined {
  const normalized = text.normalize("NFKC");
  for (const { term, offset } of lexicalTerms(normalized, "all")) {
    if (!wanted.has(term)) {continue;}
    if (text === normalized) {return offset;}
    // Find the source prefix ending at the normalized token boundary. If one character
    // expands to several normalized characters, point to the original character.
    let start = 0;
    let end = text.length;
    while (start < end) {
      const middle = Math.ceil((start + end) / 2);
      if (text.slice(0, middle).normalize("NFKC").length <= offset) {start = middle;}
      else {end = middle - 1;}
    }
    return /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(Math.max(0, start - 1), start + 1)) ? start - 1 : start;
  }
  return undefined;
}

export function* phraseTerms(text: string) {
  for (const [token] of text.normalize("NFKC").matchAll(phraseLexical)) {
    // Keep an occupied position when a token is too long to index.
    const normalized = token.length <= maxTokenLength ? foldedLiteral(token) : undefined;
    yield normalized && normalized.length <= maxTokenLength ? normalized : undefined;
  }
}

export function* fieldGroups(text: string): ReturnType<typeof wordGroups> {
  for (const [token, literal, wording] of text.normalize("NFKC").replace(fieldIdentifiers, " ").matchAll(phraseLexical)) {
    if (token.length > maxTokenLength || token.startsWith("@")) {continue;}
    const normalized = foldedLiteral(token);
    if (normalized.length > maxTokenLength) {continue;}
    if (wording && memberWords.test(wording)) {yield* wordGroups(wording);}
    else if (wording || literal) {yield [normalized];}
  }
}

export function fieldTerms(text: string, select?: Parameters<typeof selectWords>[1]) {
  return selectWords(fieldGroups(text), select);
}
