export function jiraIssueId(value: unknown): string | undefined {
  return typeof value === "string" && /^[1-9][0-9]{0,31}$/.test(value) ? value : undefined;
}
