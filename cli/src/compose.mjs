import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import YAML from "yaml";
import { ComposeNetwork } from "./compose-net.mjs";
import { Container, loadDockerEnvFiles, parseVolumeSpec } from "./container.mjs";
import { formatDuration } from "./fmt.mjs";
import { getVolumePath, removeVolume } from "./volumes.mjs";

const DEFAULT_COMPOSE_FILES = [
  ["compose.yaml", ["compose.override.yaml", "compose.override.yml"]],
  ["compose.yml", ["compose.override.yml", "compose.override.yaml"]],
  ["docker-compose.yaml", ["docker-compose.override.yaml", "docker-compose.override.yml"]],
  ["docker-compose.yml", ["docker-compose.override.yml", "docker-compose.override.yaml"]],
];

function discoveryEnv(cwd, envFiles) {
  const local = envFiles?.length
    ? Object.assign({}, ...envFiles.map(file => loadEnvFile(path.resolve(cwd, file))))
    : loadEnvFile(path.join(cwd, ".env"), false);
  return { ...local, ...process.env };
}

export function findComposeFiles(cwd = process.cwd(), explicitFiles = null, env = discoveryEnv(cwd)) {
  const explicit = Array.isArray(explicitFiles) ? explicitFiles.filter(Boolean) : [explicitFiles].filter(Boolean);
  const files = explicit.length ? explicit : (env?.COMPOSE_FILE || "")
    .split(env?.COMPOSE_PATH_SEPARATOR || path.delimiter).map(s => s.trim()).filter(Boolean);
  if (files.length) {
    return files.map(file => {
      const p = path.resolve(cwd, file);
      if (!fs.existsSync(p)) throw new Error(`Compose file not found: ${p}`);
      return p;
    });
  }
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const [primary, overrides] of DEFAULT_COMPOSE_FILES) {
      const file = path.join(dir, primary);
      if (!fs.existsSync(file)) continue;
      const override = overrides.map(name => path.join(dir, name)).find(p => fs.existsSync(p));
      return override ? [file, override] : [file];
    }
    if (dir === path.dirname(dir)) break;
  }
  throw new Error(
    `No compose file found in ${cwd} (looked for ${DEFAULT_COMPOSE_FILES.map(([n]) => n).join(", ")})`,
  );
}

export function findComposeFile(cwd = process.cwd(), explicitFile = null) {
  return findComposeFiles(cwd, explicitFile)[0];
}

export function parseDotEnv(content) {
  const out = {};
  for (const rawLine of String(content).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let val = stripped.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(" #");
      if (hash !== -1) val = val.slice(0, hash).trim();
    }
    out[key] = val;
  }
  return out;
}

function loadEnvFile(filePath, required = true) {
  if (!fs.existsSync(filePath)) {
    if (required) throw new Error(`env_file not found: ${filePath}`);
    return {};
  }
  return parseDotEnv(fs.readFileSync(filePath, "utf8"));
}

function loadServiceEnvFiles(envFileSpec, baseDir) {
  if (!envFileSpec) return {};
  const list = Array.isArray(envFileSpec) ? envFileSpec : [envFileSpec];
  const merged = {};
  for (const item of list) {
    if (typeof item === "string") {
      Object.assign(merged, loadEnvFile(path.resolve(baseDir, item), true));
    } else if (item && typeof item === "object" && item.path) {
      const req = item.required !== false;
      Object.assign(merged, loadEnvFile(path.resolve(baseDir, item.path), req));
    }
  }
  return merged;
}

function parseServiceEnv(rawEnv, envVars) {
  const out = {};
  if (!rawEnv) return out;
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      const s = String(item);
      const eq = s.indexOf("=");
      if (eq > 0) out[s.slice(0, eq)] = s.slice(eq + 1);
      else if (envVars[s] !== undefined) out[s] = envVars[s];
    }
    return out;
  }
  for (const [k, v] of Object.entries(rawEnv)) {
    if (v === null || v === undefined) {
      if (envVars[k] !== undefined) out[k] = envVars[k];
    } else {
      out[k] = String(v);
    }
  }
  return out;
}

