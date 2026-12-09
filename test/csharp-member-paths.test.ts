import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import {
  buildStructuralIndex,
  initializeProject,
  materializeStructuralIndex,
} from "../src/application/index.js";
import { receiverPath, type FileContribution } from "../src/domain/structural.js";
import { resolveStructuralEdges } from "../src/structural/resolver.js";

const adapter = new CSharpLanguageAdapter();

function extract(source: string, path = "Assets/Scripts/Caller.cs"): FileContribution {
  return adapter.extract({ path, hash: path, source });
}

/** The qualifier of each call to a method, by the name of the method. */
function qualifiers(contribution: FileContribution): Record<string, string | null> {
  return Object.fromEntries(
    contribution.references
      .filter((reference) => reference.kind === "call")
      .map((reference) => [reference.targetName, reference.targetQualifier]),
  );
}

/** The qualified name at the end of a symbol id. */
function nameOf(id: string): string {
  return id.slice(id.indexOf(":") + 1);
}

/** What each declaration calls, by qualified name. */
function callsOf(...contributions: FileContribution[]): Record<string, string[]> {
  const edges = resolveStructuralEdges(
    Object.fromEntries(contributions.map((contribution) => [contribution.path, contribution])),
  );
  const calls: Record<string, string[]> = {};
  for (const edge of edges) {
    if (edge.kind !== "call") continue;
    (calls[nameOf(edge.from)] ??= []).push(nameOf(edge.to));
  }
  for (const targets of Object.values(calls)) targets.sort();
  return calls;
}

describe("the type a C# member is declared with", () => {
  it("is recorded for a field, a property, and an event, when it names a type", () => {
    const contribution = extract(`
namespace Game {
  class Session {
    public Player Player;
    private Bag first, second;
    public Game.Net.Channel Channel { get; set; }
    public event Handler Changed;
    public List<Item> Items;
    public Slot? Spare;
    public int Count;
    public Item[] Row;
    public Bag this[int index] => first;
    public Player Find() { return Player; }
  }
}`);
    const valueTypes = Object.fromEntries(
      contribution.symbols
        .filter((symbol) => symbol.qualifiedName.startsWith("Game.Session."))
        .map((symbol) => [symbol.name, symbol.valueType]),
    );

    expect(valueTypes).toEqual({
      Player: "Player",
      first: "Bag",
      second: "Bag",
      Channel: "Game.Net.Channel",
      Changed: "Handler",
      Items: "List",
      Spare: "Slot",
      // A predefined type and an array name no declaration.
      Count: undefined,
      Row: undefined,
      // An indexer is not reached by a name, and what a call returns is not followed.
      "this[]": undefined,
      Find: undefined,
    });
    expect(Object.hasOwn(contribution.symbols.at(-1) ?? {}, "valueType")).toBe(false);
  });
});

describe("C# calls made through members", () => {
  it("keeps the members after a receiver whose type is declared", () => {
    const calls = qualifiers(extract(`
class Caller {
  private Session session;

  void Run(Session parameter) {
    parameter.Player.Bag.Clear();
    session.Player.FromField();
    parameter?.Player.AfterCondition();
    parameter.Player?.BeforeCondition();
    this.session.Player.FromThis();
    Host.Current.Player.FromStatic();
    var made = Make();
    made.Player.FromUntyped();
    parameter.Find().AfterCall();
    parameter.Items[0].AfterIndex();
    var pointer = Take();
    pointer->ThroughPointer();
  }
}`));

    expect(calls).toMatchObject({
      Clear: "Session.Player.Bag.Clear",
      FromField: "Session.Player.FromField",
      AfterCondition: "Session.Player.AfterCondition",
      BeforeCondition: "Session.Player.BeforeCondition",
      // The resolver starts from the enclosing type.
      FromThis: "this.session.Player.FromThis",
      // `Host` is declared in another place: a type, or a member of another file.
      FromStatic: "Host.Current.Player.FromStatic",
      FromUntyped: "?.Player.FromUntyped",
      // A call or an index in the receiver ends what a declaration can tell.
      AfterCall: "parameter.Find().AfterCall",
      AfterIndex: "parameter.Items[0].AfterIndex",
      ThroughPointer: "pointer->ThroughPointer",
    });
  });

  it("lets a name declared without a type hide a field, in a tuple, a pattern, and a query", () => {
    const calls = qualifiers(extract(`
class Caller {
  private Session first;
  private Session key;
  private Session shape;
  private Session item;
  private Session joined;

  void Run(object boxed, Shelf given, Shelf other) {
    var (first, second) = Split();
    first.FromTuple();
    foreach (var (key, value) in Pairs()) key.FromLoopTuple();
    if (boxed is { } shape) shape.FromPattern();
    if (boxed is Enemy { Alive: true } enemy) enemy.FromTypedPattern();
    var all = from row in Rows() join joined in Others() on row.Id equals joined.Id
              let item = row.Item select item.FromLet() + joined.FromJoin();
    Shelves.At(given, other) = default;
    given.AfterAssignment();
  }
}`));

    expect(calls).toMatchObject({
      FromTuple: "?.FromTuple",
      FromLoopTuple: "?.FromLoopTuple",
      FromPattern: "?.FromPattern",
      FromTypedPattern: "Enemy.FromTypedPattern",
      FromLet: "?.FromLet",
      FromJoin: "?.FromJoin",
      // An assignment to what a call returns reads like a tuple; it declares nothing.
      AfterAssignment: "Shelf.AfterAssignment",
    });
  });
});

