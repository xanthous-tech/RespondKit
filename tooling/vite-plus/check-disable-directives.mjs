import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";

import { effectDiagnosticDirective } from "./project-plugin.mjs";

const defaultRoot = resolve(import.meta.dirname, "../..");
const sourceExtensions = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const ignoredSegments = [
  "/.source/",
  "/.output/",
  "/.tanstack/",
  "/.wrangler/",
  "/artifacts/",
  "/build/",
  "/coverage/",
  "/dist/",
  "/dist-ssr/",
  "/node_modules/",
];
const ignoredBasenames = new Set(["worker-configuration.d.ts"]);
const directiveMention = /(?:oxlint|eslint)-(?:disable|enable)/gu;
const allowedDirectiveLine =
  /^\s*(?:\{\s*)?(?:\/\/|\/\*)\s*(?:oxlint|eslint)-disable-next-line\s+[@A-Za-z][^\s,]*\s+-{2,}\s+(?<reason>.*)$/u;
const coverageIgnoreMention =
  /\b(?:(?:v8|c8|istanbul|node:coverage)\s+ignore|node:coverage\s+disable)\b/gu;

function readOptions(args) {
  let root = defaultRoot;
  let staged = false;
  const paths = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--staged") {
      staged = true;
      continue;
    }
    if (argument === "--root" && args[index + 1]) {
      root = resolve(args[index + 1]);
      index += 1;
      continue;
    }
    if (argument === "--") {
      paths.push(...args.slice(index + 1));
      break;
    }
    if (argument.startsWith("--")) {
      console.error(
        "Usage: node tooling/vite-plus/check-disable-directives.mjs [--root <workspace>] [--staged] [--] [paths...]",
      );
      process.exit(2);
    }
    paths.push(argument);
  }

  return { paths, root, staged };
}

const options = readOptions(process.argv.slice(2));
const { root } = options;

function git(args, encoding = "utf8") {
  return spawnSync("git", args, {
    cwd: root,
    encoding,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function readRepositoryPrefix() {
  const result = git(["rev-parse", "--show-prefix"]);
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
  return result.stdout.trim();
}

const repositoryPrefix = options.staged ? readRepositoryPrefix() : "";

function isIgnored(path) {
  const workspacePath = `/${relative(root, path).replaceAll("\\", "/")}`;
  const basename = workspacePath.slice(workspacePath.lastIndexOf("/") + 1);
  return (
    workspacePath.includes(".gen.") ||
    ignoredBasenames.has(basename) ||
    ignoredSegments.some((segment) => workspacePath.includes(segment))
  );
}

function collectDirectory(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = resolve(path, entry.name);
    return entry.isDirectory() ? collectDirectory(child) : [child];
  });
}

function collectArguments(arguments_) {
  return arguments_.flatMap((argument) => {
    const path = resolve(root, argument);
    if (!existsSync(path)) {
      return [];
    }
    return statSync(path).isDirectory() ? collectDirectory(path) : [path];
  });
}

function collectWorkspaceFiles() {
  const args = options.staged
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z", "--"]
    : ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
  const result = git(args, "buffer");
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
  return result.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((path) => resolve(root, path));
}

function isAllowedDirectiveLine(line) {
  const reason = allowedDirectiveLine.exec(line)?.groups?.reason;
  if (reason === undefined) {
    return false;
  }
  return reason.replace(/\*\/\s*\}?\s*$/u, "").trim().length > 0;
}

function lineViolations(source) {
  const violations = [];
  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    const mentions = line.match(directiveMention)?.length ?? 0;
    if (
      effectDiagnosticDirective.test(line) ||
      mentions > 1 ||
      (mentions === 1 && !isAllowedDirectiveLine(line))
    ) {
      violations.push({ line: index + 1, rule: "require-targeted-disable" });
    }
  }
  for (const match of source.matchAll(coverageIgnoreMention)) {
    const line = source.slice(0, match.index).split("\n").length;
    violations.push({ line, rule: "no-coverage-ignore" });
  }
  return violations;
}

function readIndexSource(path) {
  const workspacePath = relative(root, path).replaceAll("\\", "/");
  const result = git(["show", `:${repositoryPrefix}${workspacePath}`]);
  return result.status === 0 ? result.stdout : undefined;
}

function collectRequestedFiles(requestedPaths) {
  if (requestedPaths.length === 0) {
    return collectWorkspaceFiles();
  }
  if (options.staged) {
    return requestedPaths.map((path) => resolve(root, path));
  }
  return collectArguments(requestedPaths);
}

const collectedFiles = collectRequestedFiles(options.paths);
const files = collectedFiles
  .filter(
    (path) =>
      (options.staged || existsSync(path)) &&
      sourceExtensions.has(extname(path)) &&
      !isIgnored(path),
  )
  .sort((left, right) => left.localeCompare(right));

const messages = {
  "require-targeted-disable":
    "Use one rule-specific disable-next-line directive with an explanation.",
  "no-coverage-ignore": "Coverage-ignore comments are not allowed. Test the code, or remove it.",
};

let failed = false;
for (const path of files) {
  const source = options.staged ? readIndexSource(path) : readFileSync(path, "utf8");
  if (source === undefined) {
    continue;
  }
  for (const { line, rule } of lineViolations(source)) {
    console.error(`${relative(root, path)}:${line}:1: error project(${rule}): ${messages[rule]}`);
    failed = true;
  }
}

process.exitCode = failed ? 1 : 0;
