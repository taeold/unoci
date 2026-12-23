import assert from "node:assert/strict";
import { it } from "node:test";
import { parseCli, UsageError } from "../src/cli-args.mjs";

it("forwards every argument after the image or service verbatim", () => {
  const tail = ["tool", "--help", "-h", "--", "", "two words", "--remote", "-it", "--pull"];
  assert.deepEqual(parseCli(["run", "alpine", ...tail]).opts.cmd, tail);
  assert.deepEqual(parseCli(["compose", "exec", "-T", "api", ...tail]).cmd, tail);
  assert.deepEqual(parseCli(["compose", "run", "db", ...tail]).opts.cmd, tail);
});

it("recognizes help inside the current command only", () => {
  for (const args of [[], ["run", "-h"], ["compose", "-f", "absent", "up", "--help"],
    ["compose", "exec", "--help"], ["compose", "run", "-h"], ["volume", "rm", "-h"]]) {
    assert.equal(parseCli(args).command, "help");
  }
  assert.equal(parseCli(["-V"]).command, "version");
});

it("keeps Docker shorthand, repeated options and environment values", () => {
  const { image, opts } = parseCli([
    "run", "--name", "demo", "--rm", "-it", "-p=8080:80", "--publish", "81",
    "-v", "data:/data", "--volume=./file:/file:ro", "-e", "A=x=y", "--env=B",
    "-e", "EMPTY=", "--cpus=2", "-m", "256", "--entrypoint=", "alpine",
  ], { B: "from host" });
  assert.equal(image, "alpine");
  assert.ok(opts.tty && opts.interactive);
  assert.deepEqual(opts.ports, ["8080:80", "81"]);
  assert.deepEqual(opts.volumes, ["data:/data", "./file:/file:ro"]);
  assert.deepEqual(opts.env, { A: "x=y", B: "from host", EMPTY: "" });
  assert.equal(opts.cpus, 2);
  assert.equal(opts.memoryMiB, 256);
  assert.equal(opts.entrypoint, "");
  assert.equal(opts.cmd, undefined);
});

it("distinguishes global -f from logs -f and defaults compose to up", () => {
  const logs = parseCli(["compose", "-p", "demo", "-f", "stack.yml", "logs", "db", "-f"]);
  assert.equal(logs.globalOpts.file, "stack.yml");
  assert.equal(logs.globalOpts.projectName, "demo");
  assert.equal(logs.follow, true);
  assert.deepEqual(logs.services, ["db"]);
  assert.equal(parseCli(["compose"]).sub, "up");
});

it("resolves source flags in order and accepts both pull syntaxes", () => {
  const up = parseCli(["compose", "--remote", "up", "-d", "db", "--direct", "--pull", "never"]);
  assert.equal(up.globalOpts.remote, false);
  assert.equal(up.globalOpts.pull, "never");
  assert.ok(up.detach);
  assert.deepEqual(up.services, ["db"]);
  const run = parseCli(["compose", "run", "--pull=always", "app", "npm", "test"]);
  assert.equal(run.globalOpts.pull, "always");
  assert.equal(parseCli(["run", "--direct", "--remote", "redis"]).opts.remote, true);
});

it("rejects invalid options, values and incomplete commands before starting work", () => {
  for (const args of [
    ["run", "--cpus", "0", "redis"], ["run", "--memory=abc", "redis"],
    ["run", "--publish"], ["run", "--pull=sometimes", "redis"],
    ["compose", "up", "--pull"], ["compose", "exec", "--typo", "db", "sh"],
    ["compose", "run"], ["run", "--exec", "true", "alpine"], ["compose", "exec", "db"],
    ["compose", "down", "--typo"], ["volume", "rm"], ["pull", "a", "b"],
    ["run", "--net=bogus", "redis"], ["compose", "--net=bogus", "up"],
    // --net always needs a value (host or none), like Docker: a bare word
    // after it is the value and is validated, never the image name.
    ["run", "--net", "bogus", "redis"], ["run", "--net"],
    ["compose", "--net", "up"], ["compose", "run", "--net", "app"],
    // --dns without a network would be silently ignored; reject it instead.
    ["run", "--dns=1.1.1.1", "redis"], ["run", "--net=none", "--dns=1.1.1.1", "redis"],
    ["compose", "--net=none", "--dns=1.1.1.1", "up"], ["compose", "run", "--dns=1.1.1.1", "app"],
  ]) assert.throws(() => parseCli(args), args.join(" "));
});

