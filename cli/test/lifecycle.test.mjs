import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

it("attaches to and drives the main process of an interactive container", () => {
  const name = "attach-" + randomUUID();
  try {
    const started = cli("run", "-dit", "--name", name, "alpine:3.21", "sh");
    assert.equal(started.status, 0, started.stderr);
    const attached = spawnSync(process.execPath, [bin, "attach", "-it", name], {
      input: "echo ATTACH_OK\nuname -m\nexit\n", encoding: "utf8", timeout: 30000,
    });
    assert.equal(attached.status, 0, attached.stderr);
    assert.match(attached.stdout, /ATTACH_OK/);
    assert.match(attached.stdout, /aarch64/);
  } finally {
    cli("rm", "-f", name);
  }
});

it("streams interactive exec with a tty", () => {
  const name = "exec-" + randomUUID();
  try {
    const started = cli("run", "-d", "--name", name, "alpine:3.21", "sleep", "120");
    assert.equal(started.status, 0, started.stderr);
    const res = spawnSync(process.execPath, [bin, "exec", "-it", name, "sh"], {
      input: "echo EXEC_TTY\nuname -m\nexit\n", encoding: "utf8", timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /EXEC_TTY/);
    assert.match(res.stdout, /aarch64/);
  } finally {
    cli("rm", "-f", name);
  }
});

// -t alone shows PTY output but must not forward stdin: bytes piped
// into the client never reach the guest. The guest reads stdin through
// a self-terminating `timeout 2 cat` (with -t alone the daemon sends no
// EOF key, so a bare cat/sh would wait forever); if the client leaked
// its input, the marker would be echoed by cat before the timeout.
it("does not forward stdin for exec -t without -i", () => {
  const name = "exec-t-" + randomUUID();
  try {
    const started = cli("run", "-d", "--name", name, "alpine:3.21", "sleep", "120");
    assert.equal(started.status, 0, started.stderr);
    const res = spawnSync(process.execPath, [bin, "exec", "-t", name, "sh", "-c", "timeout 2 cat; echo CAT_DONE"], {
      input: "STDIN_LEAKED\n", encoding: "utf8", timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /CAT_DONE/);
    assert.doesNotMatch(res.stdout, /STDIN_LEAKED/);
  } finally {
    cli("rm", "-f", name);
  }
});

// A command that does not exist fails inside the guest; the streaming client
// must surface that as exit 127 (command not found), not as a generic error.
it("returns 127 when interactive exec names a missing command", () => {
  const name = "exec127-" + randomUUID();
  try {
    const started = cli("run", "-d", "--name", name, "alpine:3.21", "sleep", "120");
    assert.equal(started.status, 0, started.stderr);
    const res = spawnSync(process.execPath, [bin, "exec", "-it", name, "/nope"], {
      input: "", encoding: "utf8", timeout: 30000,
    });
    assert.equal(res.status, 127, res.stderr);
  } finally {
    cli("rm", "-f", name);
  }
});

// Ctrl-C on an attached client is the documented way to leave (the container
// keeps running). The client must exit promptly with 130 -- it used to hang
// until Node killed it with exit 13 (unsettled top-level await) -- and the
// container must still be usable afterwards.
it("exits 130 on SIGINT during attach and leaves the container running", async () => {
  const name = "attach-int-" + randomUUID();
  try {
    const started = cli("run", "-dit", "--name", name, "alpine:3.21", "sh");
    assert.equal(started.status, 0, started.stderr);
    const child = spawn(process.execPath, [bin, "attach", "-i", name], { stdio: ["pipe", "pipe", "pipe"] });
    let sawOutput = false;
    child.stdout.on("data", () => { sawOutput = true; });
    child.stderr.resume();
    // Best-effort readiness: first forwarded output proves the signal
    // handlers are registered (installed before the frame loop).
    // Bounded wait at the previous fixed-sleep budget, then interrupt
    // anyway; in practice the -dit shell's prompt precedes the attach
    // and is not replayed, so this usually waits out the bound.
    const deadline = Date.now() + 1500;
    while (!sawOutput && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill("SIGINT");
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("attach client did not exit after SIGINT")), 10000);
      child.once("exit", (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 130);
    // The container itself was not stopped by detaching the client.
    const after = cli("exec", name, "echo", "STILL_OK");
    assert.equal(after.status, 0, after.stderr);
    assert.equal(after.stdout.trim(), "STILL_OK");
  } finally {
    cli("rm", "-f", name);
  }
});

// Same as the -i SIGINT test above, but a read-only attach (no -i) must
// also turn SIGINT into a clean client exit 130 instead of dying by the
// default disposition.
it("exits 130 on SIGINT during a read-only attach", async () => {
  const name = "attach-int-ro-" + randomUUID();
  try {
    const started = cli("run", "-dit", "--name", name, "alpine:3.21", "sh");
    assert.equal(started.status, 0, started.stderr);
    const child = spawn(process.execPath, [bin, "attach", name], { stdio: ["pipe", "pipe", "pipe"] });
    let sawOutput = false;
    child.stdout.on("data", () => { sawOutput = true; });
    child.stderr.resume();
    // Same bounded readiness poll as the -i variant above.
    const deadline = Date.now() + 1500;
    while (!sawOutput && child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill("SIGINT");
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("read-only attach client did not exit after SIGINT")), 10000);
      child.once("exit", (c) => { clearTimeout(timer); resolve(c); });
    });
    assert.equal(code, 130);
    // The container itself was not stopped by detaching the client.
    const after = cli("exec", name, "echo", "STILL_OK");
    assert.equal(after.status, 0, after.stderr);
    assert.equal(after.stdout.trim(), "STILL_OK");
  } finally {
    cli("rm", "-f", name);
  }
});

it("streams compose attach and interactive exec through a running project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-attach-"));
  const file = path.join(dir, "compose.yaml");
  const name = "ca-" + randomUUID();
  const compose = (...args) => cli("compose", "-p", name, "-f", file, ...args);
  fs.writeFileSync(file, `services:
  worker:
    image: alpine:3.21
    command: ["sleep", "120"]
  shell:
    image: alpine:3.21
    command: ["sh"]
  helper:
    image: alpine:3.21
    command: ["sleep", "120"]
`);
  try {
    const up = compose("up", "-d");
    assert.equal(up.status, 0, up.stderr);
    const execRes = spawnSync(process.execPath,
      [bin, "compose", "-p", name, "-f", file, "exec", "-it", "worker", "sh"], {
        input: "echo COMPOSE_EXEC\nuname -m\nexit\n", encoding: "utf8", timeout: 30000,
      });
    assert.equal(execRes.status, 0, execRes.stderr);
    assert.match(execRes.stdout, /COMPOSE_EXEC/);
    assert.match(execRes.stdout, /aarch64/);
    const attachRes = spawnSync(process.execPath,
      [bin, "compose", "-p", name, "-f", file, "attach", "-it", "shell"], {
        input: "echo COMPOSE_ATTACH\nexit\n", encoding: "utf8", timeout: 30000,
      });
    assert.equal(attachRes.status, 0, attachRes.stderr);
    assert.match(attachRes.stdout, /COMPOSE_ATTACH/);
  } finally {
    compose("down", "-v");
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
