export function jiraIssueId(value: unknown): string | undefined {
  return typeof value === "string" && /^[1-9][0-9]{0,31}$/.test(value) ? value : undefined;
}

/** A saved row is identified by its valid Jira ID, otherwise by its key. */
export function jiraIssueIdentity(issue: { readonly id: unknown; readonly key: string }): string {
  return jiraIssueId(issue.id) ?? `key:${issue.key}`;
}
