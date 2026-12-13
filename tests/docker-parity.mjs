// Opt-in: requires a working local Docker daemon and Docker Compose.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../cli/bin/unoci.mjs", import.meta.url));
const image = "busybox:latest";

function compare(title, scenario) {
  it(title, () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "unoci-parity-"));
    const name = "parity-" + randomUUID();
    const run = (program, prefix) => {
      const fn = (...args) => {
        const result = spawnSync(program, [...prefix, ...args], {
          cwd, encoding: "utf8", timeout: 90000,
          env: { ...process.env, UNOCI_CACHE_DIR: cwd, COMPOSE_PROJECT_NAME: name },
        });
        if (result.error) throw result.error;
        return result;
      };
      fn.withInput = (input, ...args) => {
        const result = spawnSync(program, [...prefix, ...args], {
          cwd, encoding: "utf8", timeout: 90000, input,
          env: { ...process.env, UNOCI_CACHE_DIR: cwd, COMPOSE_PROJECT_NAME: name },
        });
        if (result.error) throw result.error;
        return result;
      };
      return fn;
    };
    try {
      const expected = scenario(run("docker", []), name, cwd);
      const unociPrefix = process.versions.bun ? ["--no-env-file", bin] : [bin];
      const actual = scenario(run(process.execPath, unociPrefix), name, cwd);
      assert.deepEqual(actual, expected);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

compare("foreground argv, environment, output and exit code", cli => {
  const r = cli("run", "--rm", "-e", "MSG=hello", image, "sh", "-c",
    'echo "$MSG $1"; echo warning >&2; exit 7', "sh", "--help");
  assert.equal(r.status, 7, r.stderr);
  assert.match(r.stderr, /warning/);
  return [r.status, r.stdout, r.stderr.trim().split("\n").at(-1)];
});

compare("standalone name, ps, exec, logs, stop and removal", (cli, name) => {
  const id = ok(cli("run", "--name", name, "-d", image, "sh", "-c", "echo ready; exec sleep 120"));
  try {
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.ok(ok(cli("ps")).includes(name));
    const exec = cli("exec", "-w", "/tmp", name, "sh", "-c", "pwd; exit 4");
    assert.equal(exec.status, 4, exec.stderr);
    const logs = ok(cli("logs", name));
    ok(cli("stop", "-t", "1", name));
    assert.ok(!ok(cli("ps")).includes(name));
    assert.ok(ok(cli("ps", "-a")).includes(name));
    ok(cli("rm", name));
    assert.ok(!ok(cli("ps", "-a")).includes(name));
    return [exec.stdout, exec.status, logs];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("compose run uses the service environment and guest command", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
services:
  app:
    image: ${image}
    environment: {FROM_SERVICE: hello}
    command: ["echo", "default"]
`);
  try {
    const defaultOutput = ok(cli("compose", "run", "--rm", "-T", "app"));
    const r = cli("compose", "run", "--rm", "-T", "-e", "EXTRA=world", "app",
      "sh", "-c", 'echo "$FROM_SERVICE $EXTRA"; exit 3');
    assert.equal(r.status, 3, r.stderr);
    return [defaultOutput, r.status, r.stdout];
  } finally {
    cli("compose", "down");
  }
});

compare("compose down retains named data until down -v", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
services:
  app:
    image: ${image}
    volumes: ["data:/data"]
volumes:
  data: {}
`);
  const probe = () => ok(cli("compose", "run", "--rm", "-T", "app", "sh", "-ec",
    "if test -f /data/probe; then echo saved; else echo new; fi; touch /data/probe"));
  try {
    const initial = probe();
    ok(cli("compose", "down"));
    const retained = probe();
    ok(cli("compose", "down", "-v"));
    return [initial, retained, probe()];
  } finally {
    cli("compose", "down", "-v");
  }
});

compare("compose config with override, interpolation, merge keys and profiles", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, ".env"), "TAG=latest\nOPT=yes\n");
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
x-base: &base
  environment:
    BASE: "\${TAG:-fallback}"
    ALT: "\${OPT:+enabled}"
    LITERAL: "$$RAW"
services:
  app:
    <<: *base
    image: ${image}
    volumes:
      - data:/data
  worker:
    image: ${image}
    profiles: [jobs]
    volumes:
      - jobdata:/job
volumes:
  data: {}
  jobdata: {}
  unused: {}
`);
  fs.writeFileSync(path.join(cwd, "compose.override.yaml"), `services:
  app:
    environment:
      EXTRA: from-override
`);
  try {
    const defaultSvcs = ok(cli("compose", "config", "--services")).split("\n").sort();
    const profileSvcs = ok(cli("compose", "--profile", "jobs", "config", "--services")).split("\n").sort();
    const defaultVols = ok(cli("compose", "config", "--volumes")).split("\n").sort();
    const profileVols = ok(cli("compose", "--profile", "jobs", "config", "--volumes")).split("\n").sort();
    const envOut = ok(cli("compose", "run", "--rm", "-T", "app", "sh", "-c",
      'printf "%s|%s|%s|%s" "$BASE" "$ALT" "$LITERAL" "$EXTRA"'));
    return [defaultSvcs, profileSvcs, defaultVols, profileVols, envOut];
  } finally {
    cli("compose", "down", "-v");
  }
});

compare("compose tmpfs and long-form read-only bind mount", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "cfg.txt"), "immutable-config");
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
services:
  app:
    image: ${image}
    tmpfs:
      - /ram:size=16m
    volumes:
      - type: bind
        source: ./cfg.txt
        target: /etc/cfg.txt
        read_only: true
`);
  const res = ok(cli("compose", "run", "--rm", "-T", "app", "sh", "-ec",
    'echo hi > /ram/f; if echo bad > /etc/cfg.txt 2>/dev/null; then echo WROTE; else echo RO_OK; fi; cat /etc/cfg.txt; cat /ram/f'));
  return res;
});

