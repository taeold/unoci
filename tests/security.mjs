/**
 * Comprehensive security, hardening, S3 SigV4, FS confinement, and E2E test suite for unoci.
 *
 * Run: bun tests/security.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";

import { checkImagePolicy, isDigestBlocked } from "../proxy/allowlist.ts";
import { buildUnociEnvScript, handleUnociRequest } from "../proxy/core.ts";
import {
  assertSafeUpstreamUrl,
  fetchLayerTarStream,
  ociFetch,
  OciValidationError,
  parseImageRef,
  resolveArm64OciImage,
} from "../proxy/oci.ts";
import { FsStorage } from "../proxy/storage/fs.ts";
import { S3Storage } from "../proxy/storage/s3.ts";
import { ErofsLimitError, WasmErofsEncoder, WasmLayerExtractor } from "../proxy/wasm-erofs.ts";
import { createUnociServer } from "../server/index.ts";

const WASM_BYTES = await fs.readFile(new URL("../worker/src/unoci.wasm", import.meta.url));
const WASM_MODULE = await WebAssembly.compile(WASM_BYTES);

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Helpers to craft raw POSIX/PAX tar archives for adversarial testing
// ---------------------------------------------------------------------------
function makeTarHeader({
  name,
  typeflag = "0",
  size = 0,
  linkname = "",
  mode = 0o644,
  rawSizeField = null,
}) {
  const blk = Buffer.alloc(512, 0);
  blk.write(name.slice(0, 100), 0, "utf8");
  blk.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii");
  blk.write("0000000\0", 108, "ascii");
  blk.write("0000000\0", 116, "ascii");
  if (rawSizeField) {
    rawSizeField.copy(blk, 124);
  } else {
    blk.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  }
  blk.write("00000000000\0", 136, "ascii");
  blk.fill(0x20, 148, 156);
  blk.write(typeflag, 156, 1, "ascii");
  blk.write(linkname.slice(0, 100), 157, "utf8");
  blk.write("ustar\0", 257, "ascii");
  blk.write("00", 263, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += blk[i];
  blk.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return blk;
}

function pad512(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function makePaxEntry(recordsStr) {
  const payload = Buffer.from(recordsStr, "utf8");
  const hdr = makeTarHeader({ name: "PaxHeader/x", typeflag: "x", size: payload.length });
  return Buffer.concat([hdr, pad512(payload)]);
}

function paxRecord(key, val) {
  const body = ` ${key}=${val}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) {
    len = String(len).length + body.length;
  }
  return `${len}${body}`;
}

function makeTar(chunks) {
  return Buffer.concat([...chunks, Buffer.alloc(1024, 0)]);
}

async function encodeTar(tarBuf, opts = {}) {
  const parts = new Map();
  const enc = await WasmErofsEncoder.create(WASM_MODULE, {
    partSize: opts.partSize ?? 64 * 1024,
    volumeName: opts.volumeName ?? "kwroot",
    ociWhiteouts: opts.ociWhiteouts ?? "flatten",
    maxUnpackedMiB: opts.maxUnpackedMiB ?? 16,
    maxInodes: opts.maxInodes ?? 1000,
    onPart: (num, bytes) => {
      parts.set(num, bytes);
    },
  });
  await enc.push(new Uint8Array(tarBuf));
  const stats = await enc.finish();
  const ordered = [...parts.entries()].sort((a, b) => a[0] - b[0]);
  return { stats, image: Buffer.concat(ordered.map(([, b]) => Buffer.from(b))) };
}

// ===========================================================================
// 1. Wasm Encoder & Tar Parser Security Tests
// ===========================================================================
console.log("\n[1] Wasm encoder & tar parser hardening");

await test("1.1 cyclic symlink DoS (a -> b, b -> a, a/evil) rejects cleanly without stack overflow", async () => {
  const tar = makeTar([
    makeTarHeader({ name: "a", typeflag: "2", linkname: "b" }),
    makeTarHeader({ name: "b", typeflag: "2", linkname: "a" }),
    makeTarHeader({ name: "a/evil.txt", typeflag: "0", size: 4 }),
    pad512(Buffer.from("boom")),
  ]);
  await assert.rejects(() => encodeTar(tar), ErofsLimitError);
});

await test("1.2 self-referencing symlink loop (loop -> loop, loop/x) rejects cleanly", async () => {
  const tar = makeTar([
    makeTarHeader({ name: "loop", typeflag: "2", linkname: "loop" }),
    makeTarHeader({ name: "loop/x", typeflag: "0", size: 1 }),
    pad512(Buffer.from("x")),
  ]);
  await assert.rejects(() => encodeTar(tar), ErofsLimitError);
});

await test("1.3 filename > NAME_MAX (255 bytes) rejects cleanly instead of panicking encode_dir_blocks", async () => {
  const longName = "a".repeat(300);
  const tar = makeTar([
    makePaxEntry(paxRecord("path", longName)),
    makeTarHeader({ name: "short", typeflag: "0", size: 0 }),
  ]);
  await assert.rejects(() => encodeTar(tar), ErofsLimitError);
});

await test("1.4 path > PATH_MAX (4096 bytes) rejects cleanly", async () => {
  const deep = Array.from({ length: 50 }, (_, i) => `seg${i}_${"x".repeat(90)}`).join("/");
  assert.ok(deep.length > 4096);
  const tar = makeTar([
    makePaxEntry(paxRecord("path", deep)),
    makeTarHeader({ name: "short", typeflag: "0", size: 0 }),
  ]);
  await assert.rejects(() => encodeTar(tar), ErofsLimitError);
});

await test("1.5 oversized PAX header (256 KiB) rejects cleanly without crashing or skipping", async () => {
  const hugePax = Buffer.alloc(256 * 1024, 0x41);
  const tar = makeTar([
    makeTarHeader({ name: "PaxHeader/huge", typeflag: "x", size: hugePax.length }),
    pad512(hugePax),
    makeTarHeader({ name: "hello.txt", typeflag: "0", size: 5 }),
    pad512(Buffer.from("hello")),
  ]);
  await assert.rejects(() => encodeTar(tar), ErofsLimitError);
});

await test("1.6 malformed PAX record length (rec_len <= sp + 1) does not panic Wasm", async () => {
  const tar = makeTar([
    makePaxEntry("1 x\n0 \n99999 path=ok\n"),
    makeTarHeader({ name: "safe.txt", typeflag: "0", size: 2 }),
    pad512(Buffer.from("ok")),
  ]);
  const { image } = await encodeTar(tar);
  assert.equal(image.readUInt32LE(1024), 0xe0f5e1e2);
});

await test("1.7 4 GiB+ tar size field rejects immediately without wasm32 truncation loop", async () => {
  // GNU base-256 encoding of 4 GiB (0x1_0000_0000)
  const rawSize = Buffer.alloc(12, 0);
  rawSize[0] = 0x80;
  rawSize[7] = 0x01; // 1 << 32
  const tar = makeTar([
    makeTarHeader({ name: "huge.bin", typeflag: "0", rawSizeField: rawSize }),
  ]);
  await assert.rejects(() => encodeTar(tar, { maxUnpackedMiB: 2 }), ErofsLimitError);
});

await test("1.8 zip-bomb unpacked size cap aborts mid-stream", async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024, 0x5a);
  const tar = makeTar([
    makeTarHeader({ name: "bomb.bin", typeflag: "0", size: payload.length }),
    pad512(payload),
  ]);
  await assert.rejects(() => encodeTar(tar, { maxUnpackedMiB: 1 }), ErofsLimitError);
});

await test("1.9 inode bomb cap aborts cleanly", async () => {
  const entries = [];
  for (let i = 0; i < 30; i++) {
    entries.push(makeTarHeader({ name: `f${i}.txt`, typeflag: "0", size: 0 }));
  }
  await assert.rejects(() => encodeTar(makeTar(entries), { maxInodes: 20 }), ErofsLimitError);
});

await test("1.10 deeply nested implicit directories cannot bypass max_inodes", async () => {
  const deep = Array.from({ length: 30 }, (_, i) => `d${i}`).join("/") + "/leaf.txt";
  const tar = makeTar([
    makePaxEntry(paxRecord("path", deep)),
    makeTarHeader({ name: "leaf", typeflag: "0", size: 0 }),
  ]);
  await assert.rejects(() => encodeTar(tar, { maxInodes: 15 }), ErofsLimitError);
});

await test("1.11 tar path traversal (../../../etc/passwd) stays confined inside EROFS root", async () => {
  const tar = makeTar([
    makeTarHeader({ name: "../../../etc/passwd", typeflag: "0", size: 4 }),
    pad512(Buffer.from("root")),
  ]);
  const { image } = await encodeTar(tar);
  assert.equal(image.readUInt32LE(1024), 0xe0f5e1e2);
  assert.equal(image.subarray(0, 8).toString("ascii"), "KWDISTRO");
});

await test("1.12 invalid partSize rejects cleanly without Wasm trap", async () => {
  await assert.rejects(
    () =>
      WasmErofsEncoder.create(WASM_MODULE, {
        partSize: 123,
        onPart: () => {},
      }),
    ErofsLimitError
  );
});

await test("1.13 invalid tar header checksum rejects cleanly (F-07)", async () => {
  const badHdr = makeTarHeader({ name: "ok.txt", typeflag: "0", size: 0 });
  badHdr[0] = 0x58; // corrupt name without recomputing checksum
  await assert.rejects(() => encodeTar(makeTar([badHdr])), ErofsLimitError);
});

await test("1.14 interior NUL in PAX path and non-UTF-8 directory path reject cleanly (F-16, F-17)", async () => {
  const nulTar = makeTar([
    makePaxEntry(paxRecord("path", "usr/local/sbin/kw-init\0shadow")),
    makeTarHeader({ name: "kw-init", typeflag: "0", size: 2 }),
    pad512(Buffer.from("hi")),
  ]);
  await assert.rejects(() => encodeTar(nulTar), ErofsLimitError);

  const nonUtf8Hdr = makeTarHeader({ name: "x", typeflag: "5", mode: 0o000 });
  nonUtf8Hdr[0] = 0xff;
  nonUtf8Hdr[1] = 0xfe;
  nonUtf8Hdr[2] = 0x00;
  nonUtf8Hdr.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += nonUtf8Hdr[i];
  nonUtf8Hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  await assert.rejects(() => encodeTar(makeTar([nonUtf8Hdr])), ErofsLimitError);
});

await test("1.15 directory hardlink cycle and truncated tar EOF reject cleanly (F-08)", async () => {
  const dirHl = makeTar([
    makeTarHeader({ name: "sub/", typeflag: "5", mode: 0o755 }),
    makeTarHeader({ name: "sub/loop", typeflag: "1", linkname: "sub" }),
  ]);
  await assert.rejects(() => encodeTar(dirHl), ErofsLimitError);

  // Truncated EOF mid-file payload
  const trunc = Buffer.concat([
    makeTarHeader({ name: "big.bin", typeflag: "0", size: 4096 }),
    Buffer.from("only-10-by"),
  ]);
  await assert.rejects(() => encodeTar(trunc), ErofsLimitError);
});

// ===========================================================================
// 2. OCI Client SSRF, Input Validation & Digest Verification
// ===========================================================================
console.log("\n[2] OCI client SSRF, injection & digest hardening");

await test("2.1 assertSafeUpstreamUrl blocks metadata, loopback, IPv4/IPv6, userinfo, non-443, http", async () => {
  const badUrls = [
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/latest/meta-data/",
    "https://127.0.0.1/v2/",
    "https://[::1]/v2/",
    "https://[::ffff:127.0.0.1]/v2/",
    "https://0x7f000001/v2/",
    "https://2130706433/v2/",
    "https://localhost/v2/",
    "https://sub.localhost/v2/",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/v2/",
    "https://singlelabel/v2/",
    "https://ghcr.io:8080/v2/",
    "http://ghcr.io/v2/",
    "https://user:pass@ghcr.io/v2/",
    "file:///etc/passwd",
    "ftp://ghcr.io/v2/",
  ];
  for (const u of badUrls) {
    assert.throws(() => assertSafeUpstreamUrl(u), OciValidationError, `should block ${u}`);
  }
  // Valid public registry URLs succeed
  assert.equal(assertSafeUpstreamUrl("https://ghcr.io/v2/").hostname, "ghcr.io");
  assert.equal(assertSafeUpstreamUrl("https://mirror.gcr.io:443/v2/").hostname, "mirror.gcr.io");
});

await test("2.2 parseImageRef rejects path traversal, query/fragment, userinfo, CRLF, and private hosts", async () => {
  const badRefs = [
    "ghcr.io/../../etc/passwd:latest",
    "ghcr.io/owner/repo:../../evil",
    "ghcr.io/owner/repo:tag?x=1",
    "ghcr.io/owner/repo:tag#frag",
    "docker.io@evil.com/owner/repo:latest",
    "169.254.169.254/latest/meta-data",
    "localhost/my/app:latest",
    "ghcr.io/owner/repo:tag\r\nX-Injected: yes",
    "ghcr.io/owner/repo:tag with space",
    "ghcr.io/OWNER/REPO:latest",
  ];
  for (const r of badRefs) {
    assert.throws(() => parseImageRef(r), OciValidationError, `should reject ref ${JSON.stringify(r)}`);
  }
  const ok = parseImageRef("docker.io/python:3.14-alpine");
  assert.deepEqual(ok, { registry: "registry-1.docker.io", repo: "library/python", reference: "3.14-alpine" });
});

await test("2.3 malicious WWW-Authenticate realm SSRF is blocked before fetch", async () => {
  const fetchedUrls = [];
  const mockFetch = async (url) => {
    fetchedUrls.push(String(url));
    return new Response("unauthorized", {
      status: 401,
      headers: {
        "www-authenticate": 'Bearer realm="http://169.254.169.254/computeMetadata/v1/",service="evil"',
      },
    });
  };
  await assert.rejects(
    () => ociFetch("https://evil.example.com/v2/a/b/manifests/latest", { fetchImpl: mockFetch }),
    OciValidationError
  );
  assert.equal(fetchedUrls.length, 1, "must NOT fetch metadata URL");
  assert.ok(!fetchedUrls.some((u) => u.includes("169.254")));
});

await test("2.4 malicious 302 Location redirect SSRF is blocked before fetch", async () => {
  const fetchedUrls = [];
  const mockFetch = async (url) => {
    fetchedUrls.push(String(url));
    return new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1:6379/secret" },
    });
  };
  await assert.rejects(
    () => ociFetch("https://evil.example.com/v2/a/b/blobs/sha256:0000", { fetchImpl: mockFetch }),
    OciValidationError
  );
  assert.equal(fetchedUrls.length, 1);
  assert.ok(!fetchedUrls.some((u) => u.includes("127.0.0.1")));
});

await test("2.5 cross-origin redirect strips Authorization header", async () => {
  const seenHeaders = [];
  const mockFetch = async (url, init) => {
    seenHeaders.push({ url: String(url), auth: init?.headers?.Authorization ?? init?.headers?.authorization });
    if (String(url).startsWith("https://registry.example.com")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://cdn.example.net/signed-blob?sig=abc" },
      });
    }
    return new Response("blob-bytes", { status: 200 });
  };
  const { res } = await ociFetch("https://registry.example.com/v2/a/b/blobs/sha256:1", {
    token: "secret-bearer-token",
    fetchImpl: mockFetch,
  });
  assert.equal(res.status, 200);
  assert.equal(seenHeaders.length, 2);
  assert.equal(seenHeaders[0].auth, "Bearer secret-bearer-token");
  assert.equal(seenHeaders[1].auth, undefined, "Authorization MUST be stripped across origins");
});

await test("2.6 poisoned docker-content-digest header falls back to real SHA-256 of manifest", async () => {
  const validLayerDigest = "sha256:" + "a".repeat(64);
  const manifestObj = {
    schemaVersion: 2,
    layers: [{ digest: validLayerDigest, mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj));
  const expectedDigest = "sha256:" + crypto.createHash("sha256").update(manifestBytes).digest("hex");

  const mockFetch = async () =>
    new Response(manifestBytes, {
      status: 200,
      headers: {
        "content-type": "application/vnd.oci.image.manifest.v1+json",
        "docker-content-digest": "../../etc/pwned",
      },
    });

  const { image } = await resolveArm64OciImage("evil.example.com/team/app:latest", { fetchImpl: mockFetch });
  assert.equal(image.manifestDigest, expectedDigest);
});

await test("2.7 poisoned layer.digest in manifest is rejected", async () => {
  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      layers: [{ digest: "../../etc/passwd", mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
    })
  );
  const mockFetch = async () => new Response(manifestBytes, { status: 200 });
  await assert.rejects(
    () => resolveArm64OciImage("evil.example.com/team/app:latest", { fetchImpl: mockFetch }),
    OciValidationError
  );
});

await test("2.8 lying layer.size is caught by streaming compressed byte cap", async () => {
  const digest = "sha256:" + "b".repeat(64);
  const bigBody = Buffer.alloc(32 * 1024, 0x42);
  const mockFetch = async () => new Response(bigBody, { status: 200 });
  const stream = await fetchLayerTarStream(
    { registry: "evil.example.com", repo: "team/app", reference: "latest" },
    { digest, mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }, // lied!
    { maxCompressedBytes: 4096, fetchImpl: mockFetch }
  );
  const reader = stream.getReader();
  await assert.rejects(async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }, OciValidationError);
});

await test("2.9 spoofed manifest/config/layer SHA-256 digests are rejected (F-02)", async () => {
  // 1. Valid-format spoofed Docker-Content-Digest on manifest
  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      layers: [{ digest: "sha256:" + "a".repeat(64), mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
    })
  );
  await assert.rejects(
    () =>
      resolveArm64OciImage("evil.example.com/team/app:latest", {
        fetchImpl: async () =>
          new Response(manifestBytes, {
            status: 200,
            headers: { "docker-content-digest": "sha256:" + "0".repeat(64) },
          }),
      }),
    OciValidationError
  );

  // 2. Tampered layer blob bytes fail streaming SHA-256 verification before EOF
  const realBytes = Buffer.from("legit-layer-data");
  const wrongDigest = "sha256:" + "f".repeat(64);
  const stream = await fetchLayerTarStream(
    { registry: "evil.example.com", repo: "team/app", reference: "latest" },
    { digest: wrongDigest, mediaType: "application/vnd.oci.image.layer.v1.tar", size: realBytes.length },
    { fetchImpl: async () => new Response(realBytes, { status: 200 }) }
  );
  const reader = stream.getReader();
  await assert.rejects(async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }, OciValidationError);

  // 3. C1 control (\u009b) and .svc/.cluster.local blocked (F-10, F-13)
  assert.throws(() => parseImageRef("docker.io/python:\u009b2K"), OciValidationError);
  assert.throws(() => assertSafeUpstreamUrl("https://kubernetes.default.svc/v2/"), OciValidationError);
  assert.throws(() => assertSafeUpstreamUrl("https://api.prod.cluster.local/v2/"), OciValidationError);
});

// ===========================================================================
// 3. Policy, HTTP Hardening & ENV Shell Injection
// ===========================================================================
console.log("\n[3] Policy, HTTP hardening & ENV shell injection");

await test("3.1 exact-image allowlist blocks siblings and unknown registries", async () => {
  const uv = checkImagePolicy(parseImageRef("ghcr.io/astral-sh/uv:python3.14-alpine"), {});
  assert.equal(uv.allowed, true);
  assert.equal(uv.mirrorOnly, false);

  const ruff = checkImagePolicy(parseImageRef("ghcr.io/astral-sh/ruff:latest"), {});
  assert.equal(ruff.allowed, false);

  const other = checkImagePolicy(parseImageRef("quay.io/evil/miner:latest"), {});
  assert.equal(other.allowed, false);

  const dh = checkImagePolicy(parseImageRef("docker.io/python:3.14-alpine"), {});
  assert.equal(dh.allowed, true);
  assert.equal(dh.mirrorOnly, true);
});

await test("3.2 blocklist unifies docker.io/mirror.gcr.io aliases, enforces library/* mirror scope, and returns 451 on blocked digests (F-03)", async () => {
  const pol = checkImagePolicy(parseImageRef("ghcr.io/bad/repo:latest"), {
    UNOCI_ALLOW_ALL: "true",
    UNOCI_BLOCKLIST: "ghcr.io/bad/repo",
  });
  assert.equal(pol.allowed, false);

  // Blocking docker.io/python blocks docker.io/python, registry-1.docker.io/library/python, AND mirror.gcr.io/library/python!
  for (const alias of [
    "docker.io/python:3.15-alpine",
    "registry-1.docker.io/library/python:3.15-alpine",
    "mirror.gcr.io/library/python:3.15-alpine",
  ]) {
    assert.equal(
      checkImagePolicy(parseImageRef(alias), { UNOCI_BLOCKLIST: "docker.io/python" }).allowed,
      false,
      `alias ${alias} must be blocked`
    );
  }

  // Unlisted third-party Docker Hub repos are blocked via mirror.gcr.io (only library/* + explicit allowlist.json allowed)
  assert.equal(checkImagePolicy(parseImageRef("docker.io/random-attacker/evil:latest"), {}).allowed, false);
  assert.equal(checkImagePolicy(parseImageRef("docker.io/oven/bun:1.4-alpine"), {}).allowed, true);
  assert.equal(checkImagePolicy(parseImageRef("docker.io/duckdb/duckdb:2.0.1"), {}).allowed, true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-pol-"));
  try {
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        layers: [{ digest: "sha256:" + "1".repeat(64), mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
      })
    );
    const realHex = crypto.createHash("sha256").update(manifestBytes).digest("hex");
    assert.equal(isDigestBlocked(realHex, { UNOCI_BLOCKED_DIGESTS: `sha256:${realHex}` }), true);

    const mockFetch = async () =>
      new Response(manifestBytes, {
        status: 200,
        headers: { "docker-content-digest": `sha256:${realHex}` },
      });
    const res = await handleUnociRequest(new Request("https://unoci.dev/v0/ghcr.io/astral-sh/uv:latest"), {
      storage: new FsStorage(tmpDir),
      wasmModule: WASM_MODULE,
      config: { UNOCI_BLOCKED_DIGESTS: realHex },
      fetchImpl: mockFetch,
    });
    assert.equal(res.status, 451);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

await test("3.3 malformed Range headers return 416, non-GET/HEAD return 405, MIME headers & JSON metadata enforced", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-http-"));
  try {
    const storage = new FsStorage(tmpDir);
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        layers: [{ digest: "sha256:" + "1".repeat(64), mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
      })
    );
    const hex = crypto.createHash("sha256").update(manifestBytes).digest("hex");
    await storage.put(`image-meta/${hex}.meta`, Buffer.alloc(4096, 0xab));
    await storage.put(
      `images/${hex}.json`,
      JSON.stringify({
        digest: `sha256:${hex}`,
        repo: "ghcr.io/astral-sh/uv",
        totalBytes: 4096,
        metaBytes: 4096,
        inodes: 2,
        metaBlkaddr: 1,
        metaKey: `image-meta/${hex}.meta`,
        codec: "lz4-64k",
        config: { env: ["FOO=1"], workingDir: "/app", entrypoint: ["/bin/app"], cmd: ["--serve"] },
        extents: [{ start: 0, end: 4096, key: `image-meta/${hex}.meta`, srcOffset: 0 }],
      })
    );
    const mockFetch = async () =>
      new Response(manifestBytes, {
        status: 200,
        headers: { "docker-content-digest": `sha256:${hex}` },
      });

    const rt = { storage, wasmModule: WASM_MODULE, config: {}, fetchImpl: mockFetch };
    const imgUrl = "https://unoci.dev/v0/ghcr.io/astral-sh/uv:latest";

    // Unversioned path, legacy /v1, and short aliases return 404
    for (const legacyUrl of [
      "https://unoci.dev/ghcr.io/astral-sh/uv:latest",
      "https://unoci.dev/v1/ghcr.io/astral-sh/uv:latest",
      "https://unoci.dev/v0/ghcr/astral-sh/uv:latest",
    ]) {
      const lr = await handleUnociRequest(new Request(legacyUrl), rt);
      assert.equal(lr.status, 404, `legacy URL ${legacyUrl} must return 404`);
    }

    // Non-GET/HEAD -> 405
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = await handleUnociRequest(new Request(imgUrl, { method }), rt);
      assert.equal(r.status, 405, `${method} must return 405`);
    }

    // Malformed ranges -> 416
    const badRanges = [
      "bytes=-10",
      "bytes=100-50",
      "bytes=999999-",
      "bytes=999999-1000000",
      "bytes=0-1, 2-3",
      "bytes=abc-def",
      "items=0-10",
      "bytes=99999999999999999999999-999999999999999999999999",
    ];
    for (const range of badRanges) {
      const r = await handleUnociRequest(new Request(imgUrl, { headers: { Range: range } }), rt);
      assert.equal(r.status, 416, `Range "${range}" must return 416`);
    }

    // Valid range -> 206 + strict headers (tag URLs use uniform short TTL to prevent chunk tearing; @sha256: immutable)
    const ok = await handleUnociRequest(new Request(imgUrl, { headers: { Range: "bytes=0-15" } }), rt);
    assert.equal(ok.status, 206);
    assert.equal(ok.headers.get("content-type"), "application/octet-stream");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.equal(ok.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(ok.headers.get("content-range"), "bytes 0-15/4096");
    assert.equal(ok.headers.get("cache-control"), "public, max-age=300");
    assert.equal((await ok.arrayBuffer()).byteLength, 16);

    const mid = await handleUnociRequest(new Request(imgUrl, { headers: { Range: "bytes=16-31" } }), rt);
    assert.equal(mid.status, 206);
    assert.equal(mid.headers.get("cache-control"), "public, max-age=300");

    const pinned = await handleUnociRequest(
      new Request(`https://unoci.dev/v0/ghcr.io/astral-sh/uv@sha256:${hex}`, { headers: { Range: "bytes=0-15" } }),
      rt
    );
    assert.equal(pinned.status, 206);
    assert.equal(pinned.headers.get("cache-control"), "public, max-age=31536000, immutable");

    // ?meta returns image metadata + OCI config (distinct URL from binary image)
    const metaRes = await handleUnociRequest(new Request(`${imgUrl}?meta`), rt);
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.headers.get("content-type"), "application/json");
    const metaJson = await metaRes.json();
    assert.equal(metaJson.digest, `sha256:${hex}`);
    assert.equal(metaJson.totalBytes, 4096);
    assert.deepEqual(metaJson.config.entrypoint, ["/bin/app"]);
    assert.deepEqual(metaJson.config.cmd, ["--serve"]);

    // Malformed percent encoding doesn't throw 500
    const badUri = await handleUnociRequest(new Request("https://unoci.dev/%E0%A4%A/foo"), rt);
    assert.ok(badUri.status < 500, `malformed URI must not 500 (got ${badUri.status})`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

await test("3.4 global MAX_TOTAL_CACHED_IMAGES cap returns 503 when saturated", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-cap-"));
  try {
    const storage = new FsStorage(tmpDir);
    await storage.put(`images/${"1".repeat(64)}.json`, "{}");
    await storage.put(`images/${"2".repeat(64)}.json`, "{}");

    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        layers: [{ digest: "sha256:" + "3".repeat(64), mediaType: "application/vnd.oci.image.layer.v1.tar", size: 10 }],
      })
    );
    const mockFetch = async () => new Response(manifestBytes, { status: 200 });

    const res = await handleUnociRequest(new Request("https://unoci.dev/v0/ghcr.io/astral-sh/uv:latest"), {
      storage,
      wasmModule: WASM_MODULE,
      config: { MAX_TOTAL_CACHED_IMAGES: "2" },
      fetchImpl: mockFetch,
    });
    assert.equal(res.status, 503);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

await test("3.5 buildUnociEnvScript neutralizes shell injection payloads in real /bin/sh", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-env-"));
  try {
    const p1 = path.join(tmpDir, "pwn1");
    const p2 = path.join(tmpDir, "pwn2");
    const p3 = path.join(tmpDir, "pwn3");
    const script = buildUnociEnvScript([
      `FOO=$(touch ${p1})`,
      `BAR=\`touch ${p2}\``,
      `BAZ='; touch ${p3}; echo hi'`,
      `IFS=:`,
      `BAD KEY=evil`,
      `1BAD=evil`,
      `NULVAL=abc\0def`,
    ]);
    const scriptPath = path.join(tmpDir, "env.sh");
    await fs.writeFile(scriptPath, script);

    const out = execFileSync("/bin/sh", [
      "-c",
      `. "${scriptPath}" && printf '%s|%s|%s|%s' "$FOO" "$BAR" "$BAZ" "$NULVAL"`,
    ]).toString("utf8");

    assert.equal(out, `$(touch ${p1})|\`touch ${p2}\`|'; touch ${p3}; echo hi'|abcdef`);
    for (const p of [p1, p2, p3]) {
      await assert.rejects(() => fs.stat(p), "command injection must NOT create file");
    }
    assert.ok(!script.includes("export IFS="), "IFS must not be exported");
    assert.ok(!script.includes("BAD KEY"), "invalid var name must be dropped");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. Storage Backends: FsStorage Confinement & S3Storage SigV4 + Multipart
// ===========================================================================
console.log("\n[4] Storage backends (FsStorage confinement + S3Storage SigV4 & multipart)");

await test("4.1 FsStorage blocks path traversal and handles out-of-order multipart + Range", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-fs-"));
  try {
    const storage = new FsStorage(tmpDir);
    for (const bad of ["../escape", "a/../../escape", "a\\b", "a\0b", ".unoci_meta/x"]) {
      await assert.rejects(() => storage.put(bad, "x"), `FsStorage must reject key ${bad}`);
      await assert.rejects(() => storage.get(bad), `FsStorage must reject get ${bad}`);
    }

    const mpu = await storage.createMultipartUpload("images/test.erofs", {
      customMetadata: { inodes: "42" },
    });
    // Out-of-order parts like unoci.wasm (Parts 2, 3, then Part 1 last!)
    const p2 = await mpu.uploadPart(2, Buffer.from("BBBB"));
    const p3 = await mpu.uploadPart(3, Buffer.from("CCCC"));
    const p1 = await mpu.uploadPart(1, Buffer.from("AAAA"));
    await mpu.complete([p2, p3, p1]);

    const head = await storage.head("images/test.erofs");
    assert.equal(head?.size, 12);
    assert.equal(head?.customMetadata?.inodes, "42");

    const rangeObj = await storage.get("images/test.erofs", { range: { offset: 4, length: 4 } });
    const chunk = Buffer.from(await new Response(rangeObj.body).arrayBuffer());
    assert.equal(chunk.toString("utf8"), "BBBB");

    // Abort cleans up temp upload dir
    const mpuAbort = await storage.createMultipartUpload("images/aborted.erofs");
    await mpuAbort.uploadPart(2, Buffer.from("XXXX"));
    await mpuAbort.abort();
    assert.equal(await storage.head("images/aborted.erofs"), null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// Minimal in-memory S3-compatible HTTP server to test SigV4 headers, XML ListObjectsV2, Range, and Multipart
function startMockS3Server() {
  const objects = new Map(); // key -> { data: Buffer, etag: string, meta: Record<string, string> }
  const uploads = new Map(); // uploadId -> { key, parts: Map<number, Buffer>, meta }
  const authHeadersSeen = [];
  let abortCount = 0;

  const server = http.createServer(async (req, res) => {
    const auth = req.headers["authorization"] || "";
    authHeadersSeen.push(auth);
    if (!auth.startsWith("AWS4-HMAC-SHA256 Credential=test-ak/")) {
      res.writeHead(403);
      res.end("missing sigv4");
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");
    // Path style: /<bucket>/<key...>
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const bucket = decodeURIComponent(parts[0] || "");
    const key = parts.slice(1).map(decodeURIComponent).join("/");

    const chunks = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks);

    // Verify x-amz-content-sha256 matches actual body!
    const expectedSha = crypto.createHash("sha256").update(body).digest("hex");
    if (req.headers["x-amz-content-sha256"] !== expectedSha) {
      res.writeHead(400);
      res.end(`sha256 mismatch: ${req.headers["x-amz-content-sha256"]} != ${expectedSha}`);
      return;
    }

    const meta = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.startsWith("x-amz-meta-") && typeof v === "string") {
        meta[k.slice("x-amz-meta-".length)] = v;
      }
    }

    // ListObjectsV2
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") || "";
      const maxKeys = Number(url.searchParams.get("max-keys") || "1000");
      const matched = [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : 1));
      const truncated = matched.length > maxKeys;
      const slice = matched.slice(0, maxKeys);
      const xml =
        `<ListBucketResult><Name>${bucket}</Name><IsTruncated>${truncated}</IsTruncated>` +
        slice.map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.data.length}</Size></Contents>`).join("") +
        `</ListBucketResult>`;
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(xml);
      return;
    }

    // CreateMultipartUpload
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      const uploadId = `u-${crypto.randomUUID()}`;
      uploads.set(uploadId, { key, parts: new Map(), meta });
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }

    // UploadPart
    if (req.method === "PUT" && url.searchParams.has("uploadId") && url.searchParams.has("partNumber")) {
      const uploadId = url.searchParams.get("uploadId");
      const partNumber = Number(url.searchParams.get("partNumber"));
      const up = uploads.get(uploadId);
      if (!up) {
        res.writeHead(404);
        res.end("no upload");
        return;
      }
      up.parts.set(partNumber, body);
      const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
      res.writeHead(200, { ETag: etag });
      res.end();
      return;
    }

    // CompleteMultipartUpload
    if (req.method === "POST" && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId");
      const up = uploads.get(uploadId);
      if (!up) {
        res.writeHead(404);
        res.end("no upload");
        return;
      }
      const xml = body.toString("utf8");
      const partNums = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
      const assembled = Buffer.concat(partNums.map((n) => up.parts.get(n)));
      const etag = `"${crypto.createHash("md5").update(assembled).digest("hex")}-${partNums.length}"`;
      objects.set(up.key, { data: assembled, etag, meta: up.meta });
      uploads.delete(uploadId);
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
      return;
    }

    // AbortMultipartUpload
    if (req.method === "DELETE" && url.searchParams.has("uploadId")) {
      abortCount++;
      uploads.delete(url.searchParams.get("uploadId"));
      res.writeHead(204);
      res.end();
      return;
    }

    // PUT object
    if (req.method === "PUT") {
      const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
      objects.set(key, { data: body, etag, meta });
      res.writeHead(200, { ETag: etag });
      res.end();
      return;
    }

    // HEAD / GET object
    if (req.method === "HEAD" || req.method === "GET") {
      const obj = objects.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const outHeaders = {
        ETag: obj.etag,
        "Content-Type": "application/octet-stream",
      };
      for (const [mk, mv] of Object.entries(obj.meta)) {
        outHeaders[`x-amz-meta-${mk}`] = mv;
      }
      if (req.method === "HEAD") {
        outHeaders["Content-Length"] = String(obj.data.length);
        res.writeHead(200, outHeaders);
        res.end();
        return;
      }
      const range = req.headers["range"];
      if (range) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(obj.data.length - 1, Number(m[2]));
          if (start >= obj.data.length) {
            res.writeHead(416, { "Content-Range": `bytes */${obj.data.length}` });
            res.end();
            return;
          }
          const slice = obj.data.subarray(start, end + 1);
          outHeaders["Content-Length"] = String(slice.length);
          outHeaders["Content-Range"] = `bytes ${start}-${end}/${obj.data.length}`;
          res.writeHead(206, outHeaders);
          res.end(slice);
          return;
        }
      }
      outHeaders["Content-Length"] = String(obj.data.length);
      res.writeHead(200, outHeaders);
      res.end(obj.data);
      return;
    }

    res.writeHead(405);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        endpoint: `http://127.0.0.1:${addr.port}`,
        getAuthCount: () => authHeadersSeen.length,
        getAbortCount: () => abortCount,
        listKeys: () => [...objects.keys()],
        deleteKey: (k) => objects.delete(k),
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

