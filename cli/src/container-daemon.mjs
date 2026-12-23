import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Container, classifySpawnExitCode, loadDockerEnvFiles } from "./container.mjs";
import { formatStatus, printTable } from "./fmt.mjs";
import { getCacheDir } from "./image.mjs";
import { cacheKey, writeMetadata } from "./image-cache.mjs";
import { ipcRequest, isPidAlive, readJsonBody } from "./ipc.mjs";
import { createInterface } from "node:readline";

const root = () => path.join(getCacheDir(), "containers");
const socket = dir => path.join(dir, "ctl.sock");
const state = dir => path.join(dir, "state.json");

function records() {
  if (!fs.existsSync(root())) return [];
  const rows = [];
  for (const key of fs.readdirSync(root())) {
    const dir = path.join(root(), key);
    try {
      const info = JSON.parse(fs.readFileSync(state(dir), "utf8"));
      if (info.status !== "exited" && !isPidAlive(info.pid)) {
        info.status = "exited";
        info.exitCode = 137;
      }
      rows.push({ ...info, dir });
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  return rows;
}

function lookup(ref) {
  const rows = records();
  const exact = rows.find(r => r.name === ref || r.id === ref);
  if (exact) return exact;
  const matches = rows.filter(r => r.id.startsWith(ref));
  if (!matches.length) throw new Error(`No such container: ${ref}`);
  if (matches.length > 1) throw new Error(`Ambiguous container ID: ${ref}`);
  return matches[0];
}

// Both foreground and detached runs own a private socket and a durable record.
// Only the supervising process writes state. Never persist the environment.
export async function startManaged(image, opts) {
  const id = randomBytes(32).toString("hex");
  const name = opts.name ?? id.slice(0, 12);
  const dir = path.join(root(), cacheKey(name).slice(0, 24));
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err.code === "EEXIST") throw new Error(`Container name "${name}" is already in use`);
    throw err;
  }
  const createdAt = new Date().toISOString();
  const info = {
    id, name, image, pid: process.pid, status: "starting", project: opts.project,
    createdAt, startedAt: null, finishedAt: null,
  };
  const logStreams = new Map();
  const log = (stream, cb) => (buf, text) => {
    let ws = logStreams.get(stream);
    if (!ws) {
      ws = fs.createWriteStream(path.join(dir, stream), { flags: "a" });
      logStreams.set(stream, ws);
    }
    ws.write(buf);
    cb?.(buf, text);
  };
  const closeLogs = () => Promise.all(
    [...logStreams.values()].map(ws => new Promise(resolve => ws.end(resolve))),
  );
  let ctr, server, finished;
  let resolveWait;
  const waitDone = new Promise(resolve => { resolveWait = resolve; });
  const attachSubs = new Set();
  let writer;
  const stop = async (timeout = 10) => {
    if (ctr?.exitCode == null && ctr?._proc) {
      ctr._proc.kill(timeout ? "SIGTERM" : "SIGKILL");
      const timer = setTimeout(() => {
        if (ctr.exitCode == null) ctr._proc.kill("SIGKILL");
      }, timeout * 1000);
      try { await finished; } finally { clearTimeout(timer); }
    } else await finished;
  };

  try {
    writeMetadata(state(dir), info);
    const stdoutLog = log("stdout", opts.onStdout);
    const stderrLog = log("stderr", opts.onStderr);
    const broadcast = (stream, buf) => {
      if (attachSubs.size === 0) return;
      const data = Buffer.from(buf).toString("base64");
      for (const fn of attachSubs) fn(stream, data);
    };
    ctr = await Container.run(image, {
      ...opts, waitForPorts: false,
      onStdout: (buf, text) => { stdoutLog(buf, text); broadcast("stdout", buf); },
      onStderr: (buf, text) => { stderrLog(buf, text); broadcast("stderr", buf); },
    });
    if (opts.interactive && (ctr._proc?.stdin || opts.tty)) {
      writer = { write: chunk => ctr.writeStdin(chunk), close: () => ctr.closeStdin() };
    }
    server = http.createServer(async (req, res) => {
      const send = (code, body) => {
        res.writeHead(code, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "POST" && req.url === "/exec-stream") {
        return serveExecStream(req, res, (spec) => {
          if (spec.id !== id) {
            const err = new Error("No such container");
            err.status = 404;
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
        const body = await readJsonBody(req);
        if (req.method !== "POST" || body.id !== id) return send(404, { error: "No such container" });
        if (req.url === "/stop") {
          await stop(body.timeout);
          return send(200, {});
        }
        if (req.url === "/kill") {
          const sig = normalizeSignal(body.signal || "SIGKILL");
          if (ctr?.exitCode == null && ctr?._proc) {
            ctr._proc.kill(sig);
            if (sig === "SIGKILL" || sig === "SIGTERM") {
              await Promise.race([finished, delay(5000)]);
            }
          }
          return send(200, {});
        }
        if (req.url === "/wait") {
          const exitCode = await waitDone;
          return send(200, { exitCode });
        }
        if (req.url === "/attach") {
          if (body.stdin && !opts.interactive) {
            return send(400, { error: `Container ${name} was not started with -i; stdin is unavailable` });
          }
          if (ctr?.exitCode != null) {
            return send(409, { error: `Container ${name} is not running` });
          }
          return serveAttach(res, {
            tty: !!opts.tty,
            register: (onData) => {
              attachSubs.add(onData);
              return () => attachSubs.delete(onData);
            },
            exitPromise: waitDone,
          });
        }
        if (req.url === "/resize") {
          // Forward a terminal resize (SIGWINCH on the client) to the guest PTY.
          // Only valid for main processes started with -t; ignored otherwise.
          if (ctr?._launch?.opts?.tty && ctr._proc && validSize(body.cols, body.rows)) {
            ctr._proc.resize(body.cols, body.rows);
          }
          return send(200, {});
        }
        if (req.url === "/input") {
          if (!writer) {
            return send(400, { error: `Container ${name} was not started with -i; stdin is unavailable` });
          }
          if (body.data === null) await Promise.resolve(writer.close()).catch(() => {});
          else if (body.data !== undefined) await Promise.resolve(writer.write(Buffer.from(body.data, "base64"))).catch(() => {});
          return send(200, {});
        }
        if (req.url === "/exec") {
          try {
            const stdin = body.stdinB64 !== undefined ? Buffer.from(body.stdinB64, "base64") : undefined;
            const result = await ctr.exec(body.cmd[0], body.cmd.slice(1), {
              user: body.user ?? ctr.user, cwd: body.cwd ?? ctr.workdir, env: body.env, stdin,
            });
            return send(200, { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode });
          } catch (err) {
            if (typeof err.exitCode === "number") {
              return send(200, { stdout: "", stderr: `${err.message}\n`, exitCode: err.exitCode });
            }
            throw err;
          }
        }
        send(404, { error: "Unknown request" });
      } catch (err) {
        send(500, { error: err.message });
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket(dir), resolve);
    });
    Object.assign(info, {
      status: "running",
      startedAt: new Date().toISOString(),
      ports: ctr.ports,
      portBindings: ctr.portBindings,
      digest: ctr.digest,
      canonicalImage: ctr.image,
      hostname: ctr.hostname || id.slice(0, 12),
      user: ctr.user,
      workdir: ctr.workdir,
      cmd: ctr.argv,
    });
    writeMetadata(state(dir), info);
  } catch (err) {
    server?.close();
    await ctr?.stop().catch(() => {});
    await closeLogs();
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  finished = (async () => {
    let code = 1;
    try {
      code = (await ctr.wait()).exitCode;
      return code;
    } finally {
      await ctr.stop();
      await closeLogs();
      if (opts.rm) fs.rmSync(dir, { recursive: true, force: true });
      else writeMetadata(state(dir), { ...info, status: "exited", exitCode: code, finishedAt: new Date().toISOString() });
      resolveWait(code);
      server.close();
      fs.rmSync(socket(dir), { force: true });
    }
  })();
  // `dir` lets a foreground caller reach this container's socket again
  // (e.g. to forward terminal resizes while a managed `run -it` waits).
  return { id, finished, stop, writer, dir };
}

// Send configuration through a private pipe, not argv. Acknowledge only
// after the control socket is listening, even for very short-lived commands.
export function detach(bin, image, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "__container"], {
      detached: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      if (stderr.length < 4096) stderr += chunk;
    });
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      child.stderr.destroy();
      fn(val);
    };
    child.once("error", err => done(reject, err));
    child.once("exit", code => {
      const detail = stderr.trim();
      done(reject, new Error(detail || `Container supervisor exited before startup (code ${code ?? "signal"})`));
    });
    child.once("message", msg => {
      child.disconnect();
      child.unref();
      if (msg.error) {
        const err = new Error(msg.error);
        if (typeof msg.exitCode === "number") err.exitCode = msg.exitCode;
        done(reject, err);
      } else {
        done(resolve, msg.id);
      }
    });
    child.send({ image, opts });
  });
}

