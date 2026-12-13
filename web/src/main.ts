import "@xterm/xterm/css/xterm.css";
import "./style.css";

import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { createKernel, type KernelHandle, type Pty } from "unkernel/web";

type ImageGroup = "runtimes" | "databases" | "tools & games" | "base";

interface SuggestedImage {
  ref: string;
  label: string;
  group: ImageGroup;
  smokeCmd: string;
}

const DEFAULT_IMAGE = "docker.io/python:3.15-alpine";

const GROUP_ORDER: ImageGroup[] = ["runtimes", "databases", "tools & games", "base"];

const SUGGESTIONS: SuggestedImage[] = [
  // runtimes
  { ref: "docker.io/oven/bun:1.4-alpine", label: "Bun 1.4", group: "runtimes", smokeCmd: "bun --version" },
  { ref: "docker.io/elixir:1.20-alpine", label: "Elixir 1.20", group: "runtimes", smokeCmd: "elixir --version" },
  { ref: "docker.io/node:26-alpine", label: "Node.js 26", group: "runtimes", smokeCmd: "node -v && npm -v" },
  { ref: "docker.io/python:3.15-alpine", label: "Python 3.15", group: "runtimes", smokeCmd: "python3 --version && uname -m" },
  { ref: "docker.io/ruby:4.0-alpine", label: "Ruby 4.0", group: "runtimes", smokeCmd: "ruby -v" },
  { ref: "ghcr.io/astral-sh/uv:python3.15-alpine", label: "uv + Python 3.15", group: "runtimes", smokeCmd: "uv --version && python3 --version" },
  // databases
  { ref: "docker.io/duckdb/duckdb:2.0.1", label: "DuckDB 2.0", group: "databases", smokeCmd: `/duckdb -c "SELECT version() AS duckdb, 40 + 2 AS answer;"` },
  { ref: "docker.io/postgres:17-alpine", label: "PostgreSQL 17", group: "databases", smokeCmd: "postgres --version" },
  { ref: "docker.io/redis:8.0-alpine", label: "Redis 8.0", group: "databases", smokeCmd: "redis-server --daemonize yes && sleep 0.2 && redis-cli ping && redis-server --version" },
  // tools & games
  { ref: "ghcr.io/taeold/arcade:v1", label: "Arcade (Tetris, 2048, NetHack)", group: "tools & games", smokeCmd: "arcade" },
  { ref: "ghcr.io/taeold/neovim:v1", label: "Neovim", group: "tools & games", smokeCmd: "nvim ~/hello.py" },
  // base
  { ref: "docker.io/alpine:3.24", label: "Alpine 3.24", group: "base", smokeCmd: "cat /etc/alpine-release && uname -m" },
  { ref: "docker.io/debian:13-slim", label: "Debian 13", group: "base", smokeCmd: "cat /etc/debian_version && uname -m" },
  { ref: "ghcr.io/taeold/nixos:v1", label: "NixOS (Nix 2.36)", group: "base", smokeCmd: `nix --version && nix --offline eval --impure --expr '"hello from " + builtins.currentSystem'` },
];

const REGISTRY_ORIGIN = window.location.origin;

const form = document.getElementById("pull-form") as HTMLFormElement;
const comboWrap = document.getElementById("combo-wrap") as HTMLElement;
const imageInput = document.getElementById("image-input") as HTMLInputElement;
const btnCombo = document.getElementById("btn-combo") as HTMLButtonElement;
const comboMenu = document.getElementById("combo-menu") as HTMLElement;
const statusDot = document.getElementById("status-dot") as HTMLElement;
const statusText = document.getElementById("status-text") as HTMLElement;
const rangeMeta = document.getElementById("range-meta") as HTMLElement;
const snippetJs = document.getElementById("snippet-js") as HTMLElement;
const snippetCli = document.getElementById("snippet-cli") as HTMLElement;
const btnCopyJs = document.getElementById("btn-copy-js") as HTMLButtonElement;
const btnCopyCli = document.getElementById("btn-copy-cli") as HTMLButtonElement;
const termWrap = document.getElementById("term-wrap") as HTMLElement;
const btnReboot = document.getElementById("btn-reboot") as HTMLButtonElement;
const btnTheme = document.getElementById("btn-theme") as HTMLButtonElement;