await test("4.2 S3Storage SigV4 PUT, HEAD, GET Range, ListObjectsV2, out-of-order Multipart & Abort", async () => {
  const s3Srv = await startMockS3Server();
  try {
    const s3 = new S3Storage({
      endpoint: s3Srv.endpoint,
      bucket: "unoci-test",
      region: "us-east-1",
      accessKeyId: "test-ak",
      secretAccessKey: "test-sk",
    });

    await s3.put("audit/repos/a/1.json", '{"ok":true}', {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { inodes: "7" },
    });
    const h = await s3.head("audit/repos/a/1.json");
    assert.equal(h?.size, 11);
    assert.equal(h?.customMetadata?.inodes, "7");

    // Out-of-order multipart upload (Parts 2, 3, then 1)
    const mpu = await s3.createMultipartUpload("layer-data/multi.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { inodes: "99" },
    });
    const p2 = await mpu.uploadPart(2, Buffer.from("22222222"));
    const p3 = await mpu.uploadPart(3, Buffer.from("33333333"));
    const p1 = await mpu.uploadPart(1, Buffer.from("11111111"));
    await mpu.complete([p2, p3, p1]);

    const got = await s3.get("layer-data/multi.bin", { range: { offset: 6, length: 6 } });
    assert.equal(got?.size, 24);
    const slice = Buffer.from(await new Response(got.body).arrayBuffer()).toString("utf8");
    assert.equal(slice, "112222");

    const listed = await s3.list({ prefix: "layer-data/", limit: 10 });
    assert.deepEqual(
      listed.objects.map((o) => o.key),
      ["layer-data/multi.bin"]
    );

    const mpu2 = await s3.createMultipartUpload("layer-data/will-abort.bin");
    await mpu2.uploadPart(2, Buffer.from("nope"));
    await mpu2.abort();
    assert.equal(s3Srv.getAbortCount(), 1);
    assert.ok(s3Srv.getAuthCount() >= 8);
  } finally {
    await s3Srv.close();
  }
});