export function interpolateEnv(val, envVars) {
  if (typeof val !== "string") return val;
  let out = "";
  let i = 0;
  while (i < val.length) {
    if (val[i] !== "$") {
      out += val[i++];
      continue;
    }
    if (val[i + 1] === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (val[i + 1] === "{") {
      // Find matching closing brace (supports nested ${...} in defaults)
      let depth = 1;
      let j = i + 2;
      while (j < val.length && depth > 0) {
        if (val[j] === "$" && val[j + 1] === "{") { depth++; j += 2; continue; }
        if (val[j] === "}") { depth--; if (depth === 0) break; }
        j++;
      }
      if (depth !== 0) {
        throw new Error(`Invalid interpolation syntax (unclosed brace): ${val}`);
      }
      const expr = val.slice(i + 2, j);
      const m = expr.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/);
      if (!m) {
        throw new Error(`Invalid interpolation variable in: ${val}`);
      }
      const [, name, op, rawArg] = m;
      const v = envVars[name];
      const arg = rawArg !== undefined ? interpolateEnv(rawArg, envVars) : "";
      if (!op) out += v ?? "";
      else if (op === ":-") out += v ? v : arg;
      else if (op === "-") out += v !== undefined ? v : arg;
      else if (op === ":?") {
        if (!v) throw new Error(`Compose variable ${name} is required: ${arg || "missing value"}`);
        out += v;
      } else if (op === "?") {
        if (v === undefined) throw new Error(`Compose variable ${name} is required: ${arg || "unset"}`);
        out += v;
      } else if (op === ":+") out += v ? arg : "";
      else if (op === "+") out += v !== undefined ? arg : "";
      i = j + 1;
      continue;
    }
    const bare = val.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*)/);
    if (bare) {
      out += envVars[bare[1]] ?? "";
      i += 1 + bare[1].length;
      continue;
    }
    out += val[i++];
  }
  return out;
}

function interpolateDeep(obj, envVars) {
  if (typeof obj === "string") return interpolateEnv(obj, envVars);
  if (Array.isArray(obj)) return obj.map((x) => interpolateDeep(x, envVars));
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) out[k] = interpolateDeep(v, envVars);
    return out;
  }
  return obj;
}

export function parseDurationMs(val, fallbackMs) {
  if (val === undefined || val === null) return fallbackMs;
  if (typeof val === "number") return val;
  const s = String(val).trim();
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/gi)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "ms") total += n;
    else if (unit === "s") total += n * 1000;
    else if (unit === "m") total += n * 60_000;
    else if (unit === "h") total += n * 3_600_000;
  }
  return matched ? Math.round(total) : fallbackMs;
}

