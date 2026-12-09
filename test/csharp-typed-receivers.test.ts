import { describe, expect, it } from "vitest";
import { CSharpLanguageAdapter } from "../src/adapters/csharp/csharp-adapter.js";
import { LuaLanguageAdapter } from "../src/adapters/lua/lua-adapter.js";
import type { FileContribution } from "../src/domain/structural.js";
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

describe("C# calls on a value with a declared type", () => {
  it("qualifies the call with the type its receiver is declared as", () => {
    const calls = qualifiers(extract(`
namespace Game {
  class Caller {
    private Session _field;
    public Session Current { get; set; }
    Session first, second;

    void Run(Session parameter, ref Bar byRef, Game.Net.Channel qualified) {
      Session local = Open();
      Foo? nullable = null;
      Cache<Foo> generic = null;
      Node* pointer = null;

      parameter.FromParameter();
      byRef.FromRefParameter();
      qualified.FromQualifiedType();
      local.FromLocal();
      nullable.FromNullable();
      generic.FromGeneric();
      pointer->FromPointer();
      _field.FromField();
      this._field.FromThisField();
      Current.FromProperty();
      second.FromSecondDeclarator();
      parameter?.FromConditional();
      this._field?.FromConditionalField();

      foreach (Item each in Items()) each.FromLoop();
      if (Find() is Enemy pattern) pattern.FromPattern();
      if (TryGet(out Reward outed)) outed.FromOut();
      try { } catch (BattleError error) { error.FromCatch(); }
      using (Scope scoped = Enter()) scoped.FromUsing();
      for (Cursor cursor = Begin(); ; ) cursor.FromFor();
      Use((Handler typed) => typed.FromTypedLambda());
    }
  }
}`));

    expect(calls).toMatchObject({
      FromParameter: "Session.FromParameter",
      FromRefParameter: "Bar.FromRefParameter",
      FromQualifiedType: "Game.Net.Channel.FromQualifiedType",
      FromLocal: "Session.FromLocal",
      FromNullable: "Foo.FromNullable",
      FromGeneric: "Cache.FromGeneric",
      FromPointer: "Node.FromPointer",
      FromField: "Session.FromField",
      FromThisField: "Session.FromThisField",
      FromProperty: "Session.FromProperty",
      FromSecondDeclarator: "Session.FromSecondDeclarator",
      FromConditional: "Session.FromConditional",
      FromConditionalField: "Session.FromConditionalField",
      FromLoop: "Item.FromLoop",
      FromPattern: "Enemy.FromPattern",
      FromOut: "Reward.FromOut",
      FromCatch: "BattleError.FromCatch",
      FromUsing: "Scope.FromUsing",
      FromFor: "Cursor.FromFor",
      FromTypedLambda: "Handler.FromTypedLambda",
    });
  });

  it("takes the type of `var` from a construction or a cast and from nothing else", () => {
    const calls = qualifiers(extract(`
class Caller {
  void Run(object boxed) {
    var built = new Builder();
    var cast = (Shape)boxed;
    var asked = boxed as Sprite;
    var made = Make();
    built.FromNew();
    cast.FromCast();
    asked.FromAs();
    made.FromCall();
  }
}`));

    expect(calls).toMatchObject({
      FromNew: "Builder.FromNew",
      FromCast: "Shape.FromCast",
      FromAs: "Sprite.FromAs",
      // What `Make` returns is declared in another place.
      FromCall: "?.FromCall",
    });
  });

  it("writes `?` for a receiver declared without a type that can be told, and leaves any other call as written", () => {
    const calls = qualifiers(extract(`
class Caller {
  private Session session;
  private Item[] items;
  private string text;
  delegate void Handler(Enemy sender);

  void Untyped() {
    var session = Make();
    session.HiddenByVar();
    Use(session => session.NeverReached());
    items.OnArray();
    text.OnPredefined();
    Helper.OnStatic();
    sender.OnDelegateParameter();
    a.b.OnChain();
  }

  void Lambda() {
    Use(session => session.HiddenByLambda());
  }

  void Loop() {
    foreach (var session in Sessions()) session.HiddenByLoop();
  }

  void Twice(bool flag) {
    if (flag) { Foo value = MakeFoo(); value.Agreed(); }
    else { Foo value = OtherFoo(); value.Agreed(); }
    if (flag) { Foo mixed = MakeFoo(); mixed.Disagreed(); }
    else { Bar mixed = MakeBar(); mixed.Disagreed(); }
  }

  void Field() {
    session.FromField();
  }
}`));

    expect(calls).toMatchObject({
      // A name declared without a type hides the field of the same name. It
      // is no type and no member of another file, which `?` says.
      HiddenByVar: "?.HiddenByVar",
      HiddenByLambda: "?.HiddenByLambda",
      HiddenByLoop: "?.HiddenByLoop",
      OnArray: "?.OnArray",
      OnPredefined: "?.OnPredefined",
      // A name this file does not declare stays as written.
      OnStatic: "Helper.OnStatic",
      // A parameter of a delegate is in scope nowhere.
      OnDelegateParameter: "sender.OnDelegateParameter",
      OnChain: "a.b.OnChain",
      // Two blocks may declare one name; the type counts when they agree.
      Agreed: "Foo.Agreed",
      Disagreed: "?.Disagreed",
      // Where nothing hides it, the field gives the type.
      FromField: "Session.FromField",
    });
  });

  it("looks a local up before a field and reaches outward through local functions", () => {
    const calls = qualifiers(extract(`
class Caller {
  private Session target;
  record Holder(Wallet Purse) { void Pay() { Purse.FromPrimaryConstructor(); } }

  void Run(Enemy target) {
    target.FromParameterNotField();
    this.target.FromFieldDespiteParameter();
    Inner();
    void Inner() {
      target.FromEnclosingMethod();
    }
  }
}`));

    expect(calls).toMatchObject({
      FromParameterNotField: "Enemy.FromParameterNotField",
      FromFieldDespiteParameter: "Session.FromFieldDespiteParameter",
      FromEnclosingMethod: "Enemy.FromEnclosingMethod",
      FromPrimaryConstructor: "Wallet.FromPrimaryConstructor",
    });
  });

  it("calls a value of a generic parameter through the one type it is constrained to", () => {
    const calls = qualifiers(extract(`
class Box<TItem> where TItem : class, IItem, new() {
  void Hold(TItem item) { item.FromTypeConstraint(); }
  void Walk<TVisitor, TBoth, TFree>(ref TVisitor visitor, TBoth both, TFree free)
    where TVisitor : struct, IVisitor
    where TBoth : IFirst, ISecond {
    visitor.FromMethodConstraint();
    both.FromTwoConstraints();
    free.FromNoConstraint();
  }
}`));

    expect(calls).toMatchObject({
      FromTypeConstraint: "IItem.FromTypeConstraint",
      FromMethodConstraint: "IVisitor.FromMethodConstraint",
      // Which of two types declares the method is not known.
      FromTwoConstraints: "TBoth.FromTwoConstraints",
      FromNoConstraint: "TFree.FromNoConstraint",
    });
  });

  it("records a call made with `?.`, which was not recorded before", () => {
    const contribution = extract(`
class Caller {
  void Run(Session session) { session?.Close(1); other?.Close(); }
}`);
    const closes = contribution.references.filter((reference) => reference.targetName === "Close");

    expect(closes.map((reference) => [reference.targetQualifier, reference.argumentCount])).toEqual([
      ["Session.Close", 1],
      ["other.Close", 0],
    ]);
  });
});

