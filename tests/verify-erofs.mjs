import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as crypto from "node:crypto";
import * as zlib from "node:zlib";
import { createRequire } from "node:module";
import { FsStorage } from "../proxy/storage/fs.ts";
import { handleUnociRequest } from "../proxy/core.ts";

const WASM_PATH = resolve(import.meta.dir, "../target/wasm32-unknown-unknown/release/unoci.wasm");

const work = mkdtempSync(join(tmpdir(), "unoci-verify-"));
try {
  // Layer 1: regular files, multi-block 100 KiB file, nested dirs, symlink, hardlink, executable
  const l1 = join(work, "l1");
  mkdirSync(join(l1, "dir/sub"), { recursive: true });
  mkdirSync(join(l1, "opaque-dir"), { recursive: true });
  writeFileSync(join(l1, "hello.txt"), "hello from unoci.wasm!\n");
  writeFileSync(join(l1, "empty.txt"), "");
  writeFileSync(join(l1, "delete-me.txt"), "should vanish via .wh. whiteout\n");
  writeFileSync(join(l1, "opaque-dir/stale.txt"), "should vanish via .wh..wh..opq\n");
  writeFileSync(join(l1, "dir/sub/big.bin"), Buffer.alloc(100_000, 0x5a));
  const unaligned9k = Buffer.from("line-0123456789-hello-erofs-lz4!\n".repeat(300)).subarray(0, 9216);
  writeFileSync(join(l1, "dir/sub/unaligned9k.txt"), unaligned9k);
  const random16k = crypto.randomBytes(16384);
  writeFileSync(join(l1, "dir/sub/random16k.bin"), random16k);
  const mixed90k = Buffer.concat([
    Buffer.from("compressible-head-chunk-".repeat(1200)).subarray(0, 28672),
    crypto.randomBytes(16384),
    Buffer.from("compressible-tail-chunk-".repeat(2000)).subarray(0, 45056),
  ]);
  writeFileSync(join(l1, "dir/sub/mixed90k.bin"), mixed90k);
  const mid64k = Buffer.concat([crypto.randomBytes(36 * 1024), Buffer.alloc(28 * 1024, 0x41)]);
  writeFileSync(join(l1, "dir/sub/mid64k.bin"), mid64k);
  symlinkSync("hello.txt", join(l1, "sym.txt"));
  linkSync(join(l1, "hello.txt"), join(l1, "hard.txt"));

  const l1Tar = join(work, "l1.tar");
  execFileSync("tar", ["-cf", l1Tar, "-C", l1, "."]);

  // Layer 2: OCI whiteouts (.wh.delete-me.txt + opaque-dir/.wh..wh..opq) + replacement file
  const l2 = join(work, "l2");
  mkdirSync(join(l2, "opaque-dir"), { recursive: true });
  writeFileSync(join(l2, ".wh.delete-me.txt"), "");
  writeFileSync(join(l2, "opaque-dir/.wh..wh..opq"), "");
  writeFileSync(join(l2, "opaque-dir/fresh.txt"), "fresh after opaque whiteout!\n");
  writeFileSync(join(l2, "added.txt"), "from layer 2\n");

  const l2Tar = join(work, "l2.tar");
  execFileSync("tar", ["-cf", l2Tar, "-C", l2, "."]);

  const l1TarBytes = readFileSync(l1Tar);
  const l2TarBytes = readFileSync(l2Tar);
  const wasmBytes = readFileSync(WASM_PATH);

  // Build a VIRTUAL EXTENT-STITCHED EROFS via handleUnociRequest (shared layer-data/ + image-meta/ + 1 MiB gaps!)
  const l1Gz = zlib.gzipSync(l1TarBytes);
  const l2Gz = zlib.gzipSync(l2TarBytes);
  const l1Digest = "sha256:" + crypto.createHash("sha256").update(l1Gz).digest("hex");
  const l2Digest = "sha256:" + crypto.createHash("sha256").update(l2Gz).digest("hex");
  const cfgBytes = Buffer.from(JSON.stringify({ architecture: "arm64", os: "linux", config: { Env: ["FOO=bar"] } }));
  const cfgDigest = "sha256:" + crypto.createHash("sha256").update(cfgBytes).digest("hex");
  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      config: { digest: cfgDigest, size: cfgBytes.length },
      layers: [
        { digest: l1Digest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: l1Gz.length },
        { digest: l2Digest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: l2Gz.length },
      ],
    })
  );
  const manifestDigest = "sha256:" + crypto.createHash("sha256").update(manifestBytes).digest("hex");
  const storageDir = join(work, "store");
  mkdirSync(storageDir, { recursive: true });
  const virtualRes = await handleUnociRequest(new Request("https://unoci.dev/v0/ghcr.io/test/stitched:latest"), {
    storage: new FsStorage(storageDir),
    wasmModule: wasmBytes,
    config: { UNOCI_ALLOW_ALL: "true" },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith("/manifests/latest")) {
        return new Response(manifestBytes, { status: 200, headers: { "docker-content-digest": manifestDigest } });
      }
      if (u.endsWith(`/blobs/${cfgDigest}`)) return new Response(cfgBytes, { status: 200 });
      if (u.endsWith(`/blobs/${l1Digest}`)) return new Response(l1Gz, { status: 200 });
      if (u.endsWith(`/blobs/${l2Digest}`)) return new Response(l2Gz, { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(virtualRes.status, 200, "virtual stitched image request must succeed");
  const stitchedBytes = new Uint8Array(await virtualRes.arrayBuffer());
  const imgStitched = join(work, "stitched.erofs");
  writeFileSync(imgStitched, stitchedBytes);
  console.log("Virtual stitched EROFS size:", stitchedBytes.byteLength, "bytes");

  // Run host fsck.erofs --extract on stitched.erofs
  const fsckOut = join(work, "fsck-extract");
  execFileSync("fsck.erofs", [`--extract=${fsckOut}`, imgStitched], { stdio: "inherit" });
  const bigBuf = Buffer.alloc(100_000, 0x5a);
  assert.deepEqual(readFileSync(join(fsckOut, "dir/sub/big.bin")), bigBuf, "fsck big.bin mismatch");
  assert.deepEqual(readFileSync(join(fsckOut, "dir/sub/unaligned9k.txt")), unaligned9k, "fsck unaligned9k mismatch");
  assert.deepEqual(readFileSync(join(fsckOut, "dir/sub/random16k.bin")), random16k, "fsck random16k mismatch");
  assert.deepEqual(readFileSync(join(fsckOut, "dir/sub/mixed90k.bin")), mixed90k, "fsck mixed90k mismatch");
  assert.deepEqual(readFileSync(join(fsckOut, "dir/sub/mid64k.bin")), mid64k, "fsck mid64k mismatch");
  console.log("Host fsck.erofs --extract verified byte-exact LZ4 BIG_PCLUSTER decompression!");

  if (!process.argv.includes("--host-only")) await verifyGuest();

  async function verifyGuest() {
    const cli = createRequire(new URL("../cli/package.json", import.meta.url));
    const { createKernel, fetchDistro, FileDisk } = await import(cli.resolve("unkernel/node"));
    const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

    // Mount virtual stitched LZ4 EROFS inside REAL Linux 7 unkernel!
    const alpine = await fetchDistro("alpine");
    const vm = await createKernel({
      distro: alpine,
      disks: [new FileDisk(imgStitched, { readOnly: true })],
      net: false,
      memoryMiB: 256,
    });

    try {
      const check = `
set -e
sudo mkdir -p /mnt/stitched
sudo mount -t erofs -o ro /dev/wdb /mnt/stitched

echo "V_HELLO=$(cat /mnt/stitched/hello.txt)"
echo "V_EMPTY_SZ=$(stat -c %s /mnt/stitched/empty.txt)"
echo "V_BIG_SZ=$(stat -c %s /mnt/stitched/dir/sub/big.bin)"
echo "V_BIG_SHA=$(sha256sum /mnt/stitched/dir/sub/big.bin | awk '{print $1}')"
echo "V_9K_SHA=$(sha256sum /mnt/stitched/dir/sub/unaligned9k.txt | awk '{print $1}')"
echo "V_RAND_SHA=$(sha256sum /mnt/stitched/dir/sub/random16k.bin | awk '{print $1}')"
echo "V_MIXED_SHA=$(sha256sum /mnt/stitched/dir/sub/mixed90k.bin | awk '{print $1}')"
echo "V_MID64K_SHA=$(sha256sum /mnt/stitched/dir/sub/mid64k.bin | awk '{print $1}')"
echo "V_SYM=$(readlink /mnt/stitched/sym.txt):$(cat /mnt/stitched/sym.txt)"
echo "V_HARD_SAME=$( [ "$(stat -c %i /mnt/stitched/hello.txt)" = "$(stat -c %i /mnt/stitched/hard.txt)" ] && echo YES || echo NO )"
echo "V_HARD_NLINK=$(stat -c %h /mnt/stitched/hello.txt)"
echo "V_WHITEOUT_DEL=$( [ ! -e /mnt/stitched/delete-me.txt ] && echo GONE || echo STILL_THERE )"
echo "V_OPAQUE_STALE=$( [ ! -e /mnt/stitched/opaque-dir/stale.txt ] && echo GONE || echo STILL_THERE )"
echo "V_OPAQUE_FRESH=$(cat /mnt/stitched/opaque-dir/fresh.txt)"
echo "V_ADDED=$(cat /mnt/stitched/added.txt)"
echo "V_ENV=$(cat /mnt/stitched/etc/profile.d/unoci-env.sh)"
echo "V_KWINIT=$( [ -x /mnt/stitched/usr/local/sbin/kw-init ] && echo EXEC || echo NO )"
`;
      const res = await vm.exec("/bin/sh", ["-lc", check]);
      console.log(res.stdout);
      if (res.stderr) console.error("STDERR:", res.stderr);
      assert.equal(res.exitCode, 0, "Linux 7 EROFS verification failed");
      assert.equal(res.stderr.trim(), "", "Linux 7 EROFS verification had unexpected stderr");

      assert.match(res.stdout, /V_HELLO=hello from unoci\.wasm!/);
      assert.match(res.stdout, /V_EMPTY_SZ=0/);
      assert.match(res.stdout, /V_BIG_SZ=100000/);
      assert.match(res.stdout, new RegExp(`V_BIG_SHA=${sha256(bigBuf)}`));
      assert.match(res.stdout, new RegExp(`V_9K_SHA=${sha256(unaligned9k)}`));
      assert.match(res.stdout, new RegExp(`V_RAND_SHA=${sha256(random16k)}`));
      assert.match(res.stdout, new RegExp(`V_MIXED_SHA=${sha256(mixed90k)}`));
      assert.match(res.stdout, new RegExp(`V_MID64K_SHA=${sha256(mid64k)}`));
      assert.match(res.stdout, /V_SYM=hello\.txt:hello from unoci\.wasm!/);
      assert.match(res.stdout, /V_HARD_SAME=YES/);
      assert.match(res.stdout, /V_HARD_NLINK=2/);
      assert.match(res.stdout, /V_WHITEOUT_DEL=GONE/);
      assert.match(res.stdout, /V_OPAQUE_STALE=GONE/);
      assert.match(res.stdout, /V_OPAQUE_FRESH=fresh after opaque whiteout!/);
      assert.match(res.stdout, /V_ADDED=from layer 2/);
      assert.match(res.stdout, /V_ENV=export FOO='bar'/);
      assert.match(res.stdout, /V_KWINIT=EXEC/);
      console.log("\nALL REAL LINUX 7 VIRTUAL STITCHED LZ4 EROFS CHECKS PASSED!");
    } finally {
      await vm.stop();
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