describe("the path of a call", () => {
  const path = (targetQualifier: string | null, file = "src/Caller.cs") =>
    receiverPath({ kind: "call", path: file, targetName: "Clear", targetQualifier });

  it("is the names before the method, without `this`", () => {
    expect(path("Session.Player.Bag.Clear")).toEqual({
      fromSelf: false,
      names: ["Session", "Player", "Bag"],
    });
    expect(path("journal.Clear")).toEqual({ fromSelf: false, names: ["journal"] });
    expect(path("this.session.Bag.Clear")).toEqual({ fromSelf: true, names: ["session", "Bag"] });
  });

  it("is not read from anything else", () => {
    expect(path(null)).toBeNull();
    expect(path("Clear")).toBeNull();
    expect(path("this.Clear")).toBeNull();
    expect(path("base.Bag.Clear")).toBeNull();
    expect(path("?.Bag.Clear")).toBeNull();
    expect(path("session.Find().Clear")).toBeNull();
    expect(path("pointer->Clear")).toBeNull();
    expect(path("cs::Game.Session.Clear", "lua/main.lua")).toBeNull();
    // Only a language whose adapter records the type of a member is followed.
    expect(path("session.bag.Clear", "src/caller.ts")).toBeNull();
    expect(receiverPath({
      kind: "construct",
      path: "src/Caller.cs",
      targetName: "Clear",
      targetQualifier: "Session.Bag.Clear",
    })).toBeNull();
  });
});

const HOST = `
namespace Game.Host {
  public class Session {
    public Player Player;
    public static Session Current;
    public Journal Journal { get; }
    public Unknown Remote;
  }
  public class Player { public Bag Bag; public void Heal() {} }
  public class Bag { public void Clear() {} public void Add(int item) {} }
  public class Journal { public void Clear() {} }
  public class Chest { public void Clear() {} }
}`;