await test("4.3 Full E2E standalone server over TCP + S3Storage + OCI gzip pull -> valid KWDISTRO EROFS", async () => {
  const s3Srv = await startMockS3Server();
  try {
    // Build a real gzipped tar layer
    const tar = makeTar([
      makeTarHeader({ name: "etc/hello.txt", typeflag: "0", size: 12 }),
      pad512(Buffer.from("hello unoci\n")),
    ]);
    const gzLayer = zlib.gzipSync(tar);
    const layerDigest = "sha256:" + crypto.createHash("sha256").update(gzLayer).digest("hex");
    const cfgBytes = Buffer.from(
      JSON.stringify({
        architecture: "arm64",
        os: "linux",
        config: { Env: ["PATH=/usr/bin:/bin", "GREETING=hi'there"] },
      })
    );
    const cfgDigest = "sha256:" + crypto.createHash("sha256").update(cfgBytes).digest("hex");
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        config: { digest: cfgDigest, size: cfgBytes.length },
        layers: [
          {
            digest: layerDigest,
            mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
            size: gzLayer.length,
          },
        ],
      })
    );
    const manifestDigest = "sha256:" + crypto.createHash("sha256").update(manifestBytes).digest("hex");

    const mockUpstreamFetch = async (url, init) => {
      const u = String(url);
      // Let S3Storage calls pass straight through to our mock S3 HTTP server!
      if (u.startsWith(s3Srv.endpoint)) {
        return fetch(url, init);
      }
      if (u.endsWith("/manifests/latest")) {
        return new Response(manifestBytes, {
          status: 200,
          headers: { "docker-content-digest": manifestDigest },
        });
      }
      if (u.endsWith(`/blobs/${cfgDigest}`)) {
        return new Response(cfgBytes, { status: 200 });
      }
      if (u.endsWith(`/blobs/${layerDigest}`)) {
        return new Response(gzLayer, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const s3 = new S3Storage({
      endpoint: s3Srv.endpoint,
      bucket: "unoci-e2e",
      region: "us-east-1",
      accessKeyId: "test-ak",
      secretAccessKey: "test-sk",
    });

    const srv = await createUnociServer({
      storage: s3,
      wasmModule: WASM_MODULE,
      staticDir: null,
      env: { UNOCI_ALLOW_ALL: "true" },
      fetchImpl: mockUpstreamFetch,
    });

    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      // Cold pull (MISS)
      const r1 = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/hello:latest`);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("x-unoci-cache"), "MISS");
      assert.equal(r1.headers.get("x-unoci-digest"), manifestDigest);
      const erofs = Buffer.from(await r1.arrayBuffer());
      assert.equal(erofs.subarray(0, 8).toString("ascii"), "KWDISTRO");
      assert.equal(erofs.readUInt32LE(1024), 0xe0f5e1e2);

      // Warm pull Range 206 (HIT)
      const r2 = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/hello:latest`, {
        headers: { Range: "bytes=1024-1027" },
      });
      assert.equal(r2.status, 206);
      assert.equal(r2.headers.get("x-unoci-cache"), "HIT");
      const magic = Buffer.from(await r2.arrayBuffer());
      assert.equal(magic.readUInt32LE(0), 0xe0f5e1e2);
    } finally {
      await new Promise((r) => srv.close(() => r()));
    }
  } finally {
    await s3Srv.close();
  }
});

