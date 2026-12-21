import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { readFileAtCommit, resolveQualityBaseRef } from "./quality-base-ref.mjs";

const workspaceRoot = resolve(import.meta.dirname, "../..");
const baselinePath = resolve(import.meta.dirname, "crap-baseline.json");
const threshold = 20;
const packages = [
  { path: "packages/protocol", strict: true },
  { path: "packages/workspaces", strict: false },
  { path: "packages/conversations", strict: false },
  { path: "apps/api", strict: false },
];

function git(args) {
  return spawnSync("git", args, {
    cwd: workspaceRoot,
    encoding: "utf8",
    env: { ...process.env, GIT_PREFIX: "" },
  });
}

function analyze(packagePath) {
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "crap-typescript",
      "--package-manager",
      "pnpm",
      "--test-runner",
      "vitest",
      "--format",
      "json",
      "--output",
      "coverage/crap.json",
      "--threshold",
      String(threshold),
    ],
    { cwd: resolve(workspaceRoot, packagePath), encoding: "utf8" },
  );
  if (result.status !== 0 && result.status !== 2) {
    process.stderr.write(result.stderr);
    process.stdout.write(result.stdout);
    throw new Error(`${packagePath}: CRAP analysis failed`);
  }
  return JSON.parse(
    readFileSync(resolve(workspaceRoot, packagePath, "coverage/crap.json"), "utf8"),
  );
}

function duplicateBaseKeys(report) {
  const counts = new Map();
  for (const method of report.methods) {
    const base = `${method.src}::${method.method}`;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([base]) => base));
}

function methodKey(method, duplicates) {
  const base = `${method.src}::${method.method}`;
  return duplicates.has(base) ? `${base}@${method.lineStart}` : base;
}

function validateReport(packagePath, report) {
  const duplicates = duplicateBaseKeys(report);
  const keys = new Set();
  let attributedCount = 0;
  for (const method of report.methods) {
    const key = methodKey(method, duplicates);
    if (keys.has(key)) {
      throw new Error(`${packagePath}: duplicate CRAP method key ${key}`);
    }
    keys.add(key);
    if (method.status === "skipped") {
      continue;
    }
    if (!Number.isFinite(method.crap) || !Number.isFinite(method.cov)) {
      throw new Error(`${packagePath}: CRAP coverage could not be attributed to ${key}`);
    }
    attributedCount += 1;
  }
  if (attributedCount === 0) {
    throw new Error(`${packagePath}: CRAP coverage produced no attributed methods`);
  }
}

function readBaseline(source = readFileSync(baselinePath, "utf8")) {
  const baseline = JSON.parse(source);
  if (baseline.threshold !== threshold) {
    throw new Error(`CRAP threshold must remain ${threshold}; found ${baseline.threshold}`);
  }
  return baseline;
}