describe("resolution of C# calls made through members", () => {
  it("follows each member to the type it is declared with, across files", () => {
    const calls = callsOf(
      extract(HOST, "Assets/Scripts/Session.cs"),
      extract(
        `namespace Game.Entry {
          class Api {
            void Paths(Session session) {
              session.Player.Bag.Clear();
              session.Journal.Clear();
              session.Player.Bag.Add(1);
            }
            void Static() { Session.Current.Player.Heal(); Game.Host.Session.Current.Journal.Clear(); }
            void Nowhere(Session session) {
              session.Player.Bag.Missing();
              session.Player.Clear();
              session.Remote.Clear();
              session.Player.Bag.Add();
            }
          }
        }`,
        "Assets/Scripts/Api.cs",
      ),
    );

    expect(calls["Game.Entry.Api.Paths"]).toEqual([
      "Game.Host.Bag.Add",
      "Game.Host.Bag.Clear",
      "Game.Host.Journal.Clear",
    ]);
    expect(calls["Game.Entry.Api.Static"]).toEqual([
      "Game.Host.Journal.Clear",
      "Game.Host.Player.Heal",
    ]);
    // A method the last type does not declare, a member of a type that is not
    // in the repository, and a call with other arguments get no edge: the
    // method of the same name in another type is not the one that is called.
    expect(calls["Game.Entry.Api.Nowhere"]).toBeUndefined();
  });

  it("finds a member of a partial type in the file that declares it, unless a local hides it", () => {
    const calls = callsOf(
      extract(
        `namespace Game {
          public partial class Scene { private Ledger journal; private Ledger Log { get; set; } }
          public class Ledger { public void Append(int value) {} }
          public class Tape { public void Append(int value) {} }
        }`,
        "Assets/Scripts/Scene.cs",
      ),
      extract(
        `namespace Game {
          public partial class Scene {
            void Emit() { journal.Append(1); Log.Append(2); }
            void FromThis() { this.journal.Append(3); }
            void Shadow() { var journal = Open(); journal.Append(4); }
            void Typed(Tape journal) { journal.Append(5); }
            class Inner { void Reach() { journal.Append(6); } }
          }
          class Elsewhere { void Emit() { journal.Append(7); } }
        }`,
        "Assets/Scripts/Scene.Entries.cs",
      ),
    );

    expect(calls["Game.Scene.Emit"]).toEqual(["Game.Ledger.Append", "Game.Ledger.Append"]);
    expect(calls["Game.Scene.FromThis"]).toEqual(["Game.Ledger.Append"]);
    expect(calls["Game.Scene.Shadow"]).toBeUndefined();
    expect(calls["Game.Scene.Typed"]).toEqual(["Game.Tape.Append"]);
    // A nested type reads the members of the type around it.
    expect(calls["Game.Scene.Inner.Reach"]).toEqual(["Game.Ledger.Append"]);
    // The same name in a type that does not declare it is no member.
    expect(calls["Game.Elsewhere.Emit"]).toBeUndefined();
  });

  it("follows `this` through members and matches as before where it cannot", () => {
    const calls = callsOf(
      extract(HOST, "Assets/Scripts/Session.cs"),
      extract(
        `namespace Game.Entry {
          class Panel { public void Refresh() {} }
          class Screen {
            private Session session;
            void Run() {
              this.session.Player.Bag.Clear();
              this.view.Root.Refresh();
            }
          }
        }`,
        "Assets/Scripts/Screen.cs",
      ),
    );

    // `view` is declared nowhere, so the one `Refresh` there is takes the call, as it did.
    expect(calls["Game.Entry.Screen.Run"]).toEqual([
      "Game.Entry.Panel.Refresh",
      "Game.Host.Bag.Clear",
    ]);
  });

  it("draws no edge when a path could end at two declarations", () => {
    const calls = callsOf(
      extract(
        `namespace Game.Left { public class Slot { public Coin Coin; } public class Coin { public void Spend() {} } }
         namespace Game.Right { public class Slot { public Coin Coin; } public class Coin { public void Spend() {} } }
         namespace Game.Only { public class Purse { public Note Note; } public class Note { public void Spend() {} } }`,
        "Assets/Scripts/Slots.cs",
      ),
      extract(
        `class Caller {
          void Run(Slot slot, Purse purse) { slot.Coin.Spend(); purse.Note.Spend(); }
        }`,
        "Assets/Scripts/Caller.cs",
      ),
    );

    expect(calls["Caller.Run"]).toEqual(["Game.Only.Note.Spend"]);
  });
});

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  })));
});

async function writeRepoFile(root: string, path: string, content: string): Promise<void> {
  const absolute = join(root, ...path.split("/"));
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
}

/** What `Caller.Run` calls in the stored index. */
function storedCalls(root: string): string[] {
  const index = materializeStructuralIndex(root);
  return index.edges
    .filter((edge) => edge.kind === "call" && nameOf(edge.from) === "Caller.Run")
    .map((edge) => nameOf(edge.to))
    .sort();
}

describe("a stored index and calls made through members", () => {
  it("keeps the type of a member and resolves its callers again when that type changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "semantic-trellis-member-paths-"));
    temporaryRoots.push(root);
    const state = (member: string): string => [
      `public class State { ${member} }`,
      "public class Crate { public void Clear() {} }",
      "public class Barrel { public void Clear() {} }",
      "",
    ].join("\n");
    await writeRepoFile(root, "src/State.cs", state("public Crate Stock;"));
    await writeRepoFile(
      root,
      "src/Caller.cs",
      "class Caller { void Run(State state) { state.Stock.Clear(); } }\n",
    );
    await initializeProject(root);

    const built = await buildStructuralIndex(root);
    expect(built.metrics.parsedFiles).toBe(2);
    expect(storedCalls(root)).toEqual(["Crate.Clear"]);
    const stock = materializeStructuralIndex(root).contributions["src/State.cs"]?.symbols
      .find((symbol) => symbol.qualifiedName === "State.Stock");
    expect(stock?.valueType).toBe("Crate");

    // Only the declaration changes; the caller is not parsed, and still follows it.
    await writeRepoFile(root, "src/State.cs", state("public Barrel Stock;"));
    const retyped = await buildStructuralIndex(root);
    expect(retyped.metrics.parsedFiles).toBe(1);
    expect(storedCalls(root)).toEqual(["Barrel.Clear"]);

    await writeRepoFile(root, "src/State.cs", state("public Barrel Reserve;"));
    const renamed = await buildStructuralIndex(root);
    expect(renamed.metrics.parsedFiles).toBe(1);
    expect(storedCalls(root)).toEqual([]);

    await writeRepoFile(root, "src/State.cs", state("public Crate Stock; public Barrel Reserve;"));
    const restored = await buildStructuralIndex(root);
    expect(restored.metrics.parsedFiles).toBe(1);
    expect(storedCalls(root)).toEqual(["Crate.Clear"]);
  });
});
