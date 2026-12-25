export function findStepMatches<T extends { regex: RegExp }>(stepText: string, definitions: readonly T[]): T[] {
  return definitions.filter(({ regex }) => regex.test(stepText));
}
