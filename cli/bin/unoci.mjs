#!/usr/bin/env node
import YAML from "yaml";
import { parseCli, UsageError } from "../src/cli-args.mjs";
import { colorServiceName, err as errFmt, formatDuration, formatStatus, logError, logInfo, out as outFmt, printTable, withSpinner } from "../src/fmt.mjs";
import { attachStream, detach, lifecycle, removeProjectRuns, startManaged, streamExec, supervise } from "../src/container-daemon.mjs";
import { composeRunPlan, resolveComposeConfig } from "../src/compose.mjs";
import { runInProject } from "../src/ipc.mjs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ComposeStack,
  Container,
  pullDirectOci,
  getCacheDir,
  getLogsDir,
  getSocketPath,
  getStatePath,
  ipcRequest,
  isPidAlive,
  listImages,
  listVolumes,
  loadDockerEnvFiles,
  parseImageRef,
  removeImage,
  removeVolume,
  resolveComposeProject,
  runComposeDaemon,
  validatePlatform,
  waitForDaemonReady,
} from "../src/index.mjs";

const __filename = fileURLToPath(import.meta.url);

function printHelp() {
  console.error(`unoci - run OCI containers and docker-compose stacks with no Docker daemon

Usage:
  unoci --version
  unoci pull [--platform linux/arm64] <image>
  unoci images [-q] [--no-trunc] [repository]
  unoci rmi [-f] <image...>
  unoci run [options] <image> [command...]
  unoci compose [options] up [-d | --wait] [service...]
  unoci compose [options] down [-v]
  unoci compose [options] ps [-q] [--services] [--format json]
  unoci compose [options] stop [-t seconds] [service...]
  unoci compose [options] kill [-s signal] [service...]
  unoci compose [options] restart [-t seconds] [service...]
  unoci compose [options] port <service> <private_port>
  unoci compose [options] config [--services | --volumes | --format json]
  unoci compose [options] logs [-f] [service...]
  unoci compose [options] exec [-i|-T] [-u user] [-w dir] [-e K=V] [--env-file file] <service> <cmd...>
  unoci compose [options] attach [-it] <service>   (Ctrl-P Ctrl-Q detaches; the service keeps running)
  unoci compose [options] run [-d] [--name name] [--rm] [--no-deps] [-T] [-P | -p port] <service> [command...]
  unoci ps [-a] [-q]
  unoci port <container> [private_port[/proto]]
  unoci wait <container...>
  unoci inspect [-f format] <container...>
  unoci cp <container:src> <dst> | <src> <container:dst>
  unoci logs [-f] [--tail N] <container>
  unoci attach [-it] <container>   (Ctrl-P Ctrl-Q detaches; the container keeps running)
  unoci exec [-i] [-e K=V] [--env-file file] [-w dir] [-u user] <container> <command...>
  unoci stop [-t seconds] <container...>
  unoci kill [-s signal] <container...>
  unoci rm [-f] <container...>
  unoci volume ls
  unoci volume rm <name...>

Image options (run, compose up and compose run):
      --pull=<policy>             always, missing (default), never (complete local images only)

Run options:
  -p, --publish <[host:]guest>    Publish a container port to 127.0.0.1
  -e, --env <KEY=VALUE>           Set environment variable
      --env-file <file>           Read environment variables from a file (repeatable)
  -v, --volume <src:guest[:ro]>   Bind mount host path (./dir, /abs) or named ext4 volume (myvol:/data)
      --mount <type=...,dst=...>  Attach bind, volume, or tmpfs mount (repeatable)
      --tmpfs <dir[:opts]>        Mount a tmpfs directory (repeatable)
      --add-host <host:ip>        Add a custom host-to-IP mapping to /etc/hosts (repeatable)
      --hostname <name>           Set container hostname
      --platform <os/arch>        Validate target platform (linux/arm64 only)
  -u, --user <user>               Username or UID
  -w, --workdir <dir>             Working directory inside container
      --entrypoint <bin>          Overwrite image ENTRYPOINT
  -m, --memory <MiB>              Guest VM memory in MiB (default: 512)
      --cpus <N>                  Number of guest CPUs / SMP threads (default: 1)
  -i, -t, -it                     Interactive / TTY mode
  -d, --detach                    Run in the background and print the container ID
      --name <name>               Assign a container name
      --rm                        Remove the container and logs when it exits
      --remote                    Stream lazily via unoci.dev instead of direct OCI pull

Compose options:
  -f, --file <compose.yml>        Compose file path (repeatable; default: auto-detect + override)
  -p, --project-name <name>       Override Compose project name
      --env-file <file>           Load Compose interpolation variables (repeatable)
      --profile <name>            Enable a Compose profile (repeatable)
  -m, --memory <MiB>              Override guest VM memory in MiB
      --cpus <N>                  Override guest CPU count
      --remote                    Stream lazily via unoci.dev instead of direct OCI pull
`);
}