// A guest command can hang indefinitely. Stop waiting on sibling failure or
// at the overall deadline so rollback can shut down the VM running the probe.
async function probe(ctr, cmd, args, signal, remainingMs) {
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => interrupted.reject(new Error("probe timed out")), remainingMs);
  try {
    return await Promise.race([ctr.exec(cmd, args), interrupted.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

async function waitForHealthcheck(ctr, hc, name, signal) {
  if (!hc || hc.disable) return;
  const test = hc.test;
  if (!test) return;

  let cmd = "/bin/sh";
  let args = [];
  if (typeof test === "string") {
    args = ["-c", test];
  } else if (Array.isArray(test) && test.length > 0) {
    if (test[0] === "NONE") return;
    if (test[0] === "CMD-SHELL") {
      args = ["-c", test.slice(1).join(" ")];
    } else if (test[0] === "CMD") {
      cmd = String(test[1]);
      args = test.slice(2).map(String);
    } else {
      cmd = String(test[0]);
      args = test.slice(1).map(String);
    }
  } else {
    return;
  }

  const intervalMs = Math.max(200, Math.min(parseDurationMs(hc.interval, 1000), 5000));
  const retries = Math.max(1, Number(hc.retries ?? 15));
  const startPeriodMs = parseDurationMs(hc.start_period, 0);
  const maxDeadline = performance.now() + startPeriodMs + retries * Math.max(intervalMs, 2000) + 15_000;

  let failuresAfterStart = 0;
  const startEnd = performance.now() + startPeriodMs;
  let lastErr = "";

  while (performance.now() < maxDeadline) {
    signal.throwIfAborted();
    if (ctr.exitCode != null) throw new Error(`Service "${name}" exited with code ${ctr.exitCode} before becoming healthy`);
    try {
      const res = await probe(ctr, cmd, args, signal, maxDeadline - performance.now());
      if (res.exitCode === 0) return;
      lastErr = (res.stderr || res.stdout || `exit ${res.exitCode}`).trim();
    } catch (err) {
      signal.throwIfAborted();
      lastErr = err?.message || String(err);
    }
    if (performance.now() >= startEnd) {
      failuresAfterStart++;
      if (failuresAfterStart >= retries) {
        throw new Error(`Service "${name}" failed healthcheck after ${retries} retries: ${lastErr}`);
      }
    }
    await delay(Math.min(intervalMs, maxDeadline - performance.now()), undefined, { signal });
  }
  throw new Error(`Service "${name}" healthcheck timed out: ${lastErr}`);
}

function getDeps(svc) {
  if (Array.isArray(svc.depends_on)) return svc.depends_on;
  if (svc.depends_on && typeof svc.depends_on === "object") return Object.keys(svc.depends_on);
  return [];
}

function getDepCondition(svc, dep) {
  if (Array.isArray(svc.depends_on) || !svc.depends_on || typeof svc.depends_on !== "object") {
    return "service_started";
  }
  return svc.depends_on[dep]?.condition ?? "service_started";
}

function buildServiceWaves(servicesObj, selectedNames) {
  const needed = new Set();
  function collect(name) {
    if (needed.has(name)) return;
    const svc = servicesObj[name];
    if (!svc) throw new Error(`Unknown compose service: ${name}`);
    needed.add(name);
    for (const d of getDeps(svc)) {
      if (!Object.hasOwn(servicesObj, d)) throw new Error(`Service "${name}" depends on unknown service "${d}"`);
      const condition = getDepCondition(svc, d);
      if (!["service_started", "service_healthy"].includes(condition)) {
        throw new Error(`Unsupported depends_on condition "${condition}" for ${name} -> ${d}`);
      }
      const hc = servicesObj[d].healthcheck;
      if (condition === "service_healthy" && (!hc?.test || hc.disable || hc.test[0] === "NONE")) {
        throw new Error(`Service "${name}" requires "${d}" to have a Compose healthcheck`);
      }
      collect(d);
    }
  }
  const roots = Array.isArray(selectedNames) ? selectedNames : Object.keys(servicesObj);
  for (const name of roots) {
    collect(name);
  }

  const remaining = new Set(needed);
  const done = new Set();
  const waves = [];

  while (remaining.size > 0) {
    const wave = [];
    for (const name of remaining) {
      const deps = getDeps(servicesObj[name]).filter((d) => needed.has(d));
      if (deps.every((d) => done.has(d))) wave.push(name);
    }
    if (wave.length === 0) {
      throw new Error(`Circular depends_on detected in compose services: ${[...remaining].join(", ")}`);
    }
    for (const n of wave) {
      remaining.delete(n);
      done.add(n);
    }
    waves.push(wave);
  }
  return waves;
}

export function projectNameFromDir(dir) {
  return path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]+/g, "") || "unoci";
}

function normalizeDependsOn(raw) {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out = {};
    for (const dep of raw) out[dep] = { condition: "service_started" };
    return out;
  }
  if (typeof raw === "object") {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = v && typeof v === "object" ? { condition: "service_started", ...v } : { condition: "service_started" };
    }
    return out;
  }
  return {};
}