compare("run exit codes 125 (bad flag), 126 (non-executable) and 127 (missing binary)", cli => {
  const badFlag = cli("run", "--not-a-valid-flag", image, "true");
  const notExec = cli("run", "--rm", image, "/etc/passwd");
  const notFound = cli("run", "--rm", image, "/does-not-exist-xyz");
  return [badFlag.status, notExec.status, notFound.status];
});

compare("run --env-file, --add-host, --hostname and --tmpfs", (cli, _name, cwd) => {
  fs.writeFileSync(path.join(cwd, "run.env"), "# comment\nFROM_FILE=yes\nOVERRIDE=file\nPATH\n");
  const res = ok(cli(
    "run", "--rm",
    "--env-file", "run.env",
    "-e", "OVERRIDE=cli",
    "--add-host", "mybox.local:10.1.2.3",
    "--hostname", "customhost",
    "--tmpfs", "/ram:size=8m",
    image, "sh", "-ec",
    'echo hi > /ram/x; printf "%s|%s|%s|%s|%s" "$FROM_FILE" "$OVERRIDE" "$(hostname)" "$(grep mybox.local /etc/hosts | awk \'{print $1}\')" "$(cat /ram/x)"',
  ));
  return res;
});

compare("port, wait and inspect match Docker output and templates", (cli, name) => {
  const id = ok(cli("run", "--name", name, "-d", "-p", "127.0.0.1::8080", image, "sh", "-c", "sleep 1; exit 9"));
  try {
    const singlePort = ok(cli("port", name, "8080"));
    const allPorts = ok(cli("port", name));
    assert.match(singlePort, /^127\.0\.0\.1:\d+$/);
    assert.equal(allPorts, `8080/tcp -> ${singlePort}`);

    const runningFmt = ok(cli("inspect", "--format", "{{.State.Running}} {{.State.ExitCode}} {{.Config.Image}}", name));
    const jsonArr = JSON.parse(ok(cli("inspect", name)));
    assert.equal(jsonArr.length, 1);
    assert.equal(jsonArr[0].Id, id);
    assert.equal(jsonArr[0].Name, `/${name}`);
    assert.equal(jsonArr[0].NetworkSettings.Ports["8080/tcp"][0].HostPort, singlePort.split(":")[1]);

    const waited = ok(cli("wait", name));
    const exitedFmt = ok(cli("inspect", "--format", "{{.State.Running}} {{.State.ExitCode}} {{.State.Status}}", name));
    return [runningFmt, waited, exitedFmt];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("exec --env-file and exit codes 126 / 127", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "exec.env"), "E_FILE=ok\nE_OVER=from_file\n");
  ok(cli("run", "--name", name, "-d", image, "sleep", "60"));
  try {
    const envOut = ok(cli(
      "exec", "--env-file", "exec.env", "-e", "E_OVER=from_cli",
      name, "sh", "-c", 'printf "%s|%s" "$E_FILE" "$E_OVER"',
    ));
    const noExec = cli("exec", name, "/etc/passwd");
    const missing = cli("exec", name, "/does-not-exist-xyz");
    return [envOut, noExec.status, missing.status];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("compose extra_hosts and hostname", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
services:
  app:
    image: ${image}
    hostname: svcbox
    extra_hosts:
      - "peer.internal:10.9.8.7"
`);
  try {
    return ok(cli(
      "compose", "run", "--rm", "-T", "app", "sh", "-ec",
      'printf "%s|%s" "$(hostname)" "$(grep peer.internal /etc/hosts | awk \'{print $1}\')"',
    ));
  } finally {
    cli("compose", "down");
  }
});

compare("run --mount supports bind:ro and tmpfs", (cli, _name, cwd) => {
  const dir = path.join(cwd, "mntsrc");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hello.txt"), "from-mount");
  return ok(cli(
    "run", "--rm",
    "--mount", `type=bind,src=${dir},dst=/mnt,readonly`,
    "--mount", "type=tmpfs,destination=/ram,tmpfs-size=8m",
    image, "sh", "-ec",
    'if echo bad > /mnt/w 2>/dev/null; then echo WROTE; else echo RO_OK; fi; echo tmpok > /ram/a; printf "%s|%s" "$(cat /mnt/hello.txt)" "$(cat /ram/a)"',
  ));
});

compare("stdin piping works for run -i and exec -i", (cli, name) => {
  const runOut = ok(cli.withInput("alpha\nbeta\n", "run", "--rm", "-i", image, "cat"));
  ok(cli("run", "--name", name, "-d", image, "sleep", "60"));
  try {
    const execOut = ok(cli.withInput("from-exec-stdin\n", "exec", "-i", name, "cat"));
    return [runOut, execOut];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("cp copies files and directories both ways (host <-> container)", (cli, name, cwd) => {
  const srcFile = path.join(cwd, "in.txt");
  const outFile = path.join(cwd, "out.txt");
  const srcDir = path.join(cwd, "srcdir");
  const outDir = path.join(cwd, "outdir");
  fs.rmSync(outFile, { force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.writeFileSync(srcFile, "cp-file-payload");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, "nested.txt"), "cp-dir-payload");

  ok(cli("run", "--name", name, "-d", image, "sleep", "60"));
  try {
    ok(cli("cp", srcFile, `${name}:/tmp/in.txt`));
    const guestRead = ok(cli("exec", name, "cat", "/tmp/in.txt"));
    ok(cli("cp", `${name}:/tmp/in.txt`, outFile));
    const hostRead = fs.readFileSync(outFile, "utf8");

    ok(cli("cp", srcDir, `${name}:/tmp/copied`));
    ok(cli("cp", `${name}:/tmp/copied`, outDir));
    const dirRead = fs.readFileSync(path.join(outDir, "nested.txt"), "utf8");
    return [guestRead, hostRead, dirRead];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("kill terminates a running container with exit code 137", (cli, name) => {
  ok(cli("run", "--name", name, "-d", image, "sleep", "60"));
  try {
    ok(cli("kill", name));
    const code = ok(cli("wait", name));
    const running = ok(cli("inspect", "--format", "{{.State.Running}}", name));
    return [code, running];
  } finally {
    cli("rm", "-f", name);
  }
});

compare("compose up --wait, ps (--services, --format json), exec -T stdin, stop and restart", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, "compose.yaml"), `name: ${name}
services:
  app:
    image: ${image}
    command: ["sh", "-c", "echo started >> /tmp/boots; exec sleep 60"]
    healthcheck: {test: ["CMD", "test", "-s", "/tmp/boots"], interval: 1s}
`);
  try {
    ok(cli("compose", "up", "--wait"));
    const svcs = ok(cli("compose", "ps", "--services"));
    const jsonLine = JSON.parse(ok(cli("compose", "ps", "--format", "json")).split("\n")[0]);
    const piped = ok(cli.withInput("compose-stdin-ok\n", "compose", "exec", "-T", "app", "cat"));

    ok(cli("compose", "exec", "-T", "app", "sh", "-c", "echo marker > /tmp/ephemeral"));
    ok(cli("compose", "restart", "-t", "1", "app"));
    const marker = ok(cli("compose", "exec", "-T", "app", "cat", "/tmp/ephemeral"));
    const boots = ok(cli("compose", "exec", "-T", "app", "cat", "/tmp/boots"));
    const stillRunning = ok(cli("compose", "ps", "--services"));

    ok(cli("compose", "stop", "-t", "1", "app"));
    const afterStop = ok(cli("compose", "ps", "--services"));
    return [svcs, jsonLine.Service, jsonLine.State, piped, marker, boots, stillRunning, afterStop];
  } finally {
    cli("compose", "down");
  }
});

compare("Compose selects a file via .env and accepts repeatable --env-file", (cli, name, cwd) => {
  fs.writeFileSync(path.join(cwd, ".env"), "COMPOSE_FILE=local.yaml\n");
  fs.writeFileSync(path.join(cwd, "local.yaml"), `services: {local: {image: ${image}}}\n`);
  fs.writeFileSync(path.join(cwd, "first.env"), "COMPOSE_FILE=ci.yaml\nPARITY_TAG=first\n");
  fs.writeFileSync(path.join(cwd, "last.env"), "PARITY_TAG=last\n");
  fs.writeFileSync(path.join(cwd, "ci.yaml"), `services:
  app:
    image: ${image}
    environment:
      TAG: \${PARITY_TAG}
`);
  const local = ok(cli("compose", "config", "--services"));
  const args = ["compose", "--env-file", "first.env", "--env-file", "last.env"];
  try {
    return [local, ok(cli(...args, "run", "--rm", "-T", "app", "printenv", "TAG"))];
  } finally {
    cli(...args, "down");
  }
});