btnTheme.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  localStorage.setItem("lo0-theme", next);
});

let currentJsText = "";
let currentCliText = "";
let currentDistroUrl = `${REGISTRY_ORIGIN}/v0/${DEFAULT_IMAGE}`;

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const SAFE_OCI_REF_RE =
  /^[a-z0-9](?:[a-z0-9.-]{0,253}[a-z0-9])?(?::[0-9]{1,5})?\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[a-f0-9]{64})?$/;

function sanitizeTermText(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

function shortDockerRef(distroUrl: string): string {
  const m = distroUrl.match(/\/v0\/(.+)$/);
  const raw = m ? m[1] : DEFAULT_IMAGE;
  return raw.replace(/^docker\.io\/(?:library\/)?/, "");
}

function buildCliCommand(imageRef: string): { plain: string; html: string } {
  const e = escapeHtml(imageRef);
  if (/^redis[:@]/.test(imageRef)) {
    return {
      plain: `npx @unoci/cli run -p 6379:6379 ${imageRef}`,
      html: `<span class="tok-fn">npx</span> @unoci/cli run -p 6379:6379 <span class="tok-str">${e}</span>`,
    };
  }
  if (/^postgres[:@]/.test(imageRef)) {
    return {
      plain: `npx @unoci/cli run -p 5432:5432 -e POSTGRES_PASSWORD=postgres -v pgdata:/var/lib/postgresql/data ${imageRef}`,
      html: `<span class="tok-fn">npx</span> @unoci/cli run -p 5432:5432 -e POSTGRES_PASSWORD=postgres -v pgdata:/var/lib/postgresql/data <span class="tok-str">${e}</span>`,
    };
  }
  return {
    plain: `npx @unoci/cli run -it ${imageRef} sh`,
    html: `<span class="tok-fn">npx</span> @unoci/cli run -it <span class="tok-str">${e}</span> sh`,
  };
}

function renderSnippet(distroUrl: string): void {
  currentDistroUrl = distroUrl;
  const quotedJs = JSON.stringify(distroUrl);
  const shortRef = shortDockerRef(distroUrl);
  const cli = buildCliCommand(shortRef);

  currentJsText = `import { createKernel } from "unkernel";\n\nconst vm = await createKernel({\n  distro: ${quotedJs},\n});`;
  currentCliText = cli.plain;

  snippetJs.innerHTML =
    `<span class="tok-kw">import</span> { createKernel } <span class="tok-kw">from</span> <span class="tok-str">"unkernel"</span>;\n\n` +
    `<span class="tok-kw">const</span> vm = <span class="tok-kw">await</span> <span class="tok-fn">createKernel</span>({\n` +
    `  <span class="tok-prop">distro</span>: <span class="tok-str">${escapeHtml(quotedJs)}</span>,\n` +
    `});`;

  snippetCli.innerHTML = cli.html;
}

function bindCopy(btn: HTMLButtonElement, getText: () => string): void {
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText());
      btn.textContent = "copied";
      setTimeout(() => {
        btn.textContent = "copy";
      }, 1200);
    } catch {
      // ignore clipboard errors
    }
  });
}

bindCopy(btnCopyJs, () => currentJsText || snippetJs.textContent || "");
bindCopy(btnCopyCli, () => currentCliText || snippetCli.textContent || "");

