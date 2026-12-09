import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-copies-"));
  temporaryRoots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const absolute = join(root, ...path.split("/"));
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, "utf8");
  }
  await initializeProject(root);
  return root;
}

/** The symbols that the calls and constructions of a symbol resolved to. */
async function targets(root: string, id: string): Promise<string[]> {
  const result = await traceProjectStructure(root, id, "outgoing", 1);
  expect(result.trace.found).toBe(true);
  return result.trace.edges.filter((edge) => edge.from === id).map((edge) => edge.to).sort();
}

const UTIL = "namespace Game { public static class Util { public static int Twice(int value) { return value * 2; } } }\n";
const caller = (name: string): string =>
  `namespace Game { public class ${name} { public int Run() { return Util.Twice(2); } } }\n`;

describe("a call that several copies of one declaration answer", () => {
  it("means the copy that shares the most directories with the file of the call", async () => {
    const root = await project({
      "client/Assets/Lib/Util.cs": UTIL,
      "client/Assets/Scripts/Near.cs": caller("Near"),
      "client/Packages/Lib/Util.cs": UTIL,
      "client/Packages/Code/Packaged.cs": caller("Packaged"),
      "mirror/Assets/Lib/Util.cs": UTIL,
      "mirror/Assets/Scripts/Near.cs": caller("Near"),
    });

    expect(await targets(root, "client/Assets/Scripts/Near.cs#method:Game.Near.Run"))
      .toEqual(["client/Assets/Lib/Util.cs#method:Game.Util.Twice"]);
    expect(await targets(root, "client/Packages/Code/Packaged.cs#method:Game.Packaged.Run"))
      .toEqual(["client/Packages/Lib/Util.cs#method:Game.Util.Twice"]);
    // The caller is a copy too, and each copy calls the declaration next to it.
    expect(await targets(root, "mirror/Assets/Scripts/Near.cs#method:Game.Near.Run"))
      .toEqual(["mirror/Assets/Lib/Util.cs#method:Game.Util.Twice"]);
  });

  it("stays without a target where two copies are equally near", async () => {
    const root = await project({
      "client/Lib/Util.cs": UTIL,
      "mirror/Lib/Util.cs": UTIL,
      "tools/Outside.cs": caller("Outside"),
      // Both copies share `client` with this file and nothing more.
      "client/Editor/Util.cs": UTIL,
      "client/Scripts/Inside.cs": caller("Inside"),
    });

    expect(await targets(root, "tools/Outside.cs#method:Game.Outside.Run")).toEqual([]);
    expect(await targets(root, "client/Scripts/Inside.cs#method:Game.Inside.Run")).toEqual([]);
    const metrics = (await buildStructuralIndex(root)).metrics;
    expect(metrics.ambiguousReferences).toBe(2);
  });

  it("does not choose between declarations of one name in files of different names", async () => {
    const root = await project({
      // Not copies: two files that happen to declare the same method.
      "client/Lib/First.cs": UTIL,
      "mirror/Lib/Second.cs": UTIL,
      "client/Scripts/Inside.cs": caller("Inside"),
    });

    expect(await targets(root, "client/Scripts/Inside.cs#method:Game.Inside.Run")).toEqual([]);
  });

  it("reads the parts of a partial type as one type, whichever copy they are in", async () => {
    const part = (member: string): string =>
      `namespace Game { public partial class Bag { public int ${member}() { return 1; } } }\n`;
    const user = "namespace Game { public class User { public Bag Make() { return new Bag(); } } }\n";
    const root = await project({
      "client/Bag.cs": part("Count"),
      "client/Bag.Extra.cs": part("Weight"),
      "client/User.cs": user,
      "mirror/Bag.cs": part("Count"),
      "mirror/Bag.Extra.cs": part("Weight"),
      "mirror/User.cs": user,
    });

    // A part of the type next to the construction, not one of the copy.
    const near = await targets(root, "client/User.cs#method:Game.User.Make");
    expect(near).toHaveLength(1);
    expect(near[0]).toMatch(/^client\/Bag(\.Extra)?\.cs#class:Game\.Bag$/);
    const far = await targets(root, "mirror/User.cs#method:Game.User.Make");
    expect(far).toHaveLength(1);
    expect(far[0]).toMatch(/^mirror\/Bag(\.Extra)?\.cs#class:Game\.Bag$/);
  });
});

describe("a bare type name", () => {
  it("means a type of a scope around it before one outside every namespace", async () => {
    const root = await project({
      "app/Panel.cs":
        "namespace Game.Ui { public class Panel { public class Settings { public int Size; }\n" +
        "  public Settings Make() { return new Settings(); } } }\n",
      "app/Dialog.cs":
        "namespace Game.Ui { public class Dialog { public Settings Make() { return new Settings(); } } }\n",
      "lib/Settings.cs": "public struct Settings { public int Depth; }\n",
      "lib/Tool.cs": "public class Tool { public Settings Make() { return new Settings(); } }\n",
    });

    expect(await targets(root, "app/Panel.cs#method:Game.Ui.Panel.Make"))
      .toEqual(["app/Panel.cs#class:Game.Ui.Panel.Settings"]);
    // No scope around these two declares the name.
    expect(await targets(root, "app/Dialog.cs#method:Game.Ui.Dialog.Make"))
      .toEqual(["lib/Settings.cs#struct:Settings"]);
    expect(await targets(root, "lib/Tool.cs#method:Tool.Make"))
      .toEqual(["lib/Settings.cs#struct:Settings"]);
  });
});
