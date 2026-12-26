/** Give metadata-only fixtures executable registrations at the locations they advertise. */
export function withGeneratedRegistrations(spec: string): string {
  const start = spec.indexOf("const bddFileData");
  if (start < 0) {return spec;}
  const code = spec.slice(0, start).trimEnd().split("\n");
  const data = spec.slice(start);
  for (const match of data.matchAll(/"pwTestLine"\s*:\s*(\d+)\s*,\s*"pickleLine"\s*:\s*(\d+)/gu)) {
    const line = Number(match[1]);
    if (line > 0 && !code[line - 1]) {
      code[line - 1] = `test('Scenario at feature line ${match[2]}', async () => {});`;
    }
  }
  return [...code, data].join("\n");
}
