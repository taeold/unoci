import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

const bin = fileURLToPath(new URL("../bin/unoci.mjs", import.meta.url));
function cli(...args) {
  const result = spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", timeout: 30000 });
  if (result.error) throw result.error;
  return result;
}

it("keeps names, logs and exit state across standalone commands", () => {
  const name = "cli-" + randomUUID();
  try {
    const started = cli("run", "-d", "--name", name, "-e", "MODE=test", "alpine:3.21",
      "sh", "-c", "echo ready; echo warning >&2; sleep 120");
    assert.equal(started.status, 0, started.stderr);
    const id = started.stdout.trim();
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.ok(cli("ps", "-q").stdout.includes(id.slice(0, 12)));
    assert.ok(cli("ps").stdout.includes(name));
    assert.notEqual(cli("run", "-d", "--name", name, "alpine:3.21").status, 0);
    const exec = cli("exec", "-e", "FOO=bar", "-w", "/tmp", id.slice(0, 12),
      "sh", "-c", 'echo "$MODE:$FOO:$PWD:$1"; exit 6', "test", "--help");
    assert.equal(exec.status, 6, exec.stderr);
    assert.equal(exec.stdout.trim(), "test:bar:/tmp:--help");
    assert.notEqual(cli("rm", name).status, 0);
    assert.equal(cli("stop", "-t", "1", name).status, 0);
    assert.ok(!cli("ps").stdout.includes(name));
    assert.ok(cli("ps", "-a").stdout.includes(name));
    const logs = cli("logs", id);
    assert.equal(logs.stdout.trim(), "ready");
    assert.equal(logs.stderr.trim(), "warning");
    assert.notEqual(cli("exec", name, "true").status, 0);
    assert.equal(cli("rm", name).status, 0);
    assert.notEqual(cli("logs", id).status, 0);
    assert.equal(cli("run", "--rm", "--name", name, "alpine:3.21", "true").status, 0);
    assert.ok(!cli("ps", "-a").stdout.includes(name));
  } finally {
    cli("rm", "-f", name);
  }
});

it("retains logs after natural exit and releases names after failed starts", () => {
  const name = "cli-" + randomUUID();
  try {
    const failed = cli("run", "--pull=never", "-d", "--name", name, name);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /No local image/);
    const started = cli("run", "-d", "--name", name, "alpine:3.21", "sh", "-c", "echo bye; exit 9");
    assert.equal(started.status, 0, started.stderr);
    assert.equal(cli("logs", "-f", name).stdout.trim(), "bye");
    assert.ok(cli("ps", "-a").stdout.split("\n").some(line => line.includes(name) && line.includes("Exited (9)")));
  } finally {
    cli("rm", "-f", name);
  }
});