export async function supervise() {
  process.stderr.on("error", () => {});
  const { image, opts } = await new Promise(resolve => process.once("message", resolve));
  try {
    const run = await startManaged(image, opts);
    process.send({ id: run.id });
    process.once("SIGTERM", () => void run.stop());
    await run.finished;
  } catch (err) {
    if (process.connected) process.send({ error: err.message, exitCode: err.exitCode });
    process.exitCode = typeof err.exitCode === "number" ? err.exitCode : 1;
  }
}

async function logs(row, { tail, follow }) {
  const streams = ["stdout", "stderr"].map(key => ({
    file: path.join(row.dir, key), out: process[key], offset: 0,
  }));
  let first = true;
  for (;;) {
    const alive = follow && fs.existsSync(state(row.dir)) && records().some(r => r.id === row.id && r.status !== "exited");
    for (const stream of streams) {
      if (!fs.existsSync(stream.file)) continue;
      const size = fs.statSync(stream.file).size;
      if (size <= stream.offset) continue;
      const input = fs.createReadStream(stream.file, { start: stream.offset, end: size - 1 });
      if (first && tail !== undefined) {
        const chunks = [];
        for await (const chunk of input) chunks.push(chunk);
        const data = Buffer.concat(chunks);
        let pos = data.length;
        for (let n = 0; n < Number(tail) && pos > 0; n++) {
          pos = pos < 2 ? 0 : data.lastIndexOf(10, pos - 2) + 1;
        }
        stream.out.write(data.subarray(pos));
      } else {
        for await (const chunk of input) stream.out.write(chunk);
      }
      stream.offset = size;
    }
    if (!alive) return;
    first = false;
    await delay(150);
  }
}

async function request(row, endpoint, body) {
  const res = await ipcRequest(socket(row.dir), "POST", endpoint, { ...body, id: row.id }, 0);
  if (res.status !== 200) throw new Error(res.body.error);
  return res.body;
}

// A terminal size is only usable when both dimensions are plausible numbers.
// The IPC socket is local-only, but a zero or negative size would still make
// the guest PTY misbehave, so every resize entry point goes through this check.
function validSize(cols, rows) {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0;
}

