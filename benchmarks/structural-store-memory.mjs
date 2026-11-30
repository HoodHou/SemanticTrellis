#!/usr/bin/env node
// Measures how process memory scales with repository size for a structural
// build and for repeated grep, ask, and trace calls.
//
// Usage:
//   npm run build
//   node --expose-gc benchmarks/structural-store-memory.mjs --sizes 20,40,80
//
// Options:
//   --sizes <list>   File counts to measure, one child process per size.
//   --dist <path>    Build output to measure (default: ./dist).
//   --file-kb <n>    Approximate size of each generated C# file (default: 180).
//   --heap-limit <n> Run each measurement with --max-old-space-size=<n> MB.
//   --json           Print one JSON object per size instead of a table.
//
// Each size runs in its own process so one measurement cannot retain memory
// for the next. `heapUsed` is read after a forced garbage collection.
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const megabytes = (bytes) => Number((bytes / (1024 * 1024)).toFixed(1));

function collectedHeap() {
  if (typeof globalThis.gc !== "function") {
    throw new Error("Run this script with node --expose-gc.");
  }
  globalThis.gc();
  globalThis.gc();
  return process.memoryUsage().heapUsed;
}

/** One call-dense C# source file of roughly `targetBytes` bytes. */
function generatedSource(fileIndex, fileCount, targetBytes) {
  const lines = [
    "using System;",
    "",
    `namespace Sample.Module${fileIndex}`,
    "{",
    `    public class Service${fileIndex}`,
    "    {",
    `        private readonly Helper${fileIndex} helper = new Helper${fileIndex}();`,
    "",
  ];
  let size = lines.join("\n").length;
  let method = 0;
  while (size < targetBytes) {
    const other = (fileIndex + method + 1) % fileCount;
    const body = [
      `        public static int Step${fileIndex}_${method}(int value, string label)`,
      "        {",
      "            var total = value + label.Length;",
      `            total += Step${fileIndex}_${method === 0 ? 0 : method - 1}(total, label);`,
      `            total += Service${other}.Step${other}_${method % 40}(total, label);`,
      `            total += Sample.Module${other}.Service${other}.Step${other}_${(method + 7) % 40}(total, label);`,
      `            total += helper.Assist${fileIndex}_${method % 16}(total, label);`,
      `            total += Combine${fileIndex}(total, Math.Max(value, ${method}));`,
      "            Console.WriteLine(label + total.ToString());",
      "            return total;",
      "        }",
      "",
    ];
    for (const line of body) {
      lines.push(line);
      size += line.length + 1;
    }
    method += 1;
  }
  lines.push(
    `        private static int Combine${fileIndex}(int left, int right)`,
    "        {",
    "            return left + right;",
    "        }",
    "    }",
    "",
    `    public class Helper${fileIndex}`,
    "    {",
  );
  for (let assist = 0; assist < 16; assist += 1) {
    lines.push(
      `        public int Assist${fileIndex}_${assist}(int value, string label)`,
      "        {",
      "            return value + label.Length;",
      "        }",
    );
  }
  lines.push("    }", "}", "");
  return lines.join("\n");
}

