function verifyCommit(git, ref) {
  const result = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function mergeBaseWith(git, ref) {
  const result = git(["merge-base", "HEAD", ref]);
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function configuredBaseRef(envNames) {
  for (const name of envNames) {
    const value = process.env[name]?.trim();
    if (value) {
      return { name, value };
    }
  }
  return undefined;
}

export function resolveQualityBaseRef(git, envNames) {
  const configured = configuredBaseRef(envNames);
  if (configured) {
    const commit = verifyCommit(git, configured.value);
    if (!commit) {
      throw new Error(
        `${configured.name}="${configured.value}" could not be resolved to a git commit.`,
      );
    }
    return { ref: configured.value, commit };
  }

  const candidates = ["origin/main", "main", "origin/HEAD"];
  for (const candidate of candidates) {
    const commit = mergeBaseWith(git, candidate);
    if (commit) {
      return { ref: candidate, commit };
    }
  }

  throw new Error(
    `Could not resolve a merge-base commit from ${candidates.join(", ")}. Fetch the default branch or set ${envNames[0]}.`,
  );
}

export function readFileAtCommit(git, commit, relativePath) {
  const exists = git(["cat-file", "-e", `${commit}:${relativePath}`]);
  if (exists.status !== 0) {
    return undefined;
  }
  const result = git(["show", `${commit}:${relativePath}`]);
  if (result.status !== 0) {
    throw new Error(
      `Could not read ${relativePath} at ${commit}: ${result.stderr.trim() || `exit ${result.status}`}`,
    );
  }
  return result.stdout;
}