// Serves one attach subscription as NDJSON frames: {stdout}/{stderr} with
// base64 payloads while running, then a final {exitCode} frame.
// `register(onData)` subscribes to the container output and returns an
// unsubscribe function; `exitPromise` resolves with the main-process exit
// code (a rejection simply closes the stream, matching the old behaviour).
// Shared by the container daemon and the compose daemon, whose attach
// endpoints differ only in these two callbacks.
//
// Backpressure: res.write() returning false means the client (usually a
// terminal) is slower than the guest produces output. Frames then wait in a
// short queue until 'drain'. If a client never reads, the queue cap closes
// the connection instead of letting daemon memory grow without bound; a
// healthy attach never reaches the cap.
export function serveAttach(res, { tty, register, exitPromise }) {
  res.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });
  let closed = false;
  let blocked = false;
  let unsubscribe = () => {};
  const pending = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    if (!res.writableEnded) {
      try { res.end(); } catch {}
    }
  };
  const flushPending = () => {
    blocked = false;
    while (pending.length && !closed) {
      const line = pending.shift();
      let accepted;
      try { accepted = res.write(line); } catch { cleanup(); return; }
      if (!accepted) {
        blocked = true;
        res.once("drain", flushPending);
        return;
      }
    }
  };
  const frame = (obj) => {
    if (closed || res.writableEnded) return;
    const line = JSON.stringify(obj) + "\n";
    if (blocked || pending.length) {
      pending.push(line);
      if (pending.length > 1024) {
        // The client is not reading. Disconnect this attach rather than
        // buffering its output in the daemon without bound.
        try { res.write(JSON.stringify({ error: "attach client too slow; disconnected" }) + "\n"); } catch {}
        cleanup();
      }
      return;
    }
    let accepted;
    try { accepted = res.write(line); } catch { cleanup(); return; }
    if (!accepted) {
      blocked = true;
      res.once("drain", flushPending);
    }
  };
  const onData = (stream, data) => frame({ [stream]: data });
  unsubscribe = register(onData);
  // Send the first frame immediately. Without any output the response
  // headers might not reach the client until the guest prints something
  // (the same reason exec-stream sends {started:true} right away).
  frame({ attached: true, tty: !!tty });
  res.on("close", cleanup);
  Promise.resolve(exitPromise).then(
    (exitCode) => { frame({ exitCode }); cleanup(); },
    () => cleanup(),
  );
}

// Live PTY sessions of running exec-stream calls, keyed by the token the
// client generated for the call. The client posts /exec-resize with that
// token when its terminal window changes size (SIGWINCH), and the daemon
// forwards the new size to the guest PTY here.
const execSessions = new Map();

export function resizeExecSession(token, cols, rows) {
  const proc = execSessions.get(token);
  if (!proc || !validSize(cols, rows)) return false;
  try { proc.resize(cols, rows); return true; } catch { return false; }
}

// Reads the exec-stream request prefix: an 8-byte big-endian length followed
// by that many bytes of JSON spec; stdin bytes follow after it. The spec
// travels in the body, not the URL, because it carries the full merged
// environment and Node caps request headers at about 16 KB -- large
// --env-file values failed there with HTTP 431 while buffered exec worked.
// A length prefix delimits the spec inside a binary stream without guessing
// where the JSON ends, and the size cap rejects absurd specs before any
// allocation or spawn happens. Returns the spec plus stdin bytes that were
// already read past it (they must be replayed as the first stdin chunk).
const MAX_EXEC_SPEC_BYTES = 1024 * 1024;

async function readExecSpec(req) {
  let buffered = Buffer.alloc(0);
  const need = async (count) => {
    while (buffered.length < count) {
      const chunk = await new Promise((resolve, reject) => {
        const onData = (c) => { done(); resolve(c); };
        const onEnd = () => { done(); resolve(null); };
        const onError = (err) => { done(); reject(err); };
        const done = () => {
          req.off("data", onData);
          req.off("end", onEnd);
          req.off("error", onError);
        };
        req.on("data", onData);
        req.on("end", onEnd);
        req.on("error", onError);
      });
      if (chunk === null) {
        throw new Error("exec-stream request ended before the spec was complete");
      }
      buffered = Buffer.concat([buffered, chunk]);
    }
  };
  await need(8);
  const specLen = Number(buffered.readBigUInt64BE(0));
  if (specLen > MAX_EXEC_SPEC_BYTES) {
    const err = new Error("exec spec is too large");
    err.status = 413;
    throw err;
  }
  await need(8 + specLen);
  const spec = JSON.parse(buffered.subarray(8, 8 + specLen).toString("utf8"));
  return { spec, rest: buffered.subarray(8 + specLen) };
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}

