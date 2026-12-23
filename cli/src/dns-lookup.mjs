// Shared DNS lookup for network backends: resolves names against explicit
// servers (--dns) instead of the host's configured resolver. Used by the
// compose network backend and by standalone --net=host containers alike,
// which is why it lives in its own module instead of either consumer.
import { Resolver } from "node:dns";

// Builds a lookup(name) -> Promise<string[]> function for the given
// server IPs. The rejection contract matches unkernel's NetBackend:
// NXDOMAIN rejects with code ENOTFOUND, everything else becomes ESERVFAIL
// for the guest, so a broken custom server shows up as a DNS failure
// inside the guest rather than a hang.
export function createDnsLookup(servers) {
  const resolver = new Resolver();
  resolver.setServers(servers);
  return (name) => new Promise((resolve, reject) => {
    resolver.resolve4(name, (err, addresses) => {
      if (err) {
        const wrapped = new Error(err.message);
        wrapped.code = err.code === "ENOTFOUND" ? "ENOTFOUND" : "ESERVFAIL";
        reject(wrapped);
        return;
      }
      resolve(addresses);
    });
  });
}
