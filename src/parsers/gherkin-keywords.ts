export const FEATURE_KEYWORD = "Feature:";
export const RULE_KEYWORD = "Rule:";
export const BACKGROUND_KEYWORD = "Background:";
export const SCENARIO_KEYWORD = "Scenario:";
export const EXAMPLES_KEYWORD = "Examples:";
export const OUTLINE_KEYWORDS = ["Scenario Outline:", "Scenario Template:"] as const;
export const SCENARIO_KEYWORDS = [...OUTLINE_KEYWORDS, SCENARIO_KEYWORD, "Example:"] as const;
export const EXAMPLES_KEYWORDS = [EXAMPLES_KEYWORD, "Scenarios:"] as const;

export const SCENARIO_BLOCK_KEYWORDS = [
  FEATURE_KEYWORD, RULE_KEYWORD, BACKGROUND_KEYWORD, ...SCENARIO_KEYWORDS,
] as const;

export const FEATURE_LINE_RE = new RegExp(String.raw`^\s*${FEATURE_KEYWORD}`);
export const RULE_LINE_RE = new RegExp(String.raw`^\s*${RULE_KEYWORD}`);
export const SCENARIO_BOUNDARY_RE = new RegExp(String.raw`^\s*(?:${SCENARIO_BLOCK_KEYWORDS.join("|")})`);

export const PRIMARY_STEP_KEYWORDS = ["Given", "When", "Then"] as const;
export const STEP_KEYWORDS = [...PRIMARY_STEP_KEYWORDS, "And", "But", String.raw`\*`].join("|");
