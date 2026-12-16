// From the product repository, run:
//   node benchmarks/reports/2026-12-01-v0.12.1/run.mjs <corpus-repository> <corpus-description.json> <new-results.json>
//
// The description keeps what identifies a corpus out of this file:
//   {
//     "revision": "<commit>",
//     "questions": [
//       ["<the name of a function>", "<its file>", "<its name>"],
//       ["<a description of a function that it calls, in the same file>", "<that file>", "<the name>"],
//       ["<a description of any other function>", "<its file>", "<its name>"]
//     ],
//     "newFile": "<the path of a new Python file in a directory without indexed source>"
//   }
import { execFileSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const script = fileURLToPath(import.meta.url);
const product = path.resolve(path.dirname(script), "../../..");
const versions = {
  "0.12.0": "2c87d3a5f561a05d69688be9a5c97566b9d26133",
  "0.12.1": "8e3c4317aaa6a623c9a9aefc24064a8a1fa2e3bb",
};
const rounds = 7;
const pairs = 6;

function run(exe, args, cwd) {
  return execFileSync(exe, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

function checkout(source, revision, target) {
  run("git", ["clone", "--quiet", "--local", "--no-checkout", source, target]);
  run("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", revision], target);
  assert.equal(run("git", ["rev-parse", "HEAD"], target).trim(), revision);
}

async function measure(fn) {
  const start = performance.now();
  const value = await fn();
  return { ms: Number((performance.now() - start).toFixed(3)), value };
}

async function trial(corpus, description, dist) {
  const { revision: corpusRevision, questions, newFile } = JSON.parse(await readFile(description, "utf8"));
  // The first question's function calls the second's, in the same file.
  const [[, sheet, caller], [, , callee]] = questions;
  const app = await import(pathToFileURL(path.join(dist, "application/index.js")).href);
  const root = await mkdtemp(path.join(os.tmpdir(), "strellis-corpus-"));
  try {
    checkout(corpus, corpusRevision, root);
    const trackedFiles = run("git", ["ls-files", "-z"], root).split("\0").length - 1;
    await app.initializeProject(root);
    run("git", ["add", "-f", "--", ".semantic-trellis/config.json", ".semantic-trellis/graph.json"], root);
    run("git", ["add", "-A"], root);
    run("git", ["-c", "user.name=Benchmark", "-c", "user.email=bench@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Initialize benchmark metadata"], root);
    assert.equal(run("git", ["status", "--porcelain"], root), "");
    const build = await measure(() => app.buildStructuralIndex(root));
    const metrics = build.value.metrics;
    assert.equal(metrics.discoveryMode, "git");
    assert.equal(metrics.filesSupported, metrics.parsedFiles);
    assert.ok(metrics.symbols > 0);
    const buildPeakRssKiB = process.resourceUsage().maxRSS;
    const dbBytes = (await stat(path.join(root, ".semantic-trellis/local/structural-index.sqlite"))).size;
    const times = {};
    const evidence = {};
    const prefix = { pathPrefix: "src" };
    const grepCli = () => run(process.execPath, [path.join(dist, "cli/index.js"), "grep", caller, root, "--in", "src", "--fixed"], root);
    const native = () => run("rg", ["--no-config", "--no-heading", "--color", "never", "-n", "-o", "-F", caller, "src"], root);
    const operations = {
      freshProbe: () => app.ensureStructuralIndex(root, false, true),
      storedRead: () => app.ensureStructuralIndex(root, false, false),
      ask: () => app.askProject(root, questions[1][0], prefix),
      trace: () => app.traceProjectStructure(root, callee, "incoming", 1),
      grep: () => app.grepStructure(root, caller, { ...prefix, fixed: true }),
      grepCli, rg: native,
    };
    for (const [name, operation] of Object.entries(operations)) {
      const warm = await operation();
      if (name === "trace") {
        const focuses = new Set(warm.trace.focus.filter(s => s.path === sheet && s.name === callee).map(s => s.id));
        const callers = warm.trace.symbols.filter(s => s.path === sheet && s.name === caller);
        evidence.expectedCallEdge = warm.trace.edges.some(edge => focuses.has(edge.to) && callers.some(s => s.id === edge.from));
      }
      if (name === "grep") evidence.grepHits = warm.totalHits;
      if (name === "grepCli") {
        evidence.cliOutputBytes = Buffer.byteLength(warm);
        evidence.cliHits = Number(/: (\d+) hits in/.exec(warm)[1]);
      }
      if (name === "rg") {
        evidence.rgHits = warm.trim().split(/\r?\n/).length;
        evidence.rgOutputBytes = Buffer.byteLength(warm);
      }
      times[name] = [];
    }
    // Rotate the first operation each round. All operations run serially.
    const names = Object.keys(operations);
    for (let i = 0; i < rounds; i++) {
      for (let j = 0; j < names.length; j++) {
        const name = names[(i + j) % names.length];
        times[name].push((await measure(operations[name])).ms);
      }
    }
    evidence.queryRanks = [];
    for (const [query, file, name] of questions) {
      const { hits } = await app.askProject(root, query, { ...prefix, limit: 4 });
      const rank = hits.findIndex(hit => hit.symbol.path === file && hit.symbol.name === name) + 1;
      evidence.queryRanks.push(rank || null);
    }
    const added = newFile;
    await writeFile(path.join(root, added), "def benchmark_new_file():\n    return 1\n", { flag: "wx" });
    const nextRead = await measure(async () => {
      try {
        const result = await app.getFileSymbols(root, added);
        return result.symbols.some(s => s.name === "benchmark_new_file");
      } catch (error) {
        if (error.message === `No indexed file matches ${added}.`) return false;
        throw error;
      }
    });
    evidence.newFileOnNextRead = nextRead.value;
    // Restore the original source set and prime a clean reader before the independent edit.
    await rm(path.join(root, added));
    await app.buildStructuralIndex(root);
    await app.ensureStructuralIndex(root, false, true);
    await appendFile(path.join(root, sheet), "\n\ndef benchmark_tracked_edit():\n    return 1\n");
    const edit = await measure(() => app.getFileSymbols(root, sheet));
    evidence.trackedEditVisible = edit.value.symbols.some(s => s.name === "benchmark_tracked_edit");
    evidence.editParsedFiles = edit.value.build.parsedFiles;
    return { trackedFiles, metrics, dbBytes, buildPeakRssKiB, buildMs: build.ms, times,
      nextReadMs: nextRead.ms, editMs: edit.ms, evidence };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function main(corpus, description, output) {
  const scratch = await mkdtemp(path.join(product, "node_modules/.strellis-measure-"));
  try {
    const results = { versions, pairs, rounds,
      machine: { platform: os.platform(), release: os.release(), arch: os.arch(), cpu: os.cpus()[0].model,
        logicalCpus: os.cpus().length, memoryBytes: os.totalmem(), node: process.version,
        git: run("git", ["--version"]).trim(), rg: run("rg", ["--version"]).split(/\r?\n/)[0] }, trials: [] };
    const order = Object.keys(versions);
    for (const version of order) {
      const buildRoot = path.join(scratch, version);
      checkout(product, versions[version], buildRoot);
      assert.equal(JSON.parse(await readFile(path.join(buildRoot, "package.json"))).version, version);
      run(process.execPath, [path.join(product, "node_modules/typescript/bin/tsc"), "-p", path.join(buildRoot, "tsconfig.json")], buildRoot);
    }
    for (let pair = 1; pair <= pairs; pair++) {
      for (const version of (pair % 2 ? order : [...order].reverse())) {
        process.stderr.write(`Pair ${pair}/${pairs}, version ${version}\n`);
        const raw = run(process.execPath, [script, "--trial", corpus, description, path.join(scratch, version, "dist")]);
        results.trials.push({ pair, version, ...JSON.parse(raw) });
      }
    }
    await writeFile(output, JSON.stringify(results, null, 2) + "\n", { flag: "wx" });
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.argv[2] === "--trial") {
  process.stdout.write(JSON.stringify(await trial(process.argv[3], process.argv[4], process.argv[5])));
} else {
  const [corpus, description, output] = process.argv.slice(2);
  if (!corpus || !description || !output) {
    throw new Error("Expected a Git repository, a JSON description of it, and a new output JSON path.");
  }
  await main(path.resolve(corpus), path.resolve(description), path.resolve(output));
}
