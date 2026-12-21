import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const workspaceRoot = resolve(import.meta.dirname, "../..");
const metrics = ["lines", "functions", "branches", "statements"];

function git(args) {
  return spawnSync("git", args, {
    cwd: workspaceRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_PREFIX: "" },
  });
}

function failGit(result) {
  process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

function readCoverageFloors(source, path) {
  const thresholds = source.match(/thresholds:\s*\{(?<body>[\s\S]*?)\n\s*\},/u)?.groups?.body;
  if (!thresholds) {
    return undefined;
  }

  return Object.fromEntries(
    metrics.map((metric) => {
      const value = thresholds.match(new RegExp(`\\b${metric}:\\s*(\\d+(?:\\.\\d+)?)`, "u"))?.[1];
      if (value === undefined) {
        throw new Error(`${path}: coverage threshold is missing ${metric}`);
      }
      return [metric, Number(value)];
    }),
  );
}

function listCoverageConfigs() {
  const result = git([
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "*vite.config.ts",
    "*vitest.config.ts",
  ]);
  if (result.status !== 0) {
    failGit(result);
  }
  return result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .filter((path) => readCoverageFloors(readFileSync(resolve(workspaceRoot, path), "utf8"), path));
}

function resolveBaseRef() {
  if (process.env.COVERAGE_BASE_REF) {
    return process.env.COVERAGE_BASE_REF;
  }
  const result = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function readAtRevision(revision, path) {
  const result = git(["show", `${revision}:${path}`]);
  return result.status === 0 ? result.stdout : undefined;
}

function rejectDecreases(configs, baseRef) {
  if (!baseRef) {
    return;
  }

  for (const path of configs) {
    const baselineSource = readAtRevision(baseRef, path);
    if (!baselineSource) {
      continue;
    }
    const baseline = readCoverageFloors(baselineSource, path);
    const current = readCoverageFloors(readFileSync(resolve(workspaceRoot, path), "utf8"), path);
    if (!baseline || !current) {
      continue;
    }
    for (const metric of metrics) {
      if (current[metric] < baseline[metric]) {
        console.error(
          `${path}: ${metric} coverage floor decreased from ${baseline[metric]} to ${current[metric]} (${baseRef}).`,
        );
        process.exitCode = 1;
      }
    }
  }
}

function rejectUncommittedUpdates(configs) {
  if (configs.length === 0) {
    return;
  }
  const result = git(["diff", "--quiet", "HEAD", "--", ...configs]);
  if (result.status === 1) {
    console.error("Coverage updated a floor. Commit the Vite config before pushing.");
    process.exitCode = 1;
  } else if (result.status !== 0) {
    failGit(result);
  }
}

const configs = listCoverageConfigs();
rejectDecreases(configs, resolveBaseRef());
rejectUncommittedUpdates(configs);