// Runs one exec-stream call: reads the spec prefix (see readExecSpec), asks
// resolveContainer(spec) for the target container (it throws an error with a
// .status for unknown or stopped targets), spawns the command -- on a PTY
// when spec.tty is set -- and streams stdin/stdout/stderr as NDJSON frames
// until the command exits. Used identically by both daemons.
export async function serveExecStream(req, res, resolveContainer) {
  let parsed;
  try {
    parsed = await readExecSpec(req);
  } catch (err) {
    return sendJson(res, err.status ?? 400, { error: err.message });
  }
  const { spec, rest } = parsed;
  let ctr;
  try {
    ctr = resolveContainer(spec);
  } catch (err) {
    return sendJson(res, err.status ?? 404, { error: err.message });
  }
  req.setTimeout(0);
  res.setTimeout(0);
  res.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });
  // frame() honours backpressure: when the client is slower than the guest,
  // writing pauses until 'drain' instead of buffering in this process.
  const frame = async (obj) => {
    if (res.writableEnded) return;
    try {
      if (!res.write(JSON.stringify(obj) + "\n")) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    } catch {}
  };
  let proc;
  try {
    const cmd = Array.isArray(spec.cmd) ? spec.cmd : [];
    if (!cmd.length) throw new Error("exec requires a command");
    proc = await ctr.spawn(cmd[0], cmd.slice(1), {
      pty: Boolean(spec.tty),
      user: spec.user ?? ctr.user,
      cwd: spec.cwd ?? ctr.workdir,
      env: spec.env || {},
      cols: spec.cols,
      rows: spec.rows,
    });
  } catch (err) {
    const code = typeof err.exitCode === "number" ? err.exitCode : classifySpawnExitCode(err);
    await frame({ error: err.message, ...(code !== null ? { exitCode: code } : {}) });
    if (!res.writableEnded) res.end();
    return;
  }
  const pty = Boolean(spec.tty);
  if (spec.token) execSessions.set(spec.token, proc);
  // The {started} frame goes out only now, after the spawn: exec-stream
  // clients wait for it before forwarding stdin. Bytes written to a PTY
  // whose guest side is not open yet are silently dropped, so stdin must
  // not flow before the session exists -- that race swallowed the first
  // input chunk of every interactive exec.
  void frame({ started: true });
  let stdinClosed = false;
  let stdinWriter;
  let stdinChain = Promise.resolve();
  const queueStdin = (fn) => {
    stdinChain = stdinChain.then(fn).catch(() => {});
  };
  const writeStdinBytes = (chunk) => {
    if (pty) queueStdin(() => proc.write(chunk));
    else queueStdin(() => {
      if (!stdinWriter) stdinWriter = proc.stdin.getWriter();
      return stdinWriter.write(chunk);
    });
  };
  // Bytes already read past the spec belong to stdin and come first.
  if (rest.length) writeStdinBytes(rest);
  req.on("data", writeStdinBytes);
  req.on("end", () => {
    if (stdinClosed) return;
    stdinClosed = true;
    if (pty) {
      // A PTY has no EOF signal; Ctrl-D (\u0004) is the conventional EOF key
      // a shell reads as end-of-input. Only send it when the client asked
      // for interactive stdin: with -t alone the client ends the request
      // immediately, and an unconditional Ctrl-D would kill the shell the
      // user is about to type into.
      if (spec.interactive) queueStdin(() => proc.write("\u0004"));
    } else queueStdin(() => { if (!stdinWriter) stdinWriter = proc.stdin.getWriter(); return stdinWriter.close(); });
  });
  let done = false;
  const stopStream = () => {
    if (done) return;
    try { proc.kill("SIGHUP"); } catch {}
  };
  req.on("aborted", stopStream);
  res.on("close", () => { if (!done) stopStream(); });
  const drain = async (stream, field) => {
    if (!stream) return;
    const reader = stream.getReader();
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        if (value?.length) await frame({ [field]: Buffer.from(value).toString("base64") });
      }
    } catch {}
  };
  try {
    await Promise.all([
      drain(pty ? proc.output : proc.stdout, "stdout"),
      drain(pty ? null : proc.stderr, "stderr"),
    ]);
    const end = await proc.ended;
    const sig = end?.type === "signal" && typeof end.signal === "number" ? 128 + end.signal : null;
    const exitCode = proc.exitCode ?? end?.exitCode ?? end?.code ?? sig ?? 0;
    done = true;
    await frame({ exitCode });
  } catch (err) {
    done = true;
    await frame({ error: err.message });
  } finally {
    if (spec.token) execSessions.delete(spec.token);
  }
  if (!res.writableEnded) res.end();
}

// Watches a raw-mode stdin byte stream for the detach key sequence
// Ctrl-P (0x10) followed by Ctrl-Q (0x11) -- the gesture Docker uses to
// leave an attached terminal without disturbing the container. While
// filtering, a Ctrl-P is held back until the next byte shows whether it
// was the start of the chord or input the guest should see; held-back
// bytes are prepended to the output of the next call. Returns
// { detach:false, rest } with the bytes to forward, or { detach:true,
// rest } once the chord completes (rest holds bytes typed before it).
// Stateful across chunks because a terminal may deliver the two keys in
// separate reads.
export function createDetachKeyFilter() {
  let heldCtrlP = false;
  return (chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const out = [];
    for (const byte of bytes) {
      if (heldCtrlP) {
        heldCtrlP = false;
        if (byte === 0x11) return { detach: true, rest: Buffer.from(out) };
        out.push(0x10);
      }
      if (byte === 0x10) heldCtrlP = true;
      else out.push(byte);
    }
    return { detach: false, rest: Buffer.from(out) };
  };
}

