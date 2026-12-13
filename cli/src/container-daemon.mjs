import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Container, loadDockerEnvFiles } from "./container.mjs";
import { formatStatus, printTable } from "./fmt.mjs";
import { getCacheDir } from "./image.mjs";
import { cacheKey, writeMetadata } from "./image-cache.mjs";
import { ipcRequest, isPidAlive, readJsonBody } from "./ipc.mjs";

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
    ctr = await Container.run(image, {
      ...opts, waitForPorts: false,
      onStdout: log("stdout", opts.onStdout),
      onStderr: log("stderr", opts.onStderr),
    });
    if (opts.interactive && ctr._proc.stdin) writer = ctr._proc.stdin.getWriter();
    server = http.createServer(async (req, res) => {
      const send = (code, body) => {
        res.writeHead(code, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(body));
      };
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
  return { id, finished, stop, writer };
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

async function readStdinBuffer() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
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
  if (parsed.command === "exec") {
    const row = lookup(parsed.name);
    if (row.status !== "running") throw new Error(`Container ${row.name} is not running`);
    const env = { ...loadDockerEnvFiles(parsed.envFiles), ...parsed.env };
    const stdinB64 = parsed.interactive && !process.stdin.isTTY
      ? (await readStdinBuffer()).toString("base64")
      : undefined;
    const result = await request(row, "/exec", { ...parsed, env, stdinB64 });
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