function canonicalRef(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[^\x21-\x7e]|[?#\\]/.test(trimmed)) return "";
  const s = trimmed
    .replace(/^https?:\/\/[^/]+\//i, "")
    .replace(/^\/+/, "")
    .replace(/^v0\//i, "");
  if (!s) return "";
  const slash = s.indexOf("/");
  let candidate: string;
  if (slash === -1) {
    candidate = `docker.io/${s}`;
  } else {
    const first = s.slice(0, slash).toLowerCase();
    candidate = first.includes(".") || first.includes(":") ? s : `docker.io/${s}`;
  }
  return SAFE_OCI_REF_RE.test(candidate) ? candidate : "";
}

// Combobox autocomplete
let comboOpen = false;
let comboIndex = -1;
let filteredSuggestions: SuggestedImage[] = SUGGESTIONS;

function renderComboMenu(filterText: string): void {
  const q = filterText.trim().toLowerCase();
  const matches = q
    ? SUGGESTIONS.filter(
        (s) =>
          s.ref.toLowerCase().includes(q) ||
          s.label.toLowerCase().includes(q) ||
          s.group.toLowerCase().includes(q)
      )
    : SUGGESTIONS;
  const list = matches.length > 0 ? matches : SUGGESTIONS;
  filteredSuggestions = [];
  comboIndex = -1;
  comboMenu.innerHTML = "";

  let firstGroup = true;
  for (const group of GROUP_ORDER) {
    const items = list.filter((item) => item.group === group);
    if (items.length === 0) continue;

    const hdr = document.createElement("div");
    hdr.className = firstGroup ? "combo-group first" : "combo-group";
    hdr.setAttribute("role", "presentation");
    hdr.textContent = group;
    comboMenu.appendChild(hdr);
    firstGroup = false;

    for (const item of items) {
      filteredSuggestions.push(item);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "combo-option";
      btn.setAttribute("role", "option");

      const refSpan = document.createElement("span");
      refSpan.textContent = item.ref;
      const noteSpan = document.createElement("span");
      noteSpan.className = "combo-note";
      noteSpan.textContent = item.label;

      btn.appendChild(refSpan);
      btn.appendChild(noteSpan);
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        selectSuggestion(item);
      });
      comboMenu.appendChild(btn);
    }
  }
}

function openCombo(showAll = false): void {
  renderComboMenu(showAll ? "" : imageInput.value);
  comboOpen = true;
  comboMenu.hidden = false;
  imageInput.setAttribute("aria-expanded", "true");
}

function closeCombo(): void {
  comboOpen = false;
  comboIndex = -1;
  comboMenu.hidden = true;
  imageInput.setAttribute("aria-expanded", "false");
}

function highlightCombo(idx: number): void {
  const opts = comboMenu.querySelectorAll<HTMLButtonElement>(".combo-option");
  opts.forEach((el, i) => el.classList.toggle("focused", i === idx));
  comboIndex = idx;
}

function selectSuggestion(item: SuggestedImage): void {
  imageInput.value = item.ref;
  closeCombo();
  void bootImage(item.ref, item.smokeCmd);
}

imageInput.addEventListener("focus", () => openCombo(true));
imageInput.addEventListener("input", () => openCombo(false));
imageInput.addEventListener("keydown", (e) => {
  if (!comboOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    openCombo(true);
    e.preventDefault();
    return;
  }
  if (!comboOpen) return;
  if (e.key === "Escape") {
    closeCombo();
    e.preventDefault();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    highlightCombo((comboIndex + 1) % filteredSuggestions.length);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    highlightCombo((comboIndex - 1 + filteredSuggestions.length) % filteredSuggestions.length);
  } else if (e.key === "Enter" && comboIndex >= 0) {
    e.preventDefault();
    selectSuggestion(filteredSuggestions[comboIndex]);
  }
});

btnCombo.addEventListener("mousedown", (e) => {
  e.preventDefault();
  if (comboOpen) {
    closeCombo();
  } else {
    imageInput.focus();
    openCombo(true);
  }
});

document.addEventListener("mousedown", (e) => {
  if (comboOpen && !comboWrap.contains(e.target as Node)) {
    closeCombo();
  }
});

// Terminal
const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  lineHeight: 1.35,
  fontFamily: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  theme: {
    background: "#0c0d0e",
    foreground: "#e5e5e2",
    cursor: "#e5e5e2",
    selectionBackground: "rgba(255, 255, 255, 0.16)",
  },
  scrollback: 3000,
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.loadAddon(new WebLinksAddon());
term.open(termWrap);
fitAddon.fit();

new ResizeObserver(() => {
  fitAddon.fit();
  if (activePty) activePty.resize(term.cols, term.rows);
}).observe(termWrap);

let activeVm: KernelHandle | null = null;
let activePty: Pty | null = null;
let activePoll: ReturnType<typeof setInterval> | null = null;
let activeAbort: AbortController | null = null;
let bootSeq = 0;

function fmtMiB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MiB`;
}

async function teardown(): Promise<void> {
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  if (activePoll) {
    clearInterval(activePoll);
    activePoll = null;
  }
  if (activePty) {
    try {
      await activePty.close();
    } catch {
      // ignore
    }
    activePty = null;
  }
  if (activeVm) {
    try {
      await activeVm.stop();
    } catch {
      // ignore
    }
    activeVm = null;
  }
}

async function updateBlockStats(vm: KernelHandle, totalBytes: number): Promise<void> {
  try {
    const st = await vm.stats();
    const readBytes = st.block.bytesRead;
    if (totalBytes > 0) {
      const pct = Math.min(100, Math.round((readBytes / totalBytes) * 100));
      rangeMeta.textContent = `${fmtMiB(readBytes)} / ${fmtMiB(totalBytes)} (${pct}%)`;
    } else {
      rangeMeta.textContent = `read ${fmtMiB(readBytes)}`;
    }
  } catch {
    // ignore if stopped
  }
}

function pinRefToDigest(ref: string, digest: string): string {
  const noDigest = ref.includes("@") ? ref.slice(0, ref.indexOf("@")) : ref;
  const lastSlash = noDigest.lastIndexOf("/");
  const lastColon = noDigest.lastIndexOf(":");
  const repoOnly = lastColon > lastSlash ? noDigest.slice(0, lastColon) : noDigest;
  return `${repoOnly}@${digest}`;
}

async function bootImage(rawRef: string, smokeCmd?: string): Promise<void> {
  const ref = canonicalRef(rawRef);
  if (!ref) {
    statusDot.className = "dot bad";
    statusText.textContent = "invalid image";
    term.writeln("\x1b[31merror: invalid OCI image reference (expected <registry>/<repo>:<tag>).\x1b[0m");
    return;
  }
  const seq = ++bootSeq;

  const distroUrl = `${REGISTRY_ORIGIN}/v0/${ref}`;
  imageInput.value = ref;
  renderSnippet(distroUrl);

  const nextUrl = new URL(window.location.href);
  if (ref === DEFAULT_IMAGE) {
    nextUrl.searchParams.delete("image");
  } else {
    nextUrl.searchParams.set("image", ref);
  }
  window.history.replaceState(null, "", nextUrl);

  await teardown();
  term.reset();

  if (typeof SharedArrayBuffer === "undefined") {
    statusDot.className = "dot bad";
    statusText.textContent = "unsupported browser";
    rangeMeta.textContent = "0 / 0 MiB";
    term.writeln("\x1b[31merror: this browser does not support SharedArrayBuffer (try Safari, Chrome, or Firefox directly).\x1b[0m");
    return;
  }

  statusDot.className = "dot warn";
  statusText.textContent = "pulling...";
  rangeMeta.textContent = "0 / 0 MiB";

  const ac = new AbortController();
  activeAbort = ac;
  const t0 = performance.now();

  // Warm / probe the distro URL first so we can show clear errors, total image size,
  // and pin to the immutable @sha256: digest URL (eliminates cross-version Range cache tearing!)
  let totalBytes = 0;
  let bootUrl = distroUrl;
  try {
    const head = await fetch(distroUrl, { method: "HEAD", signal: ac.signal });
    if (seq !== bootSeq) return;
    if (!head.ok) {
      let msg = head.headers.get("x-unoci-error")?.trim() || `HTTP ${head.status}`;
      if (msg === `HTTP ${head.status}`) {
        try {
          const errRes = await fetch(distroUrl, { headers: { Range: "bytes=0-0" }, signal: ac.signal });
          const errJson = (await errRes.json()) as { error?: string };
          if (errJson.error) msg = errJson.error;
        } catch {
          // ignore
        }
      }
      statusDot.className = "dot bad";
      statusText.textContent = "pull failed";
      rangeMeta.textContent = "0 / 0 MiB";
      term.writeln(`\x1b[31merror: ${sanitizeTermText(msg)}\x1b[0m`);
      return;
    }
    totalBytes = Number(head.headers.get("content-length") || "0");
    const digest = head.headers.get("x-unoci-digest")?.trim().toLowerCase() || "";
    if (/^sha256:[a-f0-9]{64}$/.test(digest)) {
      bootUrl = `${REGISTRY_ORIGIN}/v0/${pinRefToDigest(ref, digest)}`;
    }
  } catch (err) {
    if (seq !== bootSeq || (err as Error).name === "AbortError") return;
    statusDot.className = "dot bad";
    statusText.textContent = "pull failed";
    rangeMeta.textContent = "0 / 0 MiB";
    term.writeln(`\x1b[31merror: ${sanitizeTermText((err as Error).message)}\x1b[0m`);
    return;
  }

  statusText.textContent = "booting...";

  // Literally vanilla unkernel — zero custom SDK, zero overlayfs/chroot wrapper!
  let vm: KernelHandle;
  try {
    vm = await createKernel({ distro: bootUrl, memoryMiB: 256, worker: true });
  } catch (err) {
    if (seq !== bootSeq) return;
    statusDot.className = "dot bad";
    statusText.textContent = "boot failed";
    term.writeln(`\x1b[31merror: ${sanitizeTermText((err as Error).message)}\x1b[0m`);
    return;
  }

  if (seq !== bootSeq) {
    await vm.stop().catch(() => {});
    return;
  }
  activeVm = vm;

  const safePrompt = (ref.split("/").pop() || "unoci").replace(/[^a-zA-Z0-9._:-]/g, "");
  const pty = await vm.spawn("/bin/sh", ["-l"], {
    user: "root",
    cols: term.cols || 80,
    rows: term.rows || 20,
    env: {
      TERM: "xterm-256color",
      PS1: `${safePrompt}# `,
    },
  });

  if (seq !== bootSeq) {
    await pty.close().catch(() => {});
    return;
  }
  activePty = pty;

  const reader = pty.output.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          term.write(decoder.decode(value, { stream: true }));
        }
      }
    } catch {
      // pty ended
    }
  })();

  const bootMs = Math.round(performance.now() - t0);
  statusDot.className = "dot ok";
  statusText.textContent = `ready in ${(bootMs / 1000).toFixed(1)}s`;

  await updateBlockStats(vm, totalBytes);
  activePoll = setInterval(() => void updateBlockStats(vm, totalBytes), 1000);

  if (smokeCmd) {
    setTimeout(() => {
      if (activePty === pty) void pty.write(`${smokeCmd}\r`);
    }, 150);
  }
}