export async function streamExec(socketPath, specObj, { interactive = false, tty = false } = {}) {
  // The spec goes into the request body behind an 8-byte length prefix (see
  // readExecSpec in this file): it carries the full merged environment,
  // which easily exceeds Node's ~16 KB request-header limit when a large
  // --env-file is used. The token identifies this call for /exec-resize.
  const token = randomUUID();
  const size = tty && process.stdout.isTTY && process.stdout.columns > 0 && process.stdout.rows > 0
    ? { cols: process.stdout.columns, rows: process.stdout.rows }
    : {};
  const specJson = Buffer.from(JSON.stringify({
    ...specObj, tty: !!tty, interactive: !!interactive, token, ...size,
  }), "utf8");
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64BE(BigInt(specJson.length), 0);
  let req;
  const response = await new Promise((resolve, reject) => {
    req = http.request({
      socketPath, method: "POST", path: "/exec-stream", agent: false,
    }, resolve);
    req.on("error", reject);
    // Send headers now and write the spec prefix immediately: the daemon
    // reads the spec from the body before it can answer, so waiting for
    // the response first would deadlock the stream (daemon waits for the
    // spec, client waits for the response). The stdin pump below starts
    // forwarding only after this point, keeping the byte order intact.
    req.flushHeaders();
    req.write(prefix);
    req.write(specJson);
  });
  if (response.statusCode !== 200) {
    const chunks = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk));
    let message = `exec failed (${response.statusCode})`;
    try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")).error || message; } catch {}
    throw new Error(message);
  }
  const lines = createInterface({ input: response, crlfDelay: Infinity });
  let interrupted = 0;
  // Closing the readline interface is essential: without it the
  // `for await (const line of lines)` below never settles after the socket
  // is destroyed, and Node exits with code 13 (unsettled top-level await)
  // instead of the intended 130/143 reported via `interrupted`. Destroying
  // stdin ends the forwarding loop in the same way -- the process is on
  // its way out anyway, so nothing else in it needs stdin any more.
  const onSignal = (code) => { interrupted = code; lines.close(); req.destroy(); response.destroy(); if (interactive) process.stdin.destroy(); };
  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  // Ctrl-P Ctrl-Q in raw mode detaches this client (exit 0) without
  // forwarding the keys to the guest. The daemon ends the exec command
  // when the connection closes, as on any other client disconnect; an
  // attach client detaches the same way but leaves the container running.
  let detached = false;
  const detachNow = () => {
    detached = true;
    lines.close();
    req.destroy();
    response.destroy();
    process.stdin.destroy();
  };
  // Forward terminal resizes to the guest PTY. The daemon remembers this
  // call by `token` (see serveExecStream) until the command exits.
  const onResize = () => {
    const cols = process.stdout.columns;
    const rows = process.stdout.rows;
    if (cols > 0 && rows > 0) {
      ipcRequest(socketPath, "POST", "/exec-resize", { token, cols, rows }, 0).catch(() => {});
    }
  };
  // Raw mode (and with it the detach chord) only makes sense while we
  // actually forward stdin; with -t alone the terminal stays canonical,
  // so Ctrl-C reaches this process as SIGINT (handled below).
  const raw = tty && interactive && process.stdin.isTTY;
  // The daemon sends {started:true} once the guest process runs (see
  // serveExecStream). stdin forwarding waits for it: input written before
  // the guest PTY is open would be dropped by the guest.
  let signalStarted;
  const startedPromise = new Promise((resolve) => { signalStarted = resolve; });
  try {
    if (raw) process.stdin.setRawMode(true);
    if (tty && process.stdin.isTTY) process.on("SIGWINCH", onResize);
    // Signal handling is unconditional: even a read-only stream (-t
    // without -i) must exit 130/143 cleanly on Ctrl-C/SIGTERM instead
    // of being killed by the default disposition mid-frame.
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    if (interactive) {
      process.stdin.resume();
      // In raw mode Ctrl-C arrives as a byte for the guest, so the detach
      // chord is recognized here; piped stdin keeps its bytes untouched.
      const detachFilter = raw ? createDetachKeyFilter() : null;
      (async () => {
        await startedPromise;
        for await (const chunk of process.stdin) {
          if (detachFilter) {
            const filtered = detachFilter(chunk);
            // Forward whatever preceded the chord (if anything), then
            // leave without sending the chord itself to the guest.
            if (filtered.rest.length && !req.write(filtered.rest)) {
              await new Promise((resolve) => req.once("drain", resolve));
            }
            if (filtered.detach) { detachNow(); return; }
          } else if (!req.write(chunk)) {
            await new Promise((resolve) => req.once("drain", resolve));
          }
        }
        req.end();
      })().catch(() => {});
    } else {
      req.end();
    }
    for await (const line of lines) {
      if (!line) continue;
      const frame = JSON.parse(line);
      if (frame.started) { signalStarted(); continue; }
      if (frame.error) {
        const err = new Error(frame.error);
        if (typeof frame.exitCode === "number") err.exitCode = frame.exitCode;
        throw err;
      }
      if (frame.stdout) process.stdout.write(Buffer.from(frame.stdout, "base64"));
      if (frame.stderr) process.stderr.write(Buffer.from(frame.stderr, "base64"));
      if (frame.exitCode !== undefined) {
        process.exitCode = frame.exitCode;
        return;
      }
    }
    if (interrupted) process.exitCode = interrupted;
    else if (detached) process.exitCode = 0;
  } catch (err) {
    if (interrupted) process.exitCode = interrupted;
    else if (detached) process.exitCode = 0;
    else throw err;
  } finally {
    // Release the stdin pump in case the command failed before starting,
    // so it can observe the destroyed stdin below and end.
    signalStarted();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGWINCH", onResize);
    if (raw) process.stdin.setRawMode(false);
    if (interactive) {
      process.stdin.pause();
      // Destroying stdin ends the pump's pending read on the TTY. Pausing
      // alone leaves that read queued, which keeps the event loop -- and
      // this process -- alive after the guest has exited; the host shell
      // then only gets its prompt back after the next keystroke. The
      // command is over either way, so nothing needs stdin any more.
      process.stdin.destroy();
    }
    lines.close();
    req.destroy();
  }
}

