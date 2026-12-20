import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createKernel, nodeFs } from "unkernel/node";
import { openImage } from "./image.mjs";
import { validatePlatform } from "./image-cache.mjs";
import { ensureVolume, getKernelModule, volumeNameValid } from "./volumes.mjs";

const BB = "/run/kw-lower/bin/busybox";

export function parseDockerEnvFile(content, hostEnv = process.env) {
  const out = {};
  for (const rawLine of String(content).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = rawLine.indexOf("=");
    if (eq > 0) {
      const key = rawLine.slice(0, eq).trim();
      if (key && !key.startsWith("#")) out[key] = rawLine.slice(eq + 1);
    } else if (hostEnv && Object.hasOwn(hostEnv, trimmed)) {
      out[trimmed] = hostEnv[trimmed];
    }
  }
  return out;
}

export function loadDockerEnvFiles(files, baseDir = process.cwd(), hostEnv = process.env) {
  const out = {};
  if (!files?.length) return out;
  for (const file of files) {
    const resolved = path.resolve(baseDir, file);
    if (!fs.existsSync(resolved)) throw new Error(`env-file not found: ${resolved}`);
    Object.assign(out, parseDockerEnvFile(fs.readFileSync(resolved, "utf8"), hostEnv));
  }
  return out;
}

export function parseAddHostSpec(spec) {
  const s = String(spec || "").trim();
  const sep = s.indexOf(":");
  if (sep <= 0 || sep === s.length - 1) {
    throw new Error(`Invalid --add-host value "${spec}". Expected HOST:IP.`);
  }
  const host = s.slice(0, sep).trim();
  let ip = s.slice(sep + 1).trim();
  if (!host || /\s/.test(host)) {
    throw new Error(`Invalid hostname in --add-host "${spec}".`);
  }
  if (ip === "host-gateway") ip = "10.0.2.2";
  if (net.isIP(ip) === 0) {
    throw new Error(`Invalid IP address "${ip}" in --add-host "${spec}".`);
  }
  return { host, ip };
}

export function parseMountSpec(spec, { baseDir = process.cwd(), volumePrefix = "" } = {}) {
  const fields = {};
  for (const part of String(spec || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) fields[trimmed.toLowerCase()] = "true";
    else fields[trimmed.slice(0, eq).trim().toLowerCase()] = trimmed.slice(eq + 1).trim();
  }
  const type = (fields.type || "volume").toLowerCase();
  const target = fields.target || fields.dst || fields.destination;
  if (!target) throw new Error(`Invalid --mount "${spec}": missing target/dst/destination.`);
  const roRaw = fields.readonly ?? fields.ro;
  const readOnly = roRaw !== undefined && !["false", "0", "no"].includes(String(roRaw).toLowerCase());
  if (type === "tmpfs") {
    return {
      type: "tmpfs",
      guest: target,
      size: fields["tmpfs-size"],
      mode: fields["tmpfs-mode"],
    };
  }
  const source = fields.source || fields.src;
  if (type === "bind") {
    if (!source) throw new Error(`Invalid --mount "${spec}": bind mount requires source/src.`);
    return { type: "bind", host: path.resolve(baseDir, expandTilde(source)), guest: target, readOnly };
  }
  if (type === "volume") {
    if (!source || !volumeNameValid(source)) {
      throw new Error(`Invalid --mount "${spec}": volume mount requires a valid source name.`);
    }
    const name = volumePrefix ? `${volumePrefix}_${source}` : source;
    return { type: "volume", name, guest: target, readOnly };
  }
  throw new Error(`Unsupported --mount type "${type}". Expected bind, volume, or tmpfs.`);
}

export function classifySpawnExitCode(err) {
  const msg = String(err?.message || err || "");
  if (/No such file or directory|ENOENT/i.test(msg)) return 127;
  if (/Permission denied|Exec format error|Is a directory|EACCES/i.test(msg)) return 126;
  return null;
}

