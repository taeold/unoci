import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  findComposeFiles,
  interpolateEnv,
  parsePortSpec,
  parseVolumeSpec,
  resolveComposeConfig,
} from "../src/index.mjs";
import { parseCli } from "../src/cli-args.mjs";
import { composeRunPlan } from "../src/compose.mjs";

const CLI_BIN = fileURLToPath(new URL("../bin/unoci.mjs", import.meta.url));

describe("Compose spec conformance (interpolation, overrides, profiles, config, tmpfs)", () => {
  it("supports full Compose variable interpolation semantics including $$, bare $VAR, :+, +, ?, :?, and nesting", () => {
    const env = { SET: "val", EMPTY: "", FALLBACK: "nested" };
    assert.equal(interpolateEnv("$$SET $${SET} $SET ${SET}", env), "$SET ${SET} val val");
    assert.equal(interpolateEnv("${SET:-def}|${EMPTY:-def}|${UNSET:-def}", env), "val|def|def");
    assert.equal(interpolateEnv("${SET-def}|${EMPTY-def}|${UNSET-def}", env), "val||def");
    assert.equal(interpolateEnv("${SET:+alt}|${EMPTY:+alt}|${UNSET:+alt}", env), "alt||");
    assert.equal(interpolateEnv("${SET+alt}|${EMPTY+alt}|${UNSET+alt}", env), "alt|alt|");
    assert.equal(interpolateEnv("${UNSET:-${FALLBACK}}", env), "nested");
    assert.equal(interpolateEnv("${EMPTY?must be set}", env), "");
    assert.throws(() => interpolateEnv("${EMPTY:?must be non-empty}", env), /must be non-empty/);
    assert.throws(() => interpolateEnv("${UNSET?must be set}", env), /must be set/);
    assert.throws(() => interpolateEnv("${UNCLOSED", env), /unclosed brace/i);
  });

  it("parses long-form Compose port and volume objects including tmpfs and ephemeral bind IP", () => {
    assert.deepEqual(
      parsePortSpec({ target: 80, published: 8080, host_ip: "127.0.0.1", protocol: "tcp" }),
      { host: 8080, guest: 80, bind: "127.0.0.1" },
    );
    assert.deepEqual(parsePortSpec({ target: 5432, published: "" }), { host: 0, guest: 5432, bind: "127.0.0.1" });
    assert.deepEqual(parsePortSpec("127.0.0.1::6379"), { host: 0, guest: 6379, bind: "127.0.0.1" });

    const tmpfs = parseVolumeSpec({ type: "tmpfs", target: "/cache", tmpfs: { size: "32m", mode: 0o1777 } });
    assert.deepEqual(tmpfs, { type: "tmpfs", guest: "/cache", size: "32m", mode: 0o1777 });

    const bind = parseVolumeSpec({ type: "bind", source: "./cfg", target: "/etc/app", read_only: true }, { baseDir: "/proj" });
    assert.deepEqual(bind, { type: "bind", host: "/proj/cfg", guest: "/etc/app", readOnly: true });
  });

  it("auto-merges compose.override.yaml, supports explicit multi -f, and honors COMPOSE_FILE", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-spec-merge-"));
    try {
      fs.writeFileSync(
        path.join(dir, "compose.yaml"),
        `name: demo
services:
  app:
    image: alpine:3.21
    environment:
      - A=base
      - B=base
    ports:
      - "8080:80"
    volumes:
      - data:/data
      - ./a:/cfg:ro
    depends_on:
      - db
  db:
    image: redis:7-alpine
volumes:
  data: {}
`,
      );
      fs.writeFileSync(
        path.join(dir, "compose.override.yaml"),
        `services:
  app:
    environment:
      B: override
      C: added
    ports:
      - "8443:443"
    volumes:
      - ./b:/cfg
    depends_on:
      cache:
        condition: service_started
  cache:
    image: redis:7-alpine
`,
      );
      fs.writeFileSync(
        path.join(dir, "extra.yaml"),
        `services:
  app:
    environment:
      D: from-extra
`,
      );

      // 1) Auto-detect loads compose.yaml + compose.override.yaml
      assert.equal(findComposeFiles(dir).length, 2);
      const merged = resolveComposeConfig({ cwd: dir });
      assert.equal(merged.name, "demo");
      assert.deepEqual(merged.services.app.environment, { A: "base", B: "override", C: "added" });
      assert.deepEqual(merged.services.app.ports, ["8080:80", "8443:443"]);
      assert.deepEqual(Object.keys(merged.services.app.depends_on).sort(), ["cache", "db"]);
      // Same target /cfg replaced by override (./b rw instead of ./a ro)
      const cfgVol = merged.services.app.volumes.find((v) => v.target === "/cfg");
      assert.equal(cfgVol.source, path.join(dir, "b"));
      assert.equal(cfgVol.read_only, undefined);

      // 2) Explicit -f does NOT auto-load compose.override.yaml
      const explicit = resolveComposeConfig({ cwd: dir, file: ["compose.yaml", "extra.yaml"] });
      assert.deepEqual(explicit.services.app.environment, { A: "base", B: "base", D: "from-extra" });
      assert.equal(explicit.services.cache, undefined);

      // 3) COMPOSE_FILE env var
      const fromEnv = findComposeFiles(dir, null, { COMPOSE_FILE: `compose.yaml${path.delimiter}extra.yaml` });
      assert.deepEqual(fromEnv, [path.join(dir, "compose.yaml"), path.join(dir, "extra.yaml")]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters services by profiles, --profile, COMPOSE_PROFILES, and explicit service selection", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-spec-prof-"));
    try {
      fs.writeFileSync(
        path.join(dir, "compose.yaml"),
        `services:
  core:
    image: alpine:3.21
  debug:
    image: alpine:3.21
    profiles: [debug]
  analytics:
    image: alpine:3.21
    profiles: [analytics, full]
`,
      );

      assert.deepEqual(Object.keys(resolveComposeConfig({ cwd: dir }).services), ["core"]);
      assert.deepEqual(
        Object.keys(resolveComposeConfig({ cwd: dir, profiles: ["debug"] }).services).sort(),
        ["core", "debug"],
      );
      assert.deepEqual(
        Object.keys(resolveComposeConfig({ cwd: dir, profiles: ["*"] }).services).sort(),
        ["analytics", "core", "debug"],
      );
      // Explicit service selection bypasses profile filter (Compose spec)
      assert.deepEqual(
        Object.keys(resolveComposeConfig({ cwd: dir, services: ["analytics"] }).services),
        ["analytics"],
      );

      // All-profiled compose file yields 0 services when no profile is active
      fs.writeFileSync(
        path.join(dir, "only-prof.yaml"),
        `services:
  worker:
    image: alpine:3.21
    profiles: [jobs]
`,
      );
      assert.deepEqual(Object.keys(resolveComposeConfig({ cwd: dir, file: "only-prof.yaml" }).services), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports env_file object syntax (required: false) and compose config CLI without JSPI", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-spec-cfg-"));
    try {
      fs.writeFileSync(path.join(dir, "present.env"), "FROM_FILE=ok\nOVERRIDE=from_file\n");
      fs.writeFileSync(
        path.join(dir, "compose.yaml"),
        `name: cfgdemo
services:
  app:
    image: alpine:3.21
    env_file:
      - path: missing.env
        required: false
      - path: present.env
        required: true
    environment:
      OVERRIDE: inline
    volumes:
      - data:/data
  opt:
    image: alpine:3.21
    profiles: [extra]
    volumes:
      - optdata:/opt
volumes:
  data: {}
  optdata: {}
  unused: {}
`,
      );

      const jsonRes = spawnSync(
        process.execPath,
        [CLI_BIN, "compose", "--profile", "extra", "config", "--format", "json"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(jsonRes.status, 0, jsonRes.stderr);
      const cfg = JSON.parse(jsonRes.stdout);
      assert.equal(cfg.name, "cfgdemo");
      assert.deepEqual(cfg.services.app.environment, { FROM_FILE: "ok", OVERRIDE: "inline" });
      assert.ok(cfg.services.opt);
      assert.deepEqual(Object.keys(cfg.volumes).sort(), ["data", "optdata"]);

      const svcsRes = spawnSync(process.execPath, [CLI_BIN, "compose", "config", "--services"], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(svcsRes.status, 0, svcsRes.stderr);
      assert.deepEqual(svcsRes.stdout.trim().split("\n"), ["app"]);

      const volsRes = spawnSync(process.execPath, [CLI_BIN, "compose", "config", "--volumes"], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(volsRes.status, 0, volsRes.stderr);
      assert.deepEqual(volsRes.stdout.trim().split("\n"), ["data"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("discovers the nearest parent stack, keeping overrides and project defaults together", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-parent-"));
  const project = path.join(root, "stack");
  const cwd = path.join(project, "src", "test");
  try {
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(root, "compose.yaml"), "services: {wrong: {image: alpine}}");
    fs.writeFileSync(path.join(project, ".env"), "UNOCI_BASE=base\nUNOCI_LAYER=project\n");
    fs.writeFileSync(path.join(cwd, ".env"), "UNOCI_LAYER=caller\n");
    fs.writeFileSync(path.join(project, "compose.yml"), 'services: {app: {image: "alpine:${UNOCI_BASE}"}}');
    fs.writeFileSync(path.join(project, "compose.override.yml"),
      'services: {app: {environment: {LAYER: "${UNOCI_LAYER}"}}}');
    const cfg = resolveComposeConfig({ cwd });
    assert.equal(cfg.name, "stack");
    assert.equal(cfg.services.app.image, "alpine:base");
    assert.equal(cfg.services.app.environment.LAYER, "caller");
    assert.throws(() => resolveComposeConfig({ cwd, file: "missing.yaml" }), /not found/);
    assert.throws(() => resolveComposeConfig({ cwd, envFiles: ["missing.env"] }), /not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("loads COMPOSE_FILE before discovery and lets explicit env files replace .env", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-env-"));
  try {
    fs.writeFileSync(path.join(cwd, ".env"), "COMPOSE_FILE=custom.yaml\nUNOCI_DEFAULT=default\n");
    fs.writeFileSync(path.join(cwd, "custom.yaml"), "services: {local: {image: alpine}}");
    fs.writeFileSync(path.join(cwd, "ci.env"), "COMPOSE_FILE=ci.yaml\nUNOCI_VERSION=one\n");
    fs.writeFileSync(path.join(cwd, "extra.env"), "UNOCI_VERSION=two\n");
    fs.writeFileSync(path.join(cwd, "ci.yaml"),
      'services: {ci: {image: "alpine:${UNOCI_VERSION}-${UNOCI_DEFAULT:-unset}"}}');
    assert.deepEqual(findComposeFiles(cwd), [path.join(cwd, "custom.yaml")]);
    const envFiles = ["ci.env", "extra.env"];
    assert.equal(resolveComposeConfig({ cwd, envFiles }).services.ci.image, "alpine:two-unset");
    assert.equal(resolveComposeConfig({ cwd, envFiles, file: "custom.yaml" }).services.local.image, "alpine");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

describe("composeRunPlan network forwarding", () => {
  it("forwards per-run and global --net into plan opts for the daemon", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-run-plan-"));
    const file = path.join(dir, "compose.yaml");
    fs.writeFileSync(file, "services:\n  app:\n    image: alpine:3.21\n");
    try {
      assert.equal(composeRunPlan(parseCli(["compose", "-p", "t", "-f", file, "run", "--net=none", "app"], {})).opts.net, "none");
      assert.equal(composeRunPlan(parseCli(["compose", "-p", "t", "-f", file, "run", "--net=host", "app"], {})).opts.net, "host");
      assert.equal(composeRunPlan(parseCli(["compose", "--net=none", "-p", "t", "-f", file, "run", "app"], {})).opts.net, "none");
      assert.equal(composeRunPlan(parseCli(["compose", "-p", "t", "-f", file, "run", "app"], {})).opts.net, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
