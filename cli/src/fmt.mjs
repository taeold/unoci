const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function useColor(stream = process.stdout) {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(stream?.isTTY);
}

const wrap = (code, stream) => (s) => (useColor(stream) ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const out = {
  bold: wrap("1", process.stdout),
  dim: wrap("2", process.stdout),
  red: wrap("31", process.stdout),
  green: wrap("32", process.stdout),
  yellow: wrap("33", process.stdout),
  blue: wrap("34", process.stdout),
  magenta: wrap("35", process.stdout),
  cyan: wrap("36", process.stdout),
};

export const err = {
  bold: wrap("1", process.stderr),
  dim: wrap("2", process.stderr),
  red: wrap("31", process.stderr),
  green: wrap("32", process.stderr),
  cyan: wrap("36", process.stderr),
};

const SERVICE_CODES = ["36", "32", "33", "35", "34", "96"];

export function colorServiceName(name, padded, index = 0) {
  if (!useColor(process.stdout)) return padded;
  const code = SERVICE_CODES[index % SERVICE_CODES.length];
  return `\x1b[${code}m${padded}\x1b[0m`;
}

export function stripAnsi(s) {
  return String(s).replace(ANSI_RE, "");
}

export function formatDuration(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return "";
  const n = Number(ms);
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

export function formatStatus(status, exitCode, bootMs) {
  if (status === "exited") {
    const label = `Exited (${exitCode ?? 0})`;
    return (exitCode ?? 0) === 0 ? out.dim(label) : out.red(label);
  }
  if (status === "starting") return out.yellow("Starting");
  const label = bootMs != null ? `Up (${formatDuration(bootMs)})` : "Up";
  return out.green(label);
}

export function printTable(headers, rows) {
  const cols = headers.map((h, ci) => [h, ...rows.map((r) => String(r[ci] ?? ""))]);
  const widths = cols.map((col) => Math.max(...col.map((cell) => stripAnsi(cell).length)));
  const formatRow = (cells, isHeader = false) =>
    cells
      .map((cell, ci) => {
        const pad = Math.max(0, widths[ci] - stripAnsi(cell).length);
        const text = isHeader ? out.dim(cell) : cell;
        return ci === cells.length - 1 ? text : text + " ".repeat(pad);
      })
      .join("   ")
      .trimEnd();

  console.log(formatRow(headers, true));
  for (const row of rows) console.log(formatRow(row.map((c) => String(c ?? ""))));
}

export function formatLog(msg) {
  const text = String(msg);
  if (text.startsWith("unoci:")) {
    return `${err.dim("unoci:")}${text.slice(6)}`;
  }
  return `${err.dim("unoci:")} ${text}`;
}

export function logInfo(msg) {
  console.error(formatLog(msg));
}

export function logError(msg) {
  console.error(`${err.red("error:")} ${msg}`);
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export async function withSpinner(label, fn) {
  if (!process.stderr?.isTTY || process.env.CI) return fn();
  const t0 = performance.now();
  let i = 0;
  const render = () => {
    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    const frame = err.cyan(SPINNER_FRAMES[i++ % SPINNER_FRAMES.length]);
    process.stderr.write(`\r\x1b[K${frame} ${err.dim(`${label}... ${elapsed}s`)}`);
  };
  render();
  const timer = setInterval(render, 80);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    process.stderr.write("\r\x1b[K");
  }
}
