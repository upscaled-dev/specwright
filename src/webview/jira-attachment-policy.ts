export const JIRA_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {return `${Number((bytes / (1024 * 1024 * 1024)).toFixed(1))} GiB`;}
  if (bytes >= 1024 * 1024) {return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;}
  if (bytes >= 1024) {return `${Math.round(bytes / 1024)} KiB`;}
  return `${bytes} B`;
}

export function isJiraAttachmentFilenameAllowed(name: string): boolean {
  return !Array.from(name).some((character) => '\\/"%:$?*'.includes(character) || character.charCodeAt(0) < 32);
}

export function jiraAttachmentProblem(file: { name: string; size: number }, uploadLimitBytes: number): string | undefined {
  if (!isJiraAttachmentFilenameAllowed(file.name)) {
    return 'Rename the file to remove characters Jira does not allow (\\ / " % : $ ? * or control characters).';
  }
  if (!Number.isSafeInteger(file.size) || file.size > uploadLimitBytes) {
    return `File exceeds the upload limit of ${formatAttachmentSize(uploadLimitBytes)} (${uploadLimitBytes} bytes per file). Choose a smaller file.`;
  }
  return undefined;
}
