import fs from "node:fs";
import path from "node:path";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, loadKernelModule } from "unkernel/node";
import { getCacheDir } from "./image.mjs";

let cachedKernelModulePromise = null;

export async function getKernelModule() {
  if (!cachedKernelModulePromise) {
    cachedKernelModulePromise = loadKernelModule(bundledKernelUrl);
  }
  return cachedKernelModulePromise;
}

export function volumeNameValid(name) {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name);
}

export function getVolumesDir(cacheDir) {
  return path.join(getCacheDir(cacheDir), "volumes");
}

export function getVolumePath(name, cacheDir) {
  if (!volumeNameValid(name)) {
    throw new Error(`Invalid volume name "${name}" (use letters, numbers, _, ., -)`);
  }
  return path.join(getVolumesDir(cacheDir), `${name}.img`);
}

function crc32c(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let b = 0; b < 8; b++) crc = (crc & 1) ? ((crc >>> 1) ^ 0x82f63b78) : (crc >>> 1);
  }
  return crc >>> 0;
}

// Relabel unkernel's datadisk template from "kwdata" so unkernel's /init
// does not auto-mount user named volumes on /data as the root overlayfs store.
function relabelExt4Volume(imgPath, label = "unocivol") {
  const fd = fs.openSync(imgPath, "r+");
  try {
    const sb = Buffer.alloc(1024);
    fs.readSync(fd, sb, 0, 1024, 1024);
    if (sb.readUInt16LE(0x38) !== 0xef53) return;
    sb.fill(0, 0x78, 0x88);
    Buffer.from(label, "utf8").subarray(0, 16).copy(sb, 0x78);
    if (sb.readUInt32LE(0x64) & 0x400) {
      sb.writeUInt32LE(crc32c(sb.subarray(0, 0x3fc)), 0x3fc);
    }
    fs.writeSync(fd, sb, 0, 1024, 1024);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Ensure a Docker named volume exists as a sparse ext4 disk image.
 * Uses unkernel's bundled pre-formatted ext4 template — zero host tools required
 * on macOS, Windows, or Linux (~2.1 MiB on disk until data is written).
 */
export async function ensureVolume(name, cacheDir) {
  const dir = getVolumesDir(cacheDir);
  fs.mkdirSync(dir, { recursive: true });
  const imgPath = getVolumePath(name, cacheDir);
  if (!fs.existsSync(imgPath)) {
    const mod = await getKernelModule();
    const { datadisk } = bundledBoot(mod);
    const tmp = `${imgPath}.${process.pid}.tmp`;
    try {
      await createImageFromKwsparse(tmp, datadisk);
      relabelExt4Volume(tmp, "unocivol");
      fs.renameSync(tmp, imgPath);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      // Race with another worker creating the same volume
      if (!fs.existsSync(imgPath)) throw err;
    }
  }
  return imgPath;
}

export function listVolumes(cacheDir) {
  const dir = getVolumesDir(cacheDir);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(".img")) continue;
    const name = entry.slice(0, -4);
    const full = path.join(dir, entry);
    try {
      const st = fs.statSync(full);
      const diskBytes = typeof st.blocks === "number" ? st.blocks * 512 : st.size;
      out.push({ name, path: full, diskBytes, virtualBytes: st.size, mtime: st.mtime });
    } catch {}
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function removeVolume(name, cacheDir) {
  const imgPath = getVolumePath(name, cacheDir);
  if (!fs.existsSync(imgPath)) return false;
  fs.rmSync(imgPath, { force: true });
  fs.rmSync(`${imgPath}.kwsnap`, { force: true });
  return true;
}
