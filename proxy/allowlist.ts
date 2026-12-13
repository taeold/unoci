import allowlistConfig from "../allowlist.json" with { type: "json" };
import type { ParsedImageRef } from "./oci.ts";

export interface AllowlistEnv {
  UNOCI_ALLOW_ALL?: string;
  UNOCI_ALLOWLIST?: string;
  UNOCI_BLOCKLIST?: string;
  UNOCI_BLOCKED_DIGESTS?: string;
}

const DOCKER_HUB_ALIASES = new Set(["docker.io", "registry-1.docker.io", "index.docker.io", "mirror.gcr.io"]);

/**
 * Canonicalize any registry/repo identifier (string or ParsedImageRef) into one stable form:
 *   docker.io, registry-1.docker.io, index.docker.io, mirror.gcr.io -> docker.io/<namespace>/<repo>
 *   (inserting `library/` when single-segment, e.g. `docker.io/python` -> `docker.io/library/python`)
 */
export function canonicalRepoId(input: string | { registry: string; repo: string }): string {
  let reg: string;
  let repo: string;
  if (typeof input === "string") {
    const clean = input.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
    const slash = clean.indexOf("/");
    if (slash === -1) {
      return `docker.io/library/${clean}`;
    }
    reg = clean.slice(0, slash);
    repo = clean.slice(slash + 1).replace(/^\/+|\/+$/g, "");
  } else {
    reg = input.registry.trim().toLowerCase();
    repo = input.repo.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
  }
  if (DOCKER_HUB_ALIASES.has(reg)) {
    reg = "docker.io";
    if (repo && !repo.includes("/")) {
      repo = `library/${repo}`;
    }
  }
  return `${reg}/${repo}`;
}

export function isDigestBlocked(hexDigest: string, env: AllowlistEnv): boolean {
  const clean = hexDigest.replace(/^sha256:/, "").toLowerCase();
  if (!clean) return false;
  const extra = (env.UNOCI_BLOCKED_DIGESTS ?? "")
    .split(",")
    .map((s) => s.trim().replace(/^sha256:/, "").toLowerCase())
    .filter(Boolean);
  const all = [
    ...allowlistConfig.blockedDigests.map((d) => d.replace(/^sha256:/, "").toLowerCase()),
    ...extra,
  ];
  return all.includes(clean);
}

export function checkImagePolicy(
  ref: ParsedImageRef,
  env: AllowlistEnv
): { allowed: true; mirrorOnly: boolean; canonicalRepo: string } | { allowed: false; reason: string } {
  const canonicalRepo = canonicalRepoId(ref);
  const isDockerHub = DOCKER_HUB_ALIASES.has(ref.registry.toLowerCase());

  // 1. Always enforce blocklist first across all registry aliases
  const extraBlocked = (env.UNOCI_BLOCKLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(canonicalRepoId);
  const blocked = [...allowlistConfig.blockedImages.map(canonicalRepoId), ...extraBlocked];
  if (blocked.includes(canonicalRepo)) {
    return { allowed: false, reason: `image ${canonicalRepo} has been revoked` };
  }

  // 2. Self-hosted override allows arbitrary registries + direct Docker Hub fallback
  if (env.UNOCI_ALLOW_ALL === "true" || env.UNOCI_ALLOW_ALL === "1") {
    return { allowed: true, mirrorOnly: false, canonicalRepo };
  }

  // 3. Official Docker Hub library/* images route through mirror.gcr.io
  if (allowlistConfig.allowDockerHubMirror && isDockerHub && canonicalRepo.startsWith("docker.io/library/")) {
    return { allowed: true, mirrorOnly: true, canonicalRepo };
  }

  // 4. Exact individual image allowlist only (no org or registry wildcards)
  const extraAllowed = (env.UNOCI_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(canonicalRepoId);
  const allowed = [...allowlistConfig.allowedImages.map(canonicalRepoId), ...extraAllowed];
  if (allowed.includes(canonicalRepo)) {
    return { allowed: true, mirrorOnly: isDockerHub, canonicalRepo };
  }

  return {
    allowed: false,
    reason: `${canonicalRepo} is not on allowlist.json. Open a 1-line PR at https://github.com/taeold/unoci/blob/main/allowlist.json or self-host unoci.`,
  };
}