term.onData((data) => {
  if (activePty) void activePty.write(data);
});

form.addEventListener("submit", (e) => {
  e.preventDefault();
  closeCombo();
  const ref = canonicalRef(imageInput.value);
  const match = SUGGESTIONS.find((s) => s.ref === ref);
  void bootImage(ref, match?.smokeCmd);
});

btnReboot.addEventListener("click", () => {
  const ref = canonicalRef(imageInput.value);
  const match = SUGGESTIONS.find((s) => s.ref === ref);
  void bootImage(ref, match?.smokeCmd);
});

const queryImage = new URLSearchParams(window.location.search).get("image");
if (queryImage !== null) {
  const initial = canonicalRef(queryImage);
  if (!initial) {
    imageInput.value = DEFAULT_IMAGE;
    renderSnippet(`${REGISTRY_ORIGIN}/v0/${DEFAULT_IMAGE}`);
    statusDot.className = "dot bad";
    statusText.textContent = "invalid image";
    term.writeln("\x1b[31merror: invalid ?image= parameter in URL.\x1b[0m");
  } else {
    imageInput.value = initial;
    renderSnippet(`${REGISTRY_ORIGIN}/v0/${initial}`);
    const initialMatch = SUGGESTIONS.find((s) => s.ref === initial);
    if (initialMatch) {
      void bootImage(initial, initialMatch.smokeCmd).catch((err) => {
        statusDot.className = "dot bad";
        statusText.textContent = "boot error";
        term.writeln(`\x1b[31m${sanitizeTermText((err as Error).message)}\x1b[0m`);
      });
    } else {
      // Non-curated ?image= links prefill without auto-booting on page load
      statusDot.className = "dot";
      statusText.textContent = "ready to boot";
      term.writeln(`Click "boot" to pull and start ${sanitizeTermText(initial)}`);
    }
  }
} else {
  const initialMatch = SUGGESTIONS.find((s) => s.ref === DEFAULT_IMAGE);
  imageInput.value = DEFAULT_IMAGE;
  void bootImage(DEFAULT_IMAGE, initialMatch?.smokeCmd).catch((err) => {
    statusDot.className = "dot bad";
    statusText.textContent = "boot error";
    term.writeln(`\x1b[31m${sanitizeTermText((err as Error).message)}\x1b[0m`);
  });
}