export async function attachStream(socketPath, target, { interactive = false, tty = false } = {}) {
  let req;
  const response = await new Promise((resolve, reject) => {
    req = http.request({
      socketPath, method: "POST", path: "/attach", agent: false,
    }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify({ ...target, stdin: !!interactive, tty: !!tty }));
  });
  if (response.statusCode !== 200) {
    const chunks = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk));
    let message = `attach failed (${response.statusCode})`;
    try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")).error || message; } catch {}
    throw new Error(message);
  }
  const lines = createInterface({ input: response, crlfDelay: Infinity });
  const sendInput = data => ipcRequest(socketPath, "POST", "/input", { ...target, data }, 0);
  let interrupted = 0;
  // See streamExec: closing the readline interface lets the frame loop end
  // cleanly after a signal, so the process exits with 130/143 as intended;
  // destroying stdin ends the forwarding loop the same way.
  const onSignal = code => { interrupted = code; lines.close(); req.destroy(); response.destroy(); if (interactive) process.stdin.destroy(); };
  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  // Ctrl-P Ctrl-Q in raw mode: unsubscribe and exit 0. The container's
  // main process keeps running -- that is the point of detaching (see
  // streamExec for the chord handling itself).
  let detached = false;
  const detachNow = () => {
    detached = true;
    lines.close();
    req.destroy();
    response.destroy();
    process.stdin.destroy();
  };
  // Forward terminal resizes to the guest PTY of the main process.
  const onResize = () => {
    const cols = process.stdout.columns;
    const rows = process.stdout.rows;
    if (cols > 0 && rows > 0) {
      ipcRequest(socketPath, "POST", "/resize", { ...target, cols, rows }, 0).catch(() => {});
    }
  };
  const raw = !!tty && process.stdin.isTTY;
  try {
    if (tty && process.stdin.isTTY) process.on("SIGWINCH", onResize);
    // Registered outside the interactive branch: a read-only attach
    // must also exit 130/143 cleanly on Ctrl-C/SIGTERM.
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    if (interactive) {
      if (raw) process.stdin.setRawMode(true);
      process.stdin.resume();
      const detachFilter = raw ? createDetachKeyFilter() : null;
      (async () => {
        for await (const chunk of process.stdin) {
          if (detachFilter) {
            const filtered = detachFilter(chunk);
            if (filtered.rest.length) await sendInput(filtered.rest.toString("base64"));
            if (filtered.detach) { detachNow(); return; }
          } else {
            await sendInput(chunk.toString("base64"));
          }
        }
        // On detach the main process must not see an EOF: it keeps running.
        if (!detached) await sendInput(null);
      })().catch(() => {});
    }
    for await (const line of lines) {
      if (!line) continue;
      const frame = JSON.parse(line);
      // A container started detached (-dit) has the default PTY size;
      // adopt the client terminal size immediately instead of waiting
      // for the first SIGWINCH after the attach handshake.
      if (frame.attached && tty && process.stdout.isTTY) onResize();
      if (frame.error) {
        const err = new Error(frame.error);
        if (typeof frame.exitCode === "number") err.exitCode = frame.exitCode;
        throw err;
      }
      if (frame.stdout) process.stdout.write(Buffer.from(frame.stdout, "base64"));
      if (frame.stderr) process.stderr.write(Buffer.from(frame.stderr, "base64"));
      if (frame.exitCode !== undefined) {
        process.exitCode = frame.exitCode;
        return;
      }
    }
    if (interrupted) process.exitCode = interrupted;
    else if (detached) process.exitCode = 0;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGWINCH", onResize);
    if (interactive) {
      if (raw) process.stdin.setRawMode(false);
      process.stdin.pause();
      // Destroying stdin ends the pump's pending TTY read; pausing alone
      // would keep this process alive after the guest exits (see the
      // matching comment in streamExec).
      process.stdin.destroy();
    }
    lines.close();
    req.destroy();
  }
}

function portBindingsFor(row) {
  if (row.portBindings && Object.keys(row.portBindings).length > 0) return row.portBindings;
  const out = {};
  for (const [g, h] of Object.entries(row.ports || {})) {
    out[g] = { host: h, bind: "127.0.0.1" };
  }
  return out;
}

function buildInspectObject(row) {
  const running = row.status === "running";
  const ports = {};
  for (const [g, b] of Object.entries(portBindingsFor(row))) {
    ports[`${g}/tcp`] = [{ HostIp: b.bind || "127.0.0.1", HostPort: String(b.host) }];
  }
  return {
    Id: row.id,
    Created: row.createdAt || "0001-01-01T00:00:00Z",
    Name: `/${row.name}`,
    Image: row.digest || row.canonicalImage || row.image,
    State: {
      Status: row.status === "starting" ? "created" : row.status,
      Running: running,
      ExitCode: row.exitCode ?? 0,
      Pid: running ? row.pid : 0,
      StartedAt: row.startedAt || "0001-01-01T00:00:00Z",
      FinishedAt: row.finishedAt || "0001-01-01T00:00:00Z",
    },
    Config: {
      Hostname: row.hostname || row.id.slice(0, 12),
      User: row.user || "",
      WorkingDir: row.workdir || "/",
      Image: row.image,
      Cmd: row.cmd || null,
    },
    NetworkSettings: {
      Ports: ports,
    },
  };
}

function findClosingParen(str, openIdx = 0) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

function splitTemplateArgs(str) {
  const args = [];
  let i = 0;
  while (i < str.length) {
    while (i < str.length && /\s/.test(str[i])) i++;
    if (i >= str.length) break;
    if (str[i] === "(") {
      const end = findClosingParen(str, i);
      if (end === -1) break;
      args.push(str.slice(i, end + 1));
      i = end + 1;
    } else if (str[i] === '"' || str[i] === "'") {
      const q = str[i];
      const end = str.indexOf(q, i + 1);
      args.push(end === -1 ? str.slice(i) : str.slice(i, end + 1));
      i = end === -1 ? str.length : end + 1;
    } else {
      let end = i;
      while (end < str.length && !/\s/.test(str[end])) end++;
      args.push(str.slice(i, end));
      i = end;
    }
  }
  return args;
}

