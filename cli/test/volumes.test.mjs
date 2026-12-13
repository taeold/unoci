import os from "node:os";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";
import { Container, listVolumes, removeVolume } from "../src/index.mjs";

function httpGet(port, reqPath = "/") {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    let buf = "";
    const t = setTimeout(() => {
      s.destroy();
      reject(new Error(`HTTP timeout on :${port}${reqPath}`));
    }, 5000);
    s.on("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
    s.on("connect", () => {
      s.write(`GET ${reqPath} HTTP/1.0\r\nHost: localhost\r\n\r\n`);
    });
    s.on("data", (d) => { buf += d.toString("utf8"); });
    s.on("end", () => {
      clearTimeout(t);
      resolve(buf);
    });
  });
}

describe("Tier 2: Host bind mounts (rw/ro/single-file) & Docker named ext4 volumes", () => {
  it("supports read-write bind mounts (host <-> container two-way visibility)", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/dev/shm", "unoci-rw-"));
    fs.writeFileSync(path.join(tmpDir, "from-host.txt"), "hello-host\n");
    try {
      let stdout = "";
      const ctr = await Container.run("alpine:3.21", {
        volumes: [`${tmpDir}:/work`],
        cmd: ["/bin/sh", "-ec", 'cat /work/from-host.txt && echo "hello-guest" > /work/from-guest.txt'],
        onStdout: (_b, s) => { stdout += s; },
      });
      try {
        assert.equal((await ctr.wait()).exitCode, 0);
        assert.equal(stdout.trim(), "hello-host");
        assert.equal(fs.readFileSync(path.join(tmpDir, "from-guest.txt"), "utf8").trim(), "hello-guest");
      } finally {
        await ctr.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces read-only bind mounts (:ro rejects writes with EROFS)", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/dev/shm", "unoci-ro-"));
    fs.writeFileSync(path.join(tmpDir, "secret.txt"), "read-only-val\n");
    try {
      let stdout = "";
      const ctr = await Container.run("alpine:3.21", {
        volumes: [`${tmpDir}:/work:ro`],
        cmd: ["/bin/sh", "-c", 'cat /work/secret.txt; if touch /work/nope 2>/dev/null; then echo WROTE; exit 1; else echo BLOCKED; fi'],
        onStdout: (_b, s) => { stdout += s; },
      });
      try {
        assert.equal((await ctr.wait()).exitCode, 0);
        assert.deepEqual(stdout.trim().split("\n"), ["read-only-val", "BLOCKED"]);
        assert.equal(fs.existsSync(path.join(tmpDir, "nope")), false);
      } finally {
        await ctr.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents guest root from overwriting a read-only single-file copy", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-file-"));
    const file = path.join(dir, "config");
    try {
      fs.writeFileSync(file, "original");
      const ctr = await Container.run("alpine:3.21", {
        volumes: [`${file}:/etc/test-config:ro`],
        user: "root",
        cmd: ["/bin/sh", "-c", 'if echo changed > /etc/test-config; then exit 1; fi; test "$(cat /etc/test-config)" = original'],
      });
      try {
        assert.equal((await ctr.wait()).exitCode, 0);
      } finally {
        await ctr.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports single-file bind mounts (-v ./index.html:/usr/share/nginx/html/index.html) with real nginx:alpine", async () => {
    const tmpDir = fs.mkdtempSync(path.join("/dev/shm", "unoci-nginx-"));
    const htmlFile = path.join(tmpDir, "custom.html");
    fs.writeFileSync(htmlFile, "<h1>served-via-unoci-bind-mount</h1>\n");
    try {
      const ctr = await Container.run("nginx:alpine", {
        ports: [80],
        volumes: [`${htmlFile}:/usr/share/nginx/html/index.html:ro`],
      });
      try {
        const res = await httpGet(ctr.port(80), "/");
        assert.match(res, /^HTTP\/1\.[01] 200 OK/);
        assert.match(res, /served-via-unoci-bind-mount/);
      } finally {
        await ctr.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists files, POSIX permissions (chmod 0700), and chown across restarts via named ext4 volumes", async () => {
    const volName = `t2_vol_${process.pid}`;
    removeVolume(volName);
    try {
      // Container 1 writes file + chmod 0700 + chown nobody into named volume
      const c1 = await Container.run("alpine:3.21", {
        volumes: [`${volName}:/data`],
        cmd: [
          "/bin/sh",
          "-ec",
          'mkdir -p /data/db && chmod 0700 /data/db && chown 65534:65534 /data/db && echo "v1-data" > /data/db/file.txt',
        ],
      });
      assert.equal((await c1.wait()).exitCode, 0);
      await c1.stop();

      const vols = listVolumes();
      assert.ok(vols.some((v) => v.name === volName));

      // Container 2 mounts the same named volume on a fresh VM and verifies mode, uid, and content
      let out = "";
      const c2 = await Container.run("alpine:3.21", {
        volumes: [`${volName}:/data`],
        cmd: ["/bin/sh", "-ec", 'stat -c "%a %u:%g" /data/db && cat /data/db/file.txt'],
        onStdout: (_b, s) => { out += s; },
      });
      assert.equal((await c2.wait()).exitCode, 0);
      await c2.stop();
      assert.deepEqual(out.trim().split("\n"), ["700 65534:65534", "v1-data"]);

      // Verify relabeled volume is NOT auto-mounted on /data by unkernel's init
      let mountOut = "";
      const c3 = await Container.run("alpine:3.21", {
        volumes: [`${volName}:/var/lib/app`],
        cmd: ["/bin/sh", "-ec", 'grep " /data " /proc/mounts || echo NO_AUTO_DATA'],
        onStdout: (_b, s) => { mountOut += s; },
      });
      assert.equal((await c3.wait()).exitCode, 0);
      await c3.stop();
      assert.equal(mountOut.trim(), "NO_AUTO_DATA");

      assert.equal(removeVolume(volName), true);
      assert.equal(listVolumes().some((v) => v.name === volName), false);
    } finally {
      removeVolume(volName);
    }
  });

  it("mounts real tmpfs filesystems inside Linux guests (both tmpfs: and long-form volume)", async () => {
    let out = "";
    const ctr = await Container.run("alpine:3.21", {
      tmpfs: ["/ram1:size=16m"],
      volumes: [{ type: "tmpfs", target: "/ram2", tmpfs: { size: "8m" } }],
      cmd: [
        "/bin/sh",
        "-ec",
        'echo ok1 > /ram1/f && echo ok2 > /ram2/f && grep " /ram1 tmpfs " /proc/mounts >/dev/null && grep " /ram2 tmpfs " /proc/mounts >/dev/null && cat /ram1/f /ram2/f',
      ],
      onStdout: (_b, s) => { out += s; },
    });
    try {
      assert.equal((await ctr.wait()).exitCode, 0);
      assert.deepEqual(out.trim().split("\n"), ["ok1", "ok2"]);
    } finally {
      await ctr.stop();
    }
  });
});