function formatPorts(portsObj) {
  return Object.entries(portsObj || {})
    .map(([g, h]) => `127.0.0.1:${h}->${g}/tcp`)
    .join(", ");
}

function printPsTable(statusBody) {
  const rows = statusBody.services || [];
  if (rows.length === 0) {
    console.log("No services running.");
    return;
  }
  printTable(
    ["NAME", "IMAGE", "STATUS", "PORTS"],
    rows.map((r) => [
      r.name,
      r.image.replace(/^docker\.io\/library\//, ""),
      formatStatus(r.status, r.exitCode, r.bootMs),
      formatPorts(r.ports),
    ]),
  );
}

function makePrefixedLogger(maxNameLen = 12) {
  const buffers = new Map();
  const order = new Map();
  return (name, _buf, text) => {
    if (!order.has(name)) order.set(name, order.size);
    const prev = buffers.get(name) || "";
    const combined = prev + text;
    const lines = combined.split(/\r?\n/);
    buffers.set(name, lines.pop() ?? "");
    const prefix = `${colorServiceName(name, name.padEnd(maxNameLen), order.get(name))} ${outFmt.dim("|")} `;
    for (const line of lines) {
      process.stdout.write(`${prefix}${line}\n`);
    }
  };
}

async function cmdRun({ image, opts }) {
  if (opts.detach) {
    const id = await withSpinner(`booting ${image} in WebAssembly`, () => detach(__filename, image, opts));
    console.log(id);
    return;
  }
  // The guest PTY starts at the size of this terminal. Without a TTY the
  // guest keeps its 80x24 default; a later window resize is forwarded via
  // SIGWINCH below (locally for ephemeral runs, over IPC for managed ones).
  const termSize = opts.tty && process.stdout.isTTY && process.stdout.columns > 0 && process.stdout.rows > 0
    ? { cols: process.stdout.columns, rows: process.stdout.rows }
    : {};
  const runOpts = {
    ...opts,
    ...termSize,
    onLog: logInfo,
    onStdout: buf => process.stdout.write(buf),
    onStderr: buf => process.stderr.write(buf),
  };

  // Ephemeral unnamed foreground runs don't need a container dir or control socket.
  let writer = null;
  let stop;
  let finished;
  // Forwarding a terminal resize needs the guest PTY -- locally for an
  // ephemeral run, through the container socket for a managed one.
  let onResize = () => {};
  if (opts.rm && !opts.name && !opts.project) {
    const ctr = await Container.run(image, { ...runOpts, waitForPorts: false });
    if (opts.interactive && (ctr._proc?.stdin || opts.tty)) {
      writer = { write: chunk => ctr.writeStdin(chunk), close: () => ctr.closeStdin() };
    }
    if (opts.tty) {
      onResize = () => {
        if (process.stdout.columns > 0 && process.stdout.rows > 0) {
          ctr._proc?.resize(process.stdout.columns, process.stdout.rows);
        }
      };
    }
    stop = () => {
      if (ctr.exitCode == null) ctr._proc?.kill("SIGTERM");
    };
    finished = (async () => {
      try {
        return (await ctr.wait())?.exitCode ?? 0;
      } finally {
        await ctr.stop().catch(() => {});
      }
    })();
  } else {
    const run = await startManaged(image, runOpts);
    writer = run.writer;
    stop = () => void run.stop();
    finished = run.finished;
    if (opts.tty) {
      const sockPath = path.join(run.dir, "ctl.sock");
      onResize = () => {
        if (process.stdout.columns > 0 && process.stdout.rows > 0) {
          ipcRequest(sockPath, "POST", "/resize", {
            id: run.id, cols: process.stdout.columns, rows: process.stdout.rows,
          }, 0).catch(() => {});
        }
      };
    }
  }

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  if (opts.tty && process.stdin.isTTY) process.on("SIGWINCH", onResize);
  if (writer) {
    if (opts.tty && process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", chunk => Promise.resolve(writer.write(chunk)).catch(() => {}));
    process.stdin.on("end", () => Promise.resolve(writer.close()).catch(() => {}));
  }
  try {
    process.exitCode = await finished;
  } finally {
    process.off("SIGWINCH", onResize);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (writer) process.stdin.pause();
    if (opts.tty && process.stdin.isTTY) process.stdin.setRawMode(false);
  }
}

async function getActiveDaemonStatus(projectName) {
  const sockPath = getSocketPath(projectName);
  const statePath = getStatePath(projectName);
  if (fs.existsSync(sockPath)) {
    try {
      const res = await ipcRequest(sockPath, "GET", "/status", null, 3000);
      if (res.status === 200) return { sockPath, status: res.body };
    } catch {
      // Stale socket from dead process
      if (fs.existsSync(statePath)) {
        try {
          const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
          if (!isPidAlive(st.pid)) {
            fs.rmSync(sockPath, { force: true });
            fs.rmSync(statePath, { force: true });
          }
        } catch {
          fs.rmSync(sockPath, { force: true });
        }
      } else {
        fs.rmSync(sockPath, { force: true });
      }
    }
  }
  return null;
}

async function cmdCompose(parsed) {
  const { sub, globalOpts, services } = parsed;
  if (sub === "config") {
    const cfg = resolveComposeConfig({
      cwd: process.cwd(),
      file: globalOpts.file,
      projectName: globalOpts.projectName,
      profiles: globalOpts.profiles,
      envFiles: globalOpts.envFiles,
      services: services?.length ? services : undefined,
    });
    if (parsed.servicesOnly) {
      for (const name of Object.keys(cfg.services || {})) console.log(name);
      return;
    }
    if (parsed.volumesOnly) {
      for (const name of Object.keys(cfg.volumes || {})) console.log(name);
      return;
    }
    if (parsed.format === "json") console.log(JSON.stringify(cfg, null, 2));
    else process.stdout.write(YAML.stringify(cfg));
    return;
  }

  const { files, projectName, ownedVolumes } = resolveComposeProject(
    process.cwd(),
    globalOpts.file,
    globalOpts.projectName,
    globalOpts.profiles,
    globalOpts.envFiles,
  );

  if (sub === "port") {
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      throw new Error(`Compose project "${projectName}" is not running.`);
    }
    const row = (active.status.services || []).find((s) => s.name === parsed.service);
    if (!row) throw new Error(`No running service "${parsed.service}" in project "${projectName}".`);
    const hostPort = row.ports?.[parsed.privatePort] ?? row.ports?.[String(parsed.privatePort)];
    if (!hostPort) {
      throw new Error(`Port ${parsed.privatePort} is not published for service "${parsed.service}".`);
    }
    console.log(`127.0.0.1:${hostPort}`);
    return;
  }

  if (sub === "ps") {
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      if (parsed.servicesOnly || parsed.quiet || parsed.format === "json") return;
      console.log("No services running.");
      return;
    }
    let rows = active.status.services || [];
    if (!parsed.all) rows = rows.filter((r) => r.status !== "exited");
    if (services?.length) rows = rows.filter((r) => services.includes(r.name));
    if (parsed.servicesOnly) {
      for (const r of rows) console.log(r.name);
      return;
    }
    if (parsed.quiet) {
      for (const r of rows) console.log(`${projectName}-${r.name}-1`);
      return;
    }
    if (parsed.format === "json") {
      for (const r of rows) {
        const publishers = Object.entries(r.ports || {}).map(([g, h]) => ({
          URL: "127.0.0.1",
          TargetPort: Number(g),
          PublishedPort: Number(h),
          Protocol: "tcp",
        }));
        console.log(JSON.stringify({
          Name: `${projectName}-${r.name}-1`,
          Service: r.name,
          Project: projectName,
          Image: r.image.replace(/^docker\.io\/library\//, ""),
          State: r.status === "exited" ? "exited" : "running",
          Status: r.status === "exited" ? `Exited (${r.exitCode})` : `Up (${formatDuration(r.bootMs)})`,
          ExitCode: r.exitCode ?? 0,
          Ports: formatPorts(r.ports),
          Publishers: publishers,
        }));
      }
      return;
    }
    printPsTable({ ...active.status, services: rows });
    return;
  }

  if (sub === "stop" || sub === "kill" || sub === "restart") {
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      logInfo(`project "${projectName}" is not running.`);
      return;
    }
    const endpoint = sub === "stop" ? "/stop" : sub === "kill" ? "/kill" : "/restart";
    const res = await ipcRequest(
      active.sockPath,
      "POST",
      endpoint,
      { services, timeout: parsed.timeout, signal: parsed.signal },
      120_000,
    );
    if (res.status !== 200) {
      throw new Error(res.body?.error || `compose ${sub} failed (${res.status})`);
    }
    return;
  }

  if (sub === "down") {
    const { removeVolumes } = parsed;
    await removeProjectRuns(projectName);
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      if (removeVolumes) {
        for (const name of ownedVolumes) removeVolume(name);
      }
      logInfo(`project "${projectName}" is not running.`);
      return;
    }
    const res = await ipcRequest(active.sockPath, "POST", "/down", { removeVolumes, ownedVolumes }, 30_000);
    if (res.status !== 200) {
      throw new Error(res.body?.error || `Failed to stop compose project "${projectName}"`);
    }
    logInfo(`stopped ${projectName}${removeVolumes ? " (volumes removed)" : ""}`);
    return;
  }

  if (sub === "logs") {
    const { follow } = parsed;
    const logsDir = getLogsDir(projectName);
    if (!fs.existsSync(logsDir)) {
      logInfo(`no logs found for "${projectName}".`);
      return;
    }
    const available = fs
      .readdirSync(logsDir)
      .filter((f) => f.endsWith(".log") && f !== "_compose.log")
      .map((f) => f.slice(0, -4));
    const targets = services.length > 0 ? services : available;
    const maxLen = Math.max(6, ...targets.map((s) => s.length));
    const offsets = new Map();

    const flushFile = (svc, idx) => {
      const fp = path.join(logsDir, `${svc}.log`);
      if (!fs.existsSync(fp)) return;
      const st = fs.statSync(fp);
      const prev = offsets.get(svc) || 0;
      if (st.size <= prev) return;
      const fd = fs.openSync(fp, "r");
      const buf = Buffer.alloc(st.size - prev);
      fs.readSync(fd, buf, 0, buf.length, prev);
      fs.closeSync(fd);
      offsets.set(svc, st.size);
      const prefix = `${colorServiceName(svc, svc.padEnd(maxLen), idx)} ${outFmt.dim("|")} `;
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (line.length > 0) process.stdout.write(`${prefix}${line}\n`);
      }
    };

    targets.forEach((s, i) => flushFile(s, i));
    if (!follow) return;

    const timer = setInterval(() => {
      targets.forEach((s, i) => flushFile(s, i));
    }, 250);
    process.on("SIGINT", () => {
      clearInterval(timer);
      process.exit(0);
    });
    await new Promise(() => {});
    return;
  }

  if (sub === "exec") {
    const { user, cwd, envFiles, env, service, cmd, interactive } = parsed;
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      throw new Error(`Compose project "${projectName}" is not running. Start it with \`unoci compose up -d\`.`);
    }
    const mergedEnv = { ...loadDockerEnvFiles(envFiles), ...env };
    if (parsed.tty || (interactive && process.stdin.isTTY)) {
      // Only -i (or -T, which implies interactive without a TTY) forwards
      // stdin. With -t alone the client shows PTY output but sends no
      // input, exactly like `run -t` and like Docker exec.
      await streamExec(active.sockPath, {
        service, cmd, user, cwd, env: mergedEnv,
      }, { interactive, tty: parsed.tty });
      return;
    }
    let stdinB64;
    if (interactive && !process.stdin.isTTY) {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      if (chunks.length > 0) stdinB64 = Buffer.concat(chunks).toString("base64");
    }
    const res = await ipcRequest(
      active.sockPath,
      "POST",
      "/exec",
      { service, cmd: cmd[0], args: cmd.slice(1), user, cwd, env: mergedEnv, stdinB64 },
      120_000,
    );
    if (res.status !== 200) {
      throw new Error(res.body?.error || `exec failed (${res.status})`);
    }
    if (res.body.stdout) process.stdout.write(res.body.stdout);
    if (res.body.stderr) process.stderr.write(res.body.stderr);
    process.exit(res.body.exitCode ?? 0);
  }

  if (sub === "attach") {
    const active = await getActiveDaemonStatus(projectName);
    if (!active) {
      throw new Error(`Compose project "${projectName}" is not running. Start it with \`unoci compose up -d\`.`);
    }
    await attachStream(active.sockPath, { service: parsed.service }, {
      interactive: parsed.interactive, tty: parsed.tty,
    });
    return;
  }

  function launchProject(services) {
    const daemonOpts = {
      ...globalOpts,
      cwd: process.cwd(),
      file: files,
      projectName,
      services,
    };
    const child = spawn(process.execPath, [__filename, "compose", "__daemon", JSON.stringify(daemonOpts)], {
      detached: true,
      stdio: "ignore",
      env: process.env,
    });
    child.unref();
    return withSpinner("booting linux/arm64 containers in WebAssembly", () =>
      waitForDaemonReady(projectName, undefined, child.pid),
    );
  }

  if (sub === "run") {
    const plan = composeRunPlan(parsed);
    const active = await getActiveDaemonStatus(projectName);
    if (!active && !plan.dependencies.length) return cmdRun(plan);
    if (!active) await launchProject(plan.dependencies);
    process.exitCode = await runInProject(getSocketPath(projectName), plan);
    return;
  }

  if (sub === "up") {
    const { detach } = parsed;
    if (detach) {
      const active = await getActiveDaemonStatus(projectName);
      if (active) {
        const res = await withSpinner("booting linux/arm64 containers in WebAssembly", () =>
          ipcRequest(active.sockPath, "POST", "/up", { services }, 120_000),
        );
        if (res.status !== 200) throw new Error(res.body.error);
        printPsTable(res.body);
        return;
      }

      const status = await launchProject(services.length ? services : undefined);
      printPsTable(status);
      return;
    }

    // Foreground `unoci compose up` with prefixed per-service logs
    const maxLen = Math.max(8, ...services.map((s) => s.length));
    const logPrefixed = makePrefixedLogger(maxLen);
    const stack = await ComposeStack.up({
      ...globalOpts,
      file: files,
      projectName,
      services: services.length > 0 ? services : undefined,
      onLog: logInfo,
      onServiceStdout: logPrefixed,
      onServiceStderr: logPrefixed,
    });
    const stopAndExit = async (code = 0) => {
      await stack.down().catch(() => {});
      process.exit(code);
    };
    process.on("SIGINT", () => void stopAndExit(130));
    process.on("SIGTERM", () => void stopAndExit(143));

    printPsTable(stack.status());
    logInfo(errFmt.dim("all services running (press Ctrl-C to stop)"));
    await new Promise(() => {});
    return;
  }
}