function toArray(v) {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function mergeVolumesList(baseList, overList, baseDir) {
  const byTarget = new Map();
  const order = [];
  for (const item of [...toArray(baseList), ...toArray(overList)]) {
    const parsed = parseVolumeSpec(item, { baseDir });
    const key = parsed?.guest || JSON.stringify(item);
    if (!byTarget.has(key)) order.push(key);
    byTarget.set(key, item);
  }
  return order.map((k) => byTarget.get(k));
}

function mergeService(baseSvc, overSvc, baseDir, interpEnv) {
  const merged = { ...baseSvc, ...overSvc };
  if (baseSvc.environment !== undefined || overSvc.environment !== undefined) {
    merged.environment = {
      ...parseServiceEnv(baseSvc.environment, interpEnv),
      ...parseServiceEnv(overSvc.environment, interpEnv),
    };
  }
  if (baseSvc.depends_on !== undefined || overSvc.depends_on !== undefined) {
    merged.depends_on = {
      ...normalizeDependsOn(baseSvc.depends_on),
      ...normalizeDependsOn(overSvc.depends_on),
    };
  }
  if (baseSvc.ports !== undefined || overSvc.ports !== undefined) {
    merged.ports = [...toArray(baseSvc.ports), ...toArray(overSvc.ports)];
  }
  if (baseSvc.volumes !== undefined || overSvc.volumes !== undefined) {
    merged.volumes = mergeVolumesList(baseSvc.volumes, overSvc.volumes, baseDir);
  }
  if (baseSvc.tmpfs !== undefined || overSvc.tmpfs !== undefined) {
    merged.tmpfs = [...new Set([...toArray(baseSvc.tmpfs), ...toArray(overSvc.tmpfs)])];
  }
  if (baseSvc.env_file !== undefined || overSvc.env_file !== undefined) {
    merged.env_file = [...toArray(baseSvc.env_file), ...toArray(overSvc.env_file)];
  }
  if (baseSvc.profiles !== undefined || overSvc.profiles !== undefined) {
    merged.profiles = [...new Set([...toArray(baseSvc.profiles), ...toArray(overSvc.profiles)])];
  }
  if (baseSvc["x-unoci"] || overSvc["x-unoci"]) {
    merged["x-unoci"] = { ...(baseSvc["x-unoci"] || {}), ...(overSvc["x-unoci"] || {}) };
  }
  return merged;
}

function mergeComposeDocs(docs, baseDir, interpEnv) {
  const out = { services: {}, volumes: {} };
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    if (doc.name) out.name = doc.name;
    if (doc.volumes && typeof doc.volumes === "object") {
      for (const [k, v] of Object.entries(doc.volumes)) {
        out.volumes[k] = v && typeof v === "object"
          ? { ...(out.volumes[k] || {}), ...v }
          : (out.volumes[k] ?? v);
      }
    }
    if (doc.services && typeof doc.services === "object") {
      for (const [name, svc] of Object.entries(doc.services)) {
        if (!svc || typeof svc !== "object") continue;
        out.services[name] = out.services[name]
          ? mergeService(out.services[name], svc, baseDir, interpEnv)
          : svc;
      }
    }
  }
  return out;
}

function activeProfiles(explicitProfiles, env = process.env) {
  const set = new Set();
  const fromEnv = env?.COMPOSE_PROFILES ? env.COMPOSE_PROFILES.split(",") : [];
  for (const p of [...fromEnv, ...toArray(explicitProfiles)]) {
    const clean = String(p).trim();
    if (clean) set.add(clean);
  }
  return set;
}

function isServiceEnabledByProfiles(svc, profiles) {
  const svcProfiles = toArray(svc?.profiles);
  if (svcProfiles.length === 0) return true;
  if (profiles.has("*")) return true;
  return svcProfiles.some((p) => profiles.has(String(p)));
}

function selectServiceNames(servicesObj, selectedNames, profiles) {
  if (selectedNames?.length) return selectedNames;
  return Object.keys(servicesObj).filter((name) => isServiceEnabledByProfiles(servicesObj[name], profiles));
}

