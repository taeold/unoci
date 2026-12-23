import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { attachStream } from "../src/container-daemon.mjs";

// Fake container daemon over a unix socket: answers /attach with the
// {attached:true} handshake, captures /resize posts, then ends the
// stream. This exercises attachStream's initial-resize behavior
// without a guest VM or a real TTY (stdout isTTY/columns/rows are
// temporarily patched and restored).
function fakeDaemon({ exitAfterResize }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "attach-stream-"));
  const sockPath = path.join(dir, "daemon.sock");
  const resizes = [];
  let attachRes = null;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      if (req.url === "/attach") {
        attachRes = res;
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ attached: true, tty: true }) + "\n");
        if (!exitAfterResize) {
          setTimeout(() => { res.write(JSON.stringify({ exitCode: 0 }) + "\n"); res.end(); }, 100);
        }
      } else if (req.url === "/resize") {
        resizes.push(JSON.parse(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        if (exitAfterResize && attachRes) {
          attachRes.write(JSON.stringify({ exitCode: 0 }) + "\n");
          attachRes.end();
        }
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
      }
    });
  });
  return { dir, sockPath, server, resizes };
}

async function runCase({ ttyStdout }) {
  const fake = fakeDaemon({ exitAfterResize: ttyStdout });
  await new Promise((resolve) => fake.server.listen(fake.sockPath, resolve));
  const saved = {};
  const savedExitCode = process.exitCode;
  try {
    if (ttyStdout) {
      for (const k of ["isTTY", "columns", "rows"]) {
        saved[k] = Object.getOwnPropertyDescriptor(process.stdout, k);
      }
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      Object.defineProperty(process.stdout, "columns", { value: 123, configurable: true });
      Object.defineProperty(process.stdout, "rows", { value: 45, configurable: true });
      assert.equal(process.stdout.isTTY, true);
      assert.equal(process.stdout.columns, 123);
    }
    await attachStream(fake.sockPath, { id: "fake-container" }, { interactive: false, tty: true });
    return fake.resizes;
  } finally {
    for (const k of ["isTTY", "columns", "rows"]) {
      if (saved[k]) Object.defineProperty(process.stdout, k, saved[k]);
      else delete process.stdout[k];
    }
    if (savedExitCode !== undefined) process.exitCode = savedExitCode;
    fake.server.closeAllConnections?.();
    fake.server.close();
    fs.rmSync(fake.dir, { recursive: true, force: true });
  }
}

describe("attachStream initial resize", () => {
  it("posts the client terminal size right after the attached handshake", async () => {
    const resizes = await runCase({ ttyStdout: true });
    assert.equal(resizes.length, 1);
    assert.deepEqual(
      { id: resizes[0].id, cols: resizes[0].cols, rows: resizes[0].rows },
      { id: "fake-container", cols: 123, rows: 45 },
    );
  });

  it("sends no resize when stdout is not a TTY", async () => {
    const resizes = await runCase({ ttyStdout: false });
    assert.equal(resizes.length, 0);
  });
});