function failingScores(report) {
  const duplicates = duplicateBaseKeys(report);
  return Object.fromEntries(
    report.methods
      .filter((method) => method.status !== "skipped" && method.crap > threshold)
      .map((method) => [methodKey(method, duplicates), method.crap])
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function freshBaseline(reports) {
  return {
    threshold,
    packages: Object.fromEntries(
      packages.map(({ path, strict }) => [path, strict ? {} : failingScores(reports.get(path))]),
    ),
  };
}

function maximumScore(report) {
  const scores = report.methods
    .filter((method) => method.status !== "skipped" && Number.isFinite(method.crap))
    .map((method) => method.crap);
  return scores.length === 0 ? 0 : Math.max(...scores);
}

function enforceStrict(packagePath, report) {
  const duplicates = duplicateBaseKeys(report);
  const failures = report.methods.filter(
    (method) => method.status !== "skipped" && method.crap > threshold,
  );
  for (const method of failures) {
    console.error(
      `${packagePath}: ${methodKey(method, duplicates)} has CRAP ${method.crap}, above ${threshold}.`,
    );
  }
  return failures.length === 0;
}

function ratchetPackage(packagePath, report, scores) {
  let passed = true;
  const duplicates = duplicateBaseKeys(report);
  const currentMethods = new Map(
    report.methods.map((method) => [methodKey(method, duplicates), method]),
  );
  const nextScores = {};

  for (const method of report.methods) {
    if (method.status === "skipped" || method.crap <= threshold) {
      continue;
    }
    const key = methodKey(method, duplicates);
    const baselineScore = scores[key];
    if (baselineScore === undefined) {
      console.error(
        `${packagePath}: new CRAP failure ${key} is ${method.crap}, above ${threshold}.`,
      );
      passed = false;
      continue;
    }
    if (method.crap > baselineScore) {
      console.error(`${packagePath}: ${key} increased from ${baselineScore} to ${method.crap}.`);
      passed = false;
    }
    nextScores[key] = Math.min(method.crap, baselineScore);
  }

  for (const key of Object.keys(scores)) {
    const method = currentMethods.get(key);
    if (!method || method.status === "skipped" || method.crap <= threshold) {
      continue;
    }
    nextScores[key] ??= scores[key];
  }

  return {
    passed,
    scores: Object.fromEntries(
      Object.entries(nextScores).sort(([left], [right]) => left.localeCompare(right)),
    ),
  };
}

function rejectBaselineIncreases(baseline, base) {
  const relativePath = "tooling/vite-plus/crap-baseline.json";
  const previousSource = readFileAtCommit(git, base.commit, relativePath);
  if (previousSource === undefined) {
    return true;
  }
  const previous = readBaseline(previousSource);
  let passed = true;
  for (const { path, strict } of packages) {
    if (strict) {
      continue;
    }
    const previousScores = previous.packages[path] ?? {};
    for (const [key, score] of Object.entries(baseline.packages[path] ?? {})) {
      const previousScore = previousScores[key];
      if (previousScore === undefined) {
        console.error(
          `${path}: the CRAP baseline cannot add ${key} at ${score} (${base.ref} @ ${base.commit.slice(0, 12)}).`,
        );
        passed = false;
      } else if (score > previousScore) {
        console.error(
          `${path}: the CRAP baseline for ${key} increased from ${previousScore} to ${score} (${base.ref} @ ${base.commit.slice(0, 12)}).`,
        );
        passed = false;
      }
    }
  }
  return passed;
}

function writeBaseline(baseline) {
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
}

function baselineIsDirty() {
  const result = git(["status", "--porcelain", "--", "tooling/vite-plus/crap-baseline.json"]);
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    throw new Error("Could not inspect the CRAP baseline");
  }
  return Boolean(result.stdout.trim());
}

const base = resolveQualityBaseRef(git, ["CRAP_BASE_REF", "QUALITY_BASE_REF", "COVERAGE_BASE_REF"]);

const reports = new Map();
for (const { path } of packages) {
  const report = analyze(path);
  validateReport(path, report);
  reports.set(path, report);
}

const baselineExists = existsSync(baselinePath);
const baseline = baselineExists ? readBaseline() : freshBaseline(reports);
let passed = true;

for (const { path, strict } of packages) {
  const report = reports.get(path);
  if (strict) {
    passed = enforceStrict(path, report) && passed;
    baseline.packages[path] = {};
    continue;
  }
  const result = ratchetPackage(path, report, baseline.packages[path] ?? {});
  passed = result.passed && passed;
  baseline.packages[path] = result.scores;
}

passed = rejectBaselineIncreases(baseline, base) && passed;

writeBaseline(baseline);
for (const { path } of packages) {
  const report = reports.get(path);
  const failures = report.methods.filter(
    (method) => method.status !== "skipped" && method.crap > threshold,
  ).length;
  console.log(
    `${path}: ${report.methods.length} methods, max CRAP ${maximumScore(report)}, ${failures} above ${threshold}`,
  );
}

if (!baselineExists) {
  console.error("Created the initial CRAP baseline. Commit it before pushing.");
  passed = false;
} else if (baselineIsDirty()) {
  console.error(
    "CRAP scores improved or the baseline changed. Commit the ratcheted baseline before pushing.",
  );
  passed = false;
}

process.exitCode = passed ? 0 : 1;
