import { isIP } from "node:net";
import { parseArgs } from "node:util";
import { pullPolicy } from "./image-cache.mjs";

const flag = (short) => ({ type: "boolean", ...(short && { short }) });
const value = (short, multiple = false) => ({ type: "string", multiple, ...(short && { short }) });

const source = { remote: flag(), direct: flag() };
const resources = { memory: value("m"), cpus: value(), ...source };
const processOptions = {
  user: value("u"), workdir: value("w"), env: value("e", true), "env-file": value(null, true),
};
const runOptions = {
  interactive: flag("i"), tty: flag("t"), net: value(), dns: value(null, true),
  ...resources, ...processOptions,
  publish: value("p", true), volume: value("v", true), mount: value(null, true), tmpfs: value(null, true),
  "add-host": value(null, true), hostname: value(), platform: value(),
  entrypoint: value(), pull: value(),
  rm: flag(), name: value(), detach: flag("d"),
};
const composeOptions = {
  ...resources,
  net: value(), dns: value(null, true),
  file: value("f", true),
  "env-file": value(null, true),
  "project-name": value("p"),
  profile: value(null, true),
};
const subcommands = {
  up: { ...source, pull: value(), detach: flag("d"), wait: flag() },
  run: {
    ...runOptions, "no-deps": flag(), "service-ports": flag("P"), "no-TTY": flag("T"),
  },
  exec: { ...processOptions, interactive: flag("i"), tty: flag("t"), "no-tty": flag("T") },
  logs: { follow: flag("f") },
  down: { volumes: flag("v") },
  ps: { all: flag("a"), quiet: flag("q"), services: flag(), format: value() },
  stop: { timeout: value("t") },
  kill: { signal: value("s") },
  restart: { timeout: value("t") },
  config: { services: flag(), volumes: flag(), format: value() },
  port: { protocol: value(), index: value() },
};

export class UsageError extends Error {}

// For run, compose and compose exec, the first positional starts a new
// argument scope. Locate it permissively, then validate only our own prefix.
// Slice the original array so even nested "--" and empty arguments survive.
function optionsFor(args, spec, stopAtFirst = false) {
  const options = { help: flag("h"), ...spec };
  let rest = [];
  if (stopAtFirst) {
    const { tokens } = parseArgs({ args, options, strict: false, tokens: true });
    const first = tokens.find(t => t.kind === "positional");
    if (first) {
      rest = args.slice(first.index);
      args = args.slice(0, first.index);
    }
  }
  if (spec.pull && args.at(-1) === "--pull") {
    throw new UsageError("--pull requires always, missing or never");
  }
  // parseArgs includes the "=" in short option values. Expand only known
  // string flags in this scope, leaving literal arguments after "--" intact.
  const end = args.indexOf("--");
  args = args.map((arg, i) => {
    if ((end !== -1 && i >= end) || !/^-[^-]=/.test(arg)) return arg;
    const name = Object.keys(spec).find(k => spec[k].short === arg[1] && spec[k].type === "string");
    return name ? `--${name}${arg.slice(2)}` : arg;
  });
  const { values, positionals, tokens } = parseArgs({
    args, options, allowPositionals: true, tokens: true,
  });
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    if (t.name === "remote" || t.name === "direct") values.remote = t.name === "remote";
  }
  if (values.pull !== undefined) pullPolicy(values);
  return { values, rest: stopAtFirst ? rest : positionals };
}

function resourcesFor(values) {
  const opts = {};
  if (values.remote !== undefined) opts.remote = values.remote;
  for (const [key, dest] of [["memory", "memoryMiB"], ["cpus", "cpus"]]) {
    if (values[key] === undefined) continue;
    const n = Number(values[key]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new UsageError(`--${key} requires a positive integer`);
    opts[dest] = n;
  }
  return opts;
}

function environment(pairs = [], hostEnv) {
  const env = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    else if (hostEnv && Object.hasOwn(hostEnv, pair)) env[pair] = hostEnv[pair];
  }
  return env;
}

