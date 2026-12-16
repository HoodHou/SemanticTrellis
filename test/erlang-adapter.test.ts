import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ErlangLanguageAdapter } from "../src/adapters/erlang/erlang-adapter.js";
import {
  buildStructuralIndex,
  initializeProject,
  traceProjectStructure,
} from "../src/application/index.js";
import { runCli } from "../src/cli/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "strellis-erlang-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ErlangLanguageAdapter", () => {
  it("extracts module, exports, OTP callbacks, records, macros, and calls", () => {
    const adapter = new ErlangLanguageAdapter();
    const source = [
      "-module(battle_mgr).",
      '-behaviour(gen_server).',
      '-include("battle.hrl").',
      "-export([start_link/0, info_to_battle/2, info_to_battle/3, init/1, handle_call/3]).",
      "-define(MAX_HP, 1000).",
      "-record(battle_ctx, {id :: integer(), hp = ?MAX_HP}).",
      "",
      "start_link() ->",
      "    gen_server:start_link({local, ?MODULE}, ?MODULE, [], []).",
      "",
      "init([]) ->",
      "    {ok, #battle_ctx{id = 1, hp = ?MAX_HP}}.",
      "",
      "info_to_battle(Pid, Msg) ->",
      "    info_to_battle(Pid, Msg, 5000).",
      "",
      "info_to_battle(Pid, Msg, Timeout) ->",
      "    gen_server:call(Pid, {battle_msg, Msg}, Timeout).",
      "",
      "handle_call({attack, SkillId}, _From, #battle_ctx{hp = Hp} = State) ->",
      "    NewHp = skill_engine:calc_damage(SkillId, Hp),",
      "    {reply, ok, State#battle_ctx{hp = NewHp}};",
      "handle_call(_Req, _From, State) ->",
      "    {reply, ignored, State}.",
    ].join("\n");

    const contribution = adapter.extract({
      path: "src/mod/battle_mgr.erl",
      hash: "h1",
      source,
    });

    expect(contribution.language).toBe("erlang");
    expect(contribution.diagnostics).toEqual([]);

    const mod = contribution.symbols.find((s) => s.kind === "module");
    expect(mod?.qualifiedName).toBe("battle_mgr");

    const rec = contribution.symbols.find((s) => s.kind === "record");
    expect(rec?.name).toBe("battle_ctx");
    expect(contribution.symbols.filter((s) => s.kind === "field").map((s) => s.name)).toEqual(["id", "hp"]);

    const fns = contribution.symbols.filter((s) => s.kind === "function");
    const arities = fns.map((f) => `${f.name}/${f.callArity?.min}`);
    expect(arities).toContain("info_to_battle/2");
    expect(arities).toContain("info_to_battle/3");
    expect(arities).toContain("handle_call/3");

    const handleCall = fns.find((f) => f.name === "handle_call");
    expect(handleCall?.signature).toContain("export");
    expect(handleCall?.signature).toContain("callback gen_server");
    // Multi-clause handle_call should span both clauses and NOT self-call from clause 2 head.
    expect(handleCall?.span.startLine).toBe(20);
    expect(handleCall?.span.endLine).toBe(24);
    const selfCalls = contribution.references.filter(
      (r) => r.ownerSymbolId === handleCall?.id && r.kind === "call" && r.targetName === "handle_call",
    );
    expect(selfCalls).toEqual([]);

    expect(contribution.references.some((r) => r.kind === "import" && r.targetName === "battle.hrl")).toBe(true);
    expect(contribution.references.some((r) => r.kind === "implements" && r.targetName === "gen_server")).toBe(true);
    expect(
      contribution.references.some(
        (r) => r.kind === "call" && r.targetQualifier === "skill_engine.calc_damage" && r.argumentCount === 2,
      ),
    ).toBe(true);
    expect(
      contribution.references.some((r) => r.kind === "references" && r.targetName === "battle_ctx"),
    ).toBe(true);
    expect(
      contribution.references.some((r) => r.kind === "references" && r.targetName === "MAX_HP"),
    ).toBe(true);
  });

  it("resolves cross-module Erlang MFA calls, header records, and CLI -- operands", async () => {
    const repo = await makeTempDir();
    await initializeProject(repo);
    await mkdir(join(repo, "include"), { recursive: true });
    await mkdir(join(repo, "src", "mod"), { recursive: true });

    await writeFile(
      join(repo, "include", "battle.hrl"),
      "-record(skill_hit, {skill_id, damage}).\n-define(DEFAULT_DMG, 42).\n",
      "utf8",
    );
    await writeFile(
      join(repo, "src", "mod", "skill_engine.erl"),
      [
        "-module(skill_engine).",
        '-include("battle.hrl").',
        "-export([calc_damage/2]).",
        "calc_damage(SkillId, Base) ->",
        "    #skill_hit{skill_id = SkillId, damage = Base + ?DEFAULT_DMG}.",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(repo, "src", "mod", "battle_mgr.erl"),
      [
        "-module(battle_mgr).",
        "-export([info_to_battle/2, info_to_battle/3]).",
        "info_to_battle(SkillId, Base) ->",
        "    skill_engine:calc_damage(SkillId, Base).",
        "info_to_battle(SkillId, Base, _Extra) ->",
        "    info_to_battle(SkillId, Base).",
      ].join("\n"),
      "utf8",
    );

    const built = await buildStructuralIndex(repo);
    expect(built.metrics.filesSupported).toBe(3);

    // Trace by Erlang MFA syntax `battle_mgr:info_to_battle/2`
    const traced = await traceProjectStructure(repo, "battle_mgr:info_to_battle/2", "both", 2, false);
    expect(traced.trace.found).toBe(true);
    expect(traced.trace.focus).toHaveLength(1);
    expect(traced.trace.focus[0]?.callArity?.min).toBe(2);
    expect(traced.trace.symbols.some((s) => s.qualifiedName === "skill_engine.calc_damage")).toBe(true);
    expect(
      traced.trace.symbols.some(
        (s) => s.qualifiedName === "battle_mgr.info_to_battle" && s.callArity?.min === 3,
      ),
    ).toBe(true);

    // Trace header record incoming references
    const recTrace = await traceProjectStructure(repo, "skill_hit", "incoming", 1, false);
    expect(recTrace.trace.found).toBe(true);
    expect(recTrace.trace.symbols.some((s) => s.qualifiedName === "skill_engine.calc_damage")).toBe(true);

    // CLI `--` end-of-options must keep `-record(` as the pattern, not a flag.
    const outputs: string[] = [];
    const errors: string[] = [];
    const code = await runCli(
      ["grep", "--no-refresh", "--json", "--", "-record(", repo],
      { out: (msg) => outputs.push(msg), error: (msg) => errors.push(msg) },
    );
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    const parsed = JSON.parse(outputs.join("\n")) as { pattern: string; totalHits: number };
    expect(parsed.pattern).toBe("-record(");
    expect(parsed.totalHits).toBe(1);
  });
});