function evalTemplateExpr(obj, expr) {
  const s = expr.trim();
  if (s.startsWith("(")) {
    const close = findClosingParen(s, 0);
    if (close !== -1) {
      const inner = evalTemplateExpr(obj, s.slice(1, close));
      const tail = s.slice(close + 1).trim();
      return tail ? evalTemplateExpr(inner, tail) : inner;
    }
  }
  if (s.startsWith("json ")) {
    return JSON.stringify(evalTemplateExpr(obj, s.slice(5)));
  }
  if (s.startsWith("index ")) {
    const parts = splitTemplateArgs(s.slice(6));
    let cur = evalTemplateExpr(obj, parts[0] || ".");
    for (const keyTok of parts.slice(1)) {
      const key = (keyTok.startsWith('"') && keyTok.endsWith('"')) || (keyTok.startsWith("'") && keyTok.endsWith("'"))
        ? keyTok.slice(1, -1)
        : /^\d+$/.test(keyTok) ? Number(keyTok) : keyTok;
      cur = cur?.[key];
    }
    return cur;
  }
  if (s === ".") return obj;
  if (s.startsWith(".")) {
    let cur = obj;
    for (const part of s.slice(1).split(".").filter(Boolean)) {
      if (cur === null || cur === undefined) return undefined;
      cur = cur[part];
    }
    return cur;
  }
  return s;
}

export function renderGoTemplate(obj, tmpl) {
  return String(tmpl).replace(/\{\{([\s\S]*?)\}\}/g, (_m, inner) => {
    const val = evalTemplateExpr(obj, inner);
    if (val === undefined || val === null) return "<no value>";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  });
}

async function waitContainer(row) {
  if (row.status === "exited") return row.exitCode ?? 0;
  try {
    const res = await request(row, "/wait", {});
    return res.exitCode ?? 0;
  } catch {
    // Supervisor may have exited right before/during /wait — poll state file until dead.
    for (let i = 0; i < 600; i++) {
      if (fs.existsSync(state(row.dir))) {
        try {
          const latest = JSON.parse(fs.readFileSync(state(row.dir), "utf8"));
          if (latest.status === "exited") return latest.exitCode ?? 0;
          if (!isPidAlive(latest.pid)) return latest.exitCode ?? 137;
        } catch {}
      } else {
        return 0;
      }
      await delay(50);
    }
    throw new Error(`Timed out waiting for container ${row.name}`);
  }
}

function normalizeSignal(sig) {
  const s = String(sig || "SIGKILL").trim().toUpperCase();
  if (/^\d+$/.test(s)) return Number(s);
  return s.startsWith("SIG") ? s : `SIG${s}`;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function splitCpEndpoint(arg) {
  const idx = arg.indexOf(":");
  if (idx <= 0) return null;
  // Ignore relative/absolute host paths like ./foo:bar or /tmp/a:b
  const prefix = arg.slice(0, idx);
  if (prefix.includes("/") || prefix.startsWith(".")) return null;
  return { ref: prefix, guestPath: arg.slice(idx + 1) || "/" };
}

const BB = "/run/kw-lower/bin/busybox";

async function copyFiles(srcArg, dstArg) {
  const srcCtr = splitCpEndpoint(srcArg);
  const dstCtr = splitCpEndpoint(dstArg);
  if (Boolean(srcCtr) === Boolean(dstCtr)) {
    throw new Error("unoci cp requires exactly one container:path endpoint and one host path.");
  }
  if (dstCtr) {
    // Host -> Container
    const row = lookup(dstCtr.ref);
    if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
    const hostPath = path.resolve(srcArg);
    if (!fs.existsSync(hostPath)) throw new Error(`No such file or directory: ${srcArg}`);
    const st = fs.statSync(hostPath);
    const probe = await request(row, "/exec", {
      user: "root",
      cmd: [BB, "sh", "-c", `if [ -d ${shellQuote(dstCtr.guestPath)} ]; then echo DIR; else echo OTHER; fi`],
    });
    const dstIsDir = probe.stdout.trim() === "DIR";
    if (st.isDirectory()) {
      const targetDir = dstIsDir ? path.posix.join(dstCtr.guestPath, path.basename(hostPath)) : dstCtr.guestPath;
      const tar = spawnSync("tar", ["-cf", "-", "-C", hostPath, "."]);
      if (tar.status !== 0) throw new Error(`tar failed packing ${hostPath}: ${tar.stderr?.toString()}`);
      const res = await request(row, "/exec", {
        user: "root",
        cmd: [BB, "sh", "-ec", `${BB} mkdir -p ${shellQuote(targetDir)} && ${BB} tar -xf - -C ${shellQuote(targetDir)}`],
        stdinB64: tar.stdout.toString("base64"),
      });
      if (res.exitCode !== 0) throw new Error(res.stderr || `Failed to copy directory into ${row.name}`);
      return;
    }
    const targetFile = dstIsDir ? path.posix.join(dstCtr.guestPath, path.basename(hostPath)) : dstCtr.guestPath;
    const parentDir = path.posix.dirname(targetFile);
    const res = await request(row, "/exec", {
      user: "root",
      cmd: [BB, "sh", "-ec", `${BB} mkdir -p ${shellQuote(parentDir)} && ${BB} cat > ${shellQuote(targetFile)}`],
      stdinB64: fs.readFileSync(hostPath).toString("base64"),
    });
    if (res.exitCode !== 0) throw new Error(res.stderr || `Failed to copy file into ${row.name}`);
    return;
  }

  // Container -> Host
  const row = lookup(srcCtr.ref);
  if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
  const probe = await request(row, "/exec", {
    user: "root",
    cmd: [
      BB, "sh", "-c",
      `if [ -d ${shellQuote(srcCtr.guestPath)} ]; then echo DIR; elif [ -e ${shellQuote(srcCtr.guestPath)} ]; then echo FILE; else echo MISSING; fi`,
    ],
  });
  const kind = probe.stdout.trim();
  if (kind === "MISSING") throw new Error(`No such file or directory in ${row.name}: ${srcCtr.guestPath}`);
  const hostPath = path.resolve(dstArg);
  const hostIsDir = fs.existsSync(hostPath) && fs.statSync(hostPath).isDirectory();
  if (kind === "FILE") {
    const res = await request(row, "/exec", {
      user: "root",
      cmd: [BB, "base64", srcCtr.guestPath],
    });
    if (res.exitCode !== 0) throw new Error(res.stderr || `Failed to read ${srcCtr.guestPath} from ${row.name}`);
    const outFile = hostIsDir ? path.join(hostPath, path.posix.basename(srcCtr.guestPath)) : hostPath;
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, Buffer.from(res.stdout.replace(/\s+/g, ""), "base64"));
    return;
  }
  const outDir = hostIsDir ? path.join(hostPath, path.posix.basename(srcCtr.guestPath)) : hostPath;
  fs.mkdirSync(outDir, { recursive: true });
  const res = await request(row, "/exec", {
    user: "root",
    cmd: [BB, "sh", "-ec", `${BB} tar -cf - -C ${shellQuote(srcCtr.guestPath)} . | ${BB} base64`],
  });
  if (res.exitCode !== 0) throw new Error(res.stderr || `Failed to archive ${srcCtr.guestPath} from ${row.name}`);
  const tarBuf = Buffer.from(res.stdout.replace(/\s+/g, ""), "base64");
  const untar = spawnSync("tar", ["-xf", "-", "-C", outDir], { input: tarBuf });
  if (untar.status !== 0) throw new Error(`tar failed extracting to ${outDir}: ${untar.stderr?.toString()}`);
}

