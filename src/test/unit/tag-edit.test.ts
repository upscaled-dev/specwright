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
    expect(relocated).toHaveBeenCalledExactlyOnceWith(scenarioAt(3));
    expect(doc.getText()).toBe(UNTAGGED);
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
