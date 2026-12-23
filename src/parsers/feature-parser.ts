import * as fs from "fs";
import * as vscode from "vscode";
import { OutlineExampleRow, OutlineStub, ParsedFeature, RegularScenario, Scenario } from "../types/index";
import { Logger } from "../utils/logger";
import {
  docStringFenceState,
  docStringMask,
  SCENARIO_KEYWORDS,
  scenarioGherkinSlice,
  scenarioScope,
} from "./gherkin-slice";
import { TAG_TOKEN_PATTERN } from "./tag-regex";
import { substituteOutlineValues } from "./outline-values";

export function isOutlineExampleRow(s: Scenario): s is OutlineExampleRow {
  return s.isScenarioOutline && "examplesBlockLineNumber" in s;
}

/** The title shown for a parsed scenario without changing its execution identity. */
export function scenarioDisplayName(s: Scenario): string {
  return isOutlineExampleRow(s) && s.substitutedName?.trim() && s.substitutedName !== s.outlineName
    ? s.substitutedName
    : s.name;
}

/** The outline a parsed scenario belongs to, for a caller holding only a line and/or a title. */
export function outlineNameForScenario(
  parsed: ParsedFeature | undefined,
  lineNumber: number | undefined,
  scenarioName: string | undefined
): string | undefined {
  if (!scenarioName) {return undefined;}
  const match = parsed?.scenarios.find(
    (scenario) => scenario.name === scenarioName && (lineNumber === undefined || scenario.lineNumber === lineNumber)
  );
  return match?.isScenarioOutline ? match.outlineName : undefined;
}

/**
 * Parser for Gherkin feature files
 */
export class FeatureParser {
  private logger: Logger;

  constructor(logger?: Logger) {
    this.logger = logger ?? Logger.create();
  }