// Support Docker-style bare "--net" (meaning --net=host): parseArgs string
// options always demand a value, and the next token is usually the image.
// Only tokens before the first positional are rewritten, so guest
// arguments after the image stay untouched. A following "host"/"none" is
// kept as the value; anything else turns the bare flag into --net=host.
function normalizeBareNet(args, spec) {
  const { tokens } = parseArgs({ args, options: { help: flag("h"), ...spec }, strict: false, tokens: true });
  const firstPos = tokens.find(t => t.kind === "positional");
  const limit = firstPos ? firstPos.index : args.length;
  const out = [...args];
  for (let i = 0; i < limit; i++) {
    if (out[i] !== "--net") continue;
    const next = out[i + 1];
    if (next !== "host" && next !== "none") out[i] = "--net=host";
  }
  return out;
}

// --net selects guest networking: "host" gives the container outbound
// connectivity through the host (unkernel directBackend), "none" gives it
// none. Anything else is a typo the user should hear about immediately.
function netMode(v) {
  if (v.net !== undefined && v.net !== "host" && v.net !== "none") {
    throw new UsageError(`Invalid --net "${v.net}". Expected host or none.`);
  }
  return v.net;
}

// --dns takes one or more explicit nameserver IPs (e.g. --dns 1.1.1.1).
// They replace the host resolver for guest DNS lookups; anything that is
// not a plain IPv4 address is rejected here instead of failing obscurely
// inside the guest later.
function dnsServers(v) {
  const servers = v.dns ?? [];
  for (const server of servers) {
    if (isIP(server) !== 4) {
      throw new UsageError(`Invalid --dns "${server}". Expected an IPv4 address.`);
    }
  }
  return servers;
}

function containerOptions(v, cmd, hostEnv) {
  if (v.name !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.name)) {
    throw new UsageError("Invalid container name");
  }
  return {
    ...resourcesFor(v), ports: v.publish ?? [], volumes: v.volume ?? [],
    mountSpecs: v.mount ?? [],
    tmpfs: v.tmpfs ?? [], extraHosts: v["add-host"] ?? [],
    hostname: v.hostname, platform: v.platform, net: netMode(v), dns: dnsServers(v),
    envFiles: v["env-file"] ?? [],
    env: environment(v.env, hostEnv), tty: !!v.tty, interactive: !!v.interactive,
    user: v.user, workdir: v.workdir, entrypoint: v.entrypoint, pull: v.pull,
    cmd: cmd.length ? cmd : undefined, detach: !!v.detach, name: v.name, rm: !!v.rm,
  };
}

function parseRun(args, hostEnv) {
  const { values, rest: [image, ...cmd] } = optionsFor(normalizeBareNet(args, runOptions), runOptions, true);
  if (values.help) return { command: "help" };
  if (!image) throw new UsageError("Usage: unoci run [options] <image> [command...]");
  const opts = containerOptions(values, cmd, hostEnv);
  // Without --net=host a standalone container has no network and therefore
  // no DNS lookup to redirect: reject --dns instead of silently ignoring
  // the nameserver the user explicitly asked for.
  if (opts.dns.length && opts.net !== "host") {
    throw new UsageError("--dns needs --net=host: without a network, names are never resolved");
  }
  return { command: "run", image, opts };
}

const lifecycle = {
  ps: { all: flag("a"), quiet: flag("q") },
  exec: { ...processOptions, interactive: flag("i"), tty: flag("t") },
  logs: { follow: flag("f"), tail: value("n") },
  stop: { timeout: value("t") },
  kill: { signal: value("s") },
  rm: { force: flag("f") },
  cp: {},
  port: {},
  wait: {},
  inspect: { format: value("f") },
};