function readProject(cwd, file, project, profiles, envFiles) {
  const env = discoveryEnv(cwd, envFiles);
  const files = findComposeFiles(cwd, file, env);
  const filePath = files[0];
  const baseDir = path.dirname(filePath);
  // A second .env in the selected project supplies defaults only.
  const interpEnv = envFiles?.length || baseDir === path.resolve(cwd)
    ? env : { ...loadEnvFile(path.join(baseDir, ".env"), false), ...env };
  const parsedDocs = files.map((f) =>
    interpolateDeep(YAML.parse(fs.readFileSync(f, "utf8"), { merge: true }) || {}, interpEnv),
  );
  const doc = parsedDocs.length === 1 ? parsedDocs[0] : mergeComposeDocs(parsedDocs, baseDir, interpEnv);
  const projectName = project || interpEnv.COMPOSE_PROJECT_NAME || doc.name || projectNameFromDir(baseDir);
  const enabledProfiles = activeProfiles(profiles, interpEnv);
  const volumes = new Map();
  const external = new Set();
  for (const [key, spec] of Object.entries(doc.volumes || {})) {
    const name = spec?.name ?? spec?.external?.name ?? (spec?.external ? key : `${projectName}_${key}`);
    getVolumePath(name); // Validate all names before any deletion.
    volumes.set(key, name);
    if (spec?.external) external.add(name);
  }
  const ownedVolumes = [...new Set(volumes.values())].filter(name => !external.has(name));
  return { filePath, files, baseDir, projectName, doc, interpEnv, volumes, external, ownedVolumes, profiles: enabledProfiles };
}

export function resolveComposeProject(cwd = process.cwd(), explicitFile = null, explicitProject = null, profiles = null, envFiles = null) {
  const { filePath, files, baseDir, projectName, ownedVolumes } = readProject(cwd, explicitFile, explicitProject, profiles, envFiles);
  return { filePath, files, baseDir, projectName, ownedVolumes };
}

export function resolveComposeConfig({ cwd = process.cwd(), file = null, projectName = null, profiles = null, envFiles = null, services = null } = {}) {
  const project = readProject(cwd, file, projectName, profiles, envFiles);
  const servicesObj = project.doc.services || {};
  const enabledNames = selectServiceNames(servicesObj, services, project.profiles);
  const waves = buildServiceWaves(servicesObj, enabledNames);
  const ordered = waves.flat();

  const outServices = {};
  const referencedVolumes = new Set();
  for (const name of ordered) {
    const svc = servicesObj[name];
    const resolvedEnv = {
      ...loadServiceEnvFiles(svc.env_file, project.baseDir),
      ...parseServiceEnv(svc.environment, project.interpEnv),
    };
    const norm = { ...svc };
    if (Object.keys(resolvedEnv).length > 0) norm.environment = resolvedEnv;
    delete norm.env_file;
    if (svc.depends_on) norm.depends_on = normalizeDependsOn(svc.depends_on);
    if (svc.volumes) {
      norm.volumes = svc.volumes.map((spec) => {
        const m = parseVolumeSpec(spec, { baseDir: project.baseDir });
        if (!m) return spec;
        if (m.type === "volume") {
          const volName = project.volumes.get(m.name);
          if (!volName) throw new Error(`Undefined Compose volume: ${m.name}`);
          referencedVolumes.add(m.name);
          return { type: "volume", source: m.name, target: m.guest, ...(m.readOnly ? { read_only: true } : {}) };
        }
        if (m.type === "bind") {
          return { type: "bind", source: m.host, target: m.guest, ...(m.readOnly ? { read_only: true } : {}) };
        }
        return { type: "tmpfs", target: m.guest };
      });
    }
    outServices[name] = norm;
  }

  const outVolumes = {};
  for (const [key, volName] of project.volumes.entries()) {
    if (!referencedVolumes.has(key)) continue;
    outVolumes[key] = {
      name: volName,
      ...(project.external.has(volName) ? { external: true } : {}),
    };
  }

  return {
    name: project.projectName,
    services: outServices,
    ...(Object.keys(outVolumes).length > 0 ? { volumes: outVolumes } : {}),
  };
}

