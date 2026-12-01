#!/usr/bin/env node
// Measures what the structural freshness probe costs on generated
// repositories, and how soon a long-running process finds a source file
// created in a directory that holds no indexed file.
//
// Usage:
//   npm run build
//   node benchmarks/freshness-probe.mjs --shapes 40+10,450+240,1000+2000
//   node benchmarks/freshness-probe.mjs --no-git --shapes 40+10,1000+37000
//
// Options:
//   --shapes <list>  Repositories to generate, as <source>+<other> directory
//                    counts. A source directory holds four C# files; another
//                    directory holds three files that cannot be indexed.
//                    Every ten directories share a parent that holds only
//                    subdirectories.
//   --no-git         Generate the repositories without Git, so the index is
//                    built and probed in file-system discovery mode.
//   --dist <path>    Build output to measure (default: ./dist).
//   --rounds <n>     Samples per timing; the median is reported (default: 15).
//   --detect-timeout <ms>
//                    How long to keep reading after a file was created before
//                    it counts as not found (default: 3000).
//   --json           Print one JSON object per shape instead of tables.
//
// Each shape runs in its own process, because the probe remembers what it
// learned about a tree per process. The first table times the file-system
// primitives a stamp can be built from, next to the Git status call. The
// second table times the product probe through `ensureStructuralIndex`.
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const round = (value) => Number(value.toFixed(1));

function median(values) {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

async function timed(rounds, run) {
  const samples = [];
  for (let index = 0; index < rounds; index += 1) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  return round(median(samples));
}

async function statAll(paths) {
  for (let index = 0; index < paths.length; index += 512) {
    await Promise.all(paths.slice(index, index + 512).map((path) => stat(path)));
  }
}

/** Reads every directory below the root except the Git directory. */
async function readTree(root) {
  const pending = [root];
  let directories = 0;
  await new Promise((finished, failed) => {
    let active = 0;
    const pump = () => {
      while (active < 16 && pending.length > 0) {
        const directory = pending.pop();
        active += 1;
        readdir(directory, { withFileTypes: true }).then((entries) => {
          directories += 1;
          for (const entry of entries) {
            if (entry.isDirectory() && entry.name !== ".git" && entry.name !== ".semantic-trellis") {
              pending.push(join(directory, entry.name));
            }
          }
          active -= 1;
          pump();
        }, failed);
      }
      if (active === 0) finished();
    };
    pump();
  });
  return directories;
}

/** Git status as the probe runs it; without Git the call fails, and that is timed. */
async function gitStatus(root) {
  try {
    await execFileAsync(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "-uall"],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
  } catch {
    // Not a Git repository.
  }
}

async function generate(root, sourceDirectories, otherDirectories) {
  const layout = { parents: [join(root, "Assets")], sources: [], others: [], files: [] };
  const total = sourceDirectories + otherDirectories;
  for (let index = 0; index < total; index += 1) {
    const parent = join(root, "Assets", `Module${Math.floor(index / 10)}`);
    if (index % 10 === 0) layout.parents.push(parent);
    // Spread the source directories evenly between the other ones.
    const source = Math.floor((index + 1) * sourceDirectories / total) >
      Math.floor(index * sourceDirectories / total);
    const directory = join(parent, `${source ? "Scripts" : "Art"}${index}`);
    await mkdir(directory, { recursive: true });
    if (source) {
      layout.sources.push(directory);
      for (let file = 0; file < 4; file += 1) {
        const path = join(directory, `Type${index}_${file}.cs`);
        layout.files.push(path);
        await writeFile(
          path,
          `namespace Sample.Module${index}\n{\n    public class Type${index}_${file}\n    {\n` +
            `        public int Value() { return ${file}; }\n    }\n}\n`,
          "utf8",
        );
      }
    } else {
      layout.others.push(directory);
      for (let file = 0; file < 3; file += 1) {
        await writeFile(join(directory, `asset${file}.png`), "not a source file\n", "utf8");
      }
    }
  }
  return layout;
}

async function measure(shape, distDirectory, rounds, withGit, detectTimeout) {
  const [sourceDirectories, otherDirectories] = shape.split("+").map(Number);
  const application = await import(
    pathToFileURL(join(distDirectory, "application", "index.js")).href
  );
  const root = await mkdtemp(join(tmpdir(), "semantic-trellis-freshness-"));
  try {
    const layout = await generate(root, sourceDirectories, otherDirectories);
    const git = (...args) => execFileAsync("git", args, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (withGit) {
      await git("init", "--quiet");
      // Line-ending conversion would print one warning per generated file.
      await git("config", "core.autocrlf", "false");
    }
    await application.initializeProject(root);
    if (withGit) {
      await git("add", "-A");
      await git(
        "-c",
        "user.name=bench",
        "-c",
        "user.email=bench@example.invalid",
        "commit",
        "--quiet",
        "-m",
        "bench",
      );
      // Files written in the same second as the Git index look possibly
      // modified, and Git would hash them again on every status. Refresh the
      // index a second later, as in a repository that was not just committed.
      await sleep(1100);
      await git("status", "--porcelain");
    }
    const built = await application.buildStructuralIndex(root);
    const indexed = [root, ...layout.sources];
    const everything = [root, ...layout.parents, ...layout.sources, ...layout.others];

    const primitives = {
      gitStatusMs: await timed(rounds, () => gitStatus(root)),
      statIndexedFilesMs: await timed(rounds, () => statAll(layout.files)),
      statIndexedDirectoriesMs: await timed(rounds, () => statAll(indexed)),
      statWithAncestorsMs: await timed(rounds, () => statAll([...indexed, ...layout.parents])),
      statEveryDirectoryMs: await timed(rounds, () => statAll(everything)),
      readEveryDirectoryMs: await timed(rounds, () => readTree(root)),
    };

    const probe = () => application.ensureStructuralIndex(root, false, true);
    let started = performance.now();
    await probe();
    const firstProbeMs = round(performance.now() - started);
    const warmProbeMs = await timed(rounds, probe);
    // The same read without the freshness probe, for comparison.
    const unprobedReadMs = await timed(
      rounds,
      () => application.ensureStructuralIndex(root, false, false),
    );

    // A source file in a directory that holds only subdirectories, one of
    // them with indexed files, then one in a directory that holds only files
    // that cannot be indexed. Each is read until the index holds it; the
    // time includes the refresh.
    const found = [];
    for (const directory of [dirname(layout.sources[0]), layout.others[0]]) {
      await writeFile(join(directory, "Added.cs"), "public class Added { }\n", "utf8");
      const created = performance.now();
      let foundAfter = null;
      while (foundAfter === null && performance.now() - created <= detectTimeout) {
        const result = await probe();
        if (result.metrics.parsedFiles > 0) foundAfter = round(performance.now() - created);
        else await sleep(100);
      }
      found.push(foundAfter);
      // The next probe confirms the refreshed index.
      await probe();
    }
    const warmAfterChangeMs = await timed(rounds, probe);

    return {
      shape,
      discoveryMode: built.metrics.discoveryMode,
      files: built.metrics.filesSupported,
      directories: await readTree(root),
      ...primitives,
      firstProbeMs,
      warmProbeMs,
      unprobedReadMs,
      warmAfterChangeMs,
      foundBesideSubdirectoriesMs: found[0],
      foundBesideOtherFilesMs: found[1],
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function runChild(shape, distDirectory, rounds, withGit, detectTimeout) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        "--child",
        shape,
        "--dist",
        distDirectory,
        "--rounds",
        String(rounds),
        "--detect-timeout",
        String(detectTimeout),
        ...(withGit ? [] : ["--no-git"]),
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
        reject(new Error(`Measurement for ${shape} exited with code ${code}.`));
        return;
      }
      resolveResult(JSON.parse(output.trim().split("\n").at(-1)));
    });
  });
}

