import { describe, expect, it } from "vitest";
import { compareCatalogs, type CrossLayerCatalog } from "../src/structural/cross-layer.js";

function catalog(entries: Record<string, string>): CrossLayerCatalog {
  return new Map(Object.entries(entries));
}

describe("catalog change", () => {
  it("affects nothing when no name changed", () => {
    const same = catalog({ "Alpha Section": "docs/guide.md#Alpha Section" });
    const change = compareCatalogs(same, catalog({ "Alpha Section": "docs/guide.md#Alpha Section" }));

    expect(change.changedNames).toBe(0);
    expect(change.mayAffect('const title = "Alpha Section";')).toBe(false);
    expect(change.affects('const title = "Alpha Section";', "src/a.ts")).toBe(false);
  });

  it("counts added, removed, and retargeted names", () => {
    const change = compareCatalogs(
      catalog({ Kept: "a#Kept", Removed: "a#Removed", Moved: "a#Moved" }),
      catalog({ Kept: "a#Kept", Moved: "b#Moved", Added: "b#Added" }),
    );

    expect(change.changedNames).toBe(3);
    expect(change.affects('use("Kept")', "src/a.ts")).toBe(false);
    expect(change.affects('use("Removed")', "src/a.ts")).toBe(true);
    expect(change.affects('use("Moved")', "src/a.ts")).toBe(true);
    expect(change.affects('use("Added")', "src/a.ts")).toBe(true);
  });

  it("rules a source out when it holds none of the changed names", () => {
    const change = compareCatalogs(catalog({}), catalog({ "Gamma Section": "docs/guide.md#Gamma Section" }));

    expect(change.mayAffect('const title = "Alpha Section";')).toBe(false);
    expect(change.mayAffect('const title = "Gamma Section";')).toBe(true);
    // The name occurs outside a literal: possible by text, not affected by literals.
    expect(change.mayAffect("// Gamma Section")).toBe(true);
    expect(change.affects("// Gamma Section", "src/a.ts")).toBe(false);
  });

  it("keeps a source with a relative path, which names a document without its full path", () => {
    const change = compareCatalogs(catalog({}), catalog({ "docs/guide.md": "docs/guide.md" }));
    const source = 'open("../docs/guide.md");';

    expect(change.mayAffect(source)).toBe(true);
    expect(change.affects(source, "src/a.ts")).toBe(true);
    // From another folder the same literal names a different path.
    expect(change.affects(source, "tools/deep/a.ts")).toBe(false);
    expect(change.mayAffect('open("..\\\\docs\\\\guide.md");')).toBe(true);
  });

  it("does not rule sources out by text when a name holds an escaped character", () => {
    const change = compareCatalogs(catalog({}), catalog({ "User's Guide": "docs/guide.md#User's Guide" }));
    const source = "const title = 'User\\'s Guide';";

    expect(source.includes("User's Guide")).toBe(false);
    expect(change.mayAffect(source)).toBe(true);
    expect(change.affects(source, "src/a.ts")).toBe(true);
    expect(change.mayAffect("unrelated")).toBe(true);
  });

  it("does not rule sources out by text when many names changed", () => {
    const after: Record<string, string> = {};
    for (let index = 0; index < 100; index += 1) after[`Heading ${index}`] = `doc#Heading ${index}`;
    const change = compareCatalogs(catalog({}), catalog(after));

    expect(change.changedNames).toBe(100);
    expect(change.mayAffect("unrelated")).toBe(true);
    expect(change.affects("unrelated", "src/a.ts")).toBe(false);
    expect(change.affects('use("Heading 42")', "src/a.ts")).toBe(true);
  });
});
