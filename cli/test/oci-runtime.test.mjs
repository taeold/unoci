import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import { Container } from "../src/index.mjs";

function tcpExchange(port, sendStr, expect, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    let buf = "";
    const t = setTimeout(() => {
      s.destroy();
      reject(new Error(`Timeout waiting for ${JSON.stringify(expect)}, got ${JSON.stringify(buf)}`));
    }, timeoutMs);
    s.on("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
    s.on("connect", () => {
      if (sendStr) s.write(sendStr);
    });
    s.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes(expect)) {
        clearTimeout(t);
        s.end();
        resolve(buf);
      }
    });
  });
}

describe("Tier 2: OCI spec fidelity, SMP, remote fallback & crash diagnostics", () => {
  it("propagates non-zero exit codes, env vars (including '='), workdir, and separates stdout/stderr", async () => {
    let stdout = "";
    let stderr = "";
    const ctr = await Container.run("alpine:3.21", {
      env: { MY_VAR: "a=b=c", EMPTY_OK: "yes" },
      workdir: "/tmp",
      cmd: ["/bin/sh", "-c", 'printf "OUT:%s:%s\\n" "$PWD" "$MY_VAR"; printf "ERR:boom\\n" >&2; exit 42'],
      onStdout: (_b, s) => { stdout += s; },
      onStderr: (_b, s) => { stderr += s; },
    });
    try {
      const res = await ctr.wait();
      assert.equal(res.exitCode, 42);
      assert.equal(stdout.trim(), "OUT:/tmp:a=b=c");
      assert.equal(stderr.trim(), "ERR:boom");
    } finally {
      await ctr.stop();
    }
  });

  it("honors stock OCI non-root USER (memcached:1-alpine boots unmodified as 'memcache')", async () => {
    const ctr = await Container.run("memcached:1-alpine", {
      ports: [11211],
    });
    try {
      const port = ctr.port(11211);
      assert.match(await tcpExchange(port, "set k1 0 0 5\r\nhello\r\n", "STORED\r\n"), /STORED/);
      assert.match(await tcpExchange(port, "get k1\r\n", "END\r\n"), /hello/);
      const who = await ctr.exec("/bin/sh", ["-c", "ps -o user,comm | grep memcached"]);
      assert.match(who.stdout, /memcache/);
    } finally {
      await ctr.stop();
    }
  });

  it("supports numeric UID:GID USER even when absent from /etc/passwd (scratch/distroless images)", async () => {
    let stdout = "";
    const ctr = await Container.run("alpine:3.21", {
      user: "10001:10001",
      cmd: ["/bin/sh", "-c", "id -u && id -g"],
      onStdout: (_b, s) => { stdout += s; },
    });
    try {
      assert.equal((await ctr.wait()).exitCode, 0);
      assert.deepEqual(stdout.trim().split("\n"), ["10001", "10001"]);
    } finally {
      await ctr.stop();
    }
  });

  it("fails fast with container stderr logs when a service crashes before binding its port", async () => {
    const t0 = performance.now();
    await assert.rejects(
      () =>
        Container.run("alpine:3.21", {
          ports: [9999],
          cmd: ["/bin/sh", "-c", 'echo "fatal: bad config" >&2; exit 3'],
          readyTimeoutMs: 30_000,
        }),
      (err) => {
        assert.match(err.message, /exited before port 9999/i);
        assert.match(err.message, /exitCode=3/);
        assert.match(err.message, /fatal: bad config/);
        return true;
      },
    );
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 10_000, `Expected fail-fast (<10s), took ${Math.round(elapsed)} ms`);
  });

  it("exposes multiple guest CPUs when cpus: 2 (SMP) is requested", async () => {
    let stdout = "";
    const ctr = await Container.run("alpine:3.21", {
      cpus: 2,
      cmd: ["/bin/sh", "-c", "nproc"],
      onStdout: (_b, s) => { stdout += s; },
    });
    try {
      assert.equal((await ctr.wait()).exitCode, 0);
      assert.equal(stdout.trim(), "2");
    } finally {
      await ctr.stop();
    }
  });

  it("supports --remote (unoci.dev) streaming and falls back cleanly to direct OCI if unallowlisted", async () => {
    // 1) Public allowlisted image via unoci.dev remote streaming
    let out1 = "";
    const c1 = await Container.run("alpine:3.21", {
      remote: true,
      cmd: ["/bin/sh", "-c", "echo remote-ok"],
      onStdout: (_b, s) => { out1 += s; },
    });
    try {
      assert.equal(c1.source, "unoci.dev");
      assert.equal((await c1.wait()).exitCode, 0);
      assert.equal(out1.trim(), "remote-ok");
    } finally {
      await c1.stop();
    }

    // 2) Unallowlisted image with remote:true falls back cleanly to direct OCI
    const c2 = await Container.run("valkey/valkey:8-alpine", {
      remote: true,
      ports: [6379],
    });
    try {
      assert.match(c2.source, /^direct-/);
      assert.match(await tcpExchange(c2.port(6379), "PING\r\n", "+PONG"), /\+PONG/);
    } finally {
      await c2.stop();
    }
  });
});