await test("4.4 Cross-image shared layer deduplication, straddling Range, and missing extent 404", async () => {
  const s3Srv = await startMockS3Server();
  try {
    // Shared base layer: 12 KiB incompressible file (stays raw so SHARED-BASE-MARKER! sits at ONE_MIB)
    // + 24 KiB compressible file (compresses to 1 block via LZ4!)
    const basePayload = crypto.randomBytes(12 * 1024);
    basePayload.write("SHARED-BASE-MARKER!", 0, "ascii");
    const compressiblePayload = Buffer.from("hello-lz4-erofs-".repeat(1536)); // 24 KiB
    const baseTar = makeTar([
      makeTarHeader({ name: "base/shared.bin", typeflag: "0", size: basePayload.length }),
      pad512(basePayload),
      makeTarHeader({ name: "base/compressible.txt", typeflag: "0", size: compressiblePayload.length }),
      pad512(compressiblePayload),
    ]);
    const baseGz = zlib.gzipSync(baseTar);
    const baseDigest = "sha256:" + crypto.createHash("sha256").update(baseGz).digest("hex");
    const baseHex = baseDigest.slice(7);

    const appATar = makeTar([
      makeTarHeader({ name: "app/who.txt", typeflag: "0", size: 5 }),
      pad512(Buffer.from("app-a")),
    ]);
    const appAGz = zlib.gzipSync(appATar);
    const appADigest = "sha256:" + crypto.createHash("sha256").update(appAGz).digest("hex");

    const appBTar = makeTar([
      makeTarHeader({ name: "app/who.txt", typeflag: "0", size: 5 }),
      pad512(Buffer.from("app-b")),
    ]);
    const appBGz = zlib.gzipSync(appBTar);
    const appBDigest = "sha256:" + crypto.createHash("sha256").update(appBGz).digest("hex");

    const cfgBytes = Buffer.from(JSON.stringify({ architecture: "arm64", os: "linux", config: { Env: [] } }));
    const cfgDigest = "sha256:" + crypto.createHash("sha256").update(cfgBytes).digest("hex");

    const manifestA = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        config: { digest: cfgDigest, size: cfgBytes.length },
        layers: [
          { digest: baseDigest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: baseGz.length },
          { digest: appADigest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: appAGz.length },
        ],
      })
    );
    const manifestADigest = "sha256:" + crypto.createHash("sha256").update(manifestA).digest("hex");

    const manifestB = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        config: { digest: cfgDigest, size: cfgBytes.length },
        layers: [
          { digest: baseDigest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: baseGz.length },
          { digest: appBDigest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: appBGz.length },
        ],
      })
    );
    const manifestBDigest = "sha256:" + crypto.createHash("sha256").update(manifestB).digest("hex");

    const blobFetches = new Map();
    const mockUpstreamFetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith(s3Srv.endpoint)) return fetch(url, init);
      if (u.includes("/demo/app-a/manifests/latest")) {
        return new Response(manifestA, { status: 200, headers: { "docker-content-digest": manifestADigest } });
      }
      if (u.includes("/demo/app-b/manifests/latest")) {
        return new Response(manifestB, { status: 200, headers: { "docker-content-digest": manifestBDigest } });
      }
      if (u.endsWith(`/blobs/${cfgDigest}`)) return new Response(cfgBytes, { status: 200 });
      for (const [d, b] of [
        [baseDigest, baseGz],
        [appADigest, appAGz],
        [appBDigest, appBGz],
      ]) {
        if (u.endsWith(`/blobs/${d}`)) {
          blobFetches.set(d, (blobFetches.get(d) || 0) + 1);
          return new Response(b, { status: 200 });
        }
      }
      return new Response("not found", { status: 404 });
    };

    const s3 = new S3Storage({
      endpoint: s3Srv.endpoint,
      bucket: "unoci-shared",
      region: "us-east-1",
      accessKeyId: "test-ak",
      secretAccessKey: "test-sk",
    });

    const srv = await createUnociServer({
      storage: s3,
      wasmModule: WASM_MODULE,
      staticDir: null,
      env: { UNOCI_ALLOW_ALL: "true" },
      fetchImpl: mockUpstreamFetch,
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      // 1. Pull App A -> fetches base + appA (0 reused)
      const resA = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/app-a:latest`);
      assert.equal(resA.status, 200);
      assert.equal(resA.headers.get("x-unoci-reused-layers"), "0/2");
      const bytesA = Buffer.from(await resA.arrayBuffer());
      assert.equal(bytesA.subarray(0, 8).toString("ascii"), "KWDISTRO");
      assert.equal(bytesA.readUInt32LE(1024), 0xe0f5e1e2);
      assert.equal(blobFetches.get(baseDigest), 1);

      // 2. Pull App B -> MUST reuse shared base layer without re-fetching base blob!
      const resB = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/app-b:latest`);
      assert.equal(resB.status, 200);
      assert.equal(resB.headers.get("x-unoci-reused-layers"), "1/2");
      const bytesB = Buffer.from(await resB.arrayBuffer());
      assert.equal(bytesB.subarray(0, 8).toString("ascii"), "KWDISTRO");
      assert.equal(bytesB.readUInt32LE(1024), 0xe0f5e1e2);
      assert.equal(blobFetches.get(baseDigest), 1, "base layer must NOT be re-downloaded for App B");

      // Storage must only contain 3 layer-data blobs (base stored once, and LZ4-compressed!)
      const dataKeys = s3Srv.listKeys().filter((k) => k.startsWith("layer-data/"));
      assert.equal(dataKeys.length, 3, `expected 3 shared layer-data objects, got ${dataKeys.length}`);
      const baseDataHead = await s3.head(`layer-data/${baseHex}.bin`);
      assert.ok(
        baseDataHead && baseDataHead.size < basePayload.length + compressiblePayload.length,
        `expected LZ4 compression on base layer-data (got ${baseDataHead?.size} bytes)`
      );

      // 3. Straddling Range read crossing image-meta -> zero gap -> 1 MiB Layer 0 start
      // Also verify KWDISTRO.prefetch is stamped (whole image <= 16 MiB)
      assert.equal(Number(bytesB.readBigUInt64LE(24)), bytesB.length, "images <= 16 MiB should prefetch whole");
      const ONE_MIB = 1024 * 1024;
      const straddle = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/app-b:latest`, {
        headers: { Range: `bytes=4090-${ONE_MIB + 18}` },
      });
      assert.equal(straddle.status, 206);
      const straddleBuf = Buffer.from(await straddle.arrayBuffer());
      assert.equal(straddleBuf.length, ONE_MIB + 19 - 4090);
      assert.deepEqual(straddleBuf, bytesB.subarray(4090, ONE_MIB + 19));
      assert.equal(straddleBuf.subarray(straddleBuf.length - 19).toString("ascii"), "SHARED-BASE-MARKER!");

      // 4. Evicted shared layer-data returns 404 directly (no magic fallback)
      assert.equal(s3Srv.deleteKey(`layer-data/${baseHex}.bin`), true);
      const missing = await fetch(`http://127.0.0.1:${port}/v0/ghcr.io/demo/app-b:latest`, {
        headers: { Range: `bytes=${ONE_MIB}-${ONE_MIB + 18}` },
      });
      assert.equal(missing.status, 404);
    } finally {
      await new Promise((r) => srv.close(() => r()));
    }
  } finally {
    await s3Srv.close();
  }
});

