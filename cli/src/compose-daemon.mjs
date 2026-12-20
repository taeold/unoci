import fs from "node:fs";
import http from "node:http";
import { ipcRequest, isPidAlive, readJsonBody } from "./ipc.mjs";
export { ipcRequest, isPidAlive };
import path from "node:path";
import { resizeExecSession, serveAttach, serveExecStream, startManaged } from "./container-daemon.mjs";
import { ComposeStack } from "./compose.mjs";
import { getCacheDir } from "./image.mjs";

function safeProject(name) {
  return String(name).replace(/[^a-zA-Z0-9._-]/g, "_");
}

// Finds a service container by name. An unknown name is a different problem
// than a stopped service, and the error must say which one happened --
// stack.get() lumps both into "not running", which misleads diagnostics
// (a typo'd service name looked like a crashed container). The thrown error
// carries .status so HTTP handlers can answer 404 vs 409 correctly.
function lookupService(stack, name) {
  const ctr = stack.services.get(name);
  if (!ctr) {
    const err = new Error(`Unknown service "${name}"`);
    err.status = 404;
    throw err;
  }
  return ctr;
}

export function getProjectDir(projectName, cacheDir) {
  return path.join(getCacheDir(cacheDir), "projects", safeProject(projectName));
}

export function getSocketPath(projectName, cacheDir) {
  return path.join(getProjectDir(projectName, cacheDir), "ctl.sock");
}

export function getStatePath(projectName, cacheDir) {
  return path.join(getProjectDir(projectName, cacheDir), "state.json");
}

export function getLogsDir(projectName, cacheDir) {
  return path.join(getProjectDir(projectName, cacheDir), "logs");
}

/**
 * Run inside the detached supervisor process (`unoci compose __daemon ...`).
 * Boots the ComposeStack, persists per-service logs, and serves HTTP-over-Unix-socket
 * for `ps`, `exec`, and graceful `down [-v]`.
 */
