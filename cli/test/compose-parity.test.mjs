import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { getSocketPath, listVolumes, removeVolume } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "../bin/unoci.mjs");
const BUN = process.execPath;

function runCli(args, cwd) {
  return spawnSync(BUN, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: process.env,
    timeout: 60_000,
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

function tcpExchange(port, sendStr, expect) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    let buf = "";
    const t = setTimeout(() => {
      s.destroy();
      reject(new Error(`Timeout waiting for ${expect}, got ${JSON.stringify(buf)}`));
    }, 5000);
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

describe("Tier 2: Full Docker Compose parity (up -d, ps, logs, exec, down -v, .env, env_file, healthcheck)", () => {
  it("runs full detached lifecycle: up -d -> ps -> exec -> logs -> down -v with .env, env_file & healthcheck", async () => {
    const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-parity-"));
    const proj = `parity_${process.pid}`;
    const cachePort = await getFreePort();
    const mailPort = await getFreePort();

    fs.writeFileSync(path.join(dir, ".env"), `CACHE_PORT=${cachePort}\nFROM_DOT_ENV=dotenv_ok\n`);
    fs.writeFileSync(path.join(dir, "service.env"), `FROM_ENV_FILE=envfile_ok\nOVERRIDE_ME=from_file\n`);
    fs.writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `name: ${proj}
services:
  cache:
    image: valkey/valkey:8-alpine
    env_file:
      - ./service.env
    environment:
      DOT_VAL: \${FROM_DOT_ENV}
      OVERRIDE_ME: from_compose
    ports:
      - "\${CACHE_PORT}:6379"
    volumes:
      - cache_data:/data
    healthcheck:
      test: ["CMD", "valkey-cli", "ping"]
      interval: 200ms
      retries: 10

  mail:
    image: axllent/mailpit:latest
    depends_on:
      cache:
        condition: service_healthy
    ports:
      - "${mailPort}:1025"

volumes:
  cache_data:
`,
    );

    try {
      // 1) `unoci compose up -d`
      const up = runCli(["compose", "up", "-d"], dir);
      assert.equal(up.status, 0, `up -d failed:\n${up.stderr}\n${up.stdout}`);
      assert.match(up.stdout, /cache/);
      assert.match(up.stdout, /mail/);
      assert.match(up.stdout, new RegExp(`127\\.0\\.0\\.1:${cachePort}->6379/tcp`));

      // 2) `unoci compose ps`
      const ps = runCli(["compose", "ps"], dir);
      assert.equal(ps.status, 0, ps.stderr);
      assert.match(ps.stdout, /NAME\s+IMAGE\s+STATUS\s+PORTS/);
      assert.match(ps.stdout, /cache/);
      assert.match(ps.stdout, /mail/);

      // 3) Live host TCP against both detached services
      assert.match(await tcpExchange(cachePort, "PING\r\n", "+PONG"), /\+PONG/);
      assert.match(await tcpExchange(mailPort, null, "220 "), /Mailpit ESMTP/);

      // 4) `unoci compose exec` (env_file + .env precedence + live valkey-cli + non-zero exit code)
      const exEnv = runCli(
        ["compose", "exec", "cache", "/bin/sh", "-c", 'echo "$FROM_ENV_FILE:$DOT_VAL:$OVERRIDE_ME"'],
        dir,
      );
      assert.equal(exEnv.status, 0, exEnv.stderr);
      assert.equal(exEnv.stdout.trim(), "envfile_ok:dotenv_ok:from_compose");

      const exSet = runCli(["compose", "exec", "cache", "valkey-cli", "SET", "k", "via-exec"], dir);
      assert.equal(exSet.status, 0, exSet.stderr);
      assert.equal(exSet.stdout.trim(), "OK");

      const exGet = runCli(["compose", "exec", "cache", "valkey-cli", "GET", "k"], dir);
      assert.equal(exGet.status, 0, exGet.stderr);
      assert.equal(exGet.stdout.trim(), "via-exec");

      const exFail = runCli(
        ["compose", "exec", "cache", "/bin/sh", "-c", 'echo "$1"; exit 9', "test", "-h"],
        dir,
      );
      assert.equal(exFail.status, 9, exFail.stderr);
      assert.equal(exFail.stdout.trim(), "-h");

      // 5) `unoci compose logs`
      const logs = runCli(["compose", "logs", "cache"], dir);
      assert.equal(logs.status, 0, logs.stderr);
      assert.match(logs.stdout, /cache\s+\|/);

      // Named volume should exist before `down -v`
      assert.ok(listVolumes().some((v) => v.name === `${proj}_cache_data`));

      // 6) `unoci compose down -v`
      const down = runCli(["compose", "down", "-v"], dir);
      assert.equal(down.status, 0, down.stderr);
      assert.equal(fs.existsSync(getSocketPath(proj)), false);
      assert.equal(listVolumes().some((v) => v.name === `${proj}_cache_data`), false);

      // 7) `unoci compose ps` reports no services running
      const psAfter = runCli(["compose", "ps"], dir);
      assert.equal(psAfter.status, 0);
      assert.match(psAfter.stdout, /No services running/);
    } finally {
      runCli(["compose", "down", "-v"], dir);
      removeVolume(`${proj}_cache_data`);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes container-to-container TCP & DNS by Compose service name (even for unpublished internal ports)", async () => {
    const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-dns-"));
    const proj = `dns_${process.pid}`;
    fs.writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `name: ${proj}
services:
  cache:
    image: valkey/valkey:8-alpine
    healthcheck:
      test: ["CMD", "valkey-cli", "ping"]
      interval: 200ms
      retries: 10
  web:
    image: nginx:alpine
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1/ >/dev/null"]
      interval: 200ms
      retries: 10
  app:
    image: alpine:3.21
    depends_on:
      cache:
        condition: service_healthy
      web:
        condition: service_healthy
    command: ["sleep", "60"]
`,
    );
    try {
      const up = runCli(["compose", "up", "-d"], dir);
      assert.equal(up.status, 0, `up -d failed:\n${up.stderr}\n${up.stdout}`);

      // 1) Inside `app`, resolve & fetch `http://web/` by service name (web has NO host ports!)
      const httpRes = runCli(["compose", "exec", "app", "wget", "-qO-", "http://web/"], dir);
      assert.equal(httpRes.status, 0, `http://web/ failed:\n${httpRes.stderr}`);
      assert.match(httpRes.stdout, /Welcome to nginx/i);

      // 2) Inside `app`, talk TCP directly to `cache:6379` by service name (cache has NO host ports!)
      const kvRes = runCli(
        ["compose", "exec", "app", "/bin/sh", "-c", 'printf "PING\\r\\nQUIT\\r\\n" | nc cache 6379'],
        dir,
      );
      assert.equal(kvRes.status, 0, `nc cache 6379 failed:\n${kvRes.stderr}`);
      assert.match(kvRes.stdout, /\+PONG/);
    } finally {
      runCli(["compose", "down", "-v"], dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast and leaves no orphan daemon when a service healthcheck fails", async () => {
    const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-hc-fail-"));
    const proj = `hcfail_${process.pid}`;
    const p = await getFreePort();
    fs.writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `name: ${proj}
services:
  bad:
    image: valkey/valkey:8-alpine
    ports:
      - "${p}:6379"
    healthcheck:
      test: ["CMD-SHELL", "echo unhealthy-check >&2; exit 1"]
      interval: 200ms
      retries: 2
`,
    );
    try {
      const up = runCli(["compose", "up", "-d"], dir);
      assert.notEqual(up.status, 0);
      assert.match(up.stderr, /failed healthcheck/i);
      assert.match(up.stderr, /unhealthy-check/);
      assert.equal(fs.existsSync(getSocketPath(proj)), false);
    } finally {
      runCli(["compose", "down", "-v"], dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("removes only declared, non-external volumes with or without a daemon", () => {
  const cwd = fs.mkdtempSync(path.join("/tmp", "unoci-owned-"));
  const volumes = path.join(cwd, "volumes");
  const cli = (...args) => spawnSync(BUN, [CLI_BIN, "compose", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, UNOCI_CACHE_DIR: cwd },
  });
  try {
    fs.mkdirSync(volumes);
    fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: app
services: {}
volumes:
  data:
  custom: {name: specified}
  shared: {external: true}
  alias: {name: app_shared, external: true}
`);
    for (const active of [false, true]) {
      const keep = ["app_test_data", "app_unused", "shared", "app_shared", "app_alias"];
      for (const name of [...keep, "app_data", "specified"]) {
        fs.writeFileSync(path.join(volumes, name + ".img"), name);
      }
      if (active) {
        const up = cli("up", "-d");
        assert.equal(up.status, 0, up.stderr);
      }
      const down = cli("down", "-v");
      assert.equal(down.status, 0, down.stderr);
      assert.deepEqual(fs.readdirSync(volumes).sort(), keep.map(n => n + ".img").sort());
    }
  } finally {
    cli("down");
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("supports compose port on detached stacks with ephemeral and long-form ports", () => {
  const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-port-"));
  const proj = `port_${process.pid}_${Date.now()}`;
  const run = (...args) =>
    spawnSync(BUN, [CLI_BIN, "compose", "-p", proj, ...args], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
    });
  try {
    fs.writeFileSync(
      path.join(dir, "compose.yaml"),
      `services:
  cache:
    image: valkey/valkey:8-alpine
    ports:
      - target: 6379
        published: ""
        host_ip: 127.0.0.1
`,
    );
    const up = run("up", "-d");
    assert.equal(up.status, 0, up.stderr);

    const portRes = run("port", "cache", "6379");
    assert.equal(portRes.status, 0, portRes.stderr);
    assert.match(portRes.stdout.trim(), /^127\.0\.0\.1:\d+$/);

    const restart = run("restart", "-t", "1", "cache");
    assert.equal(restart.status, 0, restart.stderr);
    assert.equal(run("port", "cache", "6379").stdout, portRes.stdout);
    assert.equal(run("exec", "-T", "cache", "valkey-cli", "ping").stdout.trim(), "PONG");

    const badPort = run("port", "cache", "9999");
    assert.notEqual(badPort.status, 0);
  } finally {
    run("down", "-v");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("restarts a shell service without leaving the old child running", () => {
  const dir = fs.mkdtempSync(path.join("/dev/shm", "unoci-restart-"));
  const compose = (...args) => runCli(["compose", ...args], dir);
  try {
    fs.writeFileSync(path.join(dir, "compose.yaml"), `services:
  app:
    image: alpine:3.21
    command: ["sh", "-c", "sleep 120 & echo $$! >> /tmp/pids; wait"]
`);
    const up = compose("up", "--wait");
    assert.equal(up.status, 0, up.stderr);
    const restart = compose("restart", "-t", "1", "app");
    assert.equal(restart.status, 0, restart.stderr);
    const probe = compose("exec", "-T", "app", "sh", "-c",
      'set -- $(cat /tmp/pids); test "$#" = 2 && ! kill -0 "$1" 2>/dev/null && kill -0 "$2"');
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(compose("stop", "app").status, 0);
    const again = compose("up", "--wait", "app");
    assert.equal(again.status, 0, again.stderr);
    assert.equal(compose("ps", "--services").stdout.trim(), "app");
  } finally {
    compose("down");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