// ===========================================================================
// 5. Follow-up Review Regressions (Backpressure, Stale Cache, OldGNU, UsrMerge)
// ===========================================================================
console.log("\n[5] Follow-up review regressions (pull() backpressure, stale /_vimg/, oldgnu, usrmerge)");

await test("5.1 GNU oldgnu tar header ignores atime at 345..357; rejects non-regular size>0 and GNU sparse 'S'", async () => {
  // Craft GNU oldgnu header: magic="ustar  \0" at 257..265, binary base-256 atime bytes at 345..357
  const hdr = Buffer.alloc(512, 0);
  hdr.write("bin/sh", 0, "utf8");
  hdr.write("0000755\0", 100, "ascii");
  hdr.write("0000000\0", 108, "ascii");
  hdr.write("0000000\0", 116, "ascii");
  hdr.write("00000000004\0", 124, "ascii");
  hdr.write("00000000000\0", 136, "ascii");
  hdr.fill(0x20, 148, 156);
  hdr.write("0", 156, 1, "ascii");
  hdr.write("ustar  \0", 257, "ascii");
  // Non-UTF-8 base-256 atime bytes in oldgnu offset 345..357 (would corrupt prefix or throw invalid_utf8_path!)
  Buffer.from([0x80, 0xff, 0x00, 0x00, 0x65, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde]).copy(hdr, 345);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");

  const tar = makeTar([hdr, pad512(Buffer.from("#!/bin/sh\n").subarray(0, 4))]);
  const enc = await WasmErofsEncoder.create(WASM_MODULE, {
    partSize: 64 * 1024,
    volumeName: "oldgnu",
    ociWhiteouts: "flatten",
    onPart: async () => {},
  });
  await enc.push(tar);
  assert.equal(enc.hasPath("bin/sh"), true, "oldgnu entry must be parsed as bin/sh without atime prefix");
  await enc.finish();

  // Symlink with non-zero size -> rejected
  const badSymTar = makeTar([
    makeTarHeader({ name: "bad/sym", typeflag: "2", linkname: "/etc/passwd", size: 512 }),
    Buffer.alloc(512, 0x41),
  ]);
  await assert.rejects(() => encodeTar(badSymTar), ErofsLimitError);

  // GNU sparse 'S' -> rejected
  const sparseTar = makeTar([makeTarHeader({ name: "sparse.bin", typeflag: "S", size: 0 })]);
  await assert.rejects(() => encodeTar(sparseTar), ErofsLimitError);
});

