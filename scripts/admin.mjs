#!/usr/bin/env node
/**
 * unoci admin CLI — zero-server audit & instant takedown using `cf` CLI + R2.
 *
 * Usage:
 *   node scripts/admin.mjs audit
 *   node scripts/admin.mjs takedown <registry/repo>   (e.g. ghcr.io/bad-owner/bad-app)
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const CF = process.env.CF_BIN || "cf";
const BUCKET = process.env.UNOCI_BUCKET || "unoci-layers";
const ALLOWLIST_PATH = resolve(import.meta.dirname, "../allowlist.json");

function cfJson(args) {
  const out = execFileSync(CF, [...args, "-q"], { encoding: "utf8" });
  const start = out.search(/[\[{]/);
  if (start === -1) return null;
  return JSON.parse(out.slice(start));
}

function listAllObjects(prefix) {
  const objects = [];
  let cursor = undefined;
  for (;;) {
    const args = ["r2", "objects", "list", "--bucket-name", BUCKET, "--prefix", prefix, "--per-page", "1000"];
    if (cursor) args.push("--cursor", cursor);
    const res = cfJson(args);
    const batch = Array.isArray(res) ? res : res?.objects ?? res?.result ?? [];
    for (const obj of batch) objects.push(obj);
    const nextCursor = res?.result_info?.cursor || res?.cursor;
    const truncated = res?.truncated ?? Boolean(nextCursor && batch.length > 0);
    if (!truncated || !nextCursor) break;
    cursor = nextCursor;
  }
  return objects;
}

function deleteObject(key) {
  execFileSync(CF, ["r2", "objects", "delete", key, "--bucket-name", BUCKET, "-f", "-q"], {
    encoding: "utf8",
  });
}

function cmdAudit() {
  const audits = listAllObjects("audit/repos/");
  const images = listAllObjects("images/");
  const imageMeta = listAllObjects("image-meta/");
  const layerData = listAllObjects("layer-data/");
  const layerMeta = listAllObjects("layer-meta/");

  const sumBytes = (list) => list.reduce((s, o) => s + (o.size || 0), 0);
  const blobSizeByHex = new Map();
  for (const obj of imageMeta) {
    const m = obj.key.match(/^image-meta\/([a-f0-9]{64})\.meta$/);
    if (m) {
      blobSizeByHex.set(m[1], (blobSizeByHex.get(m[1]) || 0) + (obj.size || 0));
    }
  }

  const byRepo = new Map();
  for (const obj of audits) {
    const rest = obj.key.slice("audit/repos/".length);
    const lastSlash = rest.lastIndexOf("/");
    if (lastSlash === -1) continue;
    const repo = rest.slice(0, lastSlash);
    const hex = rest.slice(lastSlash + 1).replace(/\.json$/, "");
    const entry = byRepo.get(repo) || { items: [], bytes: 0 };
    const sz = blobSizeByHex.get(hex) || 0;
    entry.items.push({ hex, sz, key: obj.key });
    entry.bytes += sz;
    byRepo.set(repo, entry);
  }

  const sharedBytes = sumBytes(layerData) + sumBytes(layerMeta);
  const imageMetaBytes = sumBytes(images) + sumBytes(imageMeta);
  const totalBytes = sharedBytes + imageMetaBytes;

  console.log(`Bucket: ${BUCKET}`);
  console.log(
    `Total cached: ${(totalBytes / 1048576).toFixed(2)} MiB ` +
      `(${images.length} virtual images / ${(imageMetaBytes / 1048576).toFixed(2)} MiB meta, ` +
      `${layerData.length} shared layer-data / ${(sharedBytes / 1048576).toFixed(2)} MiB)`
  );
  console.log(`Tracked repos (${byRepo.size}):`);
  const sorted = [...byRepo.entries()].sort((a, b) => b[1].items.length - a[1].items.length);
  for (const [repo, info] of sorted) {
    console.log(`  ${repo.padEnd(48)} ${String(info.items.length).padStart(3)} records   ${(info.bytes / 1048576).toFixed(2).padStart(8)} MiB (excl. shared layers)`);
  }
}

const DOCKER_HUB_ALIASES = new Set(["docker.io", "registry-1.docker.io", "index.docker.io", "mirror.gcr.io"]);

function canonicalRepoId(raw) {
  const clean = raw.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
  const slash = clean.indexOf("/");
  if (slash === -1) return `docker.io/library/${clean}`;
  let reg = clean.slice(0, slash);
  let repo = clean.slice(slash + 1).replace(/^\/+|\/+$/g, "");
  if (DOCKER_HUB_ALIASES.has(reg)) {
    reg = "docker.io";
    if (repo && !repo.includes("/")) repo = `library/${repo}`;
  }
  return `${reg}/${repo}`;
}

function cmdTakedown(target) {
  if (!target) {
    console.error("Usage: node scripts/admin.mjs takedown <registry/repo>");
    process.exit(1);
  }
  const cleanTarget = canonicalRepoId(target);
  const prefixes = [`audit/repos/${cleanTarget}/`];
  if (cleanTarget.startsWith("docker.io/")) {
    const sub = cleanTarget.slice("docker.io/".length);
    prefixes.push(`audit/repos/mirror.gcr.io/${sub}/`);
    prefixes.push(`audit/repos/registry-1.docker.io/${sub}/`);
  }
  const matches = prefixes.flatMap((p) => listAllObjects(p));

  const digests = new Set();
  for (const obj of matches) {
    const m = obj.key.match(/\/([a-f0-9]{64})\.json$/);
    if (m) digests.add(m[1]);
  }

  console.log(`Found ${matches.length} audit records (${digests.size} unique digests) for ${cleanTarget}`);
  for (const hex of digests) {
    for (const blobKey of [`images/${hex}.json`, `image-meta/${hex}.meta`]) {
      try {
        deleteObject(blobKey);
        console.log(`  deleted ${blobKey}`);
      } catch {
        // absent
      }
    }
  }
  for (const obj of matches) {
    deleteObject(obj.key);
    console.log(`  deleted ${obj.key}`);
  }

  // Update allowlist.json: add to blockedImages + blockedDigests, prune from allowedImages
  const cfg = JSON.parse(readFileSync(ALLOWLIST_PATH, "utf8"));
  cfg.allowedImages = (cfg.allowedImages || []).filter((p) => canonicalRepoId(p) !== cleanTarget);
  cfg.blockedImages = Array.from(new Set([...(cfg.blockedImages || []).map(canonicalRepoId), cleanTarget]));
  cfg.blockedDigests = Array.from(new Set([...(cfg.blockedDigests || []), ...digests]));
  writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(cfg, null, 2)}\n`);

  console.log(`\nUpdated ${ALLOWLIST_PATH} with blockedImages + ${digests.size} blockedDigests.`);
  console.log("Run `cd worker && cf deploy --provision=false` to immediately return HTTP 451 across all edge POPs.");
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "audit") {
  cmdAudit();
} else if (cmd === "takedown") {
  cmdTakedown(arg);
} else {
  console.error("Usage: node scripts/admin.mjs <audit | takedown <registry/repo>>");
  process.exit(1);
}