describe("resolution of C# calls on typed receivers", () => {
  it("draws the edge to the method of the declared type, in another file and namespace", () => {
    const session = extract(
      `namespace Game.Host {
        public class Session { public void Submit(int command) {} public void Close() {} }
        public interface IChannel { void Send(); }
      }`,
      "Assets/Scripts/Session.cs",
    );
    const caller = extract(
      `namespace Game.Entry {
        class Api {
          private IChannel channel;
          int Request() {
            Session session = Host.Current;
            session.Submit(1);
            channel.Send();
            session.Missing();
            return 0;
          }
        }
      }`,
      "Assets/Scripts/Api.cs",
    );
    const edges = resolveStructuralEdges({ [session.path]: session, [caller.path]: caller });
    const id = (contribution: FileContribution, qualifiedName: string): string | undefined =>
      contribution.symbols.find((symbol) => symbol.qualifiedName === qualifiedName)?.id;
    const request = id(caller, "Game.Entry.Api.Request");

    expect(edges.filter((edge) => edge.from === request).map((edge) => edge.to).sort()).toEqual([
      id(session, "Game.Host.IChannel.Send"),
      id(session, "Game.Host.Session.Submit"),
    ].sort());
    // A method the declared type does not declare gets no edge to another type's.
    expect(edges.some((edge) => edge.to === id(session, "Game.Host.Session.Close"))).toBe(false);
  });

  it("does not let a C# name reach a Lua declaration, and still lets Lua reach C#", () => {
    const lua = new LuaLanguageAdapter().extract({
      path: "lua/common/List.lua",
      hash: "lua",
      source: [
        "List = {}",
        "function List:Clear() end",
        "function List.Count() return Native.Measure() end",
      ].join("\n"),
    });
    const caller = extract(
      `class Caller {
        private List<int> values;
        void Run() { values.Clear(); List.Count(); }
      }`,
    );
    const native = extract(
      "public static class Native { public static int Measure() { return 0; } }",
      "Assets/Scripts/Native.cs",
    );
    const edges = resolveStructuralEdges({
      [lua.path]: lua,
      [caller.path]: caller,
      [native.path]: native,
    });
    const luaIds = new Set(lua.symbols.map((symbol) => symbol.id));
    const callerIds = new Set(caller.symbols.map((symbol) => symbol.id));

    // `List<int>` is not the Lua table called `List`.
    expect(edges.filter((edge) => callerIds.has(edge.from) && luaIds.has(edge.to))).toEqual([]);
    // Lua inside a C# host calls what the host binds for it.
    expect(edges.filter((edge) => luaIds.has(edge.from)).map((edge) => edge.to)).toContain(
      native.symbols.find((symbol) => symbol.qualifiedName === "Native.Measure")?.id,
    );
  });
});
