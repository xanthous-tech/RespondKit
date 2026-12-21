import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { readFileAtCommit, resolveQualityBaseRef } from "./quality-base-ref.mjs";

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

function listViteConfigs() {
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
  return result.stdout.trim().split("\n").filter(Boolean);
}

function rejectDecreases(allConfigs, base) {
  for (const path of allConfigs) {
    const baselineSource = readFileAtCommit(git, base.commit, path);
    if (!baselineSource) {
      continue;
    }
    const baseline = readCoverageFloors(baselineSource, path);
    if (!baseline) {
      continue;
    }
    const current = readCoverageFloors(readFileSync(resolve(workspaceRoot, path), "utf8"), path);
    if (!current) {
      console.error(`${path}: coverage thresholds were removed (present in ${base.ref}).`);
      process.exitCode = 1;
      continue;
    }
    for (const metric of metrics) {
      if (current[metric] < baseline[metric]) {
        console.error(
          `${path}: ${metric} coverage floor decreased from ${baseline[metric]} to ${current[metric]} (${base.ref} @ ${base.commit.slice(0, 12)}).`,
        );
        process.exitCode = 1;
      }
    }
  }
}

function rejectUncommittedUpdates(coverageConfigs) {
  if (coverageConfigs.length === 0) {
    return;
  }
  const result = git(["diff", "--quiet", "HEAD", "--", ...coverageConfigs]);
  if (result.status === 1) {
    console.error("Coverage updated a floor. Commit the Vite config before pushing.");
    process.exitCode = 1;
  } else if (result.status !== 0) {
    failGit(result);
  }
}

const base = resolveQualityBaseRef(git, ["COVERAGE_BASE_REF", "QUALITY_BASE_REF"]);
const allConfigs = listViteConfigs();
const coverageConfigs = allConfigs.filter((path) =>
  readCoverageFloors(readFileSync(resolve(workspaceRoot, path), "utf8"), path),
);
rejectDecreases(allConfigs, base);
rejectUncommittedUpdates(coverageConfigs);