// Networking is opt-in: a single-service compose project stays
// network-less until --net=host activates it. --dns without a
// network is rejected instead of being silently ignored.
it("keeps a single-service compose project network-less unless --net is given", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-net-"));
  const file = path.join(dir, "compose.yaml");
  const name = "net-" + randomUUID();
  const compose = (...args) => cli("compose", "-p", name, "-f", file, ...args);
  fs.writeFileSync(file, `services:
  solo:
    image: alpine:3.21
    command: ["sleep", "120"]
`);
  try {
    const up = compose("up", "-d");
    assert.equal(up.status, 0, up.stderr);
    const nets = compose("exec", "solo", "sh", "-c", "ls /sys/class/net");
    assert.equal(nets.status, 0, nets.stderr);
    assert.doesNotMatch(nets.stdout, /eth0/);
    compose("down", "-v");
    const dnsOnly = cli("compose", "--dns=1.1.1.1", "-p", name, "-f", file, "up", "-d");
    assert.notEqual(dnsOnly.status, 0);
    assert.match(dnsOnly.stderr + dnsOnly.stdout, /--dns needs a network/);
    const upNet = cli("compose", "--net=host", "-p", name, "-f", file, "up", "-d");
    assert.equal(upNet.status, 0, upNet.stderr);
    const nets2 = compose("exec", "solo", "sh", "-c", "ls /sys/class/net");
    assert.equal(nets2.status, 0, nets2.stderr);
    assert.match(nets2.stdout, /eth0/);
  } finally {
    compose("down", "-v");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --net=host opts a plain `run` container into outbound networking; the
// default (and --net=none) keeps the guest network-less as before.
it("honours --net=host and --net=none for standalone runs", () => {
  const hostName = "net-host-" + randomUUID();
  const noneName = "net-none-" + randomUUID();
  try {
    const started = cli("run", "-d", "--net=host", "--name", hostName, "alpine:3.21", "sleep", "120");
    assert.equal(started.status, 0, started.stderr);
    const hostNets = cli("exec", hostName, "sh", "-c", "ls /sys/class/net");
    assert.equal(hostNets.status, 0, hostNets.stderr);
    assert.match(hostNets.stdout, /eth0/);
    const plain = cli("run", "-d", "--name", noneName, "alpine:3.21", "sleep", "120");
    assert.equal(plain.status, 0, plain.stderr);
    const plainNets = cli("exec", noneName, "sh", "-c", "ls /sys/class/net");
    assert.equal(plainNets.status, 0, plainNets.stderr);
    assert.doesNotMatch(plainNets.stdout, /eth0/);
  } finally {
    cli("rm", "-f", hostName);
    cli("rm", "-f", noneName);
  }
});

// --dns points guest lookups at an explicit nameserver instead of the host
// resolver, for standalone runs (--net=host) and compose alike.
it("resolves through an explicit --dns server in run and compose", () => {
  const name = "dns-" + randomUUID();
  try {
    const started = cli("run", "-d", "--net=host", "--dns=1.1.1.1", "--name", name, "alpine:3.21", "sleep", "120");
    assert.equal(started.status, 0, started.stderr);
    const fetched = cli("exec", name, "wget", "-qO-", "-T", "10", "http://example.com");
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.match(fetched.stdout, /Example Domain/);
  } finally {
    cli("rm", "-f", name);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-dns-"));
  const file = path.join(dir, "compose.yaml");
  const project = "dns-" + randomUUID();
  fs.writeFileSync(file, `services:
  solo:
    image: alpine:3.21
    command: ["sleep", "120"]
`);
  try {
    const up = cli("compose", "--net=host", "--dns=1.1.1.1", "-p", project, "-f", file, "up", "-d");
    assert.equal(up.status, 0, up.stderr);
    const fetched = cli("compose", "-p", project, "-f", file, "exec", "solo", "wget", "-qO-", "-T", "10", "http://example.com");
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.match(fetched.stdout, /Example Domain/);
  } finally {
    cli("compose", "-p", project, "-f", file, "down", "-v");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --net=host in the compose run subcommand scope means host networking,
// like everywhere else; the one-off still joins the project network.
it("accepts --net=host on compose run", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-run-net-"));
  const file = path.join(dir, "compose.yaml");
  const name = "crn-" + randomUUID();
  const compose = (...args) => cli("compose", "-p", name, "-f", file, ...args);
  fs.writeFileSync(file, `services:
  app:
    image: alpine:3.21
    command: ["sleep", "120"]
`);
  try {
    const run = compose("run", "--no-deps", "--net=host", "-d", "--name", name, "app");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(cli("exec", name, "echo", "ready").stdout.trim(), "ready");
  } finally {
    compose("down", "-v");
    cli("rm", "-f", name);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --net=none on compose run is honored on the daemon path too: against
// a running project (which has a network), the one-off stays
// network-less, while a plain run joins the project network.
it("honours --net=none on compose run against a running project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-run-none-daemon-"));
  const file = path.join(dir, "compose.yaml");
  const name = "crn-none-" + randomUUID();
  const compose = (...args) => cli("compose", "-p", name, "-f", file, ...args);
  fs.writeFileSync(file, `services:
  app:
    image: alpine:3.21
    command: ["sleep", "120"]
    depends_on: [db]
  db:
    image: alpine:3.21
    command: ["sleep", "120"]
`);
  try {
    const up = compose("up", "-d");
    assert.equal(up.status, 0, up.stderr);
    // Stop the dependency: the --net=none run must still ensure it
    // (skipping oneOffNetwork must not skip dependency startup).
    const stopped = compose("stop", "db");
    assert.equal(stopped.status, 0, stopped.stderr);
    const none = compose("run", "--net=none", "-d", "--name", `${name}-none`, "app", "sh", "-c", "sleep 120");
    assert.equal(none.status, 0, none.stderr);
    const dbBack = compose("exec", "db", "echo", "DB_OK");
    assert.equal(dbBack.status, 0, dbBack.stderr);
    assert.match(dbBack.stdout, /DB_OK/);
    const noneNets = cli("exec", `${name}-none`, "sh", "-c", "ls /sys/class/net");
    assert.equal(noneNets.status, 0, noneNets.stderr);
    assert.doesNotMatch(noneNets.stdout, /eth0/);
    const plain = compose("run", "-d", "--name", `${name}-plain`, "app", "sh", "-c", "sleep 120");
    assert.equal(plain.status, 0, plain.stderr);
    const plainNets = cli("exec", `${name}-plain`, "sh", "-c", "ls /sys/class/net");
    assert.equal(plainNets.status, 0, plainNets.stderr);
    assert.match(plainNets.stdout, /eth0/);
    // Explicit --net=host means direct host networking here too (like
    // `unoci run --net=host`): internet works, but project service
    // DNS does not (unlike the plain run above).
    const host = compose("run", "--net=host", "-d", "--name", `${name}-host`, "app", "sh", "-c", "sleep 120");
    assert.equal(host.status, 0, host.stderr);
    const fetched = cli("exec", `${name}-host`, "wget", "-qO-", "-T", "10", "http://example.com");
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.match(fetched.stdout, /Example Domain/);
    const hostDns = cli("exec", `${name}-host`, "getent", "hosts", "db");
    assert.notEqual(hostDns.status, 0);
    const plainDns = cli("exec", `${name}-plain`, "getent", "hosts", "db");
    assert.equal(plainDns.status, 0, plainDns.stderr);
    assert.match(plainDns.stdout, /db/);
  } finally {
    compose("down", "-v");
    cli("rm", "-f", `${name}-none`);
    cli("rm", "-f", `${name}-plain`);
    cli("rm", "-f", `${name}-host`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("runs detached with --no-deps and removes the one-off on project down", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "one-off-"));
  const file = path.join(dir, "compose.yaml");
  const name = "job-" + randomUUID();
  const compose = (...args) => cli("compose", "-p", name, "-f", file, ...args);
  fs.writeFileSync(file, `services:
  app:
    image: alpine:3.21
    command: ["sleep", "120"]
    depends_on: [db]
  db:
    image: should-not-start
    pull_policy: never
`);
  try {
    const run = compose("run", "--no-deps", "-d", "--name", name, "app");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(cli("exec", name, "echo", "ready").stdout.trim(), "ready");
    assert.equal(compose("down").status, 0);
    assert.ok(!cli("ps", "-a").stdout.includes(name));
  } finally {
    cli("rm", "-f", name);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