function parseLifecycle(command, args, hostEnv) {
  const { values: v, rest } = optionsFor(args, lifecycle[command], command === "exec");
  if (v.help) return { command: "help" };
  if (command === "ps") {
    if (rest.length) throw new UsageError("Usage: unoci ps [-aq]");
    return { command, all: !!v.all, quiet: !!v.quiet };
  }
  if (command === "cp") {
    if (rest.length !== 2) throw new UsageError("Usage: unoci cp <container:src> <dst> | unoci cp <src> <container:dst>");
    return { command, src: rest[0], dst: rest[1] };
  }
  if (!rest.length) throw new UsageError(`Missing container for ${command}`);
  const [name, ...cmd] = rest;
  if (command === "exec") {
    if (!cmd.length) throw new UsageError("Usage: unoci exec [options] <container> <command...>");
    return {
      command, name, cmd, user: v.user, cwd: v.workdir,
      interactive: !!v.interactive, tty: !!v.tty,
      envFiles: v["env-file"] ?? [], env: environment(v.env, hostEnv),
    };
  }
  if (command === "kill") {
    return { command, names: rest, signal: v.signal || "SIGKILL" };
  }
  if (command === "port") {
    if (rest.length > 2) throw new UsageError("Usage: unoci port <container> [private_port[/proto]]");
    const privatePort = cmd[0];
    if (privatePort !== undefined && !/^\d+(\/(tcp|udp))?$/i.test(privatePort)) {
      throw new UsageError(`Invalid port "${privatePort}". Expected PORT or PORT/tcp.`);
    }
    return { command, name, privatePort };
  }
  if (command === "wait") return { command, names: rest };
  if (command === "inspect") return { command, names: rest, format: v.format };
  if (command === "logs" && cmd.length) throw new UsageError("logs requires exactly one container");
  const tail = v.tail === "all" ? undefined : v.tail;
  for (const n of [tail, v.timeout]) {
    if (n !== undefined && !/^\d+$/.test(n)) throw new UsageError("Expected a non-negative integer");
  }
  return { command, names: rest, force: !!v.force, follow: !!v.follow, tail, timeout: v.timeout };
}

function parseCompose(args, hostEnv) {
  const { values: global, rest: [sub = "up", ...tail] } = optionsFor(normalizeBareNet(args, composeOptions), composeOptions, true);
  if (global.help) return { command: "help" };
  if (sub === "__daemon") return { command: "daemon", payload: JSON.parse(tail[0]) };
  if (!Object.hasOwn(subcommands, sub)) throw new UsageError(`Unknown compose command: ${sub}`);

  // The run subcommand has its own option scope (including --net), so bare
  // --net normalization must run there too, not only on the globals above.
  const subTail = sub === "run" ? normalizeBareNet(tail, subcommands.run) : tail;
  const { values: v, rest } = optionsFor(subTail, subcommands[sub], sub === "exec" || sub === "run");
  if (v.help) return { command: "help" };
  const globalOpts = {
    file: global.file?.length ? (global.file.length === 1 ? global.file[0] : global.file) : undefined,
    projectName: global["project-name"],
    net: netMode(global), dns: dnsServers(global),
    ...(global["env-file"] && { envFiles: global["env-file"] }),
    profiles: global.profile?.length ? global.profile : undefined,
    ...resourcesFor(global), ...resourcesFor(v), pull: v.pull,
  };
  // --net=none removes the backend that would do DNS lookups, so a --dns
  // given alongside it could never take effect. Reject the combination
  // instead of silently ignoring the user's nameserver.
  if (globalOpts.dns.length && globalOpts.net === "none") {
    throw new UsageError("--dns has no effect with --net=none: names are never resolved without a network");
  }
  const result = { command: "compose", sub, globalOpts };
  switch (sub) {
    case "config": {
      const format = v.format || "yaml";
      if (!["yaml", "json"].includes(format)) {
        throw new UsageError(`Invalid --format "${format}". Expected yaml or json.`);
      }
      return {
        ...result,
        servicesOnly: !!v.services,
        volumesOnly: !!v.volumes,
        format,
        services: rest,
      };
    }
    case "port": {
      const [service, privatePort] = rest;
      if (!service || !privatePort || rest.length > 2 || !/^\d+$/.test(privatePort)) {
        throw new UsageError("Usage: unoci compose port <service> <private_port>");
      }
      return { ...result, service, privatePort: Number(privatePort) };
    }
    case "exec": {
      const [service, ...cmd] = rest;
      if (!service || !cmd.length) throw new UsageError("Usage: unoci compose exec [options] <service> <cmd...>");
      return {
        ...result, service, cmd, user: v.user, cwd: v.workdir,
        interactive: !!v.interactive || !!v["no-tty"],
        envFiles: v["env-file"] ?? [], env: environment(v.env, hostEnv),
      };
    }
    case "ps": {
      const format = v.format || "table";
      if (!["table", "json"].includes(format)) {
        throw new UsageError(`Invalid --format "${format}". Expected table or json.`);
      }
      return {
        ...result,
        services: rest,
        all: !!v.all,
        quiet: !!v.quiet,
        servicesOnly: !!v.services,
        format,
      };
    }
    case "stop":
    case "restart": {
      if (v.timeout !== undefined && !/^\d+$/.test(v.timeout)) {
        throw new UsageError("Expected a non-negative integer for --timeout");
      }
      return { ...result, services: rest, timeout: v.timeout !== undefined ? Number(v.timeout) : undefined };
    }
    case "kill":
      return { ...result, services: rest, signal: v.signal || "SIGKILL" };
    case "run": {
      const [service, ...cmd] = rest;
      if (!service || service.startsWith("-")) throw new UsageError("Usage: unoci compose run [options] SERVICE [COMMAND...]");
      if (v["service-ports"] && v.publish) throw new UsageError("--service-ports and --publish conflict");
      const opts = containerOptions(v, cmd, hostEnv);
      // One-off containers join the project network created by 'compose up',
      // whose nameservers come from the global --dns there. A per-run --dns
      // would be ignored by that backend, so reject it with a pointer.
      if (opts.dns.length) {
        throw new UsageError("--dns belongs on 'compose up', not on 'compose run': one-offs use the project network");
      }
      opts.tty = !v["no-TTY"] && (v.tty || !!process.stdin.isTTY);
      opts.interactive = !opts.detach;
      return { ...result, service, opts, noDeps: !!v["no-deps"], servicePorts: !!v["service-ports"] };
    }
    case "up":
      return { ...result, services: rest, detach: !!(v.detach || v.wait) };
    case "logs":
      return { ...result, services: rest, follow: !!v.follow };
    default:
      if (rest.length) throw new UsageError(`Unexpected argument to compose ${sub}: ${rest[0]}`);
      return { ...result, removeVolumes: !!v.volumes };
  }
}