function formatBytes(bytes) {
  if (!bytes) return "0B";
  if (bytes >= 1000 ** 3) return `${(bytes / 1000 ** 3).toFixed(2)}GB`;
  if (bytes >= 1000 ** 2) return `${(bytes / 1000 ** 2).toFixed(1)}MB`;
  if (bytes >= 1000) return `${(bytes / 1000).toFixed(1)}kB`;
  return `${bytes}B`;
}

function cmdImages({ quiet, noTrunc, filter }) {
  let rows = listImages(getCacheDir());
  if (filter) {
    const f = filter.trim();
    const wantCanonical = parseImageRef(f).canonical;
    rows = rows.filter((r) => {
      if (f.includes(":") || f.includes("@")) return r.canonical === wantCanonical || `${r.repository}:${r.tag}` === f;
      return r.repository === f || r.canonical.startsWith(`docker.io/library/${f}:`) || r.canonical.startsWith(`${f}:`);
    });
  }
  if (quiet) {
    for (const r of rows) console.log(noTrunc ? r.digest : r.id.slice(0, 12));
    return;
  }
  printTable(
    ["REPOSITORY", "TAG", "IMAGE ID", "SIZE"],
    rows.map((r) => [r.repository, r.tag, noTrunc ? r.digest : r.id.slice(0, 12), formatBytes(r.sizeBytes)]),
  );
}