await test("5.2 Debian 12 merged-/usr distroless keeps /bin -> usr/bin and installs /bin/sh via skipExisting", async () => {
  // Layer 1: Debian 12 distroless layout (bin -> usr/bin symlink, existing /usr/bin/app)
  const debTar = makeTar([
    makeTarHeader({ name: "usr/", typeflag: "5", mode: 0o755 }),
    makeTarHeader({ name: "usr/bin/", typeflag: "5", mode: 0o755 }),
    makeTarHeader({ name: "usr/bin/app", typeflag: "0", mode: 0o755, size: 7 }),
    pad512(Buffer.from("app-bin")),
    makeTarHeader({ name: "bin", typeflag: "2", linkname: "usr/bin" }),
  ]);
  // Layer 2: BusyBox fallback with bin/, bin/busybox, bin/sh -> busybox, and a colliding usr/bin/app
  const bbTar = makeTar([
    makeTarHeader({ name: "bin/", typeflag: "5", mode: 0o755 }),
    makeTarHeader({ name: "bin/busybox", typeflag: "0", mode: 0o755, size: 7 }),
    pad512(Buffer.from("bb-exec")),
    makeTarHeader({ name: "bin/sh", typeflag: "1", linkname: "bin/busybox" }),
    makeTarHeader({ name: "usr/bin/app", typeflag: "0", mode: 0o755, size: 9 }),
    pad512(Buffer.from("CLOBBERED")),
  ]);

  const extract = async (tarBuf) => {
    const ext = await WasmLayerExtractor.create(WASM_MODULE, {
      partSize: 64 * 1024,
      onPart: async () => {},
    });
    await ext.push(tarBuf);
    return ext.finish();
  };

  const debIdx = await extract(debTar);
  const bbIdx = await extract(bbTar);

  const enc = await WasmErofsEncoder.create(WASM_MODULE, {
    partSize: 64 * 1024,
    volumeName: "distroless",
    ociWhiteouts: "flatten",
    onPart: async () => {},
  });
  enc.applyLayerIndex(0, debIdx.indexBytes);
  assert.equal(enc.hasPath("bin/sh"), false);
  assert.equal(enc.hasPath("usr/bin/app"), true);

  // Overlay BusyBox AFTER image layers with skipExisting=true
  enc.applyLayerIndex(256, bbIdx.indexBytes, { skipExisting: true });
  assert.equal(enc.hasPath("bin/sh"), true, "/bin/sh must resolve via /bin -> usr/bin");
  assert.equal(enc.hasPath("usr/bin/sh"), true, "/usr/bin/sh must exist");
  assert.equal(enc.hasPath("usr/bin/busybox"), true, "/usr/bin/busybox must exist");
  assert.equal(enc.hasPath("usr/bin/app"), true, "existing /usr/bin/app must be preserved");
  await enc.finish();
});