export function parseCli([top, ...args], hostEnv = process.env) {
  if (!top || top === "-h" || top === "--help") return { command: "help" };
  if (top === "-V" || top === "--version") return { command: "version" };
  if (Object.hasOwn(lifecycle, top)) return parseLifecycle(top, args, hostEnv);
  if (top === "run") return parseRun(args, hostEnv);
  if (top === "compose") return parseCompose(args, hostEnv);
  if (top === "pull") {
    const { values, rest } = optionsFor(args, { platform: value() });
    if (values.help) return { command: "help" };
    if (rest.length !== 1) throw new UsageError("Usage: unoci pull [--platform linux/arm64] <image>");
    return { command: "pull", image: rest[0], platform: values.platform };
  }
  if (top === "images") {
    const { values, rest } = optionsFor(args, { quiet: flag("q"), "no-trunc": flag() });
    if (values.help) return { command: "help" };
    if (rest.length > 1) throw new UsageError("Usage: unoci images [-q] [--no-trunc] [repository]");
    return { command: "images", quiet: !!values.quiet, noTrunc: !!values["no-trunc"], filter: rest[0] };
  }
  if (top === "rmi") {
    const { values, rest } = optionsFor(args, { force: flag("f") });
    if (values.help) return { command: "help" };
    if (!rest.length) throw new UsageError("Usage: unoci rmi [-f] <image...>");
    return { command: "rmi", names: rest, force: !!values.force };
  }
  if (top === "image") {
    const [sub, ...subArgs] = args;
    if (!sub || sub === "-h" || sub === "--help") return { command: "help" };
    if (["ls", "list"].includes(sub)) return parseCli(["images", ...subArgs], hostEnv);
    if (["rm", "remove"].includes(sub)) return parseCli(["rmi", ...subArgs], hostEnv);
    throw new UsageError("Usage: unoci image ls | unoci image rm <image...>");
  }
  const { values, rest } = optionsFor(args, {});
  if (values.help) return { command: "help" };
  if (top === "volume") {
    const [sub, ...names] = rest;
    if (["ls", "list"].includes(sub) && !names.length) return { command: "volume", sub: "ls" };
    if (["rm", "remove"].includes(sub) && names.length) return { command: "volume", sub: "rm", names };
    throw new UsageError("Usage: unoci volume ls | unoci volume rm <name...>");
  }
  throw new UsageError(`Unknown command: ${top}`);
}