  public static create(logger?: Logger): FeatureParser {
    return new FeatureParser(logger);
  }
  /**
   * Parse a feature file and extract scenarios
   * @param filePath - Path to the feature file
   * @returns Parsed feature data
   */
  public parseFeatureFile(filePath: string): ParsedFeature | null {
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      return this.parseFeatureContent(content);
    } catch (error) {
      this.logger.error("Error parsing feature file:", { error });
      return null;
    }
  }

  /**
   * Parse feature content and extract scenarios
   * @param content - Feature file content
   * @returns Parsed feature data with line number information
   */
  public parseFeatureContent(content: string, options?: { readonly deferExampleSubstitution: true }): ParsedFeature | null {
    try {
      const lines = content.split("\n");
      const featureInfo = this.extractFeatureInfo(lines);

      // Return null if no valid feature name was found
      if (featureInfo.name === "Unknown Feature") {
        return null;
      }

      // Pass featureLineNumber to extractScenarios
      const scenarios = this.extractScenarios(lines, featureInfo.lineNumber, options?.deferExampleSubstitution ?? false);

      return {
        feature: featureInfo.name,
        scenarios,
        filePath: "", // Will be set by caller
        featureLineNumber: featureInfo.lineNumber,
      };
    } catch (error) {
      this.logger.error("Error parsing feature content:", { error });
      return null;
    }
  }

  /**
   * Extract feature name and line number from content
   * @param lines - Feature file lines
   * @returns Feature info with name and line number
   */
  private extractFeatureInfo(lines: string[]): {
    name: string;
    lineNumber: number;
  } {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line) {
        const trimmed = line.trim();
        if (trimmed.startsWith("Feature:")) {
          return {
            name: trimmed.substring(8).trim(),
            lineNumber: i + 1, // 1-based line number
          };
        }
      }
    }
    return { name: "Unknown Feature", lineNumber: 1 };
  }

  /**
   * Extract scenarios from content. Supports:
   * - Background (feature-level and rule-level; steps attached to each child scenario)
   * - Rule (Gherkin 6+; scenarios inside a Rule carry its name)
   * - Scenario Outline with one or more (named, tagged) Examples blocks
   * @param lines - Feature file lines
   * @returns Array of scenarios with expanded examples
   */
  private extractScenarios(lines: string[], featureLineNumber: number, deferExampleSubstitution: boolean): Scenario[] {
    interface ExamplesBlock {
      name?: string;
      tags: string[];
      headers: string[];
      data: string[][];
      lineNumbers: number[];
      blockLineNumber: number;
    }
    interface ScenarioDraft {
      name: string;
      line: number;
      range: vscode.Range;
      lineNumber: number;
      steps: string[];
      gherkin: string;
      tags: string[];
      filePath: string;
      scenarioTags?: string[];
      isScenarioOutline: boolean;
      featureLineNumber: number;
      ruleName?: string;
      backgroundSteps?: string[];
    }
    interface OutlineCollect {
      scenario: ScenarioDraft;
      examplesBlocks: ExamplesBlock[];
      outlineLineNumber: number;
    }

    const isStepLine = (s: string): boolean =>
      /^(Given|When|Then|And|But|\*) /.test(s);
    const isTableRow = (s: string): boolean =>
      s.startsWith("|") && s.endsWith("|");
    // Empty cells must survive so values stay aligned with their headers.
    const parseTableRow = (s: string): string[] =>
      s.substring(1, s.length - 1).split("|").map((c) => c.trim());

    const regularDrafts: ScenarioDraft[] = [];
    const scenarioOutlines: OutlineCollect[] = [];

    let pendingTags: string[] = [];
    let featureTags: string[] = [];
    let docStringDelimiter: string | undefined;
    let currentScenario: ScenarioDraft | null = null;
    let currentOutline: OutlineCollect | null = null;
    let currentExamplesBlock: ExamplesBlock | null = null;

    let featureBackgroundSteps: string[] = [];
    let ruleBackgroundSteps: string[] = [];
    let currentRuleName: string | undefined;
    let backgroundTarget: "feature" | "rule" | null = null; // active Background collection

    const flushCurrentScenario = (): void => {
      if (!currentScenario) {return;}
      if (currentOutline) {
        if (currentExamplesBlock) {
          currentOutline.examplesBlocks.push(currentExamplesBlock);
          currentExamplesBlock = null;
        }
        scenarioOutlines.push(currentOutline);
        currentOutline = null;
      } else {
        regularDrafts.push(currentScenario);
      }
      currentScenario = null;
    };

    const consumeTags = (): string[] => {
      const t = pendingTags;
      pendingTags = [];
      return t;
    };

    const combinedBackgroundSteps = (): string[] => {
      return [...featureBackgroundSteps, ...ruleBackgroundSteps];
    };

    let lineNumber = 1;
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();

      // Docstring content must never be parsed as steps, scenarios, or tags.
      const fence = docStringFenceState(docStringDelimiter, trimmed);
      docStringDelimiter = fence.fence;
      if (fence.inString) {
        lineNumber++;
        continue;
      }

      if (trimmed === "" || trimmed.startsWith("#")) {
        lineNumber++;
        continue;
      }

      if (trimmed.startsWith("@")) {
        for (const m of trimmed.matchAll(new RegExp(TAG_TOKEN_PATTERN, "g"))) {
          pendingTags.push(m[0]);
        }
        lineNumber++;
        continue;
      }

      if (trimmed.startsWith("Feature:")) {
        featureTags = consumeTags();
        lineNumber++;
        continue;
      }

      if (trimmed.startsWith("Rule:")) {
        flushCurrentScenario();
        currentRuleName = trimmed.substring(5).trim() || undefined;
        ruleBackgroundSteps = [];
        backgroundTarget = null;
        if (pendingTags.length > 0) {
          this.logger.warn(
            `Tags ${pendingTags.join(" ")} above 'Rule:' on line ${lineNumber} were dropped; rule-level tags don't auto-propagate to child scenarios. Apply them on the scenario or examples block where you want them to take effect.`
          );
        }
        pendingTags = [];
        lineNumber++;
        continue;
      }

      if (trimmed.startsWith("Background:")) {
        flushCurrentScenario();
        backgroundTarget = currentRuleName ? "rule" : "feature";
        if (backgroundTarget === "feature") {
          featureBackgroundSteps = [];
        } else {
          ruleBackgroundSteps = [];
        }
        pendingTags = []; // Background can't be tagged
        lineNumber++;
        continue;
      }

      const scenarioKeyword = SCENARIO_KEYWORDS.find((k) => trimmed.startsWith(k));
      if (scenarioKeyword) {
        flushCurrentScenario();
        backgroundTarget = null;

        const isOutline =
          scenarioKeyword === "Scenario Outline:" || scenarioKeyword === "Scenario Template:";
        const name = trimmed.substring(scenarioKeyword.length).trim();
        if (!name) {
          this.logger.warn(`Empty ${isOutline ? "scenario outline" : "scenario"} name at line ${lineNumber}`);
        }

        const scenarioTags = consumeTags();
        const scenario: ScenarioDraft = {
          name: name || (isOutline ? "Unnamed Scenario Outline" : "Unnamed Scenario"),
          line: lineNumber,
          range: new vscode.Range(lineNumber - 1, 0, lineNumber - 1, 0),
          lineNumber,
          steps: [],
          // Captured here because the raw lines are only in hand at parse time, and this text (not a
          // reconstruction from `steps`) is what the drift badge and the push both compare.
          gherkin: scenarioGherkinSlice(lines, lineNumber),
          tags: [...featureTags, ...scenarioTags],
          ...(scenarioTags.length ? { scenarioTags } : {}),
          filePath: "",
          isScenarioOutline: isOutline,
          featureLineNumber,
        };
        if (currentRuleName) {scenario.ruleName = currentRuleName;}
        const bg = combinedBackgroundSteps();
        if (bg.length > 0) {scenario.backgroundSteps = bg;}

        if (isOutline) {
          currentOutline = { scenario, examplesBlocks: [], outlineLineNumber: lineNumber };
        }
        currentScenario = scenario;
        lineNumber++;
        continue;
      }

      if (trimmed.startsWith("Examples:") && currentOutline) {
        if (currentExamplesBlock) {
          currentOutline.examplesBlocks.push(currentExamplesBlock);
        }
        const blockName = trimmed.substring(9).trim() || undefined;
        currentExamplesBlock = {
          ...(blockName ? { name: blockName } : {}),
          tags: consumeTags(),
          headers: [],
          data: [],
          lineNumbers: [],
          blockLineNumber: lineNumber,
        };
        lineNumber++;
        continue;
      }

      if (currentExamplesBlock && isTableRow(trimmed)) {
        const cells = parseTableRow(trimmed);
        if (currentExamplesBlock.headers.length === 0) {
          currentExamplesBlock.headers = cells;
        } else {
          currentExamplesBlock.data.push(cells);
          currentExamplesBlock.lineNumbers.push(lineNumber);
        }
        lineNumber++;
        continue;
      }

      if (isStepLine(trimmed)) {
        if (backgroundTarget === "feature") {
          featureBackgroundSteps.push(trimmed);
        } else if (backgroundTarget === "rule") {
          ruleBackgroundSteps.push(trimmed);
        } else if (currentScenario) {
          currentScenario.steps.push(trimmed);
        }
        lineNumber++;
        continue;
      }

      // Data tables are step arguments, so they continue a Background; any other
      // non-step line terminates Background collection.
      if (backgroundTarget && !isTableRow(trimmed)) {
        backgroundTarget = null;
      }

      lineNumber++;
    }

    flushCurrentScenario();

    const finalScenarios: Scenario[] = [];

    for (const draft of regularDrafts) {
      const regular: RegularScenario = {
        name: draft.name,
        line: draft.line,
        range: draft.range,
        lineNumber: draft.lineNumber,
        steps: draft.steps,
        gherkin: draft.gherkin,
        tags: draft.tags,
        ...(draft.scenarioTags ? { scenarioTags: draft.scenarioTags } : {}),
        filePath: draft.filePath,
        isScenarioOutline: false,
        featureLineNumber: draft.featureLineNumber,
      };
      if (draft.ruleName) {regular.ruleName = draft.ruleName;}
      if (draft.backgroundSteps) {regular.backgroundSteps = draft.backgroundSteps;}
      finalScenarios.push(regular);
    }

    for (const outline of scenarioOutlines) {
      const allRows = outline.examplesBlocks.reduce((sum, b) => sum + b.data.length, 0);
      if (allRows === 0) {
        this.logger.warn(
          `Scenario Outline '${outline.scenario.name}' has no Examples rows; it will appear in the Test Explorer but cannot be run.`
        );
        const stubScenario: OutlineStub = {
          name: outline.scenario.name,
          line: outline.scenario.line,
          range: outline.scenario.range,
          lineNumber: outline.scenario.lineNumber,
          steps: outline.scenario.steps,
          gherkin: outline.scenario.gherkin,
          tags: outline.scenario.tags,
          ...(outline.scenario.scenarioTags ? { scenarioTags: outline.scenario.scenarioTags } : {}),
          filePath: outline.scenario.filePath,
          isScenarioOutline: true,
          featureLineNumber: outline.scenario.featureLineNumber,
          outlineLineNumber: outline.outlineLineNumber,
          outlineName: outline.scenario.name,
        };
        if (outline.scenario.ruleName) {stubScenario.ruleName = outline.scenario.ruleName;}
        if (outline.scenario.backgroundSteps) {stubScenario.backgroundSteps = outline.scenario.backgroundSteps;}
        finalScenarios.push(stubScenario);
        continue;
      }

      // playwright-bdd titles a generated test with the row's values substituted into the
      // outline title whenever that title carries `<placeholder>` tokens (only placeholder-free
      // titles produce the "Example #N" shape). Capture the substituted title so run reports
      // keyed by it can be mapped back onto this row.
      const titleHasPlaceholders = /<[^>]+>/.test(outline.scenario.name);

      let exampleIndex = 0;
      for (const block of outline.examplesBlocks) {
        for (let i = 0; i < block.data.length; i++) {
          const row = block.data[i];
          if (!row) {continue;}
          exampleIndex++;
          const exampleLine = block.lineNumbers[i] ?? outline.scenario.line + exampleIndex;
          const exampleValues = row
            .map((value, idx) => {
              const header = block.headers[idx];
              if (!header) {return `param${idx}: ${value}`;}
              return `${header}: ${value}`;
            })
            .join(", ");

          const mergedTags = [...(outline.scenario.tags ?? []), ...block.tags];
          const exampleScenario: OutlineExampleRow = {
            name: `${exampleIndex}: ${outline.scenario.name} - ${exampleValues}`,
            line: exampleLine,
            range: new vscode.Range(exampleLine - 1, 0, exampleLine - 1, 0),
            lineNumber: exampleLine,
            steps: outline.scenario.steps,
            // The whole outline, Examples tables included: a row's local text is its outline's text,
            // which is also what a push of that outline would send.
            gherkin: outline.scenario.gherkin,
            tags: mergedTags,
            ...(outline.scenario.scenarioTags ? { scenarioTags: outline.scenario.scenarioTags } : {}),
            filePath: "",
            isScenarioOutline: true,
            outlineLineNumber: outline.outlineLineNumber,
            outlineName: outline.scenario.name,
            featureLineNumber,
            examplesBlockLineNumber: block.blockLineNumber,
          };
          if (deferExampleSubstitution) {
            exampleScenario.exampleValues = { headers: block.headers, values: row };
          } else if (titleHasPlaceholders) {
            exampleScenario.substitutedName = substituteOutlineValues(
              outline.scenario.name,
              block.headers,
              row
            );
          }
          if (block.name) {exampleScenario.examplesBlockName = block.name;}
          if (block.tags.length > 0) {exampleScenario.examplesBlockTags = block.tags;}
          if (outline.scenario.ruleName) {exampleScenario.ruleName = outline.scenario.ruleName;}
          if (outline.scenario.backgroundSteps) {exampleScenario.backgroundSteps = outline.scenario.backgroundSteps;}
          finalScenarios.push(exampleScenario);
        }
      }
    }

    return finalScenarios;
  }

  /**
   * Extract all unique tags from a feature file
   * @param lines - Feature file lines
   * @param fenced - Lines occupied by doc strings
   * @returns Array of unique tags
   */
  private extractTags(lines: readonly string[], fenced: readonly boolean[]): string[] {
    const tags = new Set<string>();

    for (const [index, line] of lines.entries()) {
      if (fenced[index]) {continue;}
      const trimmed = line.trim();
      if (trimmed.startsWith("@")) {
        for (const m of trimmed.matchAll(new RegExp(TAG_TOKEN_PATTERN, "g"))) {
          tags.add(m[0]);
        }
      }
    }

    return Array.from(tags).sort();
  }

  /**
   * The range a scenario spans, anchored on its keyword line (where its CodeLens appears) and ending
   * at the last line of its block.
   * @param lines - Array of file lines
   * @param scenarioLineNumber - 1-based line number of the scenario
   */
  private getScenarioRange(
    lines: string[],
    scenarioLineNumber: number
  ): vscode.Range {
    return new vscode.Range(
      scenarioLineNumber - 1,
      0,
      scenarioScope(lines, scenarioLineNumber).end,
      0
    );
  }

  /**
   * Provide CodeLens for scenarios in a feature file
   * @param content - Feature file content
   * @param filePath - Path to the feature file
   * @returns Array of CodeLens
   */
  public provideScenarioCodeLenses(
    content: string,
    filePath: string
  ): vscode.CodeLens[] {
    const codeLenses: vscode.CodeLens[] = [];
    const lines = content.split("\n");
    let lineNumber = 1;

    // A `Scenario:` or tag inside a doc string is text, not Gherkin syntax.
    const fenced = docStringMask(lines);
    const allTags = this.extractTags(lines, fenced);

    // Parse scenarios to get scenario outline examples
    const parsedFeature = this.parseFeatureContent(content);
    const scenarioOutlineExamples =
      parsedFeature?.scenarios.filter(isOutlineExampleRow) ?? [];

    for (const line of lines) {
      const trimmed = line.trim();

      // SCENARIO_KEYWORDS is ordered longest-prefix first, so "Scenario Outline:" wins over
      // "Scenario:" and the synonyms ("Scenario Template:", "Example:") get lenses too.
      const scenarioKeyword = fenced[lineNumber - 1]
        ? undefined
        : SCENARIO_KEYWORDS.find((k) => trimmed.startsWith(k));
      if (scenarioKeyword) {
        const isScenarioOutline =
          scenarioKeyword === "Scenario Outline:" || scenarioKeyword === "Scenario Template:";
        const scenarioName = trimmed.substring(scenarioKeyword.length).trim();

        // Calculate the range for this scenario (multiline)
        const scenarioRange = this.getScenarioRange(lines, lineNumber);

        // Add Run Scenario CodeLens
        codeLenses.push(
          new vscode.CodeLens(scenarioRange, {
            title: isScenarioOutline
              ? "▶️ Run Scenario Outline"
              : "▶️ Run Scenario",
            command: "playwrightBddRunner.runScenario",
            arguments: [filePath, lineNumber, scenarioName],
          })
        );

        // Add Debug Scenario CodeLens
        codeLenses.push(
          new vscode.CodeLens(scenarioRange, {
            title: isScenarioOutline
              ? "🐛 Debug Scenario Outline"
              : "🐛 Debug Scenario",
            command: "playwrightBddRunner.debugScenario",
            arguments: [filePath, lineNumber, scenarioName],
          })
        );
      }

      lineNumber++;
    }

    // Add CodeLens for individual scenario outline examples
    for (const example of scenarioOutlineExamples) {
      const exampleRange = new vscode.Range(
        example.lineNumber - 1,
        0,
        example.lineNumber - 1,
        0
      );

      // Add Run Example CodeLens
      codeLenses.push(
        new vscode.CodeLens(exampleRange, {
          title: "▶️ Run Example",
          command: "playwrightBddRunner.runScenario",
          arguments: [filePath, example.lineNumber, example.name],
        })
      );

      // Add Debug Example CodeLens
      codeLenses.push(
        new vscode.CodeLens(exampleRange, {
          title: "🐛 Debug Example",
          command: "playwrightBddRunner.debugScenario",
          arguments: [filePath, example.lineNumber, example.name],
        })
      );
    }

    // Add feature-level CodeLens at the top of the file
    if (lines.length > 0) {
      // Find the Feature: line (it might be after tags)
      let featureLineIndex = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (typeof line === "string" && line.trim().startsWith("Feature:")) {
          featureLineIndex = i;
          break;
        }
      }

      if (featureLineIndex >= 0) {
        // Calculate feature range (from feature line to first scenario or end of file)
        let featureEndLine = featureLineIndex;
        for (let i = featureLineIndex + 1; i < lines.length; i++) {
          const line = lines[i]?.trim() ?? "";
          if (
            SCENARIO_KEYWORDS.some((k) => line.startsWith(k)) ||
            line.startsWith("Rule:") ||
            line.startsWith("Feature:")
          ) {
            break;
          }
          featureEndLine = i;
        }
        const featureRange = new vscode.Range(0, 0, featureEndLine, 0);

        // Add Run Feature File CodeLens
        codeLenses.push(
          new vscode.CodeLens(featureRange, {
            title: "📁 Run Feature File",
            command: "playwrightBddRunner.runFeatureFile",
            arguments: [filePath],
          })
        );

        if (allTags.length > 0) {
          codeLenses.push(
            new vscode.CodeLens(featureRange, {
              title: "🏷️ Run by tag…",
              command: "playwrightBddRunner.runFeatureFileWithTags",
              arguments: [filePath],
            })
          );
        }
      }
    }

    return codeLenses;
  }

}