function serviceVolumes(project, specs, cacheDir) {
  return (specs || []).map(spec => {
    const mount = parseVolumeSpec(spec, { baseDir: project.baseDir });
    if (mount?.type !== "volume") return spec;
    const name = project.volumes.get(mount.name);
    if (!name) throw new Error(`Undefined Compose volume: ${mount.name}`);
    if (project.external.has(name) && !fs.existsSync(getVolumePath(name, cacheDir))) {
      throw new Error(`External volume "${name}" does not exist`);
    }
    return { ...mount, name };
  });
}

function normalizeExtraHosts(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "object") {
    return Object.entries(raw).map(([host, ip]) => `${host}:${ip}`);
  }
  return [];
}

function serviceConfig(project, name, opts) {
  const { doc, baseDir, interpEnv } = project;
  const svc = doc.services?.[name];
  if (!svc?.image) throw new Error(`Service "${name}" has no image (local builds are not supported)`);
  const ext = svc["x-unoci"] || {};
  return {
    pull: opts.pull ?? svc.pull_policy,
    platform: svc.platform,
    hostname: svc.hostname,
    extraHosts: normalizeExtraHosts(svc.extra_hosts),
    env: { ...loadServiceEnvFiles(svc.env_file, baseDir), ...parseServiceEnv(svc.environment, interpEnv) },
    ports: svc.ports || [],
    volumes: serviceVolumes(project, svc.volumes, opts.cacheDir),
    tmpfs: svc.tmpfs || [],
    baseDir, entrypoint: svc.entrypoint, cmd: svc.command,
    user: svc.user, workdir: svc.working_dir,
    memoryMiB: opts.memoryMiB ?? ext.memoryMiB ?? 512,
    cpus: opts.cpus ?? ext.cpus ?? 1,
    remote: opts.remote ?? ext.remote ?? false,
    cacheDir: opts.cacheDir,
  };
}

// Resolve the one-off in the caller's environment, even when an existing
// supervisor will start it. Never replace the project's regular service.
export function composeRunPlan({ globalOpts, service, opts, noDeps, servicePorts }) {
  const project = readProject(process.cwd(), globalOpts.file, globalOpts.projectName, globalOpts.profiles, globalOpts.envFiles);
  const svc = project.doc.services?.[service];
  if (!svc) throw new Error(`Unknown compose service: ${service}`);
  if (!noDeps) buildServiceWaves(project.doc.services, [service]);
  const config = serviceConfig(project, service, globalOpts);
  return {
    image: svc.image,
    dependencies: noDeps ? [] : getDeps(svc),
    opts: {
      ...config,
      project: project.projectName,
      name: opts.name, rm: opts.rm, detach: opts.detach,
      tty: opts.tty, interactive: opts.interactive,
      env: { ...config.env, ...loadDockerEnvFiles(opts.envFiles), ...opts.env },
      mountSpecs: opts.mountSpecs,
      platform: opts.platform ?? config.platform,
      hostname: opts.hostname ?? config.hostname,
      extraHosts: [...(config.extraHosts || []), ...(opts.extraHosts || [])],
      tmpfs: [...(config.tmpfs || []), ...(opts.tmpfs || [])],
      user: opts.user ?? config.user, workdir: opts.workdir ?? config.workdir,
      entrypoint: opts.entrypoint ?? config.entrypoint,
      cmd: opts.cmd ?? (opts.entrypoint === undefined ? config.cmd : []),
      // Per-run --net wins; the compose-global --net is the fallback.
      // Without this the daemon /run handler could never see either.
      net: opts.net ?? globalOpts.net,
      ports: servicePorts ? config.ports : opts.ports,
      volumes: [...config.volumes, ...opts.volumes.map(v => parseVolumeSpec(v) ?? v)],
    },
  };
}

