import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCli, UsageError } from "../src/cli-args.mjs";
import {
  classifySpawnExitCode,
  parseAddHostSpec,
  parseDockerEnvFile,
  parseMountSpec,
} from "../src/container.mjs";
import { createDetachKeyFilter, renderGoTemplate } from "../src/container-daemon.mjs";
import { imageDir, listImages, removeImage, validatePlatform, writeMetadata } from "../src/image-cache.mjs";

const CLI_BIN = fileURLToPath(new URL("../bin/unoci.mjs", import.meta.url));

describe("Docker CLI parity (flags, exit codes, templates, images)", () => {
  it("parses new Docker run, exec, pull, port, wait, inspect, images, and rmi commands", () => {
    const run = parseCli([
      "run", "--rm", "--platform", "linux/arm64",
      "--env-file", "a.env", "--env-file", "b.env",
      "--add-host", "api:10.0.0.5", "--hostname", "devbox",
      "--tmpfs", "/ram:size=16m",
      "busybox:latest", "sh", "-c", "env",
    ]);
    assert.equal(run.command, "run");
    assert.equal(run.opts.platform, "linux/arm64");
    assert.deepEqual(run.opts.envFiles, ["a.env", "b.env"]);
    assert.deepEqual(run.opts.extraHosts, ["api:10.0.0.5"]);
    assert.equal(run.opts.hostname, "devbox");
    assert.deepEqual(run.opts.tmpfs, ["/ram:size=16m"]);
    assert.deepEqual(run.opts.cmd, ["sh", "-c", "env"]);

    assert.deepEqual(parseCli(["port", "web", "8080/tcp"]), {
      command: "port", name: "web", privatePort: "8080/tcp",
    });
    assert.deepEqual(parseCli(["port", "web"]), {
      command: "port", name: "web", privatePort: undefined,
    });
    assert.throws(() => parseCli(["port", "web", "notaport"]), UsageError);

    assert.deepEqual(parseCli(["wait", "a", "b"]), { command: "wait", names: ["a", "b"] });
    assert.deepEqual(parseCli(["inspect", "-f", "{{.State.Running}}", "web"]), {
      command: "inspect", names: ["web"], format: "{{.State.Running}}",
    });
    assert.deepEqual(parseCli(["image", "ls", "-q", "busybox"]), {
      command: "images", quiet: true, noTrunc: false, filter: "busybox",
    });
    assert.deepEqual(parseCli(["image", "rm", "-f", "busybox:latest"]), {
      command: "rmi", names: ["busybox:latest"], force: true,
    });
    assert.deepEqual(parseCli(["pull", "--platform", "linux/arm64", "alpine:3.21"]), {
      command: "pull", image: "alpine:3.21", platform: "linux/arm64",
    });
    assert.deepEqual(parseCli(["kill", "-s", "TERM", "web"]), {
      command: "kill", names: ["web"], signal: "TERM",
    });
    assert.deepEqual(parseCli(["cp", "web:/etc/hosts", "./hosts"]), {
      command: "cp", src: "web:/etc/hosts", dst: "./hosts",
    });
    const ex = parseCli(["exec", "-i", "web", "cat"]);
    assert.equal(ex.interactive, true);
    assert.deepEqual(parseCli(["attach", "-it", "web"]), {
      command: "attach", name: "web", interactive: true, tty: true,
    });
    assert.throws(() => parseCli(["attach", "web", "extra"]), UsageError);
    const cps = parseCli(["compose", "ps", "--format", "json", "--services", "-q", "-a", "db"]);
    assert.equal(cps.format, "json");
    assert.equal(cps.servicesOnly, true);
    assert.equal(cps.quiet, true);
    assert.equal(cps.all, true);
    assert.deepEqual(cps.services, ["db"]);
    const composeAttach = parseCli(["compose", "attach", "-it", "web"]);
    assert.equal(composeAttach.sub, "attach");
    assert.equal(composeAttach.service, "web");
    assert.equal(composeAttach.interactive, true);
    assert.equal(composeAttach.tty, true);
    assert.equal(parseCli(["compose", "exec", "-it", "web", "sh"]).tty, true);
    assert.equal(parseCli(["compose", "stop", "-t", "5", "db"]).timeout, 5);
    assert.equal(parseCli(["compose", "kill", "-s", "KILL", "db"]).signal, "KILL");
    assert.equal(parseCli(["compose", "restart", "-t", "3", "db"]).timeout, 3);

    assert.deepEqual(parseMountSpec("type=bind,src=./cfg,dst=/etc/cfg,readonly", { baseDir: "/work" }), {
      type: "bind", host: "/work/cfg", guest: "/etc/cfg", readOnly: true,
    });
    assert.deepEqual(parseMountSpec("type=volume,source=pgdata,target=/data"), {
      type: "volume", name: "pgdata", guest: "/data", readOnly: false,
    });
    assert.deepEqual(parseMountSpec("type=tmpfs,destination=/ram,tmpfs-size=16m,tmpfs-mode=0755"), {
      type: "tmpfs", guest: "/ram", size: "16m", mode: "0755",
    });
    assert.throws(() => parseMountSpec("type=bind,src=./a"), /missing target/);
    assert.throws(() => parseMountSpec("type=bogus,target=/x"), /Unsupported --mount type/);
  });

  it("parses Docker --env-file, --add-host, --platform, and classifies 126/127 spawn errors", () => {
    const parsed = parseDockerEnvFile(
      "# comment\n\nA=1\nB=two=three\nHOST_KEY\nMISSING_KEY\n",
      { HOST_KEY: "from-host" },
    );
    assert.deepEqual(parsed, { A: "1", B: "two=three", HOST_KEY: "from-host" });

    assert.deepEqual(parseAddHostSpec("db.local:10.1.2.3"), { host: "db.local", ip: "10.1.2.3" });
    assert.deepEqual(parseAddHostSpec("host.docker.internal:host-gateway"), {
      host: "host.docker.internal", ip: "10.0.2.2",
    });
    assert.deepEqual(parseAddHostSpec("v6:2001:db8::1"), { host: "v6", ip: "2001:db8::1" });
    assert.throws(() => parseAddHostSpec("missing-ip"), /Invalid --add-host/);
    assert.throws(() => parseAddHostSpec("bad:not-an-ip"), /Invalid IP address/);

    for (const ok of [undefined, "", "linux/arm64", "linux/arm64/v8", "arm64", "aarch64"]) {
      assert.doesNotThrow(() => validatePlatform(ok));
    }
    assert.throws(() => validatePlatform("linux/amd64"), /Unsupported platform/);

    assert.equal(classifySpawnExitCode(new Error("kwtty: exec /nope: No such file or directory")), 127);
    assert.equal(classifySpawnExitCode(new Error("kwtty: exec /etc/passwd: Permission denied")), 126);
    assert.equal(classifySpawnExitCode(new Error("kwtty: exec /bin/x: Exec format error")), 126);
    assert.equal(classifySpawnExitCode(new Error("other error")), null);
  });

  it("recognizes the Ctrl-P Ctrl-Q detach chord and passes other bytes through", () => {
    // Ordinary input is forwarded unchanged.
    const plain = createDetachKeyFilter();
    assert.deepEqual(plain(Buffer.from("ls -la\n")), { detach: false, rest: Buffer.from("ls -la\n") });

    // The chord in one chunk detaches; bytes before it are forwarded.
    const chord = createDetachKeyFilter();
    assert.deepEqual(chord(Buffer.from([0x61, 0x10, 0x11, 0x62])), { detach: true, rest: Buffer.from([0x61]) });

    // The chord split across chunks (one key per read) still detaches.
    const split = createDetachKeyFilter();
    assert.deepEqual(split(Buffer.from([0x10])), { detach: false, rest: Buffer.alloc(0) });
    assert.equal(split(Buffer.from([0x11])).detach, true);

    // A lone Ctrl-P followed by another byte is input, not a chord: the
    // held-back Ctrl-P is prepended to the next chunk's output.
    const lone = createDetachKeyFilter();
    assert.deepEqual(lone(Buffer.from([0x10])), { detach: false, rest: Buffer.alloc(0) });
    assert.deepEqual(lone(Buffer.from([0x61])), { detach: false, rest: Buffer.from([0x10, 0x61]) });

    // Ctrl-P Ctrl-P Ctrl-Q: the first Ctrl-P is input, the pair detaches.
    const twice = createDetachKeyFilter();
    const hit = twice(Buffer.from([0x10, 0x10, 0x11]));
    assert.equal(hit.detach, true);
    assert.deepEqual(hit.rest, Buffer.from([0x10]));
  });

  it("renders Docker inspect Go-template expressions", () => {
    const obj = {
      Id: "abc123",
      State: { Running: true, ExitCode: 0, Status: "running" },
      Config: { Image: "busybox:latest" },
      NetworkSettings: { Ports: { "8080/tcp": [{ HostIp: "127.0.0.1", HostPort: "45678" }] } },
    };
    assert.equal(
      renderGoTemplate(obj, "{{.State.Running}} {{.State.ExitCode}} {{.Config.Image}}"),
      "true 0 busybox:latest",
    );
    assert.equal(
      renderGoTemplate(obj, '{{(index (index .NetworkSettings.Ports "8080/tcp") 0).HostPort}}'),
      "45678",
    );
    assert.equal(renderGoTemplate(obj, "{{json .State}}"), JSON.stringify(obj.State));
  });

  it("lists and removes cached images via CLI without JSPI and exits 125 on unsupported run platform", () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-img-"));
    try {
      const directDir = imageDir(cacheDir, "direct");
      fs.mkdirSync(directDir, { recursive: true });
      const hexA = "a".repeat(64);
      const hexB = "b".repeat(64);
      fs.writeFileSync(path.join(directDir, `${hexA}.erofs`), Buffer.alloc(4096));
      fs.writeFileSync(path.join(directDir, `${hexB}.erofs`), Buffer.alloc(8192));
      writeMetadata(path.join(directDir, "ref-1.json"), {
        canonical: "docker.io/library/busybox:latest",
        digest: `sha256:${hexA}`,
        hex: hexA,
        totalBytes: 4096,
      });
      writeMetadata(path.join(directDir, "ref-2.json"), {
        canonical: "ghcr.io/org/tool:v1",
        digest: `sha256:${hexB}`,
        hex: hexB,
        totalBytes: 8192,
      });

      const listed = listImages(cacheDir);
      assert.equal(listed.length, 2);
      assert.equal(listed[0].repository, "busybox");
      assert.equal(listed[0].tag, "latest");

      const runCli = (...args) => spawnSync(process.execPath, [CLI_BIN, ...args], {
        encoding: "utf8",
        env: { ...process.env, UNOCI_CACHE_DIR: cacheDir },
      });

      const table = runCli("images");
      assert.equal(table.status, 0, table.stderr);
      assert.match(table.stdout, /REPOSITORY\s+TAG\s+IMAGE ID\s+SIZE/);
      assert.match(table.stdout, /busybox\s+latest\s+aaaaaaaaaaaa/);
      assert.match(table.stdout, /ghcr\.io\/org\/tool\s+v1\s+bbbbbbbbbbbb/);

      const quiet = runCli("images", "-q", "busybox");
      assert.equal(quiet.status, 0, quiet.stderr);
      assert.equal(quiet.stdout.trim(), "aaaaaaaaaaaa");

      const rmRes = runCli("rmi", "busybox:latest");
      assert.equal(rmRes.status, 0, rmRes.stderr);
      assert.equal(fs.existsSync(path.join(directDir, `${hexA}.erofs`)), false);
      assert.equal(listImages(cacheDir).length, 1);

      // Remove remaining image by short ID prefix
      assert.equal(removeImage("bbbbbbbb", "", cacheDir).length, 1);
      assert.equal(fs.existsSync(path.join(directDir, `${hexB}.erofs`)), false);

      // Unsupported --platform on `run` exits 125 (Docker CLI parity)
      const badPlat = runCli("run", "--platform", "linux/amd64", "busybox:latest", "true");
      assert.equal(badPlat.status, 125);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