function parseEnvList(input) {
  const out = {};
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const item of input) {
      const s = String(item);
      const eq = s.indexOf("=");
      if (eq > 0) out[s.slice(0, eq)] = s.slice(eq + 1);
      else if (process.env[s] !== undefined) out[s] = process.env[s];
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

export function parsePortSpec(spec) {
  if (typeof spec === "number") return { host: 0, guest: spec, bind: "127.0.0.1" };
  if (typeof spec === "object" && spec !== null) {
    const rawHost = spec.host ?? spec.published ?? 0;
    const host = rawHost === "" || rawHost === undefined || rawHost === null ? 0 : Number(rawHost);
    const guest = Number(spec.guest ?? spec.container ?? spec.target);
    const bind = spec.bind || spec.host_ip || "127.0.0.1";
    return { host, guest, bind };
  }
  const clean = String(spec).replace(/\/(tcp|udp)$/i, "").trim();
  const parts = clean.split(":");
  if (parts.length === 1) return { host: 0, guest: Number(parts[0]), bind: "127.0.0.1" };
  if (parts.length === 2) {
    return { host: parts[0] ? Number(parts[0]) : 0, guest: Number(parts[1]), bind: "127.0.0.1" };
  }
  return {
    bind: parts[0] || "127.0.0.1",
    host: parts[1] ? Number(parts[1]) : 0,
    guest: Number(parts[2]),
  };
}

function expandTilde(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Parse a Docker volume spec into either:
 *   - { type: "bind", host, guest, readOnly }  (when source starts with ., /, or ~)
 *   - { type: "volume", name, guest, readOnly } (named persistent ext4 volume)
 */
export function parseVolumeSpec(spec, { baseDir = process.cwd(), volumePrefix = "" } = {}) {
  if (typeof spec === "string") {
    const parts = spec.split(":");
    if (parts.length < 2) return null;
    const sourceRaw = parts[0].trim();
    const guest = parts[1].trim();
    const mode = (parts[2] || "rw").split(",");
    const readOnly = mode.includes("ro");
    if (sourceRaw.startsWith(".") || sourceRaw.startsWith("/") || sourceRaw.startsWith("~")) {
      return { type: "bind", host: path.resolve(baseDir, expandTilde(sourceRaw)), guest, readOnly };
    }
    if (volumeNameValid(sourceRaw)) {
      const name = volumePrefix ? `${volumePrefix}_${sourceRaw}` : sourceRaw;
      return { type: "volume", name, guest, readOnly };
    }
    return null;
  }
  if (spec && typeof spec === "object") {
    if (spec.type === "tmpfs") {
      const guest = spec.target || spec.guest;
      if (!guest) return null;
      return {
        type: "tmpfs",
        guest,
        size: spec.tmpfs?.size ?? spec.size,
        mode: spec.tmpfs?.mode ?? spec.mode,
      };
    }
    if (spec.type === "volume" && spec.name && spec.guest) return spec;
    if (spec.type === "bind" && spec.host && spec.guest) return spec;
    if (spec.source && spec.target) {
      const readOnly = Boolean(spec.read_only || spec.readOnly);
      if (spec.type === "volume" || (!spec.type && volumeNameValid(spec.source) && !spec.source.includes("/"))) {
        const name = volumePrefix ? `${volumePrefix}_${spec.source}` : spec.source;
        return { type: "volume", name, guest: spec.target, readOnly };
      }
      return { type: "bind", host: path.resolve(baseDir, expandTilde(spec.source)), guest: spec.target, readOnly };
    }
  }
  return null;
}

function splitCmdString(str) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function normalizeArgv(val) {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") return splitCmdString(val);
  return null;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

class TcpPortBridge {
  constructor(getVm, { host = 0, guest, bind = "127.0.0.1" }) {
    this.getVm = getVm;
    this.requestedHost = host;
    this.guestPort = guest;
    this.bind = bind;
    this.sockets = new Set();
    this.server = null;
    this.port = 0;
  }

  async listen() {
    this.server = net.createServer(async (sock) => {
      this.sockets.add(sock);
      sock.on("close", () => this.sockets.delete(sock));
      try {
        const vm = this.getVm();
        if (!vm) {
          sock.destroy();
          return;
        }
        const conn = await vm.connect(this.guestPort);
        const writer = conn.writable.getWriter();
        const reader = conn.readable.getReader();

        sock.on("data", (chunk) => {
          writer.write(new Uint8Array(chunk)).catch(() => sock.destroy());
        });
        sock.on("end", () => {
          writer.close().catch(() => {});
        });
        sock.on("error", () => {
          conn.close().catch(() => {});
        });
        sock.on("close", () => {
          conn.close().catch(() => {});
        });

        (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              if (!sock.destroyed) sock.write(Buffer.from(value));
            }
          } catch {}
          if (!sock.destroyed) sock.end();
        })();
      } catch {
        sock.destroy();
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.requestedHost, this.bind, () => resolve());
    });
    this.port = this.server.address().port;
    return this.port;
  }

  dropActiveSockets() {
    for (const sock of this.sockets) {
      try { sock.destroy(); } catch {}
    }
    this.sockets.clear();
  }

  async close() {
    this.dropActiveSockets();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }
}