await test("5.3 ReadableStream pull() backpressure only fetches pages on consumer demand (no eager OOM)", async () => {
  const ONE_MIB = 1024 * 1024;
  const totalBytes = 20 * ONE_MIB;
  const hex = "a".repeat(64);
  const getCalls = [];

  const mockCacheMap = new Map();
  const mockCache = {
    async match(req) {
      const hit = mockCacheMap.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      mockCacheMap.set(req.url, res.clone());
    },
    async delete(req) {
      return mockCacheMap.delete(req.url);
    },
  };

  const manifest = {
    digest: `sha256:${hex}`,
    repo: "ghcr.io/astral-sh/uv",
    totalBytes,
    metaBytes: ONE_MIB,
    inodes: 2,
    metaBlkaddr: 1,
    metaKey: `image-meta/${hex}.meta`,
    codec: "lz4-64k",
    config: { env: [], workingDir: "/", entrypoint: [], cmd: [] },
    extents: [
      { start: 0, end: ONE_MIB, key: `image-meta/${hex}.meta`, srcOffset: 0 },
      { start: ONE_MIB, end: totalBytes, key: `layer-data/${"b".repeat(64)}.bin`, srcOffset: 0 },
    ],
  };

  const mockStorage = {
    async head() {
      return null;
    },
    async get(key, opts) {
      getCalls.push({ key, range: opts?.range });
      if (key === `images/${hex}.json`) {
        const b = Buffer.from(JSON.stringify(manifest));
        return { body: new ReadableStream({ start(c) { c.enqueue(b); c.close(); } }), size: b.length };
      }
      const len = opts?.range?.length ?? ONE_MIB;
      const buf = new Uint8Array(len);
      return { body: new ReadableStream({ start(c) { c.enqueue(buf); c.close(); } }), size: totalBytes };
    },
    async put() {},
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
    async createMultipartUpload() { throw new Error("unused"); },
  };

  const res = await handleUnociRequest(
    new Request(`https://unoci.dev/v0/ghcr.io/astral-sh/uv@sha256:${hex}`),
    { storage: mockStorage, wasmModule: WASM_MODULE, config: {}, cache: mockCache }
  );
  assert.equal(res.status, 200);
  const reader = res.body.getReader();

  // Read just the first chunk -> must NOT have eagerly fetched all 6 pages!
  const first = await reader.read();
  assert.equal(first.done, false);
  await new Promise((r) => setTimeout(r, 30));
  const dataFetchesAfter1Read = getCalls.filter((c) => !c.key.startsWith("images/")).length;
  assert.ok(
    dataFetchesAfter1Read <= 2,
    `pull() backpressure violated: fetched ${dataFetchesAfter1Read} pages after 1 read (expected <= 2)`
  );

  // Cancel slow consumer cleanly
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 30));
  const dataFetchesAfterCancel = getCalls.filter((c) => !c.key.startsWith("images/")).length;
  assert.ok(
    dataFetchesAfterCancel <= 2,
    `stream kept fetching after cancel (${dataFetchesAfterCancel} pages)`
  );
});

