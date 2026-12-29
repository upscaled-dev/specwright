import { describe, it, expect, vi, afterEach } from "vitest";
import { addStoryTags, applyTagInsert, applyTagRemove } from "../../traceability/tag-edit";
import { InMemoryTraceabilityAdapter } from "../../traceability/in-memory-adapter";
import type { ScenarioRef } from "../../traceability/scenario-ref";
import { stubEditableDocument, type EditEntry } from "./helpers/workspace-edit";
import { trustedWorkspace } from "./helpers/test-workspace-trust";
import { WorkspaceTrust, WorkspaceTrustRequiredError } from "../../core/workspace-trust";

const GRAMMAR = new InMemoryTraceabilityAdapter().keyGrammar;
const UNTAGGED = "Feature: F\n\nScenario: A\n  Given x\n";
const TAGGED = "Feature: F\n\n@TC-9\nScenario: A\n  Given x\n";

const scenarioAt = (line: number): ScenarioRef => ({ filePath: "/ws/a.feature", line, name: "A", kind: "scenario" });

describe("tag-edit", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["apply", "autosave", "save", "other edit", "trust revoked"] as const)("does not retain an old-site link after %s", async (when) => {
    const original = when === "save" ? TAGGED.replaceAll("\n", "\r\n") : UNTAGGED;
    const { doc, apply, applyEdit, setText } = stubEditableDocument(original);
    let current = true;
    let trusted = true;
    let saved = original;
    const save = async (): Promise<true> => {
      saved = doc.getText();
      doc.isDirty = false;
      if (when === "save") {current = false;}
      return true;
    };
    doc.save.mockImplementation(save);
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      if (when === "autosave") {await save();}
      if (when === "other edit") {setText(doc.getText() + "# concurrent draft\n");}
      if (when === "trust revoked") {trusted = false;}
      if (when !== "save") {current = false;}
      return true;
    });

    await expect(applyTagInsert(scenarioAt(when === "save" ? 4 : 3), "5", GRAMMAR,
      new WorkspaceTrust(() => trusted), { ownsConnection: () => current })).resolves.toBe("rejected");
    expect(saved).toBe(original);
    if (when === "other edit" || when === "trust revoked") {
      expect(apply).toHaveBeenCalledOnce();
      expect(doc.save).not.toHaveBeenCalled();
      if (when === "other edit") {expect(doc.getText()).toContain("# concurrent draft");}
    } else {
      expect(doc.getText()).toBe(original);
      expect(apply).toHaveBeenCalledTimes(2);
    }
  });

  it.each(["\n", "\r\n"])("restores every replaced tag line when the site changes, with %j line endings", async (eol) => {
    const original = "Feature: F\n\n@TC-1 @smoke\n# note\n@TC-2\nScenario: A\n  Given x\n".replaceAll("\n", eol);
    const { doc, apply, applyEdit } = stubEditableDocument(original);
    let current = true;
    let linked = "";
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      linked = doc.getText();
      current = false;
      return true;
    });

    await expect(applyTagInsert(scenarioAt(6), "2", GRAMMAR, trustedWorkspace(), { override: true, ownsConnection: () => current }))
      .resolves.toBe("rejected");
    expect(linked).toBe(original.replace("@TC-1", "@TC-2").replace(`# note${eol}@TC-2`, "# note"));
    expect(apply).toHaveBeenCalledTimes(2);
    const range = (apply.mock.calls[1]?.[0] as unknown as { __entries: EditEntry[] }).__entries[0]?.range;
    expect(range).toMatchObject({ start: { line: 2, character: 0 }, end: { line: 3, character: "# note".length } });
    expect(doc.getText()).toBe(original);
  });

  it.each(["formatting", "replaced tag"] as const)("checks the moved declaration after a tag line is removed and %s changed the version", async (change) => {
    const { doc, setText } = stubEditableDocument("Feature: F\n\n@TC-1\n@TC-2\nScenario: A\n  Given x\n");
    doc.save.mockImplementationOnce(async () => {
      setText(change === "formatting" ? doc.getText().replace("  Given x", "    Given x") : doc.getText().replace("@TC-2", "@TC-9"));
      doc.isDirty = false;
      return true;
    });
    await expect(applyTagInsert(scenarioAt(5), "2", GRAMMAR, trustedWorkspace(), { override: true }))
      .resolves.toBe(change === "formatting" ? "inserted" : "rejected");
  });

  it("rejects a link when saving changed a later line of the replaced tags", async () => {
    const { doc, setText } = stubEditableDocument("Feature: F\n\n@TC-1\n@smoke @TC-2\nScenario: A\n  Given x\n");
    doc.save.mockImplementationOnce(async () => {
      expect(doc.getText()).toContain("@TC-2\n@smoke\nScenario: A");
      setText(doc.getText().replace("@smoke", "@smoke @TC-9"));
      doc.isDirty = false;
      return true;
    });
    await expect(applyTagInsert(scenarioAt(5), "2", GRAMMAR, trustedWorkspace(), { override: true })).resolves.toBe("rejected");
  });

  it.each(["refusal", "error"] as const)("preserves the same tag inserted by another command after an edit %s", async (failure) => {
    const { doc, apply, applyEdit } = stubEditableDocument(UNTAGGED);
    let current = true;
    apply.mockImplementationOnce(async (edit) => {
      current = false;
      applyEdit(edit); // Another command independently applied the same text and advanced the version.
      if (failure === "error") {throw new Error("edit failed");}
      return false;
    });
    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace(), { ownsConnection: () => current })).resolves.toBe("rejected");
    expect(doc.getText()).toBe("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("inserts a tag line above an untagged scenario and saves", async () => {
    const { doc, apply } = stubEditableDocument(UNTAGGED);

    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("inserted");
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.getText()).toBe("Feature: F\n\n@TC-5\nScenario: A\n  Given x\n");
    expect(doc.save).toHaveBeenCalledOnce();
  });

  it("terminates the inserted tag line with CRLF in a CRLF document", async () => {
    const { doc } = stubEditableDocument(UNTAGGED.replaceAll("\n", "\r\n"));

    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("inserted");
    expect(doc.getText()).toBe("Feature: F\r\n\r\n@TC-5\r\nScenario: A\r\n  Given x\r\n");
  });

  it("deletes a lone tag line via a WorkspaceEdit when unlinking removes the scenario's only tag", async () => {
    const { doc, apply } = stubEditableDocument(TAGGED);

    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("removed");
    const edit = apply.mock.calls[0]?.[0] as unknown as { __entries: EditEntry[] };
    expect(edit.__entries[0]?.op).toBe("delete");
    expect(doc.getText()).toBe(UNTAGGED);
    expect(doc.save).toHaveBeenCalledOnce();
  });

  it("replaces the line to drop just the test tag when other tags remain, keeping the EOL", async () => {
    const feature = "Feature: F\r\n\r\n@smoke @TC-9\r\nScenario: A\r\n  Given x\r\n";
    const { doc, apply } = stubEditableDocument(feature);

    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("removed");
    const edit = apply.mock.calls[0]?.[0] as unknown as { __entries: EditEntry[] };
    expect(edit.__entries[0]?.op).toBe("replace");
    expect(doc.getText()).toBe("Feature: F\r\n\r\n@smoke\r\nScenario: A\r\n  Given x\r\n");
  });

  it("updates tags at a named Examples declaration without moving the outline tag", async () => {
    const source = [
      "Feature: F",
      "  @smoke",
      "  Scenario Outline: A",
      "    Given <x>",
      "    Examples: Mobile",
      "      | x |",
      "      | y |",
    ].join("\n");
    const ref: ScenarioRef = {
      ...scenarioAt(5), name: "A · Mobile", kind: "examplesBlock", outlineName: "A", examplesBlockName: "Mobile",
    };
    const { doc } = stubEditableDocument(source);
    await expect(applyTagInsert(ref, "5", GRAMMAR, trustedWorkspace())).resolves.toBe("inserted");
    expect(doc.getText()).toBe(source.replace("    Examples:", "    @TC-5\n    Examples:"));
    await expect(applyTagRemove({ ...ref, line: 6 }, "5", GRAMMAR, trustedWorkspace())).resolves.toBe("removed");
    expect(doc.getText()).toBe(source);
  });

  it("adds story tags to a block declared with the Scenarios keyword", async () => {
    const source = "Feature: F\n  Scenario Outline: A\n    Given <x>\n    Scenarios: Mobile\n      | x |\n      | y |\n";
    const { doc } = stubEditableDocument(source);
    const ref: ScenarioRef = {
      ...scenarioAt(4), name: "A · Mobile", kind: "examplesBlock", outlineName: "A", examplesBlockName: "Mobile",
    };
    await expect(addStoryTags(ref, ["@REQ_1"], trustedWorkspace(), () => true)).resolves.toBe("inserted");
    expect(doc.getText()).toBe(source.replace("    Scenarios:", "    @REQ_1\n    Scenarios:"));
  });

  it("refuses a matching Examples name under a different outline", async () => {
    const source = "Feature: F\n  Scenario Outline: B\n    Given <x>\n    Examples: Mobile\n      | x |\n      | y |\n";
    const { doc, apply } = stubEditableDocument(source);
    const ref: ScenarioRef = {
      ...scenarioAt(4), name: "A · Mobile", kind: "examplesBlock", outlineName: "A", examplesBlockName: "Mobile",
    };

    await expect(applyTagInsert(ref, "5", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(apply).not.toHaveBeenCalled();
    expect(doc.getText()).toBe(source);
  });

  it("does not treat a scenario heading inside a doc string as a declaration", async () => {
    const source = ['Feature: F', 'Scenario: B', '  Given a draft', '    """', 'Scenario: A', '    """', ''].join("\n");
    const { doc, apply } = stubEditableDocument(source);

    await expect(applyTagInsert(scenarioAt(5), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(apply).not.toHaveBeenCalled();
    expect(doc.getText()).toBe(source);
  });

  it("reports unchanged without an edit or a save when the scenario already carries the key", async () => {
    const { doc, apply } = stubEditableDocument(TAGGED);

    await expect(applyTagInsert(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("unchanged");
    expect(apply).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("reports unchanged when unlinking a key the scenario does not carry", async () => {
    const { doc, apply } = stubEditableDocument(TAGGED);

    await expect(applyTagRemove(scenarioAt(4), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("unchanged");
    expect(apply).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it.each(["moved", "dirty", "closed"] as const)("refuses both tag writes on a %s editor", async (state) => {
    const feature = state === "moved" ? TAGGED.replace("Scenario: A", "Scenario: Another") : TAGGED;
    const { doc, apply, setText } = stubEditableDocument(feature);
    if (state === "dirty") {setText(feature + "# draft\n");}
    if (state === "closed") {doc.isClosed = true;}
    const before = doc.getText();

    await expect(applyTagInsert(scenarioAt(4), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(doc.getText()).toBe(before);
    expect(apply).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses to save or report a concurrent edit (already saved: %s)", async (alreadySaved) => {
    const { doc, apply, applyEdit, setText } = stubEditableDocument(TAGGED);
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      setText(doc.getText() + "# concurrent change\n");
      doc.isDirty = !alreadySaved;
      return true;
    });

    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(doc.save).not.toHaveBeenCalled();
    expect(doc.getText()).toBe(UNTAGGED + "# concurrent change\n");
  });

  it("reports rejected and never saves when the workspace edit is refused", async () => {
    const { doc, apply } = stubEditableDocument(UNTAGGED);
    apply.mockResolvedValueOnce(false);

    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("does not start saving when trust is revoked while the workspace edit is pending", async () => {
    let trusted = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {release = resolve;});
    const { doc, apply, applyEdit } = stubEditableDocument(UNTAGGED);
    apply.mockImplementationOnce(async (edit) => {
      await gate;
      return applyEdit(edit);
    });
    const pending = applyTagInsert(scenarioAt(3), "5", GRAMMAR, new WorkspaceTrust(() => trusted));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());

    trusted = false;
    release();

    await expect(pending).rejects.toBeInstanceOf(WorkspaceTrustRequiredError);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("reports rejected when the edited document refuses the save", async () => {
    const { doc, apply } = stubEditableDocument(TAGGED);
    doc.save.mockResolvedValueOnce(false);

    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace())).resolves.toBe("rejected");
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.isDirty).toBe(true);
  });

  it("counts an already-saved document as written rather than rejected", async () => {
    const { doc, apply, applyEdit } = stubEditableDocument(UNTAGGED);
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      doc.isDirty = false;
      return true;
    });

    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace())).resolves.toBe("inserted");
    expect(doc.save).not.toHaveBeenCalled();
  });

  it("accepts a save participant adding a final newline and reports the new declaration line", async () => {
    const { doc, setText } = stubEditableDocument(TAGGED.trimEnd());
    doc.save.mockImplementationOnce(async () => {
      setText(doc.getText() + "\n");
      doc.isDirty = false;
      return true;
    });
    const relocated = vi.fn();

    await expect(applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace(), relocated)).resolves.toBe("removed");
    expect(relocated).toHaveBeenCalledExactlyOnceWith({ ref: scenarioAt(3), lines: UNTAGGED.split("\n") });
    expect(doc.getText()).toBe(UNTAGGED);
  });

  // Writes one tag to the scenario holding "Given x", with a save that leaves `saved` in the file.
  async function writeThenSave(action: "link" | "override" | "story" | "unlink", source: string, saved: string) {
    const lineOf = (text: string): number => text.split(/\r?\n/).indexOf("  Given x");
    const { doc, setText } = stubEditableDocument(source);
    doc.save.mockImplementationOnce(async () => {
      setText(saved);
      doc.isDirty = false;
      return true;
    });
    const relocated = vi.fn();
    const onRefused = vi.fn();
    const target = scenarioAt(lineOf(source));
    const result = action === "unlink" ? await applyTagRemove(target, "5", GRAMMAR, trustedWorkspace(), relocated, { onRefused })
      : action === "story" ? await addStoryTags(target, ["@REQ_1", "@AC_2"], trustedWorkspace(), () => true)
        : await applyTagInsert(target, "5", GRAMMAR, trustedWorkspace(), { override: action === "override", onRefused });
    return { result, relocated, onRefused, movedTo: scenarioAt(lineOf(saved)) };
  }

  const CHANGED = "the file changed while the tag was being updated. Check the scenario's tags.";
  const STILL_LINKED = "the scenario still has a test tag for 5 after the file was saved. Check the tags above the scenario, its Feature and its Rule.";
  const nowLinked = (key: string): string =>
    `saving the file left the scenario linked to ${key} through a test tag on it, its Feature or its Rule.`;
  const nowTagged = (keys: string): string =>
    `saving the file left the scenario with these test tags, including any on its Feature or Rule: ${keys}. Keep the one you want and remove any others.`;

  it.each([
    ["collapsed the spaces", "link", "Feature: F\n@cash  @TC-7\nScenario: A\n  Given x\n", "Feature: F\n@cash @TC-5\nScenario: A\n  Given x\n"],
    ["sorted the tags", "link", "Feature: F\r\n@smoke\r\nScenario: A\r\n  Given x\r\n", "Feature: F\r\n@TC-5 @smoke\r\nScenario: A\r\n  Given x\r\n"],
    ["sorted the tags", "override", "Feature: F\n@smoke @TC-7\n# @TC-1\n@TC-8\nScenario: A\n  Given x\n", "Feature: F\n@TC-5 @smoke\n# @TC-1\nScenario: A\n  Given x\n"],
    ["sorted the tags", "story", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@AC_2 @REQ_1 @smoke\nScenario: A\n  Given x\n"],
    ["split the tags", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@smoke\n@TC-5\nScenario: A\n  Given x\n"],
    ["split the tags", "unlink", "Feature: F\n@smoke @cash @TC-5\nScenario: A\n  Given x\n", "Feature: F\n@smoke\n@cash\nScenario: A\n  Given x\n"],
    ["joined the tag lines", "link", "Feature: F\n@smoke\n@cash\nScenario: A\n  Given x\n", "Feature: F\n@smoke @cash @TC-5\nScenario: A\n  Given x\n"],
    ["joined the tag lines", "unlink", "Feature: F\n@smoke\n@cash @TC-5\nScenario: A\n  Given x\n", "Feature: F\n@smoke @cash\nScenario: A\n  Given x\n"],
    ["added a blank line", "link", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-5\nScenario: A\n  Given x\n"],
    ["added a blank line", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n\nScenario: A\n  Given x\n"],
    ["added a blank line above a fenced tag", "override", "Feature: F\n@TC-7\n```\n@k\n```\n@TC-8\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-5\n```\n@k\n```\nScenario: A\n  Given x\n"],
    ["removed a blank line", "link", "Feature: F\n\n\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-5\nScenario: A\n  Given x\n"],
    ["removed a blank line", "unlink", "Feature: F\n\n\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n\nScenario: A\n  Given x\n"],
    ["moved it inside its Rule", "link", "Feature: F\n@smoke\nRule: R\nScenario: A\n  Given x\n", "Feature: F\n\n@smoke\nRule: R\n\n@TC-5\nScenario: A\n  Given x\n"],
    ["put a later namesake on its line", "unlink", "Feature: F\n\n\n\n@TC-5\nScenario: A\n  Given x\nScenario: A\n  Given y\n", "Feature: F\n\nScenario: A\n  Given x\nScenario: A\n  Given y\n"],
    ["put an earlier namesake on its line", "unlink", "Feature: F\nScenario: A\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n\nScenario: A\n\nScenario: A\n  Given x\n"],
    ["swapped it with a namesake", "unlink", "Feature: F\nScenario: A\n  Given y\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\nScenario: A\n  Given x\nScenario: A\n  Given y\n"],
    ["renamed the namesake above and added one below", "unlink", "Feature: F\nScenario: A\n  Given y\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\nScenario: B\n  Given y\nScenario: A\n  Given x\nScenario: A\n  Given z\n"],
    ["aligned the steps", "link", "Feature: F\nScenario: A\n  Given x\n  Then y\n", "Feature: F\n@TC-5\nScenario: A\n  Given x\n  Then  y\n"],
    ["added a namesake elsewhere", "link", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nScenario: A\n  Given x\nScenario: A\n  Given y\n"],
    ["added a tag beside it", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@smoke @TC-5 @fmt\nScenario: A\n  Given x\n"],
    ["sorted the test tags it had", "link", "Feature: F\n@TC-7 @TC-8 @smoke\nScenario: A\n  Given x\n", "Feature: F\n@smoke @TC-8\n@TC-5\nScenario: A\n  Given x\n"],
    ["repeated the new tag", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\n@smoke @TC-5\nScenario: A\n  Given x\n"],
    ["removed a repeated test tag", "link", "Feature: F\n@TC-7 @TC-8 @TC-8\nScenario: A\n  Given x\n", "Feature: F\n@TC-5 @TC-8\nScenario: A\n  Given x\n"],
    ["moved it under a Feature with its own test", "link", "@TC-7\nFeature: F\n@TC-1\nScenario: A\n  Given x\n", "@TC-7\nFeature: F\n\n@TC-5\nScenario: A\n  Given x\n"],
    ["moved it under a Feature with the same test", "unlink", "@TC-5\nFeature: F\n@TC-5\nScenario: A\n  Given x\n", "@TC-5\nFeature: F\n\nScenario: A\n  Given x\n"],
    ["moved it with its other test tag", "unlink", "Feature: F\n@TC-5 @TC-8\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-8\nScenario: A\n  Given x\n"],
    ["changed the comment beside it", "link", "Feature: F\n@smoke # old\nScenario: A\n  Given x\n", "Feature: F\n@smoke @TC-5 # new\nScenario: A\n  Given x\n"],
  ] as const)("finds its own edit after saving %s (%s)", async (_change, action, source, saved) => {
    const { result, relocated, movedTo } = await writeThenSave(action, source, saved);
    expect(result).toBe(action === "unlink" ? "removed" : "inserted");
    if (action === "unlink") {expect(relocated).toHaveBeenCalledExactlyOnceWith({ ref: movedTo, lines: saved.split("\n") });}
  });

  it("finds a moved Examples block among its unnamed siblings", async () => {
    const block = (value: string): string => `    Examples:\n      | x |\n      | ${value} |\n`;
    const source = `Feature: F\n  Scenario Outline: A\n    Given <x>\n${block("1")}    @TC-5\n${block("2")}`;
    const { doc, setText } = stubEditableDocument(source);
    doc.save.mockImplementationOnce(async () => {
      setText(doc.getText().replace("Feature: F\n", "Feature: F\n\n\n\n"));
      doc.isDirty = false;
      return true;
    });
    const relocated = vi.fn();
    const ref: ScenarioRef = { ...scenarioAt(8), kind: "examplesBlock", outlineName: "A" };
    await expect(applyTagRemove(ref, "5", GRAMMAR, trustedWorkspace(), relocated)).resolves.toBe("removed");
    expect(relocated).toHaveBeenCalledExactlyOnceWith({ ref: { ...ref, line: 10 }, lines: doc.getText().split("\n") });
  });

  it.each([
    ["removed the new tag", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n\n@smoke\nScenario: A\n  Given x\n"],
    ["removed one of the new tags", "story", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n@REQ_1\nScenario: A\n  Given x\n"],
    ["commented the new tag out", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@smoke # @TC-5\nScenario: A\n  Given x\n"],
    ["moved the new tag to the Feature", "link", "Feature: F\nScenario: A\n  Given x\n", "@TC-5\nFeature: F\nScenario: A\n  Given x\n"],
    ["moved the new tag to its Rule", "link", "Feature: F\nRule: R\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nRule: R\nScenario: A\n  Given x\n"],
    ["moved the new tag to another scenario", "link", "Feature: F\nScenario: A\n  Given x\nScenario: B\n", "Feature: F\nScenario: A\n  Given x\n@TC-5\nScenario: B\n"],
    ["moved the new tag to an earlier namesake", "link", "Feature: F\nScenario: A\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nScenario: A\nScenario: A\n  Given x\n"],
    ["renamed the scenario", "link", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nScenario: B\n  Given x\n"],
    ["renamed the scenario beside a namesake", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\nScenario: A\n", "Feature: F\nScenario: B\n  Given x\nScenario: A\n"],
    ["renamed the scenario beside its twin", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\nScenario: A\n  Given x\n", "Feature: F\nScenario: B\n  Given x\nScenario: A\n  Given x\n"],
    ["rewrote the steps", "link", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nScenario: A\n  Given x\n  And z\n"],
  ] as const)("refuses its edit after saving %s (%s)", async (_change, action, source, saved) => {
    const { result, relocated, onRefused } = await writeThenSave(action, source, saved);
    expect(result).toBe("rejected");
    expect(relocated.mock.calls).toEqual(action === "unlink" ? [[undefined]] : []);
    expect(onRefused.mock.calls).toEqual(action === "story" ? [] : [[CHANGED, true]]);
  });

  it.each([
    ["added a test tag beside it", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@smoke @TC-5 @TC-8\nScenario: A\n  Given x\n", nowTagged("5, 8")],
    ["added a test tag on another of its lines", "link", "Feature: F\n@smoke\nScenario: A\n  Given x\n", "Feature: F\n@TC-8\n@smoke @TC-5\nScenario: A\n  Given x\n", nowTagged("8, 5")],
    ["added a test tag to the Feature", "link", "Feature: F\nScenario: A\n  Given x\n", "@TC-8\nFeature: F\n@TC-5\nScenario: A\n  Given x\n", nowTagged("5, 8")],
    ["added a test tag to the Rule", "link", "Feature: F\nRule: R\nScenario: A\n  Given x\n", "Feature: F\n@TC-8\nRule: R\n@TC-5\nScenario: A\n  Given x\n", nowTagged("5, 8")],
    ["replaced the new tag", "link", "Feature: F\nScenario: A\n  Given x\n", "Feature: F\n@TC-8\nScenario: A\n  Given x\n\n", nowLinked("8")],
    ["put a removed test tag back", "override", "Feature: F\n@TC-7 @TC-8\nScenario: A\n  Given x\n", "Feature: F\n@TC-5 @TC-8\nScenario: A\n  Given x\n", nowTagged("5, 8")],
    ["added another test tag", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n@TC-8\nScenario: A\n  Given x\n", nowLinked("8")],
    ["put the old tag back", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-5\nScenario: A\n  Given x\n", STILL_LINKED],
    ["put a removed copy back", "unlink", "Feature: F\n@TC-5 @TC-5\nScenario: A\n  Given x\n", "Feature: F\n\n@TC-5 @TC-5\nScenario: A\n  Given x\n", STILL_LINKED],
    ["put the old tag back under a Feature with the same test", "unlink", "@TC-5\nFeature: F\n@TC-5\nScenario: A\n  Given x\n", "@TC-5\nFeature: F\n\n@TC-5\nScenario: A\n  Given x\n", STILL_LINKED],
    ["spread a Rule's key to the Feature", "unlink",
      "Feature: F\n  @TC-5\n  Rule: Cards\n    @TC-5 @TC-5\n    Scenario: A\n  Given x\n",
      "@TC-5\nFeature: F\n  @TC-5\n  Rule: Cards\n    @TC-5\n    Scenario: A\n  Given x\n", STILL_LINKED],
    ["put the old tag on the Feature", "unlink", "Feature: F\n@TC-5\nScenario: A\n  Given x\n", "@TC-5\nFeature: F\nScenario: A\n  Given x\n", STILL_LINKED],
    ["put the old tag on the Rule", "unlink", "Feature: F\nRule: R\n@TC-5\nScenario: A\n  Given x\n", "Feature: F\n@TC-5\nRule: R\nScenario: A\n  Given x\n", STILL_LINKED],
  ] as const)("says which test tags the scenario has after saving %s (%s)", async (_change, action, source, saved, reason) => {
    const { result, relocated, onRefused, movedTo } = await writeThenSave(action, source, saved);
    expect(result).toBe("rejected");
    expect(relocated.mock.calls).toEqual(action === "unlink" ? [[{ ref: movedTo, lines: saved.split("\n") }]] : []);
    expect(onRefused).toHaveBeenCalledExactlyOnceWith(reason, true);
  });

  it.each([
    ["the Feature", "@TC-5\nFeature: F\n  Scenario Outline: A\n", "rejected"],
    ["its outline", "Feature: F\n  @TC-5\n  Scenario Outline: A\n", "rejected"],
    ["another outline", "Feature: F\n  @TC-5\n  Scenario Outline: B\n    Given <x>\n    Examples:\n      | x |\n  Scenario Outline: A\n", "removed"],
  ] as const)("judges an unlinked Examples block by the tags it takes over when saving tags %s", async (_where, saved, result) => {
    const rows = "      | x |\n      | 1 |\n";
    const { doc, setText } = stubEditableDocument(`Feature: F\n  Scenario Outline: A\n    Given <x>\n    @TC-5\n    Examples:\n${rows}`);
    doc.save.mockImplementationOnce(async () => {
      setText(`${saved}    Given <x>\n    Examples:\n${rows}`);
      doc.isDirty = false;
      return true;
    });
    const ref: ScenarioRef = { ...scenarioAt(5), kind: "examplesBlock", outlineName: "A" };
    await expect(applyTagRemove(ref, "5", GRAMMAR, trustedWorkspace())).resolves.toBe(result);
  });

  it("links an Examples block when saving tags the Feature it no longer takes tests from", async () => {
    const rest = "Feature: F\n  Scenario Outline: A\n    Given <x>\n    @TC-5\n    Examples:\n      | x |\n      | 1 |\n";
    const { doc, setText } = stubEditableDocument(rest.replace("    @TC-5\n", ""));
    doc.save.mockImplementationOnce(async () => {
      setText(`@TC-8\n${rest}`);
      doc.isDirty = false;
      return true;
    });
    const ref: ScenarioRef = { ...scenarioAt(4), kind: "examplesBlock", outlineName: "A" };
    await expect(applyTagInsert(ref, "5", GRAMMAR, trustedWorkspace())).resolves.toBe("inserted");
  });

  it.each([
    ["the edit is refused", []],
    ["an autosave writes it", [3]],
    ["an autosave rewrites it", [undefined]],
    ["someone types meanwhile", [undefined]],
    ["the save is refused", [3]],
    ["the save fails", [3]],
    ["the save moves it, then fails", [4]],
    ["the feature closes", [undefined]],
  ] as const)("hands out where an unlinked scenario stands when %s", async (how, lines) => {
    const { doc, apply, applyEdit, setText } = stubEditableDocument(TAGGED);
    if (how === "the edit is refused") {apply.mockResolvedValueOnce(false);}
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      if (how === "an autosave rewrites it") {setText(`# note\n${doc.getText()}`);}
      if (how === "someone types meanwhile") {setText(`${doc.getText()}  And z\n`);}
      if (how.startsWith("an autosave")) {doc.isDirty = false;}
      if (how === "the feature closes") {doc.isClosed = true;}
      return true;
    });
    doc.save.mockImplementationOnce(async () => {
      if (how === "the save moves it, then fails") {setText(`# note\n${doc.getText()}`);}
      if (how === "the save is refused") {return false;}
      throw new Error("disk full");
    });
    const moved = vi.fn();
    await applyTagRemove(scenarioAt(4), "9", GRAMMAR, trustedWorkspace(), moved).catch(() => undefined);
    expect(moved.mock.calls).toEqual(lines.map((line) => [line === undefined ? undefined : { ref: scenarioAt(line), lines: doc.getText().split("\n") }]));
  });

  it("does not claim the edit is in the file when someone types before it settles", async () => {
    const { doc, apply, applyEdit, setText } = stubEditableDocument(UNTAGGED);
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      setText(`${doc.getText()}  And z\n`);
      return true;
    });
    const onRefused = vi.fn();
    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace(), { onRefused })).resolves.toBe("rejected");
    expect(onRefused).not.toHaveBeenCalled();
  });

  it("says the file changed when an autosave rewrites it before the edit settles", async () => {
    const { doc, apply, applyEdit, setText } = stubEditableDocument(UNTAGGED);
    apply.mockImplementationOnce(async (edit) => {
      applyEdit(edit);
      setText(doc.getText().replace("Feature: F\n\n", "Feature: F\n"));
      doc.isDirty = false;
      return true;
    });
    const onRefused = vi.fn();
    await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace(), { onRefused })).resolves.toBe("rejected");
    expect(onRefused).toHaveBeenCalledExactlyOnceWith(CHANGED, true);
  });

  it.each(["dirty", "moved declaration", "replaced tag", "formatting"] as const)(
    "verifies the saved declaration and tag after %s changed the version", async (change) => {
      const { doc, setText } = stubEditableDocument(UNTAGGED);
      doc.save.mockImplementationOnce(async () => {
        let saved = doc.getText().replace("  Given x", "    Given x");
        if (change === "moved declaration") {saved = saved.replace("Scenario: A", "Scenario: B");}
        if (change === "replaced tag") {saved = saved.replace("@TC-5", "@TC-9");}
        setText(saved);
        doc.isDirty = change === "dirty";
        return true;
      });

      await expect(applyTagInsert(scenarioAt(3), "5", GRAMMAR, trustedWorkspace()))
        .resolves.toBe(change === "formatting" ? "inserted" : "rejected");
    }
  );
});
