import assert from "node:assert/strict";
import { it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComposeStack, Container } from "../src/index.mjs";

async function withProject(services, run, check) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-test-"));
  const original = Container.run;
  try {
    fs.writeFileSync(path.join(cwd, "compose.yaml"), JSON.stringify({ services }));
    Container.run = run;
    await check(() => ComposeStack.up({ cwd, network: false }));
  } finally {
    Container.run = original;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

it("drains slow starts on failure and stops late containers exactly once", async () => {
  const events = [];
  await withProject({
    slow: { image: "slow" },
    bad: { image: "bad" },
    next: { image: "next", depends_on: ["slow"] },
  }, async (image, { signal }) => {
    if (image === "bad") throw new Error("failed to boot");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(signal.aborted);
    events.push(image);
    return { stop: async () => events.push("stop") };
  }, async (up) => {
    await assert.rejects(up(), /failed to boot/);
    assert.deepEqual(events, ["slow", "stop"]);
  });
});

it("distinguishes started and healthy dependencies and reports exit status", async () => {
  const events = [];
  const gate = Promise.withResolvers();
  await withProject({
    db: { image: "db", healthcheck: { test: ["CMD", "check"] } },
    app: { image: "app", depends_on: { db: { condition: "service_healthy" } } },
    init: { image: "init", depends_on: ["db"] },
  }, async (image) => {
    events.push(image);
    if (image === "init") gate.resolve();
    return {
      image,
      async exec() {
        await gate.promise;
        events.push("healthy");
        return { exitCode: 0 };
      },
      async stop() {},
    };
  }, async (up) => {
    const stack = await up();
    assert.deepEqual(events, ["db", "init", "healthy", "app"]);
    stack.get("init").exitCode = 0;
    const rows = stack.status().services;
    assert.equal(rows.find(r => r.name === "init").status, "exited");
    assert.equal(rows.find(r => r.name === "db").status, "running");
    await stack.down();
  });
});

it("validates dependencies before starting services", async () => {
  for (const [depends_on, error] of [
    [["missing"], /unknown service/],
    [{ db: { condition: "service_healthy" } }, /healthcheck/],
    [{ db: { condition: "service_completed_successfully" } }, /Unsupported/],
  ]) {
    await withProject({ db: { image: "db" }, app: { image: "app", depends_on } },
      () => assert.fail("unexpected launch"), up => assert.rejects(up(), error));
  }
});

it("refreshes tags on demand and never fetches in offline mode", async () => {
  const { openImage } = await import("../src/image.mjs");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-cache-"));
  const original = globalThis.fetch;
  let requests = 0;
  const ref = "example.invalid/demo:v1";
  const digest = digit => "sha256:" + digit.repeat(64);
  let current = digest("1");
  globalThis.fetch = async (url) => {
    requests++;
    if (url.includes("/manifests/")) {
      return Response.json({ config: { digest: digest("c") }, layers: [] },
        { headers: { "docker-content-digest": current } });
    }
    return Response.json({ config: {} });
  };
  try {
    await assert.rejects(openImage(ref, { cacheDir, pull: "never" }), /No local image/);
    await assert.rejects(openImage(ref, { cacheDir, pull: "sometimes" }), /Unknown pull policy/);
    assert.equal(requests, 0);
    const initial = await openImage(ref, { cacheDir });
    assert.equal(initial.meta.digest, current);
    assert.ok(initial.erofsPath.startsWith(path.join(cacheDir, "images", "v1")));
    initial.close();
    current = digest("2");
    for (const pull of ["missing", "never"]) {
      const cached = await openImage(ref, { cacheDir, pull, remote: pull === "never" });
      assert.equal(cached.meta.digest, digest("1"));
      cached.close();
    }
    assert.equal(requests, 2);
    const refreshed = await openImage(ref, { cacheDir, pull: "always" });
    assert.equal(refreshed.meta.digest, current);
    refreshed.close();
    assert.equal(requests, 4);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

it("interrupts an in-flight healthcheck when a sibling fails", async () => {
  const probing = Promise.withResolvers();
  let stopped = false;
  await withProject({
    db: { image: "db", healthcheck: { test: ["CMD", "hang"] } },
    bad: { image: "bad" },
  }, async image => {
    if (image === "bad") {
      await probing.promise;
      throw new Error("sibling failed");
    }
    return {
      exec() {
        probing.resolve();
        return new Promise(() => {});
      },
      async stop() { stopped = true; },
    };
  }, async up => {
    await assert.rejects(up(), /sibling failed/);
    assert.ok(stopped);
  });
});

it("shows help and version without JSPI and rejects unsupported run flags", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const bin = fileURLToPath(new URL("../bin/unoci.mjs", import.meta.url));
  const version = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url))).version;
  for (const arg of ["--version", "--help"]) {
    const result = spawnSync(process.execPath, ["-e",
      `WebAssembly.Suspending = undefined; process.argv = ["runtime", "unoci", "${arg}"]; await import(${JSON.stringify(bin)})`],
      { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    if (arg === "--version") assert.equal(result.stdout.trim(), version);
    else assert.match(result.stderr, /Usage/);
  }
  for (const flag of ["--exec", "--exec=true"]) {
    const result = spawnSync(process.execPath, [bin, "run", flag, "alpine"], { encoding: "utf8" });
    assert.equal(result.status, 125);
    assert.match(result.stderr, /--exec/);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-cli-"));
  try {
    fs.writeFileSync(path.join(tmp, "compose.yaml"), "services: {}\n");
    const missingPull = spawnSync(process.execPath, [bin, "compose", "up", "--pull"], { cwd: tmp, encoding: "utf8" });
    assert.equal(missingPull.status, 2);
    assert.match(missingPull.stderr, /--pull requires/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("requires JSPI only for commands that boot a guest", async () => {
  const { spawnSync } = await import("node:child_process");
  const bin = new URL("../bin/unoci.mjs", import.meta.url).href;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-ipc-"));
  const run = (...args) => spawnSync(process.execPath, ["-e",
    `WebAssembly.Suspending = undefined; process.argv = ["runtime", "unoci", ...${JSON.stringify(args)}]; await import(${JSON.stringify(bin)})`],
    { cwd, encoding: "utf8", env: { ...process.env, UNOCI_CACHE_DIR: cwd } });
  try {
    fs.writeFileSync(path.join(cwd, "compose.yaml"), "services: {}\n");
    for (const sub of ["ps", "logs", "down"]) {
      const result = run("compose", sub);
      assert.equal(result.status, 0, result.stderr);
    }
    assert.match(run("compose", "exec", "app", "env").stderr, /is not running/);
    assert.match(run("compose", "up").stderr, /JSPI is required/);
    assert.match(run("compose", "run", "app", "true").stderr, /JSPI is required/);
    assert.match(run("run", "alpine").stderr, /JSPI is required/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("resolves YAML merge keys in compose files and tag@digest image refs", async () => {
  const { parseImageRef } = await import("../src/index.mjs");
  const ref = parseImageRef("mongo:7.0.34@sha256:c1a84ab5d0c17deed1e0dba1d24bd7c76e5c7b281145fe536911939b1551754c");
  assert.equal(ref.repo, "library/mongo");
  assert.equal(ref.reference, "sha256:c1a84ab5d0c17deed1e0dba1d24bd7c76e5c7b281145fe536911939b1551754c");

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-merge-"));
  const original = Container.run;
  let probed = false;
  try {
    fs.writeFileSync(path.join(cwd, "compose.yaml"), `
x-hc: &hc
  healthcheck:
    test: ["CMD", "check"]
services:
  db:
    <<: *hc
    image: db
`);
    Container.run = async () => ({
      image: "db",
      async exec(cmd) {
        probed = cmd === "check";
        return { exitCode: 0 };
      },
      async stop() {},
    });
    const stack = await ComposeStack.up({ cwd, network: false });
    await stack.down();
    assert.equal(probed, true);
  } finally {
    Container.run = original;
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
