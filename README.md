# unoci

`unoci` converts standard OCI container layers into bootable Linux EROFS disk images that run in a terminal or directly in a browser via [unkernel](https://github.com/pithings/unkernel):

- **`npx @unoci/cli`:** Drop-in Docker CLI with no Docker daemon. Pulls directly from Docker Hub, GHCR, or private registries.
- **`unoci.dev`:** Edge proxy for converting public `linux/arm64` OCI images on demand into bootable `unkernel` distros.

Live browser demo: https://unoci.dev

---

## unoci cli

Run `linux/arm64` containers and `docker-compose.yml` stacks in WebAssembly with no Docker daemon, no root privileges, and no VM install (requires Node 24.20+ or `bunx --bun @unoci/cli` on Bun 1.3+):

```bash
# Single containers & volumes
npx @unoci/cli run -p 6379:6379 redis:7-alpine
npx @unoci/cli run -p 8080:80 -v ./index.html:/usr/share/nginx/html/index.html:ro nginx:alpine
npx @unoci/cli run -p 5432:5432 -e POSTGRES_PASSWORD=postgres -v pgdata:/var/lib/postgresql/data postgres:17-alpine
npx @unoci/cli run --rm -it alpine:3.21 sh

# Attach to a running container's stdin/stdout (start it with -i, add -t for a PTY).
# Ctrl-P Ctrl-Q detaches (the container keeps running); Ctrl-C interrupts the guest
# process; type `exit` in a guest shell to stop it. Without a TTY, Ctrl-C ends the client.
npx @unoci/cli attach -it my-container
```

```bash
# Existing docker-compose.yml stacks
npx @unoci/cli compose up --wait
npx @unoci/cli compose ps
npx @unoci/cli compose exec db psql -U postgres -c "SELECT version();"
npx @unoci/cli compose exec -it web sh
npx @unoci/cli compose attach -it web
npx @unoci/cli compose logs -f db

`compose attach` connects to the service's main process, so that process must read
stdin (for example a shell started as the service command). For a shell inside a
service that runs something else, use `compose exec -it` instead.
npx @unoci/cli compose down -v
```

### Supported features

| Area | Supported |
| --- | --- |
| **Containers** | `run`, `ps`, `logs`, `exec`, `attach`, `port`, `wait`, `inspect`, `cp`, `stop`, `kill`, `rm` |
| **Images & volumes** | `pull`, `images`, `rmi`, `volume ls`, `volume rm` |
| **Compose** | `up` (`-d`, `--wait`), `down` (`-v`), `ps`, `logs`, `exec`, `attach`, `run`, `restart`, `stop`, `kill`, `port`, `config` |
| **Compose files** | Parent-directory discovery, `compose.override.yaml`, repeatable `-f` / `--env-file` / `--profile`, YAML merge keys, `.env` interpolation |
| **Networking** | Fixed & ephemeral host ports (`-p`), `--add-host`, `--hostname`, container-to-container service DNS |
| **Storage** | Live directory bind mounts (`rw` / `:ro`), single-file mounts, persistent named `ext4` volumes, `--mount`, `tmpfs` |
| **Orchestration** | Parallel startup, `depends_on` (`service_started`, `service_healthy`), `healthcheck` (`CMD` / `CMD-SHELL`) |

### Performance

All images below run via their stock OCI entrypoint:

| Image | Startup |
| --- | --- |
| `nats:2-alpine` | 2.5 s |
| `nginx:alpine` | 2.7 s |
| `axllent/mailpit` | 3.0 s |
| `redis:7-alpine` | 3.2 s |
| `memcached:1-alpine` | 3.5 s |
| `valkey/valkey:8-alpine` | 3.7 s |
| `caddy:2-alpine` | 7.3 s |
| `mongo:7` | 8.0 s |
| `postgres:17-alpine` | ~43 s (warm start: 3.5 s with named volume) |
| `mariadb:11` | ~119 s (warm start: ~44 s; pass `--innodb-use-native-aio=0`) |

### Trade-offs & limitations

- **WASM CPU overhead:** Guest binaries run through `unkernel`'s ARM64-to-WebAssembly JIT (~2-3x slower on Redis and ~5-8x slower on heavy SQL DDL than native Docker). Images that bootstrap large data directories on first boot (like Postgres or MariaDB/MySQL) are slow on an empty volume; attach a named volume to persist initialized state across restarts.
- **`linux/arm64` images only:** Most official images are multi-arch; x86-only images will not boot.
- **No `docker build`:** `unoci` runs OCI images; build them with Docker, Podman, or CI.
- **Single-file mounts:** Single-file `-v` mounts copy the file at startup (mount the parent directory for live updates).
- **Optional remote streaming:** Pass `--remote` to stream 256 KiB chunks lazily from `unoci.dev` instead of pulling full layers locally (useful on slow connections or limited disk space with public images).

---

## Edge Proxy (`unoci.dev`)

Pass a `unoci.dev/v0/...` URL directly to `unkernel` in the browser, Node, or CLI:

```js
import { createKernel } from "unkernel";

const vm = await createKernel({
  distro: "https://unoci.dev/v0/docker.io/python:3.15-alpine",
});
```

```bash
# Requires Node 24+
npx unkernel@latest --distro https://unoci.dev/v0/docker.io/python:3.15-alpine
```

Pin a version tag or `@sha256:...` digest instead of `:latest` for faster cache hits.

```mermaid
flowchart LR
  U["unkernel (browser / CLI)"] -- "HTTP 206 Range" --> P["unoci proxy"]
  P -- "first pull" --> R["OCI registry (Docker Hub / GHCR)"]
  P -- "cached blocks" --> S["Object storage (R2 / S3 / disk)"]
```

- **Converts OCI images on first pull.** Fetches `linux/arm64` layers, builds a bootable EROFS filesystem, and injects container `ENV` and init scripts (with a BusyBox fallback for distroless images).
- **Streams only what your command reads.** File data is LZ4-compressed and fetched lazily over HTTP Range requests (a cold Python boot reads under 5% of the image).
- **Shares base layers across images.** Common base layers (Alpine, Debian, Python) are stored once and reused across images.

<details>
<summary><strong>Publishing a GHCR image, self-hosting the proxy, and security</strong></summary>

### Publishing an image on GHCR

1. Build and push a `linux/arm64` image to GHCR:

```yaml
- uses: docker/login-action@v3
  with:
    registry: ghcr.io
    username: ${{ github.actor }}
    password: ${{ secrets.GITHUB_TOKEN }}
- uses: docker/build-push-action@v6
  with:
    push: true
    platforms: linux/arm64
    tags: ghcr.io/${{ github.repository }}:v1
```

2. Open a 1-line PR adding `"ghcr.io/<owner>/<repo>"` to `allowlist.json`.
3. Boot it with `https://unoci.dev/v0/ghcr.io/<owner>/<repo>:v1`.

### Self-hosting the proxy

Runs on Bun, Node, or Cloudflare Workers with local disk (`UNOCI_DATA_DIR`), S3-compatible object storage, or Cloudflare R2.

```bash
# Docker (local disk cache)
docker build -t unoci .
docker run -p 8080:8080 -e UNOCI_ALLOW_ALL=true -v unoci-data:/tmp/unoci-data unoci

# Bun
cargo build --release --target wasm32-unknown-unknown --lib
UNOCI_ALLOW_ALL=true bun server/index.ts

# Cloudflare Workers
cargo build --release --target wasm32-unknown-unknown --lib
cp target/wasm32-unknown-unknown/release/unoci.wasm worker/src/unoci.wasm
cd web && npm install && npm run build && cd ..
cd worker && npm install && npx cf deploy
```

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | Listen port for standalone server |
| `UNOCI_DATA_DIR` | `./data` | Local disk cache directory (used when S3 vars are unset) |
| `S3_ENDPOINT` | none | S3-compatible endpoint URL |
| `S3_BUCKET` | none | S3 bucket name |
| `S3_REGION` | `auto` | S3 signing region |
| `S3_ACCESS_KEY_ID` | none | S3 access key ID |
| `S3_SECRET_ACCESS_KEY` | none | S3 secret access key |
| `S3_FORCE_PATH_STYLE` | `true` | Use path-style S3 URLs (`false` for virtual-hosted style) |
| `UNOCI_ALLOW_ALL` | `false` | Allow any public OCI registry |
| `UNOCI_ALLOWLIST` | none | Comma-separated extra allowed `registry/repo` entries |
| `UNOCI_BLOCKLIST` | none | Comma-separated blocked `registry/repo` entries |
| `UNOCI_BLOCKED_DIGESTS` | none | Comma-separated revoked `sha256:...` digests (returns `451`) |
| `MAX_IMAGE_UNPACKED_MIB` | `384` | Hard unpacked image size cap |
| `MAX_LAYER_INODES` | `80000` | Hard inode cap per layer |
| `MAX_LAYER_COMPRESSED_BYTES` | `104857600` | Hard compressed layer download cap |
| `MAX_TOTAL_CACHED_IMAGES` | `200` | Maximum cached images (`0` = unlimited) |

### Security

- **SSRF protection:** Upstream registries, token endpoints, and redirects must use `https://` on port 443; private IPs, `localhost`, `.local`, `.internal`, and URL credentials are blocked, and `Authorization` headers are stripped on cross-origin redirects.
- **Validation & caps:** Image refs, digests, and tar entries are validated before use, with streaming download, unpacked size, inode, and symlink depth caps.
- **Allowlist & revocation:** The public `unoci.dev` instance serves mirrored Docker Hub images plus exact repos in `allowlist.json`, with automatic expiration and digest revocation via `scripts/admin.mjs`.

</details>

---

## Testing

```bash
# CLI unit & VM integration tests
(cd cli && bun install && bun test --timeout 90000)

# Head-to-head Docker vs unoci parity suite (Node 24.20+, local Docker & Compose)
node --test tests/docker-parity.mjs

# Edge proxy & EROFS tests
bun tests/verify-erofs.mjs
bun tests/security.mjs
```