async function measure(fileCount, distDirectory, fileBytes) {
  const application = await import(
    pathToFileURL(join(distDirectory, "application", "index.js")).href
  );
  const sourceCache = await import(
    pathToFileURL(join(distDirectory, "infrastructure", "source-cache.js")).href
  );
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-memory-"));
  let peakRss = 0;
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 25);
  const takePeak = () => {
    const peak = Math.max(peakRss, process.memoryUsage().rss);
    peakRss = 0;
    return peak;
  };
  try {
    await mkdir(join(root, "src"));
    let sourceBytes = 0;
    for (let index = 0; index < fileCount; index += 1) {
      const source = generatedSource(index, fileCount, fileBytes);
      sourceBytes += source.length;
      await writeFile(join(root, "src", `Service${index}.cs`), source, "utf8");
    }
    await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
    await application.initializeProject(root);

    const heapBefore = collectedHeap();
    let started = performance.now();
    const built = await application.buildStructuralIndex(root);
    const buildMs = performance.now() - started;
    const peakRssBuild = takePeak();
    const heapAfterBuild = collectedHeap();
    const cacheAfterBuild = sourceCache.sourceCacheUsage().characters;

    started = performance.now();
    let grepHits = 0;
    let askHits = 0;
    let traceEdges = 0;
    for (let round = 0; round < 5; round += 1) {
      const grep = await application.grepStructure(root, `Step${round}_`, { limit: 50 });
      grepHits += grep.totalHits;
      const ask = await application.askProject(root, `combine step ${round} total`);
      askHits += ask.hits.length;
      const trace = await application.traceProjectStructure(
        root,
        `Step${round}_3`,
        "incoming",
        2,
      );
      traceEdges += trace.trace.edges.length;
    }
    const queryMs = performance.now() - started;
    const peakRssQueries = takePeak();
    const heapAfterQueries = collectedHeap();
    const cacheAfterQueries = sourceCache.sourceCacheUsage().characters;

    const changedPath = join(root, "src", "Service0.cs");
    await writeFile(
      changedPath,
      `${generatedSource(0, fileCount, fileBytes)}// changed\n`,
      "utf8",
    );
    started = performance.now();
    const incremental = await application.buildStructuralIndex(root);
    const incrementalMs = performance.now() - started;
    const heapAfterIncremental = collectedHeap();
    const peakRssIncremental = takePeak();

    return {
      files: fileCount,
      sourceMb: megabytes(sourceBytes),
      symbols: built.metrics.symbols,
      references: built.metrics.references,
      edges: built.metrics.edges,
      heapBeforeMb: megabytes(heapBefore),
      heapAfterBuildMb: megabytes(heapAfterBuild),
      heapAfterQueriesMb: megabytes(heapAfterQueries),
      heapAfterIncrementalMb: megabytes(heapAfterIncremental),
      sourceCacheAfterBuildMb: megabytes(cacheAfterBuild),
      sourceCacheAfterQueriesMb: megabytes(cacheAfterQueries),
      peakRssMb: megabytes(Math.max(peakRssBuild, peakRssQueries, peakRssIncremental)),
      peakRssBuildMb: megabytes(peakRssBuild),
      peakRssQueriesMb: megabytes(peakRssQueries),
      buildMs: Math.round(buildMs),
      queryMs: Math.round(queryMs),
      incrementalMs: Math.round(incrementalMs),
      incrementalParsedFiles: incremental.metrics.parsedFiles,
      incrementalResolvedFiles: incremental.metrics.resolvedFiles,
      grepHits,
      askHits,
      traceEdges,
    };
  } finally {
    clearInterval(sampler);
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function runChild(fileCount, distDirectory, fileKilobytes, heapLimit) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--expose-gc",
        ...(heapLimit === null ? [] : [`--max-old-space-size=${heapLimit}`]),
        fileURLToPath(import.meta.url),
        "--child",
        String(fileCount),
        "--dist",
        distDirectory,
        "--file-kb",
        String(fileKilobytes),
      ],
      { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Measurement for ${fileCount} files exited with code ${code}.`));
        return;
      }
      resolveResult(JSON.parse(output.trim().split("\n").at(-1)));
    });
  });
}

const distDirectory = resolve(option("--dist", "dist"));
const fileKilobytes = Number(option("--file-kb", "180"));
const heapLimit = option("--heap-limit", null);
const childSize = option("--child", null);

if (childSize !== null) {
  const result = await measure(Number(childSize), distDirectory, fileKilobytes * 1024);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else {
  const sizes = option("--sizes", "20,40,80").split(",").map((value) => Number(value.trim()));
  const results = [];
  for (const size of sizes) {
    results.push(await runChild(size, distDirectory, fileKilobytes, heapLimit));
  }
  if (process.argv.includes("--json")) {
    for (const result of results) process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    console.table(results.map((result) => ({
      files: result.files,
      "source MB": result.sourceMb,
      "heap after build MB": result.heapAfterBuildMb,
      "heap after queries MB": result.heapAfterQueriesMb,
      "source cache MB": result.sourceCacheAfterQueriesMb,
      "peak RSS MB": result.peakRssMb,
      "build ms": result.buildMs,
      "queries ms": result.queryMs,
      "incremental ms": result.incrementalMs,
    })));
  }
}