export async function lifecycle(parsed) {
  if (parsed.command === "ps") {
    const visible = records().filter((row) => parsed.all || row.status !== "exited");
    if (parsed.quiet) {
      for (const row of visible) console.log(row.id.slice(0, 12));
      return;
    }
    printTable(
      ["CONTAINER ID", "IMAGE", "STATUS", "PORTS", "NAMES"],
      visible.map((row) => [
        row.id.slice(0, 12),
        row.image,
        formatStatus(row.status, row.exitCode),
        Object.entries(portBindingsFor(row))
          .map(([g, b]) => `${b.bind || "127.0.0.1"}:${b.host}->${g}/tcp`)
          .join(", "),
        row.name,
      ]),
    );
    return;
  }
  if (parsed.command === "port") {
    const row = lookup(parsed.name);
    if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
    const bindings = portBindingsFor(row);
    if (parsed.privatePort) {
      const guestPort = String(parsed.privatePort).replace(/\/(tcp|udp)$/i, "");
      const b = bindings[guestPort];
      if (!b) throw new Error(`No public port '${parsed.privatePort}' published for ${row.name}`);
      console.log(`${b.bind || "127.0.0.1"}:${b.host}`);
      return;
    }
    const sorted = Object.entries(bindings).sort((a, b) => Number(a[0]) - Number(b[0]));
    for (const [g, b] of sorted) {
      console.log(`${g}/tcp -> ${b.bind || "127.0.0.1"}:${b.host}`);
    }
    return;
  }
  if (parsed.command === "wait") {
    for (const ref of parsed.names) {
      const row = lookup(ref);
      const code = await waitContainer(row);
      console.log(code);
    }
    return;
  }
  if (parsed.command === "inspect") {
    const items = parsed.names.map((ref) => buildInspectObject(lookup(ref)));
    if (parsed.format) {
      for (const item of items) console.log(renderGoTemplate(item, parsed.format));
    } else {
      console.log(JSON.stringify(items, null, 2));
    }
    return;
  }
  if (parsed.command === "cp") {
    await copyFiles(parsed.src, parsed.dst);
    return;
  }
  if (parsed.command === "kill") {
    for (const ref of parsed.names) {
      const row = lookup(ref);
      if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
      await request(row, "/kill", { signal: parsed.signal || "SIGKILL" });
      console.log(ref);
    }
    return;
  }
  if (parsed.command === "attach") {
    const row = lookup(parsed.name);
    if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
    await attachStream(socket(row.dir), { id: row.id }, {
      interactive: parsed.interactive, tty: parsed.tty,
    });
    return;
  }
  if (parsed.command === "exec") {
    const row = lookup(parsed.name);
    if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
    const env = { ...loadDockerEnvFiles(parsed.envFiles), ...parsed.env };
    if (parsed.interactive || parsed.tty) {
      // Only -i forwards stdin. With -t alone the client shows PTY output
      // but sends no input, exactly like `run -t` and like Docker exec.
      await streamExec(socket(row.dir), {
        id: row.id, cmd: parsed.cmd, user: parsed.user, cwd: parsed.cwd, env,
      }, { interactive: parsed.interactive, tty: parsed.tty });
      return;
    }
    const result = await request(row, "/exec", { ...parsed, env });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode ?? 0;
    return;
  }
  for (const ref of parsed.names) {
    const row = lookup(ref);
    if (parsed.command === "logs") return logs(row, parsed);
    await stopOrRemove(row, ref, parsed.command === "rm", parsed);
    console.log(ref);
  }
}

async function stopOrRemove(row, ref, remove, { force, timeout }) {
  if (row.status === "starting") throw new Error(`Container ${ref} is still starting`);
  if (row.status === "running") {
    if (remove && !force) throw new Error(`Container ${ref} is running. Stop it or use rm -f.`);
    await request(row, "/stop", { timeout: force ? 0 : Number(timeout ?? 10) });
  }
  if (remove && fs.existsSync(state(row.dir)) && JSON.parse(fs.readFileSync(state(row.dir))).id === row.id) {
    fs.rmSync(row.dir, { recursive: true, force: true });
  }
}

export async function removeProjectRuns(project) {
  const runs = records().filter(row => row.project === project);
  await Promise.all(runs.map(row => stopOrRemove(row, row.name, true, { force: true })));
}
