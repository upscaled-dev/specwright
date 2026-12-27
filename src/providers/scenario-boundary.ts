export const SCENARIO_BOUNDARY_RE = /^\s*(?:Scenario Outline:|Scenario Template:|Scenario:|Example:|Background:|Rule:|Feature:)/;
/** A heading only until the first block opens; inside a block, Gherkin reads the line as description. */
export const FEATURE_LINE_RE = /^\s*Feature:/;