async function waitForGuestPort(vm, guestPort, timeoutMs, isExited, signal) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    if (isExited && isExited()) {
      throw new Error(`Container process exited before port ${guestPort} became ready`);
    }
    try {
      const conn = await vm.connect(guestPort, { timeout: 400 });
      await conn.close().catch(() => {});
      return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for guest port ${guestPort}`);
}

export class Container {
  constructor({
    handle,
    vm,
    kernelOpts,
    bridges,
    env,
    namedVolumes,
    bootMs,
  }) {
    this._handle = handle;
    this._vm = vm;
    this._kernelOpts = kernelOpts;
    this._bridges = bridges;
    this._env = env;
    this._namedVolumes = namedVolumes;
    this._stopped = false;
    this._exitCode = null;
    this.host = "127.0.0.1";
    this.image = handle.meta.canonical;
    this.digest = handle.meta.digest;
    this.source = handle.source;
    this.bootMs = bootMs;
  }

  get exitCode() {
    return this._proc?.exitCode ?? this._exitCode;
  }

  get vm() {
    return this._vm;
  }

  get ports() {
    const out = {};
    for (const [gp, bridge] of this._bridges.entries()) out[gp] = bridge.port;
    return out;
  }

  get portBindings() {
    const out = {};
    for (const [gp, bridge] of this._bridges.entries()) {
      out[gp] = { host: bridge.port, bind: bridge.bind };
    }
    return out;
  }

  get stats() {
    return {
      disk: this._handle.stats,
      block: this._vm?.stats?.()?.block,
    };
  }

  port(guestPort) {
    const b = this._bridges.get(Number(guestPort));
    if (!b) throw new Error(`Port ${guestPort} is not mapped on ${this.image}`);
    return b.port;
  }

  getMappedPort(guestPort) {
    return this.port(guestPort);
  }

  getHost() {
    return this.host;
  }

  async exec(cmd, args = [], opts = {}) {
    const env = { ...this._env, ...(opts.env || {}) };
    const user = opts.user ?? "root";
    if (opts.stdin !== undefined) {
      let proc;
      try {
        proc = await this._vm.spawn(cmd, args, { pty: false, user, cwd: opts.cwd, env });
      } catch (err) {
        const code = classifySpawnExitCode(err);
        if (code !== null) err.exitCode = code;
        throw err;
      }
      const inputBuf = typeof opts.stdin === "string"
        ? Buffer.from(opts.stdin, "utf8")
        : Buffer.from(opts.stdin);
      const writeStdin = (async () => {
        if (!proc.stdin) return;
        const writer = proc.stdin.getWriter();
        try {
          if (inputBuf.length > 0) await writer.write(new Uint8Array(inputBuf));
          await writer.close();
        } catch {}
      })();
      const readAll = async (stream) => {
        if (!stream) return "";
        const reader = stream.getReader();
        const chunks = [];
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
          }
        } catch {}
        return Buffer.concat(chunks).toString("utf8");
      };
      const [stdout, stderr, end] = await Promise.all([
        readAll(proc.stdout),
        readAll(proc.stderr),
        proc.ended,
        writeStdin,
      ]);
      const sig = end?.type === "signal" && typeof end.signal === "number" ? 128 + end.signal : null;
      return {
        stdout,
        stderr,
        exitCode: proc.exitCode ?? end?.exitCode ?? end?.code ?? sig ?? 0,
      };
    }
    try {
      return await this._vm.exec(cmd, args, { user, cwd: opts.cwd, env });
    } catch (err) {
      const code = classifySpawnExitCode(err);
      if (code !== null) err.exitCode = code;
      throw err;
    }
  }

  async spawn(cmd, args = [], opts = {}) {
    return this._vm.spawn(cmd, args, {
      pty: opts.pty ?? false,
      user: opts.user ?? "root",
      cwd: opts.cwd,
      env: { ...this._env, ...(opts.env || {}) },
      // Initial PTY size, reported by the client terminal. Undefined keeps
      // the guest default (80x24); the size can change later via resize().
      cols: opts.cols,
      rows: opts.rows,
    });
  }

  async writeStdin(chunk) {
    const proc = this._proc;
    if (!proc) return;
    if (this._launch?.opts?.tty) {
      // The guest PTY accepts one write at a time, so stdin chunks are
      // queued on _stdinChain to keep their order. The chain itself must
      // never stay rejected: after a failed write (e.g. the guest exited)
      // a rejected chain would silently skip every later chunk, because
      // .then() on a rejected promise never runs the callback. The error
      // is dropped here on purpose -- callers already treat a failed stdin
      // write as best-effort (the container is gone either way).
      this._stdinChain = (this._stdinChain ?? Promise.resolve())
        .then(() => proc.write(chunk))
        .catch(() => {});
      return this._stdinChain;
    }
    if (!this._stdinWriter) this._stdinWriter = proc.stdin.getWriter();
    return this._stdinWriter.write(chunk);
  }

  async closeStdin() {
    const proc = this._proc;
    if (!proc) return;
    if (this._launch?.opts?.tty) {
      // A PTY has no EOF signal. Ctrl-D (\u0004) is the key a shell reads as
      // end-of-input, so it stands in for closing stdin on a terminal.
      this._stdinChain = (this._stdinChain ?? Promise.resolve())
        .then(() => proc.write("\u0004"))
        .catch(() => {});
      return this._stdinChain;
    }
    if (!this._stdinWriter) this._stdinWriter = proc.stdin.getWriter();
    return this._stdinWriter.close().catch(() => {});
  }

  async wait() {
    if (!this._proc) return { exitCode: 0 };
    const proc = this._proc;
    const drain = this._drainPromise;
    const end = await proc.ended;
    if (drain) await drain.catch(() => {});
    const sig = end?.type === "signal" && typeof end.signal === "number" ? 128 + end.signal : null;
    const code = proc.exitCode ?? end?.exitCode ?? end?.code ?? sig ?? 0;
    if (this._proc === proc) this._exitCode = code;
    return { exitCode: code };
  }

  /** Programmatic SDK power primitive: capture a live VM snapshot (~50–200 ms). */
  async snapshot() {
    return this._vm.snapshot();
  }

  /** Programmatic SDK power primitive: restore a VM snapshot while keeping host ports open. */
  async restore(snap) {
    for (const b of this._bridges.values()) b.dropActiveSockets();
    if (this._vm) {
      try { await this._vm.stop(); } catch {}
    }
    const { makeKernelOpts } = this._kernelOpts;
    this._vm = await createKernel({
      ...makeKernelOpts(),
      restore: snap,
    });
  }

  async _startProcess() {
    const { argv, resolvedUser, workdir, portSpecs, opts } = this._launch;
    const vm = this._vm;
    const env = this._env;
    let tailLogs = "";

    let proc;
    try {
      proc = await vm.spawn(argv[0], argv.slice(1), {
        pty: Boolean(opts.tty),
        user: resolvedUser,
        cwd: workdir,
        env,
        // Initial PTY size from the client terminal (see spawn()).
        cols: opts.cols,
        rows: opts.rows,
      });
    } catch (err) {
      const code = classifySpawnExitCode(err);
      if (code !== null) err.exitCode = code;
      throw err;
    }

    this._proc = proc;
    this._exitCode = null;
    proc.ended.then((res) => {
      if (this._proc !== proc) return;
      const sig = res?.type === "signal" && typeof res.signal === "number" ? 128 + res.signal : null;
      this._exitCode = proc.exitCode ?? res?.exitCode ?? res?.code ?? sig ?? 0;
    }).catch(() => {
      if (this._proc === proc) this._exitCode = 1;
    });

    const pipeStream = (stream, cb) => {
      if (!stream) return Promise.resolve();
      const reader = stream.getReader();
      const dec = new TextDecoder();
      return (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk = dec.decode(value, { stream: true });
            tailLogs = (tailLogs + chunk).slice(-4000);
            if (cb) cb(value, chunk);
          }
        } catch {}
      })();
    };

    const pty = Boolean(opts.tty);
    this._drainPromise = Promise.all([
      pipeStream(pty ? proc.output : proc.stdout, opts.onStdout),
      pipeStream(pty ? null : proc.stderr, opts.onStderr),
    ]);

    const waitForPorts = opts.waitForPorts ?? (portSpecs.length > 0 && !opts.tty);
    if (waitForPorts && portSpecs.length > 0) {
      const timeoutMs = opts.readyTimeoutMs ?? 120_000;
      try {
        for (const ps of portSpecs) {
          await waitForGuestPort(vm, ps.guest, timeoutMs, () => this.exitCode != null, opts.signal);
        }
      } catch (err) {
        throw new Error(
          `${err.message} (${this.image}, exitCode=${this.exitCode})\n${tailLogs.trim()}`,
        );
      }
    }
  }

  // Restart the service inside the same guest. Rebuilding the VM discards
  // the writable layer and can change ephemeral host port assignments.
  async restart(timeout = 10) {
    if (this._stopped) throw new Error("Container has been disposed");
    if (this._restarting) throw new Error("Container is already restarting");
    this._restarting = true;
    try {
      const proc = this._proc;
      // A shell entrypoint can leave child processes listening on service
      // ports. Signal its guest process group, including surviving children.
      const killGroup = signal => this._vm.exec(BB, ["kill", signal, `-${proc.pid}`], { user: "root" });
      if (timeout && this.exitCode == null) {
        const sent = await killGroup("-TERM");
        if (sent.exitCode !== 0 && this.exitCode == null) proc.kill("SIGTERM");
        let timer;
        try {
          await Promise.race([
            proc.ended,
            new Promise(resolve => { timer = setTimeout(resolve, timeout * 1000); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const killed = await killGroup("-KILL");
      if (killed.exitCode !== 0 && this.exitCode == null) proc.kill("SIGKILL");
      await proc.ended;
      for (const bridge of this._bridges.values()) bridge.dropActiveSockets();
      await this._startProcess();
    } finally {
      this._restarting = false;
    }
  }

  /** Gracefully stop the container, flush and unmount any named ext4 volumes, and release RAM. */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    for (const b of this._bridges.values()) await b.close();

    if (this._vm) {
      // If persistent named volumes are attached, send SIGTERM to the main process and
      // cleanly sync + unmount ext4 volumes so databases (Postgres/MySQL/Mongo) flush cleanly.
      if (this._namedVolumes.length > 0) {
        try {
          if (this._proc && this._proc.exitCode === null) {
            await this._vm.exec(BB, ["sh", "-c", `kill -TERM -${this._proc.pid} 2>/dev/null || kill -TERM ${this._proc.pid} 2>/dev/null || true`], { user: "root" }).catch(() => {});
            await Promise.race([
              this._proc.ended.catch(() => {}),
              new Promise((r) => setTimeout(r, 3500)),
            ]);
          }
          const umounts = this._namedVolumes
            .map((v, i) => `${BB} umount ${shellQuote(v.guest)} 2>/dev/null || true; ${BB} umount /run/unoci-vol/${i} 2>/dev/null || true`)
            .join("; ");
          await this._vm.exec(BB, ["sh", "-c", `${BB} sync; ${umounts}; ${BB} sync`], { user: "root" }).catch(() => {});
        } catch {}
      }
      try { await this._vm.stop(); } catch {}
      this._vm = null;
    }
    if (this._exitCode === null && this._proc?.exitCode == null) {
      this._exitCode = 143;
    }
    this._handle.close?.();
  }

  async [Symbol.asyncDispose]() {
    await this.stop();
  }

  /**
   * Run any linux/arm64 OCI container in userspace WebAssembly with zero Docker daemon.
   * Honors stock OCI ENTRYPOINT, CMD, ENV, WORKDIR, and USER.
   */
  static async run(image, opts = {}) {
    const t0 = performance.now();
    validatePlatform(opts.platform);
    const extraHosts = (opts.extraHosts || []).map(parseAddHostSpec);
    const fileEnv = loadDockerEnvFiles(opts.envFiles, opts.baseDir);
    const memoryMiB = opts.memoryMiB ?? 512;
    const cpus = opts.cpus ?? 1;
    const handle = await openImage(image, opts);
    const cfg = handle.meta.config || {};

    const env = {
      HOME: "/root",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      ...parseEnvList(cfg.env),
      ...fileEnv,
      ...parseEnvList(opts.env),
    };

    const entrypoint = opts.entrypoint !== undefined
      ? (normalizeArgv(opts.entrypoint) || [])
      : (cfg.entrypoint || []);
    const cmd = opts.cmd !== undefined
      ? (normalizeArgv(opts.cmd) || [])
      : (opts.entrypoint !== undefined ? [] : cfg.cmd || []);
    const argv = [...entrypoint, ...cmd];
    if (argv.length === 0) argv.push("/bin/sh");

    const workdir = opts.workdir || cfg.workingDir || "/";
    const userRaw = opts.user ?? cfg.user ?? "";
    const user = userRaw ? String(userRaw).split(":")[0] : "root";
    const portSpecs = (opts.ports || []).map(parsePortSpec);

    // Split volume specs into:
    //  1) host bind mounts -> unkernel 9p nodeFs (dirs) or single-file overlay copy
    //  2) Docker named volumes -> persistent sparse ext4 disks (/dev/wdb, wdc, ...)
    const mounts = {};
    const fileCopies = [];
    const namedVolumes = [];
    const tmpfsMounts = [];
    const mountVols = (opts.mountSpecs || []).map((s) =>
      parseMountSpec(s, { baseDir: opts.baseDir, volumePrefix: opts.volumePrefix || "" }),
    );
    const volList = [
      ...(Array.isArray(opts.volumes)
        ? opts.volumes
        : opts.mounts && typeof opts.mounts === "object"
          ? Object.entries(opts.mounts).map(([guest, host]) => ({ type: "bind", host: path.resolve(host), guest, readOnly: false }))
          : []),
      ...mountVols,
    ];

    for (const raw of volList) {
      const v = parseVolumeSpec(raw, { baseDir: opts.baseDir, volumePrefix: opts.volumePrefix || "" });
      if (!v) continue;
      if (v.type === "tmpfs") {
        tmpfsMounts.push(v);
      } else if (v.type === "volume") {
        const imgPath = await ensureVolume(v.name, handle.cacheDir);
        namedVolumes.push({ ...v, imgPath });
      } else if (v.type === "bind" && fs.existsSync(v.host)) {
        const st = fs.statSync(v.host);
        if (st.isDirectory()) {
          mounts[v.guest] = { fs: nodeFs(v.host), readOnly: Boolean(v.readOnly) };
        } else if (st.isFile()) {
          fileCopies.push(v);
        }
      }
    }

    const rawTmpfs = Array.isArray(opts.tmpfs) ? opts.tmpfs : opts.tmpfs ? [opts.tmpfs] : [];
    for (const entry of rawTmpfs) {
      if (typeof entry === "string") {
        const colon = entry.indexOf(":");
        const guest = (colon === -1 ? entry : entry.slice(0, colon)).trim();
        const optsStr = colon === -1 ? "" : entry.slice(colon + 1).trim();
        if (guest) tmpfsMounts.push({ type: "tmpfs", guest, optsStr });
      } else if (entry && typeof entry === "object" && (entry.target || entry.guest)) {
        tmpfsMounts.push({ type: "tmpfs", guest: entry.target || entry.guest, size: entry.size, mode: entry.mode });
      }
    }

    const mountsOpt = Object.keys(mounts).length > 0 ? mounts : undefined;
    const diskSpecs = namedVolumes.map((v) => ({
      kind: "file",
      path: v.imgPath,
      readOnly: Boolean(v.readOnly),
    }));

    // Use worker thread when we have a file-backed EROFS (direct OCI), no host 9p mounts,
    // and no custom in-process JS NetBackend (e.g. Compose service DNS).
    const hasCustomNet = Boolean(opts.net && typeof opts.net === "object" && typeof opts.net.connect === "function");
    const canUseWorker = Boolean(handle.erofsPath) && !mountsOpt && !hasCustomNet;
    const useWorker = opts.worker !== undefined ? Boolean(opts.worker && canUseWorker) : canUseWorker;
    const kernelMod = useWorker ? undefined : await getKernelModule();

    const makeKernelOpts = () => ({
      ...(kernelMod ? { kernel: kernelMod } : {}),
      distro: useWorker ? { kind: "file", path: handle.erofsPath } : handle.createDisk(),
      ...(diskSpecs.length > 0 ? { disks: diskSpecs } : {}),
      ...(mountsOpt ? { mounts: mountsOpt } : {}),
      memoryMiB,
      cpus,
      worker: useWorker,
      net: opts.net ?? false,
      log: opts.kernelLog ?? (() => {}),
    });

    opts.signal?.throwIfAborted();
    const vm = await createKernel(makeKernelOpts());

    try {
      opts.signal?.throwIfAborted();
      // 1) Preserve pre-created /run/* directories from the OCI image rootfs (e.g. /run/mysqld)
      await vm.exec(
        BB,
        ["sh", "-c", `[ -d /run/kw-lower/kw/distro/run ] && ${BB} cp -a /run/kw-lower/kw/distro/run/. /run/ 2>/dev/null || true`],
        { user: "root" },
      );

      // 2) Mount persistent named ext4 volumes via clean _data subdir bind-mount (avoids lost+found clash)
      for (let i = 0; i < namedVolumes.length; i++) {
        const dev = `/dev/wd${String.fromCharCode(98 + i)}`; // wdb, wdc, ...
        const v = namedVolumes[i];
        const roFlag = v.readOnly ? "-o ro" : "";
        const m = await vm.exec(
          BB,
          [
            "sh",
            "-ec",
            `${BB} mkdir -p /run/unoci-vol/${i} ${shellQuote(v.guest)} && ${BB} mount -t ext4 ${roFlag} ${dev} /run/unoci-vol/${i} && ${BB} mkdir -p /run/unoci-vol/${i}/_data && ${BB} mount --bind /run/unoci-vol/${i}/_data ${shellQuote(v.guest)}`,
          ],
          { user: "root" },
        );
        if (m.exitCode !== 0) {
          throw new Error(`Failed to mount named volume "${v.name}" at ${v.guest}: ${m.stderr || m.stdout}`);
        }
      }

      // 2b) Mount tmpfs directories (Compose `tmpfs:` or long-form volume type: tmpfs)
      for (const tm of tmpfsMounts) {
        const mOpts = [];
        if (tm.optsStr) mOpts.push(tm.optsStr);
        if (tm.size !== undefined && tm.size !== null) mOpts.push(`size=${tm.size}`);
        if (tm.mode !== undefined && tm.mode !== null) {
          mOpts.push(`mode=${typeof tm.mode === "number" ? tm.mode.toString(8) : tm.mode}`);
        }
        const optArg = mOpts.length ? `-o ${shellQuote(mOpts.join(","))}` : "";
        const m = await vm.exec(
          BB,
          ["sh", "-ec", `${BB} mkdir -p ${shellQuote(tm.guest)} && ${BB} mount -t tmpfs ${optArg} tmpfs ${shellQuote(tm.guest)}`],
          { user: "root" },
        );
        if (m.exitCode !== 0) {
          throw new Error(`Failed to mount tmpfs at ${tm.guest}: ${m.stderr || m.stdout}`);
        }
      }

      // 3) Copy single-file host bind mounts into guest overlay
      for (const fc of fileCopies) {
        const b64 = fs.readFileSync(fc.host).toString("base64");
        const dir = path.posix.dirname(fc.guest);
        const target = shellQuote(fc.guest);
        const commands = [
          `${BB} mkdir -p ${shellQuote(dir)}`,
          `printf '%s' '${b64}' | ${BB} base64 -d > ${target}`,
        ];
        // chmod alone would still allow guest root to write the copy.
        if (fc.readOnly) {
          commands.push(`${BB} mount --bind ${target} ${target}`,
            `${BB} mount -o remount,bind,ro ${target} ${target}`);
        }
        const result = await vm.exec(BB, ["sh", "-ec", commands.join(" && ")], { user: "root" });
        if (result.exitCode !== 0) {
          throw new Error(`Failed to copy ${fc.host} to ${fc.guest}: ${result.stderr || result.stdout}`);
        }
      }

      // 3b) Apply --hostname and --add-host / extra_hosts to /etc/hosts
      const hostEntries = [...extraHosts];
      if (opts.hostname) {
        await vm.exec(BB, ["hostname", String(opts.hostname)], { user: "root" }).catch(() => {});
        hostEntries.push({ host: String(opts.hostname), ip: "127.0.0.1" });
      }
      if (hostEntries.length > 0) {
        const lines = hostEntries.map((h) => `${h.ip}\t${h.host}\n`).join("");
        const b64 = Buffer.from(lines, "utf8").toString("base64");
        const hRes = await vm.exec(
          BB,
          ["sh", "-ec", `${BB} mkdir -p /etc && printf '%s' '${b64}' | ${BB} base64 -d >> /etc/hosts`],
          { user: "root" },
        );
        if (hRes.exitCode !== 0) {
          throw new Error(`Failed to update /etc/hosts: ${hRes.stderr || hRes.stdout}`);
        }
      }

      // 4) Resolve numeric OCI USER (e.g. 10001 or 65534:65534) for kwtty in scratch/distroless images
      let resolvedUser = user;
      if (/^\d+$/.test(user)) {
        const gidRaw = userRaw ? String(userRaw).split(":")[1] : "";
        const gid = /^\d+$/.test(gidRaw || "") ? gidRaw : user;
        const uname = `u${user}`;
        const uRes = await vm.exec(
          BB,
          [
            "sh",
            "-ec",
            `existing=$(${BB} awk -F: '$3=="${user}"{print $1; exit}' /etc/passwd 2>/dev/null || true); ` +
              `if [ -n "$existing" ]; then printf '%s' "$existing"; ` +
              `else ${BB} mkdir -p /etc && printf '%s:x:%s:%s::/:/bin/sh\\n' '${uname}' '${user}' '${gid}' >> /etc/passwd && printf '%s' '${uname}'; fi`,
          ],
          { user: "root" },
        );
        if (uRes.exitCode === 0 && uRes.stdout.trim()) {
          resolvedUser = uRes.stdout.trim();
        }
      }

      const bridges = new Map();
      const ctr = new Container({
        handle,
        vm,
        kernelOpts: { makeKernelOpts },
        bridges,
        env,
        namedVolumes,
        bootMs: 0,
      });
      ctr._launch = { argv, resolvedUser, workdir, portSpecs, opts };
      await ctr._startProcess();

      try {
        for (const ps of portSpecs) {
          const b = new TcpPortBridge(() => ctr._vm, ps);
          await b.listen();
          bridges.set(ps.guest, b);
        }
      } catch (err) {
        await ctr.stop();
        throw err;
      }

      ctr.user = user;
      ctr.workdir = workdir;
      ctr.hostname = opts.hostname || "";
      ctr.argv = argv;
      ctr.bootMs = Math.round(performance.now() - t0);
      return ctr;
    } catch (err) {
      await vm.stop().catch(() => {});
      handle.close?.();
      throw err;
    }
  }
}