export async function runComposeDaemon(opts) {
  const { projectName, cacheDir } = opts;
  const runs = new Map();
  const logsDir = getLogsDir(projectName, cacheDir);
  const sockPath = getSocketPath(projectName, cacheDir);
  const statePath = getStatePath(projectName, cacheDir);

  fs.mkdirSync(logsDir, { recursive: true });
  fs.rmSync(sockPath, { force: true });

  const writeState = (obj) => {
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, project: projectName, ...obj }, null, 2));
    try { fs.renameSync(tmp, statePath); } catch { fs.rmSync(tmp, { force: true }); }
  };

  writeState({ state: "starting", file: opts.file || null });

  const logStreams = new Map();
  const attachSubs = new Map();
  const appendLog = (svcName, chunk) => {
    let stream = logStreams.get(svcName);
    if (!stream) {
      stream = fs.createWriteStream(path.join(logsDir, `${svcName}.log`), { flags: "w" });
      logStreams.set(svcName, stream);
    }
    stream.write(chunk);
  };
  const broadcast = (svcName, streamName, buf) => {
    const subs = attachSubs.get(svcName);
    if (!subs?.size) return;
    const data = Buffer.from(buf).toString("base64");
    for (const fn of subs) fn(streamName, data);
  };

  let stack = null;
  let server = null;
  let shuttingDown = false;

  const stopRuns = () => Promise.all([...runs.values()].map(run => run.stop()));

  const shutdown = async (removeVolumes = false, { keepState = false } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await stopRuns();
      if (stack) await stack.down({ removeVolumes });
    } catch {}
    for (const s of logStreams.values()) {
      try { s.end(); } catch {}
    }
    logStreams.clear();
    if (server) {
      try { await new Promise((r) => server.close(() => r())); } catch {}
    }
    fs.rmSync(sockPath, { force: true });
    if (!keepState) fs.rmSync(statePath, { force: true });
  };

  try {
    const startup = {
      ...opts,
      onLog: (m) => appendLog("_compose", `${m}\n`),
      onServiceStdout: (name, buf) => { appendLog(name, buf); broadcast(name, "stdout", buf); },
      onServiceStderr: (name, buf) => { appendLog(name, buf); broadcast(name, "stderr", buf); },
    };
    stack = await ComposeStack.up(startup);

    server = http.createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && req.url === "/exec-stream") {
        return serveExecStream(req, res, (spec) => {
          const ctr = lookupService(stack, spec.service);
          if (ctr.exitCode != null) {
            const err = new Error(`Service "${spec.service}" is not running`);
            err.status = 409;
            throw err;
          }
          return ctr;
        });
      }
      if (req.method === "POST" && req.url === "/exec-resize") {
        const body = await readJsonBody(req).catch(() => ({}));
        resizeExecSession(body.token, body.cols, body.rows);
        return send(200, {});
      }
      try {
        if (req.method === "GET" && req.url === "/status") {
          send(200, { pid: process.pid, ...stack.status() });
          return;
        }
        if (req.method === "POST" && req.url === "/up") {
          const { services } = await readJsonBody(req);
          await stack.ensureServices(services, startup);
          return send(200, stack.status());
        }
        if (req.method === "POST" && req.url === "/input") {
          const body = await readJsonBody(req);
          if (body.service) {
            let ctr;
            try { ctr = lookupService(stack, body.service); } catch (err) { return send(err.status ?? 404, { error: err.message }); }
            if (body.data === null) await ctr.closeStdin().catch(() => {});
            else if (body.data !== undefined) await ctr.writeStdin(Buffer.from(body.data, "base64")).catch(() => {});
            return send(200, {});
          }
          const writer = runs.get(body.id)?.writer;
          if (writer) {
            if (body.data === null) await writer.close();
            else await writer.write(Buffer.from(body.data, "base64"));
          }
          return send(200, {});
        }
        if (req.method === "POST" && req.url === "/attach") {
          const body = await readJsonBody(req);
          let ctr;
          try { ctr = lookupService(stack, body.service); } catch (err) { return send(err.status ?? 404, { error: err.message }); }
          if (ctr.exitCode != null) return send(409, { error: `Service "${body.service}" is not running` });
          // The main process ending is observed through its PTY session;
          // a rejection there just closes the stream (previous behaviour).
          const proc = ctr._proc;
          const exitPromise = proc?.ended
            ? proc.ended.then(end => {
                const sig = end?.type === "signal" && typeof end.signal === "number" ? 128 + end.signal : null;
                return ctr.exitCode ?? end?.exitCode ?? end?.code ?? sig ?? 0;
              })
            : Promise.reject(new Error("service has no running process"));
          return serveAttach(res, {
            tty: Boolean(ctr._launch?.opts?.tty),
            register: (onData) => {
              let subs = attachSubs.get(body.service);
              if (!subs) attachSubs.set(body.service, subs = new Set());
              subs.add(onData);
              return () => {
                subs.delete(onData);
                if (!subs.size) attachSubs.delete(body.service);
              };
            },
            exitPromise,
          });
        }
        if (req.method === "POST" && req.url === "/resize") {
          const body = await readJsonBody(req);
          let ctr;
          try { ctr = lookupService(stack, body.service); } catch (err) { return send(err.status ?? 404, { error: err.message }); }
          // Forward a terminal resize to the service's main-process PTY.
          // Only services started with a TTY have one; ignored otherwise.
          if (ctr._launch?.opts?.tty && ctr._proc
              && Number.isInteger(body.cols) && Number.isInteger(body.rows)
              && body.cols > 0 && body.rows > 0) {
            ctr._proc.resize(body.cols, body.rows);
          }
          return send(200, {});
        }
        if (req.method === "POST" && req.url === "/run") {
          const { image, dependencies, opts: config } = await readJsonBody(req);
          const net = await stack.oneOffNetwork(dependencies, startup);
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          const frame = obj => res.write(JSON.stringify(obj) + "\n");
          const output = key => config.detach ? undefined : buf => frame({ [key]: Buffer.from(buf).toString("base64") });
          try {
            const run = await startManaged(image, {
              ...config, net, onStdout: output("stdout"), onStderr: output("stderr"),
            });
            runs.set(run.id, run);
            if (config.detach) {
              frame({ id: run.id });
              res.end();
            } else {
              res.once("close", () => {
                if (!res.writableEnded) void run.stop();
              });
              frame({ id: run.id });
            }
            const exitCode = await run.finished.finally(() => runs.delete(run.id));
            if (!config.detach) frame({ exitCode });
          } catch (err) {
            if (!res.writableEnded) {
              frame({ error: err.message, ...(typeof err.exitCode === "number" ? { exitCode: err.exitCode } : {}) });
            }
          } finally {
            if (!res.writableEnded) res.end();
          }
          return;
        }
        if (req.method === "POST" && req.url === "/exec") {
          const body = await readJsonBody(req);
          const ctr = stack.get(body.service);
          try {
            const stdin = body.stdinB64 !== undefined ? Buffer.from(body.stdinB64, "base64") : undefined;
            const result = await ctr.exec(body.cmd, body.args || [], {
              user: body.user,
              cwd: body.cwd,
              env: body.env,
              stdin,
            });
            send(200, {
              exitCode: result.exitCode ?? 0,
              stdout: result.stdout || "",
              stderr: result.stderr || "",
            });
          } catch (err) {
            if (typeof err.exitCode === "number") {
              send(200, { exitCode: err.exitCode, stdout: "", stderr: `${err.message}\n` });
            } else {
              throw err;
            }
          }
          return;
        }
        if (req.method === "POST" && (req.url === "/stop" || req.url === "/kill")) {
          const body = await readJsonBody(req);
          await stack.stopServices(body.services || [], {
            signal: req.url === "/kill" ? (body.signal || "SIGKILL") : null,
          });
          send(200, stack.status());
          return;
        }
        if (req.method === "POST" && req.url === "/restart") {
          const body = await readJsonBody(req);
          await stack.restartServices(body.services || [], startup, body.timeout);
          send(200, stack.status());
          return;
        }
        if (req.method === "POST" && req.url === "/down") {
          const body = await readJsonBody(req);
          const removeVolumes = Boolean(body.removeVolumes);
          // Perform graceful shutdown and remove socket/state BEFORE replying so
          // `unoci compose down` never races with cleanup.
          if (stack) {
            await stopRuns();
            await stack.down({ removeVolumes, ownedVolumes: body.ownedVolumes });
            stack = null;
          }
          fs.rmSync(sockPath, { force: true });
          fs.rmSync(statePath, { force: true });
          send(200, { ok: true });
          setTimeout(async () => {
            await shutdown(false);
            process.exit(0);
          }, 15);
          return;
        }
        send(404, { error: "not found" });
      } catch (err) {
        send(500, { error: err?.message || String(err) });
      }
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, resolve);
    });

    writeState({ state: "ready", ...stack.status() });
  } catch (err) {
    writeState({ state: "error", error: err?.message || String(err) });
    await shutdown(false, { keepState: true });
    process.exit(1);
  }

  process.on("SIGINT", async () => {
    await shutdown(false);
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await shutdown(false);
    process.exit(0);
  });
}

export async function waitForDaemonReady(projectName, cacheDir, childPid, timeoutMs = 180_000) {
  const sockPath = getSocketPath(projectName, cacheDir);
  const statePath = getStatePath(projectName, cacheDir);
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    if (fs.existsSync(statePath)) {
      try {
        const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
        if (st.pid === childPid && st.state === "error") {
          fs.rmSync(statePath, { force: true });
          throw new Error(st.error || "Compose daemon failed to start");
        }
      } catch (err) {
        if (err instanceof Error && !/JSON/.test(err.message)) throw err;
      }
    }

    if (fs.existsSync(sockPath)) {
      try {
        const res = await ipcRequest(sockPath, "GET", "/status", null, 3000);
        if (res.status === 200 && Array.isArray(res.body?.services)) {
          return res.body;
        }
      } catch {}
    }

    if (!isPidAlive(childPid)) {
      let msg = "Compose daemon exited unexpectedly before becoming ready";
      if (fs.existsSync(statePath)) {
        try {
          const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
          if (st.error) msg = st.error;
        } catch {}
      }
      throw new Error(msg);
    }

    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for compose project "${projectName}" to become ready`);
}
