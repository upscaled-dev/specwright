export interface StepRegistration {
  line: number;
  keyword: "Given" | "When" | "Then" | "Step";
  pattern: string;
  isRegex: boolean;
  flags?: string;
  tags?: string;
  defaultTags?: string;
}

export type FrameworkStepDefinition = StepRegistration & { filePath: string };

export function pathTags(file: string): string[] {
  const parts = file.split("/");
  const name = parts.pop()?.split(".")[0] ?? "";
  return [...parts, name].flatMap((part) => part.match(/@[^@\s]+/g) ?? []);
}
