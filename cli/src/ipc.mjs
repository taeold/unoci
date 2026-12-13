import http from "node:http";

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function ipcRequest(socketPath, method, reqPath, bodyObj = null, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: payload
          ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode || 200, body: data ? JSON.parse(data) : {} });
          } catch {
            resolve({ status: res.statusCode || 200, body: { raw: data } });
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`IPC timeout waiting for ${method} ${reqPath}`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { data += c; });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

// One-off processes can produce arbitrary binary output. Frame the two
// streams separately and send the exit status only after both have drained.
export async function runInProject(socketPath, plan) {
  const { createInterface } = await import("node:readline");
  let req;
  const response = await new Promise((resolve, reject) => {
    req = http.request({ socketPath, method: "POST", path: "/run", agent: false }, resolve);
    req.on("error", reject);
    req.end(JSON.stringify(plan));
  });
  const lines = createInterface({ input: response, crlfDelay: Infinity });
  let input;
  let interrupted = 0;
  const onSignal = (code) => {
    interrupted = code;
    req.destroy();
    response.destroy();
  };
  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  try {
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.error) {
        const err = new Error(frame.error);
        if (typeof frame.exitCode === "number") err.exitCode = frame.exitCode;
        throw err;
      }
      if (frame.stdout) process.stdout.write(Buffer.from(frame.stdout, "base64"));
      if (frame.stderr) process.stderr.write(Buffer.from(frame.stderr, "base64"));
      if (frame.id && plan.opts.detach) {
        console.log(frame.id);
        return 0;
      }
      if (frame.id && plan.opts.interactive) {
        const send = async chunk => {
          const data = chunk ? chunk.toString("base64") : null;
          await ipcRequest(socketPath, "POST", "/input", { id: frame.id, data });
        };
        if (plan.opts.tty && process.stdin.isTTY) process.stdin.setRawMode(true);
        input = async () => {
          for await (const chunk of process.stdin) await send(chunk);
          await send(null);
        };
        input().catch(() => {});
      }
      if (frame.exitCode !== undefined) return frame.exitCode;
    }
    if (interrupted) return interrupted;
    throw new Error("Compose supervisor disconnected during run");
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (input) process.stdin.pause();
    if (plan.opts.tty && process.stdin.isTTY) process.stdin.setRawMode(false);
    lines.close();
  }
}