const distDirectory = resolve(option("--dist", "dist"));
const rounds = Number(option("--rounds", "15"));
const detectTimeout = Number(option("--detect-timeout", "3000"));
const withGit = !process.argv.includes("--no-git");
const childShape = option("--child", null);

if (childShape !== null) {
  const result = await measure(childShape, distDirectory, rounds, withGit, detectTimeout);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} else {
  const shapes = option("--shapes", "40+10,450+240,1000+2000").split(",").map((value) => value.trim());
  const results = [];
  for (const shape of shapes) {
    results.push(await runChild(shape, distDirectory, rounds, withGit, detectTimeout));
  }
  if (process.argv.includes("--json")) {
    for (const result of results) process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    const foundAfter = (value) => (value === null ? "not found" : value);
    console.table(results.map((result) => ({
      shape: result.shape,
      mode: result.discoveryMode,
      files: result.files,
      directories: result.directories,
      "git status ms": result.gitStatusMs,
      "stat files ms": result.statIndexedFilesMs,
      "stat indexed dirs ms": result.statIndexedDirectoriesMs,
      "+ ancestors ms": result.statWithAncestorsMs,
      "stat every dir ms": result.statEveryDirectoryMs,
      "read every dir ms": result.readEveryDirectoryMs,
    })));
    console.table(results.map((result) => ({
      shape: result.shape,
      "first probe ms": result.firstProbeMs,
      "warm probe ms": result.warmProbeMs,
      "read without probe ms": result.unprobedReadMs,
      "warm after change ms": result.warmAfterChangeMs,
      "found beside subdirectories ms": foundAfter(result.foundBesideSubdirectoriesMs),
      "found beside other files ms": foundAfter(result.foundBesideOtherFilesMs),
    })));
  }
}