function cmdRmi({ names }) {
  let failed = false;
  for (const name of names) {
    let canonical = "";
    try { canonical = parseImageRef(name).canonical; } catch {}
    const removed = removeImage(name, canonical, getCacheDir());
    if (!removed.length) {
      logError(`no such image: ${name}`);
      failed = true;
      continue;
    }
    for (const img of removed) console.log(`Untagged: ${img.repository}:${img.tag}`);
  }
  if (failed) process.exitCode = 1;
}

function cmdVolume({ sub, names }) {
  if (sub === "ls") {
    const vols = listVolumes();
    if (vols.length === 0) {
      console.log("No named volumes.");
      return;
    }
    printTable(
      ["VOLUME NAME", "DISK SIZE"],
      vols.map((v) => [v.name, `${(v.diskBytes / 1048576).toFixed(1)} MiB`]),
    );
    return;
  }
  if (sub === "rm") {
    for (const n of names) {
      if (removeVolume(n)) console.log(n);
      else logError(`volume not found: ${n}`);
    }
    return;
  }
}

async function main(argv) {
  if (argv[0] === "__container" && process.send) return supervise();
  const parsed = parseCli(argv);
  const { command } = parsed;
  if (command === "help") return printHelp();
  if (command === "version") {
    console.log(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    return;
  }
  const bootsGuest = command === "run" || command === "daemon" ||
    (command === "compose" && ["up", "run"].includes(parsed.sub));
  if (bootsGuest && typeof WebAssembly?.Suspending !== "function") {
    throw new Error(
      `WebAssembly JSPI is required (found Node ${process.versions?.node || "unknown"}).\n` +
        `        Run with Node 24.20+ or Bun 1.3+ (e.g. \`bunx --bun @unoci/cli ...\`).`,
    );
  }
  switch (command) {
    case "pull": {
      validatePlatform(parsed.platform);
      const disk = await pullDirectOci(parsed.image, getCacheDir(), { pull: "always", onLog: logInfo });
      console.log(`${disk.meta.canonical} ${disk.meta.digest}`);
      disk.close();
      return;
    }
    case "images": return cmdImages(parsed);
    case "rmi": return cmdRmi(parsed);
    case "run": return cmdRun(parsed);
    case "compose": return cmdCompose(parsed);
    case "daemon": return runComposeDaemon(parsed.payload);
    case "volume": return cmdVolume(parsed);
    default: return lifecycle(parsed);
  }
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  logError(err?.message || err);
  if (typeof err?.exitCode === "number") {
    process.exit(err.exitCode);
  }
  if (process.argv[2] === "run") {
    process.exit(125);
  }
  process.exit(err instanceof UsageError || err?.code?.startsWith("ERR_PARSE_ARGS_") ? 2 : 1);
}
