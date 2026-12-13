import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Bump when the filesystem layout, compression or injected runtime files change.
// Named volumes and Compose project state live outside this disposable namespace.
export const IMAGE_FORMAT = "v1";

export function cacheKey(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function imageDir(root, source) {
  return path.join(root, "images", IMAGE_FORMAT, source);
}

export function writeMetadata(file, meta) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function pullPolicy(opts) {
  const policy = opts.pull ?? (opts.refreshMeta ? "always" : "missing");
  if (!["always", "missing", "never"].includes(policy)) {
    throw new Error(`Unknown pull policy "${policy}". Expected always, missing or never.`);
  }
  return policy;
}

const SUPPORTED_PLATFORMS = new Set([
  "linux/arm64",
  "linux/arm64/v8",
  "linux/aarch64",
  "arm64",
  "aarch64",
]);

export function validatePlatform(platform) {
  if (platform === undefined || platform === null || platform === "") return;
  const norm = String(platform).trim().toLowerCase();
  if (!SUPPORTED_PLATFORMS.has(norm)) {
    throw new Error(`Unsupported platform "${platform}": unoci runs linux/arm64 images only.`);
  }
}

function splitCanonical(canonical) {
  let repo = String(canonical || "");
  let tag = "<none>";
  const at = repo.indexOf("@");
  if (at !== -1) {
    repo = repo.slice(0, at);
  } else {
    const lastSlash = repo.lastIndexOf("/");
    const colon = repo.indexOf(":", lastSlash + 1);
    if (colon !== -1) {
      tag = repo.slice(colon + 1);
      repo = repo.slice(0, colon);
    }
  }
  if (repo.startsWith("docker.io/library/")) repo = repo.slice("docker.io/library/".length);
  else if (repo.startsWith("docker.io/")) repo = repo.slice("docker.io/".length);
  return { repository: repo, tag };
}

export function listImages(cacheDir) {
  const base = path.join(cacheDir, "images", IMAGE_FORMAT);
  if (!fs.existsSync(base)) return [];
  const out = [];
  const seen = new Set();

  const directDir = path.join(base, "direct");
  if (fs.existsSync(directDir)) {
    for (const file of fs.readdirSync(directDir)) {
      if (!file.startsWith("ref-") || !file.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(directDir, file), "utf8"));
        const erofs = path.join(directDir, `${meta.hex}.erofs`);
        if (!meta.canonical || !meta.hex || !fs.existsSync(erofs)) continue;
        const key = `${meta.canonical}@${meta.digest}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const { repository, tag } = splitCanonical(meta.canonical);
        out.push({
          repository,
          tag,
          canonical: meta.canonical,
          digest: meta.digest || `sha256:${meta.hex}`,
          id: meta.hex,
          sizeBytes: meta.totalBytes || fs.statSync(erofs).size,
          source: "direct",
          metaFile: path.join(directDir, file),
          erofsPath: erofs,
        });
      } catch {}
    }
  }

  for (const entry of fs.readdirSync(base)) {
    if (entry === "direct") continue;
    const metaDir = path.join(base, entry, "meta");
    if (!fs.existsSync(metaDir)) continue;
    for (const file of fs.readdirSync(metaDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(metaDir, file), "utf8"));
        if (!meta.canonical || !meta.hex) continue;
        const key = `${meta.canonical}@${meta.digest}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const { repository, tag } = splitCanonical(meta.canonical);
        out.push({
          repository,
          tag,
          canonical: meta.canonical,
          digest: meta.digest || `sha256:${meta.hex}`,
          id: meta.hex,
          sizeBytes: meta.totalBytes || 0,
          source: "remote",
          metaFile: path.join(metaDir, file),
        });
      } catch {}
    }
  }

  return out.sort((a, b) => a.repository.localeCompare(b.repository) || a.tag.localeCompare(b.tag));
}

export function removeImage(ref, canonical, cacheDir) {
  const images = listImages(cacheDir);
  const needle = String(ref || "").trim();
  const cleanId = needle.replace(/^sha256:/, "");
  const matches = images.filter(
    (img) =>
      img.canonical === canonical ||
      `${img.repository}:${img.tag}` === needle ||
      img.id === cleanId ||
      (cleanId.length >= 4 && img.id.startsWith(cleanId)),
  );
  if (!matches.length) return [];

  const removed = [];
  const candidateHexes = new Set();
  for (const img of matches) {
    fs.rmSync(img.metaFile, { force: true });
    removed.push(img);
    if (img.source === "direct") candidateHexes.add(img.id);
  }

  // Delete .erofs blobs no longer referenced by any remaining ref-*.json
  const remainingHexes = new Set(
    listImages(cacheDir)
      .filter((img) => img.source === "direct")
      .map((img) => img.id),
  );
  const directDir = imageDir(cacheDir, "direct");
  for (const hex of candidateHexes) {
    if (!remainingHexes.has(hex)) {
      fs.rmSync(path.join(directDir, `${hex}.erofs`), { force: true });
    }
  }
  return removed;
}
