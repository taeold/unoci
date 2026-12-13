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
