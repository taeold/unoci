import { directBackend } from "unkernel/node";
import { createDnsLookup } from "./dns-lookup.mjs";

/**
 * Userspace container-to-container Compose network (zero root, zero iptables).
 *
 * Assigns each Compose service a virtual IP (10.89.0.10, 10.89.0.11, ...) and wraps
 * unkernel's directBackend() so:
 *   - DNS lookups for Compose service names resolve to their virtual IP.
 *   - TCP connections to a service IP bridge straight into that sibling container's
 *     guest port via `targetCtr.vm.connect(port)` — even if the port is NOT published
 *     to the host.
 *   - Everything else falls through to directBackend() (normal host DNS/TCP/UDP).
 */
export class ComposeNetwork {
  // dnsServers (from --dns) replaces the host resolver for names that are
  // not compose service names; empty keeps the host resolver behaviour.
  constructor(dnsServers = []) {
    this._nameToIp = new Map();
    this._ipToGetter = new Map();
    this._nextHost = 10;
    this._dnsLookup = dnsServers.length ? createDnsLookup(dnsServers) : null;
  }

  allocate(serviceName, aliases = []) {
    const key = String(serviceName).toLowerCase();
    let ip = this._nameToIp.get(key);
    if (!ip) {
      const octet = this._nextHost++;
      ip = `10.89.${Math.floor(octet / 250)}.${(octet % 250) + 1}`;
      this._nameToIp.set(key, ip);
    }
    for (const a of aliases) {
      if (a) this._nameToIp.set(String(a).toLowerCase(), ip);
    }
    return ip;
  }

  attach(serviceName, getContainer) {
    const ip = this.allocate(serviceName);
    this._ipToGetter.set(ip, getContainer);
    return ip;
  }

  ipOf(serviceName) {
    return this._nameToIp.get(String(serviceName).toLowerCase()) || null;
  }

  createBackend() {
    const inner = directBackend();
    const self = this;

    return {
      async lookup(name) {
        const clean = String(name).toLowerCase().replace(/\.$/, "");
        const ip = self._nameToIp.get(clean);
        if (ip) return [ip];
        return self._dnsLookup ? self._dnsLookup(name) : inner.lookup(name);
      },

      async ping(host, timeoutMs) {
        if (self._ipToGetter.has(host)) {
          const ctr = self._ipToGetter.get(host)?.();
          return Boolean(ctr?.vm);
        }
        return inner.ping ? inner.ping(host, timeoutMs) : false;
      },

      udp: inner.udp ? (addr, ev) => inner.udp(addr, ev) : undefined,

      close() {
        inner.close?.();
      },

      connect({ host, port }, ev) {
        const ip = self._ipToGetter.has(host) ? host : self._nameToIp.get(String(host).toLowerCase());
        if (!ip || !self._ipToGetter.has(ip)) {
          return inner.connect({ host, port }, ev);
        }

        let closed = false;
        let connected = false;
        let paused = false;
        let resumeWaiter = null;
        let conn = null;
        let writer = null;
        let endRequested = false;
        const writeQueue = [];
        let bufferedBytes = 0;

        const finish = (err = null) => {
          if (closed) return;
          closed = true;
          if (resumeWaiter) {
            const w = resumeWaiter;
            resumeWaiter = null;
            w();
          }
          if (conn) {
            conn.close().catch(() => {});
            conn = null;
          }
          ev.onClose(err);
        };

        const flushQueue = async () => {
          if (!writer || closed) return;
          while (writeQueue.length > 0 && !closed) {
            const chunk = writeQueue.shift();
            try {
              await writer.write(chunk);
              bufferedBytes = Math.max(0, bufferedBytes - chunk.byteLength);
              if (writeQueue.length === 0 && !closed) ev.onDrain();
            } catch (err) {
              finish(err instanceof Error ? err : new Error(String(err)));
              return;
            }
          }
          if (endRequested && writer && !closed) {
            endRequested = false;
            writer.close().catch(() => {});
          }
        };

        (async () => {
          const targetCtr = self._ipToGetter.get(ip)?.();
          if (!targetCtr?.vm) {
            finish(Object.assign(new Error(`ECONNREFUSED ${host}:${port}`), { code: "ECONNREFUSED" }));
            return;
          }
          try {
            conn = await targetCtr.vm.connect(port, { timeout: 5000 });
          } catch (err) {
            finish(Object.assign(new Error(`ECONNREFUSED ${host}:${port}`), { code: "ECONNREFUSED", cause: err }));
            return;
          }
          if (closed) {
            conn.close().catch(() => {});
            return;
          }
          connected = true;
          writer = conn.writable.getWriter();
          const reader = conn.readable.getReader();
          ev.onConnect();
          void flushQueue();

          try {
            for (;;) {
              while (paused && !closed) {
                await new Promise((r) => { resumeWaiter = r; });
              }
              if (closed) break;
              const { value, done } = await reader.read();
              if (closed) break;
              if (done) {
                ev.onEnd();
                finish(null);
                return;
              }
              if (value && value.byteLength > 0) {
                ev.onData(value);
              }
            }
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        })();

        return {
          write(data) {
            if (closed) return;
            const copy = new Uint8Array(data);
            bufferedBytes += copy.byteLength;
            writeQueue.push(copy);
            if (connected) void flushQueue();
          },
          end() {
            if (closed) return;
            endRequested = true;
            if (connected && writeQueue.length === 0) {
              endRequested = false;
              writer?.close().catch(() => {});
            }
          },
          destroy() {
            finish(null);
          },
          pause() {
            paused = true;
          },
          resume() {
            if (!paused) return;
            paused = false;
            if (resumeWaiter) {
              const w = resumeWaiter;
              resumeWaiter = null;
              w();
            }
          },
          get buffered() {
            return bufferedBytes;
          },
        };
      },
    };
  }
}