export class ComposeStack {
  constructor(filePath, projectName, containers, volumeNames, cacheDir, network = null, files = null) {
    this.filePath = filePath;
    this.files = files || (filePath ? [filePath] : null);
    this.projectName = projectName;
    this.services = containers;
    this._volumeNames = volumeNames;
    this._cacheDir = cacheDir;
    this._network = network;
  }

  get(name) {
    const c = this.services.get(name);
    if (!c) throw new Error(`Service "${name}" not running`);
    return c;
  }

  status() {
    const list = [];
    for (const [name, c] of this.services.entries()) {
      list.push({
        name,
        image: c.image,
        source: c.source,
        bootMs: c.bootMs,
        ports: c.ports,
        status: c.exitCode == null ? "running" : "exited",
        exitCode: c.exitCode,
      });
    }
    return { project: this.projectName, file: this.filePath, services: list };
  }

  async ensureServices(services, opts) {
    const isRunning = name => this.services.has(name) && this.services.get(name).exitCode == null;
    if (!services?.length || !services.every(isRunning)) {
      if (!this._network && opts.network !== false) {
        this._network = new ComposeNetwork(opts.dns);
        for (const [name, ctr] of this.services) this._network.attach(name, () => ctr);
      }
      const added = await ComposeStack.up({
        ...opts, file: this.files ?? this.filePath, projectName: this.projectName,
        services: services?.length ? services : undefined,
        existing: this.services,
        network: this._network ?? opts.network,
      });
      for (const [name, ctr] of added.services) {
        this.services.set(name, ctr);
        this._network?.attach(name, () => this.services.get(name));
      }
    }
  }

  async oneOffNetwork(dependencies, opts) {
    if (dependencies.length) await this.ensureServices(dependencies, opts);
    if (!this._network) {
      this._network = new ComposeNetwork(opts.dns);
      for (const [name, ctr] of this.services) this._network.attach(name, () => this.services.get(name));
    }
    return this._network.createBackend();
  }

  async stopServices(serviceNames = [], { signal = null } = {}) {
    const targets = serviceNames.length ? serviceNames : [...this.services.keys()];
    for (const name of targets) {
      const ctr = this.services.get(name);
      if (!ctr) throw new Error(`Service "${name}" not found`);
      if (signal && ctr._proc && ctr.exitCode == null) {
        const norm = String(signal).toUpperCase();
        const sigName = /^\d+$/.test(norm) ? Number(norm) : (norm.startsWith("SIG") ? norm : `SIG${norm}`);
        ctr._proc.kill(sigName);
        if (sigName === "SIGKILL" || sigName === 9) ctr._exitCode = 137;
      }
      await ctr.stop().catch(() => {});
    }
  }

  async restartServices(serviceNames = [], opts = {}, timeout) {
    const targets = serviceNames.length ? serviceNames : [...this.services.keys()];
    const stopped = [];
    for (const name of targets) {
      const ctr = this.get(name);
      if (ctr._stopped) stopped.push(name);
      else await ctr.restart(timeout);
    }
    if (stopped.length) await this.ensureServices(stopped, opts);
  }

  async down({ removeVolumes = false, ownedVolumes = this._volumeNames } = {}) {
    await Promise.all([...this.services.values()].map((c) => c.stop().catch(() => {})));
    this.services.clear();
    if (removeVolumes) {
      for (const name of this._volumeNames) {
        if (ownedVolumes.includes(name)) removeVolume(name, this._cacheDir);
      }
    }
  }

  async [Symbol.asyncDispose]() {
    await this.down();
  }

