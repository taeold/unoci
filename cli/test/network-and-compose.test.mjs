import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { ComposeStack, Container, removeVolume } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "../bin/unoci.mjs");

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

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

describe("Tier 2: TCP bridge concurrency, Compose orchestration, snapshots & CLI subprocesses", () => {
  it("handles fixed host port + 8 concurrent TCP clients + abrupt disconnect cleanly", async () => {
    const fixedPort = await getFreePort();
    const ctr = await Container.run("valkey/valkey:8-alpine", {
      ports: [`${fixedPort}:6379`],
    });
    try {
      assert.equal(ctr.port(6379), fixedPort);

      // Abruptly destroy a socket to ensure the bridge doesn't crash or wedge
      const rude = net.createConnection({ host: "127.0.0.1", port: fixedPort });
      await new Promise((r) => rude.once("connect", r));
      rude.destroy();

      // 8 concurrent TCP clients writing & reading distinct keys simultaneously
      const results = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          await tcpExchange(fixedPort, `SET c:${i} val-${i}\r\n`, "+OK");
          const got = await tcpExchange(fixedPort, `GET c:${i}\r\n`, `val-${i}`);
          return got.includes(`val-${i}`);
        }),
      );
      assert.deepEqual(results, Array(8).fill(true));
    } finally {
      await ctr.stop();
    }
  });

  it("cleans up the guest VM cleanly when the requested host port is already in use (EADDRINUSE)", async () => {
    const occupied = net.createServer();
    await new Promise((r) => occupied.listen(0, "127.0.0.1", r));
    const busyPort = occupied.address().port;
    try {
      await assert.rejects(
        () =>
          Container.run("valkey/valkey:8-alpine", {
            ports: [`${busyPort}:6379`],
          }),
        (err) => err?.code === "EADDRINUSE" || /EADDRINUSE/i.test(String(err?.message)),
      );
    } finally {
      await new Promise((r) => occupied.close(r));
    }
  });

  it("runs multi-service docker-compose.yml with depends_on, ${VAR:-default}, named volume & down({removeVolumes})", async () => {
    const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-t2-compose-"));
    const proj = path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]+/g, "");
    const p1 = await getFreePort();
    const p2 = await getFreePort();
    fs.writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `services:
  cache:
    image: valkey/valkey:8-alpine
    ports:
      - "\${TEST_CACHE_PORT:-${p1}}:6379"
    volumes:
      - cache_data:/data
  mail:
    image: axllent/mailpit:latest
    depends_on:
      - cache
    ports:
      - "${p2}:1025"

volumes:
  cache_data:
`,
    );
    try {
      const stack = await ComposeStack.up({ cwd: dir });
      try {
        assert.equal(stack.get("cache").port(6379), p1);
        assert.equal(stack.get("mail").port(1025), p2);
        assert.match(await tcpExchange(p1, "PING\r\n", "+PONG"), /\+PONG/);
        assert.match(await tcpExchange(p2, null, "220 "), /Mailpit ESMTP/);
      } finally {
        await stack.down({ removeVolumes: true });
      }
    } finally {
      removeVolume(`${proj}_cache_data`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back container state via SDK snapshot()/restore() while keeping host port identical", async () => {
    const ctr = await Container.run("valkey/valkey:8-alpine", {
      ports: [6379],
      worker: false,
    });
    try {
      const port = ctr.port(6379);
      assert.match(await tcpExchange(port, "SET base keep\r\n", "+OK"), /\+OK/);
      const snap = await ctr.snapshot();

      assert.match(await tcpExchange(port, "SET temp vanish\r\n", "+OK"), /\+OK/);
      assert.match(await tcpExchange(port, "SET base mutated\r\n", "+OK"), /\+OK/);

      await ctr.restore(snap);
      assert.equal(ctr.port(6379), port);
      assert.match(await tcpExchange(port, "GET temp\r\n", "$-1"), /\$-1/);
      assert.match(await tcpExchange(port, "GET base\r\n", "keep"), /keep/);
    } finally {
      await ctr.stop();
    }
  });

  it("executes real CLI subprocesses: `unoci run`, `unoci compose run SERVICE CMD` (exit code 0 & 7), and `unoci volume ls/rm`", async () => {
    const bunBin = process.execPath;

    // 1) `unoci run --rm alpine:3.21`
    const r1 = spawnSync(bunBin, [CLI_BIN, "run", "--rm", "-e", "HI=cli", "alpine:3.21", "/bin/sh", "-c", 'echo "ok:$HI"'], {
      encoding: "utf8",
      env: process.env,
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.stdout.trim(), "ok:cli");

    // A guest-only tool must reach its sibling via Compose DNS. The
    // one-off must not bind its service ports or wait for its healthcheck.
    const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-cli-sub-"));
    const file = path.join(dir, "compose.yaml");
    fs.writeFileSync(file, `services:
  kv:
    image: valkey/valkey:8-alpine
    healthcheck: {test: ["CMD", "valkey-cli", "ping"]}
  other:
    image: alpine:3.21
    command: ["sleep", "120"]
  client:
    image: valkey/valkey:8-alpine
    depends_on: {kv: {condition: service_healthy}}
    command: ["valkey-cli", "-h", "kv", "ping"]
    environment: {FROM_SERVICE: inherited}
    ports: ["9999:9999"]
    healthcheck: {test: ["CMD", "false"], retries: 1}
`);
    const compose = (...args) => spawnSync(bunBin, [CLI_BIN, "compose", "-f", file, ...args],
      { encoding: "utf8", timeout: 30000 });
    try {
      const ok = compose("run", "--rm", "-T", "client");
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(ok.stdout.trim(), "PONG");
      const ps = compose("ps");
      assert.match(ps.stdout, /kv/);
      assert.doesNotMatch(ps.stdout, /client/);
      const fail = compose("run", "--rm", "-T", "--entrypoint", "sh", "-e", "OVERRIDE=yes", "-w", "/tmp",
        "client", "-c", 'echo "$FROM_SERVICE:$OVERRIDE:$PWD:$1"; echo err >&2; exit 7', "test", "--help");
      assert.equal(fail.status, 7, fail.stderr);
      assert.equal(fail.stdout.trim(), "inherited:yes:/tmp:--help");
      assert.equal(fail.stderr.trim(), "err");
      const up = compose("up", "-d", "other");
      assert.equal(up.status, 0, up.stderr);
      assert.match(compose("ps").stdout, /other/);
    } finally {
      compose("down");
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // 3) `unoci volume ls` & `unoci volume rm`
    const vol = `cli_vol_${process.pid}`;
    const rVolWrite = spawnSync(
      bunBin,
      [CLI_BIN, "run", "-v", `${vol}:/data`, "alpine:3.21", "/bin/sh", "-c", "echo hi > /data/a"],
      { encoding: "utf8", env: process.env },
    );
    assert.equal(rVolWrite.status, 0, rVolWrite.stderr);

    const rLs = spawnSync(bunBin, [CLI_BIN, "volume", "ls"], { encoding: "utf8", env: process.env });
    assert.equal(rLs.status, 0);
    assert.match(rLs.stdout, new RegExp(vol));

    const rRm = spawnSync(bunBin, [CLI_BIN, "volume", "rm", vol], { encoding: "utf8", env: process.env });
    assert.equal(rRm.status, 0);
    assert.match(rRm.stdout, new RegExp(vol));
  });
});