it("accepts --net=host and --net=none for run and as a compose global", () => {
  assert.equal(parseCli(["run", "--net=host", "redis"]).opts.net, "host");
  assert.equal(parseCli(["run", "--net=none", "redis"]).opts.net, "none");
  assert.equal(parseCli(["compose", "--net=none", "up"]).globalOpts.net, "none");
  // A separate value token works, like Docker's --net host.
  assert.equal(parseCli(["run", "--net", "host", "redis"]).opts.net, "host");
  // An option value that literally reads --net stays a value, not the flag.
  const named = parseCli(["run", "--hostname=--net", "redis"]);
  assert.equal(named.opts.hostname, "--net");
  assert.equal(named.opts.net, undefined);
  assert.deepEqual(parseCli(["run", "--net=host", "--dns", "1.1.1.1", "--dns=8.8.8.8", "redis"]).opts.dns, ["1.1.1.1", "8.8.8.8"]);
  assert.deepEqual(parseCli(["compose", "--dns", "1.1.1.1", "up"]).globalOpts.dns, ["1.1.1.1"]);
  assert.throws(() => parseCli(["run", "--dns", "not-an-ip", "redis"]), UsageError);
  assert.equal(parseCli(["compose", "run", "--net=host", "app"]).opts.net, "host");
});

it("supports volume aliases and keeps daemon JSON opaque", () => {
  assert.deepEqual(parseCli(["volume", "remove", "a", "b"]).names, ["a", "b"]);
  assert.equal(parseCli(["volume", "list"]).sub, "ls");
  const payload = { file: "--help", services: ["-h"] };
  assert.deepEqual(parseCli(["compose", "__daemon", JSON.stringify(payload)]).payload, payload);
});

it("normalizes short string assignments only in the owning option scope", () => {
  const { opts } = parseCli(["run", "-w=/app", "-e=A=1=2", "-v=data:/data", "-m=256", "image", "-e=X=1"]);
  assert.equal(opts.workdir, "/app");
  assert.deepEqual(opts.env, { A: "1=2" });
  assert.deepEqual(opts.volumes, ["data:/data"]);
  assert.equal(opts.memoryMiB, 256);
  assert.deepEqual(opts.cmd, ["-e=X=1"]);
  const logs = parseCli(["compose", "-p=demo", "-f=test.yml", "logs", "--", "-f=literal"]);
  assert.equal(logs.globalOpts.projectName, "demo");
  assert.equal(logs.globalOpts.file, "test.yml");
  assert.deepEqual(logs.services, ["-f=literal"]);
});

it("forwards selected host variables to compose exec and respects explicit overrides", () => {
  const exec = parseCli(["compose", "exec", "-e", "HOST_VAR", "-e=MISSING", "-e", "B", "-e=B=", "app", "env"],
    { HOST_VAR: "from host", B: "override me", OTHER: "unrequested" });
  assert.deepEqual(exec.env, { HOST_VAR: "from host", B: "" });
});

it("lets compose run override the global image source without consuming guest flags", () => {
  for (const remote of [true, false]) {
    const global = remote ? "--direct" : "--remote";
    const local = remote ? "--remote" : "--direct";
    const run = parseCli(["compose", global, "run", local, "db", "tool", global]);
    assert.equal(run.globalOpts.remote, remote);
    assert.deepEqual(run.opts.cmd, ["tool", global]);
  }
});

it("detaches on compose up --wait and separates project and guest env files", () => {
  assert.equal(parseCli(["compose", "up", "--wait"]).detach, true);
  assert.equal(parseCli(["compose", "up"]).detach, false);
  const run = parseCli(["compose", "--env-file", "base", "--env-file", "ci", "run", "--env-file", "guest", "app"]);
  assert.deepEqual(run.globalOpts.envFiles, ["base", "ci"]);
  assert.deepEqual(run.opts.envFiles, ["guest"]);
});