  static async up(opts = {}) {
    const cwd = opts.cwd || process.cwd();
    const project = readProject(cwd, opts.file, opts.projectName, opts.profiles, opts.envFiles);
    const { filePath, projectName, doc, ownedVolumes } = project;
    const servicesObj = doc.services || {};
    const targetNames = selectServiceNames(servicesObj, opts.services, project.profiles);
    const waves = buildServiceWaves(servicesObj, targetNames);
    const allServiceNames = waves.flat();
    const existing = opts.existing ?? new Map();

    // A network (eth0, gateway, DNS, outbound connectivity) is enabled
    // when the user asks for it (--net=host) or when 2+
    // services exist so service names resolve. A single service without
    // --net stays network-less, and --net=none (network: false
    // programmatically) always opts out.
    const enableServiceNet = opts.network !== false && opts.net !== "none" &&
      (opts.network instanceof ComposeNetwork || opts.net === "host" ||
        allServiceNames.length > 1 || Object.keys(servicesObj).length > 1);
    // --dns only works through a backend doing the lookups. Fail here,
    // where the service count is known, instead of silently ignoring the
    // nameserver in a network-less single-service project.
    if (opts.dns?.length && !enableServiceNet) {
      throw new Error("--dns needs a network: pass --net=host or use 2+ services");
    }
    const composeNet = opts.network instanceof ComposeNetwork
      ? opts.network
      : (enableServiceNet ? new ComposeNetwork(opts.dns) : null);
    if (composeNet) {
      for (const name of allServiceNames) {
        const svc = servicesObj[name];
        const aliases = svc.container_name ? [svc.container_name] : [];
        composeNet.allocate(name, aliases);
        if (existing.has(name)) composeNet.attach(name, () => existing.get(name));
      }
    }

    const started = new Map();
    const controller = new AbortController();
    const { signal } = controller;
    // Topological order guarantees each dependency already has both milestones.
    // A slow healthcheck must only delay dependents that requested it.
    const tasks = new Map();
    const start = async (name, svc) => {
      await Promise.all(getDeps(svc).map((dep) => {
        const task = tasks.get(dep);
        return getDepCondition(svc, dep) === "service_healthy" ? task.healthy : task.running;
      }));
      signal.throwIfAborted();
      // A stopped service remains listed in ps -a but its VM was released.
      const current = existing.get(name);
      if (current && !current._stopped) {
        if (current.exitCode != null) await current.restart();
        return current;
      }
      const launch = serviceConfig(project, name, opts);
      opts.onLog?.(`unoci: starting ${name} (${svc.image})`);
      const ctr = await Container.run(svc.image, {
        ...launch, signal, net: composeNet ? composeNet.createBackend() : false,
        onLog: opts.onLog,
        onStdout: opts.onServiceStdout ? (buf, txt) => opts.onServiceStdout(name, buf, txt) : undefined,
        onStderr: opts.onServiceStderr ? (buf, txt) => opts.onServiceStderr(name, buf, txt) : undefined,
      });

      started.set(name, ctr);
      if (composeNet) {
        composeNet.attach(name, () => started.get(name));
      }

      return ctr;
    };

    for (const name of allServiceNames) {
      const svc = servicesObj[name];
      const running = start(name, svc);
      const healthy = running.then(async (ctr) => {
        signal.throwIfAborted();
        await waitForHealthcheck(ctr, svc.healthcheck, name, signal);
        if (opts.onLog) {
          const portStr = Object.entries(ctr.ports)
            .map(([g, h]) => `127.0.0.1:${h}->${g}`)
            .join(", ");
          opts.onLog(
            `unoci: ${name} ready (${formatDuration(ctr.bootMs)})${portStr ? `  ${portStr}` : ""}`,
          );
        }
      });
      tasks.set(name, { running, healthy });
    }

    const ready = [...tasks.values()].map((task) => task.healthy);
    try {
      await Promise.all(ready);
      return new ComposeStack(filePath, projectName, started, ownedVolumes, opts.cacheDir, composeNet, project.files);
    } catch (err) {
      controller.abort(err);
      // Container.run may finish after another service fails. Drain every task
      // before taking the cleanup snapshot so late arrivals are stopped too.
      await Promise.allSettled(ready);
      await Promise.all([...started.values()].map((c) => c.stop().catch(() => {})));
      throw err;
    }
  }
}