await test("5.4 Stale /_vimg/<hex> POP cache 404 trap evicts cache and rebuilds cleanly instead of returning 404", async () => {
  const s3Srv = await startMockS3Server();
  try {
    const tar = makeTar([
      makeTarHeader({ name: "bin/sh", typeflag: "0", mode: 0o755, size: 10 }),
      pad512(Buffer.from("#!/bin/sh\n")),
    ]);
    const gzLayer = zlib.gzipSync(tar);
    const layerDigest = "sha256:" + crypto.createHash("sha256").update(gzLayer).digest("hex");
    const cfgBytes = Buffer.from(JSON.stringify({ architecture: "arm64", os: "linux", config: { Env: [] } }));
    const cfgDigest = "sha256:" + crypto.createHash("sha256").update(cfgBytes).digest("hex");
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        config: { digest: cfgDigest, size: cfgBytes.length },
        layers: [{ digest: layerDigest, mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: gzLayer.length }],
      })
    );
    const manifestDigest = "sha256:" + crypto.createHash("sha256").update(manifestBytes).digest("hex");
    const hex = manifestDigest.slice(7);

    const mockUpstreamFetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith(s3Srv.endpoint)) return fetch(url, init);
      if (u.includes("/manifests/")) {
        return new Response(manifestBytes, { status: 200, headers: { "docker-content-digest": manifestDigest } });
      }
      if (u.endsWith(`/blobs/${cfgDigest}`)) return new Response(cfgBytes, { status: 200 });
      if (u.endsWith(`/blobs/${layerDigest}`)) return new Response(gzLayer, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const s3 = new S3Storage({
      endpoint: s3Srv.endpoint,
      bucket: "unoci-stale",
      region: "us-east-1",
      accessKeyId: "test-ak",
      secretAccessKey: "test-sk",
    });

    const mockCacheMap = new Map();
    const mockCache = {
      async match(req) {
        const hit = mockCacheMap.get(req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        mockCacheMap.set(req.url, res.clone());
      },
      async delete(req) {
        return mockCacheMap.delete(req.url);
      },
    };

    const rt = {
      storage: s3,
      wasmModule: WASM_MODULE,
      config: { UNOCI_ALLOW_ALL: "true" },
      cache: mockCache,
      fetchImpl: mockUpstreamFetch,
    };

    // 1. Cold build populates S3 + POP caches.default (/_vimg/<hex> + /_r2p/...)
    const url = `https://unoci.dev/v0/ghcr.io/demo/stale@sha256:${hex}`;
    const r1 = await handleUnociRequest(new Request(url, { headers: { Range: "bytes=0-15" } }), rt);
    assert.equal(r1.status, 206);
    assert.ok(mockCacheMap.has(`https://unoci.dev/_vimg/${hex}`), "expected /_vimg/<hex> cached in POP");

    // 2. Simulate R2 30-day TTL expiration (image-meta + images json deleted) & page cache evicted,
    //    while /_vimg/<hex> is STILL stuck in POP caches.default!
    s3Srv.deleteKey(`image-meta/${hex}.meta`);
    s3Srv.deleteKey(`images/${hex}.json`);
    for (const k of [...mockCacheMap.keys()]) {
      if (k.includes("/_r2p/")) mockCacheMap.delete(k);
    }

    // 3. Request MUST evict stale /_vimg/<hex>, rebuild cleanly, and return 206 (NOT permanent 404!)
    const r2 = await handleUnociRequest(new Request(url, { headers: { Range: "bytes=0-15" } }), rt);
    assert.equal(r2.status, 206, `expected 206 rebuild after stale /_vimg/ eviction, got ${r2.status}`);
    const headBytes = Buffer.from(await r2.arrayBuffer());
    assert.equal(headBytes.subarray(0, 8).toString("ascii"), "KWDISTRO");
  } finally {
    await s3Srv.close();
  }
});

await test("5.5 index.docker.io honors mirrorOnly, duplicate leading slashes blocked in server/index.ts, internal -only errors redacted", async () => {
  // index.docker.io normalizes to registry-1.docker.io and honors mirrorOnly
  const parsed = parseImageRef("index.docker.io/alpine:3.24");
  assert.equal(parsed.registry, "registry-1.docker.io");
  assert.equal(parsed.repo, "library/alpine");
  const pol = checkImagePolicy(parsed, {});
  assert.equal(pol.allowed, true);
  assert.equal(pol.mirrorOnly, true);

  // Duplicate leading slashes (/%2f_headers and //evil.example/foo) cannot bypass static denylist or redirect
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "unoci-sec-slash-"));
  try {
    await fs.writeFile(path.join(tmpDir, "_headers"), "secret headers");
    await fs.writeFile(path.join(tmpDir, "index.html"), "<html>ok</html>");
    const srv = await createUnociServer({
      storage: new FsStorage(tmpDir),
      wasmModule: WASM_MODULE,
      staticDir: tmpDir,
      env: {},
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const r1 = await fetch(`http://127.0.0.1:${port}/%2f_headers`);
      assert.equal(r1.status, 404, "GET /%2f_headers must return 404");

      // Send raw HTTP request with //evil.example/test
      const rawStatus = await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: "//evil.example/test", method: "GET" }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(rawStatus, 404, "GET //evil.example/test must return 404");
    } finally {
      await new Promise((r) => srv.close(() => r()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Unanchored `*-only` internal storage errors must be redacted as generic 502
  const errRes = await handleUnociRequest(new Request("https://unoci.dev/v0/ghcr.io/astral-sh/uv:latest"), {
    storage: new FsStorage(os.tmpdir()),
    wasmModule: WASM_MODULE,
    config: {},
    fetchImpl: async () => {
      throw new Error("internal read-only filesystem /var/secret");
    },
  });
  assert.equal(errRes.status, 502);
  const errBody = await errRes.json();
  assert.equal(errBody.error, "upstream or storage error");
});

console.log(`\nSecurity suite result: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
