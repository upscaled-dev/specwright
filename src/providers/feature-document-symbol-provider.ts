import * as vscode from "vscode";
import { computeSkipRanges } from "./feature-skip-ranges";
import {
  BACKGROUND_KEYWORD, FEATURE_KEYWORD, RULE_KEYWORD, SCENARIO_BLOCK_KEYWORDS,
} from "../parsers/gherkin-keywords";
import { tagTokens } from "../parsers/tag-regex";

type BlockKind = typeof SCENARIO_BLOCK_KEYWORDS[number];

interface RawBlock {
  kind: BlockKind;
  name: string;
  tags: string[];
  startLine: number;
  endLine: number;
}

function kindToSymbol(kind: BlockKind): vscode.SymbolKind {
  if (kind === FEATURE_KEYWORD) {return vscode.SymbolKind.Class;}
  if (kind === RULE_KEYWORD) {return vscode.SymbolKind.Namespace;}
  if (kind === BACKGROUND_KEYWORD) {return vscode.SymbolKind.Constructor;}
  return vscode.SymbolKind.Method;
}

function parseTags(trimmed: string): string[] {
  const tags: string[] = [];
  for (const m of tagTokens(trimmed)) {
    tags.push(m[0]);
  }
  return tags;
}

function isSkippableLine(trimmed: string): boolean {
  return trimmed === "" || trimmed.startsWith("#");
}

export class FeatureDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  public provideDocumentSymbols(document: vscode.TextDocument): vscode.DocumentSymbol[] {
    return buildSymbols(document.getText());
  }
}

export function buildSymbols(text: string): vscode.DocumentSymbol[] {
  const lines = text.split("\n");
  const blocks = collectBlocks(lines, computeSkipRanges(text));
  computeEndLines(blocks, lines.length);
  return assembleSymbols(blocks);
}

function collectBlocks(lines: string[], skipLines: Set<number>): RawBlock[] {
  const blocks: RawBlock[] = [];
  let pendingTags: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    // Lines inside docstrings (and other non-structural lines) must not
    // produce phantom symbols for keyword-looking text.
    if (skipLines.has(i)) {continue;}
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (isSkippableLine(trimmed)) {continue;}

    if (trimmed.startsWith("@")) {
      pendingTags = pendingTags.concat(parseTags(trimmed));
      continue;
    }

    const kind = SCENARIO_BLOCK_KEYWORDS.find((keyword) => trimmed.startsWith(keyword));
    if (!kind) {
      pendingTags = [];
      continue;
    }
    blocks.push({
      kind,
      name: trimmed.slice(kind.length).trim(),
      tags: kind === BACKGROUND_KEYWORD ? [] : pendingTags,
      startLine: i,
      endLine: i,
    });
    pendingTags = [];
  }

  return blocks;
}

function computeEndLines(blocks: RawBlock[], totalLines: number): void {
  const lastLine = Math.max(0, totalLines - 1);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) {continue;}
    if (b.kind === FEATURE_KEYWORD) {
      b.endLine = lastLine;
      continue;
    }
    b.endLine = b.kind === RULE_KEYWORD
      ? findRuleEndLine(blocks, i, lastLine)
      : findChildEndLine(blocks, i, lastLine);
  }
}

function findRuleEndLine(blocks: RawBlock[], i: number, lastLine: number): number {
  const start = blocks[i]?.startLine ?? 0;
  for (let j = i + 1; j < blocks.length; j++) {
    const next = blocks[j];
    if (!next) {continue;}
    if (next.kind === RULE_KEYWORD || next.kind === FEATURE_KEYWORD) {
      return Math.max(start, next.startLine - 1);
    }
  }
  return lastLine;
}

function findChildEndLine(blocks: RawBlock[], i: number, lastLine: number): number {
  const start = blocks[i]?.startLine ?? 0;
  const next = blocks[i + 1];
  if (!next) {return lastLine;}
  return Math.max(start, next.startLine - 1);
}

function assembleSymbols(blocks: RawBlock[]): vscode.DocumentSymbol[] {
  const featureBlock = blocks.find((b) => b.kind === FEATURE_KEYWORD);
  if (!featureBlock) {return [];}

  const featureSymbol = makeSymbol(featureBlock);
  let currentRuleSymbol: vscode.DocumentSymbol | undefined;
  let currentRuleBlock: RawBlock | undefined;

  for (const block of blocks) {
    if (block === featureBlock) {continue;}
    const symbol = makeSymbol(block);
    if (block.kind === RULE_KEYWORD) {
      currentRuleBlock = block;
      currentRuleSymbol = symbol;
      featureSymbol.children.push(symbol);
      continue;
    }
    const parent = pickParent(featureSymbol, currentRuleSymbol, currentRuleBlock, block);
    if (parent === featureSymbol) {
      currentRuleSymbol = undefined;
      currentRuleBlock = undefined;
    }
    parent.children.push(symbol);
  }

  return [featureSymbol];
}

function pickParent(
  featureSymbol: vscode.DocumentSymbol,
  currentRuleSymbol: vscode.DocumentSymbol | undefined,
  currentRuleBlock: RawBlock | undefined,
  block: RawBlock
): vscode.DocumentSymbol {
  if (currentRuleSymbol && currentRuleBlock && block.startLine <= currentRuleBlock.endLine) {
    return currentRuleSymbol;
  }
  return featureSymbol;
}

function makeSymbol(block: RawBlock): vscode.DocumentSymbol {
  const safeEnd = Math.max(block.endLine, block.startLine);
  const range = new vscode.Range(block.startLine, 0, safeEnd, 0);
  const selectionRange = new vscode.Range(block.startLine, 0, block.startLine, 0);
  const name = block.name.length > 0 ? block.name : block.kind.slice(0, -1);
  const detail = block.tags.length > 0 ? block.tags.join(" ") : "";
  return new vscode.DocumentSymbol(name, detail, kindToSymbol(block.kind), range, selectionRange);
}
