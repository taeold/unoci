# unoci

`unoci` converts standard OCI container layers into bootable Linux EROFS disk images that can run in a terminal or directly in a browser via [unkernel](https://github.com/pithings/unkernel):

- **`npx @unoci/cli`:** Docker-compatible `run` / `compose` / `volume` CLI with no Docker daemon. Pulls directly from Docker Hub, GHCR, or private registries.
- **`unoci.dev`:** Edge proxy for converting public `linux/arm64` OCI images on demand into bootable `unkernel` distros.

Live proxy and browser demo: https://unoci.dev

---

## unoci cli

Drop-in replacement for the Docker CLI, running `linux/arm64` containers and `docker-compose.yml` stacks in userspace with no Docker daemon, no root privileges, and no VM install:

```bash
# Single containers & named volumes
npx @unoci/cli run -p 6379:6379 redis:7-alpine
npx @unoci/cli run -p 5432:5432 -e POSTGRES_PASSWORD=postgres -v pgdata:/var/lib/postgresql/data postgres:17-alpine
npx @unoci/cli run -p 8080:80 -v ./index.html:/usr/share/nginx/html/index.html:ro nginx:alpine
npx @unoci/cli run --rm -it alpine:3.21 sh

# Detached containers can be addressed by name or ID
npx @unoci/cli run -d --name cache -p 6379 redis:7-alpine
npx @unoci/cli ps
npx @unoci/cli port cache 6379
npx @unoci/cli inspect --format '{{.State.Status}}' cache
npx @unoci/cli logs cache
npx @unoci/cli exec cache redis-cli ping
npx @unoci/cli stop cache
npx @unoci/cli wait cache
npx @unoci/cli ps -a
npx @unoci/cli rm cache

npx @unoci/cli pull redis:7-alpine
npx @unoci/cli images
npx @unoci/cli volume ls
npx @unoci/cli volume rm pgdata

# Existing docker-compose.yml stacks
npx @unoci/cli compose up -d
npx @unoci/cli compose ps
npx @unoci/cli compose exec db psql -U postgres -c "SELECT version();"
npx @unoci/cli compose logs -f db
npx @unoci/cli compose run --rm -T app npm test
npx @unoci/cli compose down -v
```

Standalone containers retain their exit status and logs until `rm`. Use `run --rm` for automatic cleanup. Use `logs -f` to follow output or `rm -f` to stop and remove a running container.

### Supported Compose features

- **Lifecycle:** `up [-d | --wait]`, `restart`, `stop`, `kill`, `down [-v]`, `ps`, `logs [-f]`, `exec`, `config [--services|--volumes|--format json|yaml]`, and `port`. `up --wait` starts detached and waits for healthchecks. `restart` preserves a running service's writable layer and published ports; `stop` releases the guest (use volumes for persistent data). `down -v` deletes the project's declared named volumes while preserving external ones.
- **Files & profiles:** auto-discovers the nearest Compose file in the current or parent directory, merges `compose.override.yaml`, supports repeatable `-f` / `COMPOSE_FILE` (from shell or `.env`), YAML merge keys (`<<: *anchor`), and `profiles` (`--profile` / `COMPOSE_PROFILES`).
- **One-off containers:** `compose run [options] SERVICE [COMMAND...]` runs inside a fresh container using the service configuration. A supplied command replaces the service command. Dependencies start as needed and stay up until `compose down`. Use `--no-deps` to skip starting them. Service ports stay unpublished unless you pass `--service-ports` or supply your own mappings with `-p`.
- **Dependencies & healthchecks:** `depends_on` (including `condition: service_healthy`) and `healthcheck` (`CMD` / `CMD-SHELL`, `interval`, `retries`, `start_period`). Independent services start in parallel.
- **Networking:** short and long-form fixed (`5432:5432`) and ephemeral (`5432`) host ports, plus container-to-container service DNS so containers can reach sibling services by name (even on internal ports not published to the host).
- **Environment:** inline `environment`, project `.env` interpolation (`${VAR:-default}`, `${VAR:?err}`, `${VAR:+alt}`, `$$`), repeatable `compose --env-file` (pass `bun --no-env-file` if invoking directly with Bun), and service `env_file` (including `required: false`).
- **Volumes & tmpfs:** live directory bind mounts, single-file copies (read-write or `:ro`), named persistent `ext4` volumes (`pgdata:/var/lib/postgresql/data`), long-form volume objects, and real `tmpfs` mounts.
- **Pull policy:** `--pull=missing` (default), `--pull=always` to refresh mutable tags, or `--pull=never` for offline runs (plus Compose `pull_policy` and `unoci pull <image>`).
- **Container config:** stock OCI `ENTRYPOINT`, `CMD`, `ENV`, `WORKDIR`, and non-root `USER`, plus Compose/CLI overrides (`--cpus`, `-m`, `-u`, `-w`, `--entrypoint`).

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

Guest binaries execute through `unkernel`'s ARM64-to-WebAssembly JIT, which is slower per CPU cycle than native execution. Containers whose entrypoint runs heavy one-time initialization on an empty data directory (such as Postgres or MariaDB/MySQL) take longer on first boot.

### Trade-offs & limitations

- **CPU throughput:** Guest code runs in WebAssembly (~2-3x slower on Redis workloads and ~5-8x slower on heavy SQL DDL suites than native Linux Docker). Suited for local dev and integration tests without Docker Desktop or root privileges, not production serving or throughput benchmarks.
- **First-boot initialization:** Images that bootstrap large data directories on first start (such as Postgres or MySQL/MariaDB) are slow on an empty volume; use named volumes to persist initialized state across restarts.
- **`linux/arm64` images only:** Most official images are multi-arch; x86-only images will not boot.
- **No `docker build`:** `unoci` runs OCI images; build them with Docker, Podman, or CI.
- **Single-file mounts:** Single-file `-v` mounts copy the file at startup rather than syncing live edits (mount the parent directory for live updates).
- **Optional remote streaming:** By default, `unoci` pulls layers directly from registries. Pass `--remote` to stream 256 KiB chunks lazily from `unoci.dev` instead (useful on slow connections or limited disk space with large public images).

### Examples

Running integration tests from existing repositories without Docker:

```bash
# Kysely - uses its existing docker-compose.yml (postgres:latest)
git clone https://github.com/kysely-org/kysely && cd kysely && pnpm i
npx @unoci/cli compose up -d postgres
DIALECTS=postgres pnpm test:node
npx @unoci/cli compose down

# BullMQ - runs its Redis test suite against redis:7-alpine
npx @unoci/cli run -p 6379:6379 redis:7-alpine
# In another terminal:
npx vitest run tests/queue.test.ts tests/scripts.test.ts tests/bulk.test.ts
```

---

## Edge Proxy (`unoci.dev`)

Pass a `unoci.dev/v0/...` URL directly to `unkernel` in the browser, Node, or CLI - no extra SDK required.

```js
import { createKernel } from "unkernel";

const vm = await createKernel({
  distro: "https://unoci.dev/v0/docker.io/python:3.15-alpine",
});
```

```js
// Community image on GitHub Container Registry
const vm = await createKernel({
  distro: "https://unoci.dev/v0/ghcr.io/astral-sh/uv:python3.15-alpine",
});
```

```bash
# Requires Node 24+
npx unkernel@latest --distro https://unoci.dev/v0/docker.io/python:3.15-alpine
```

Pin a version tag or `@sha256:...` digest instead of `:latest` for faster cache hits.

### How the proxy works

`unkernel` boots from a read-only disk image streamed over HTTP Range requests. Standard container registries store images as stacked gzipped tarballs instead. `unoci` sits in between and bridges that gap on demand:

```mermaid
flowchart LR
  U["unkernel (browser / CLI)"] -- "HTTP 206 Range" --> P["unoci proxy"]
  P -- "first pull" --> R["OCI registry (Docker Hub / GHCR)"]
  P -- "cached blocks" --> S["Object storage (R2 / S3 / disk)"]
```

- **Converts OCI images on first pull.** Fetches `linux/arm64` layers from the registry, converts them into a bootable Linux filesystem (EROFS), and wires up container `ENV` and init scripts. Distroless images without `/bin/sh` (like `duckdb/duckdb`) automatically get a small BusyBox fallback layer underneath.
- **Streams only what your command reads.** Filesystem metadata sits up front for fast directory lookups, and file data is LZ4-compressed and fetched lazily over HTTP Range requests. A cold Python boot reads under 5% of the image.
- **Shares base layers across images.** Common layers (Alpine, Debian, Python) are stored once and reused across every image built on top of them.

### Publishing an image on GHCR

Any public `linux/arm64` image on GitHub Container Registry can be served through `unoci.dev`.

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
3. Boot it with `https://unoci.dev/v0/ghcr.io/<owner>/<repo>:v1` (or pin its `@sha256:...` digest).

### Self-hosting the proxy

The proxy runs on Bun, Node, or Cloudflare Workers and supports three storage backends:

- **Local disk:** stores cached images under `UNOCI_DATA_DIR`.
- **S3-compatible object storage:** works with AWS S3, Cloudflare R2, Google Cloud Storage, MinIO, Tigris, and Backblaze B2.
- **Cloudflare R2 binding:** native R2 adapter for Cloudflare Workers.

#### Docker (local disk or S3)

```bash
docker build -t unoci .

# Local disk cache
docker run -p 8080:8080 \
  -e UNOCI_ALLOW_ALL=true \
  -v unoci-data:/tmp/unoci-data \
  unoci

# S3-compatible bucket
docker run -p 8080:8080 \
  -e UNOCI_ALLOW_ALL=true \
  -e S3_ENDPOINT=https://s3.us-east-1.amazonaws.com \
  -e S3_BUCKET=my-unoci-cache \
  -e S3_REGION=us-east-1 \
  -e S3_ACCESS_KEY_ID=... \
  -e S3_SECRET_ACCESS_KEY=... \
  unoci
```

Or run directly with Bun:

```bash
cargo build --release --target wasm32-unknown-unknown --lib
UNOCI_ALLOW_ALL=true bun server/index.ts
```

#### Cloudflare Workers

```bash
cargo build --release --target wasm32-unknown-unknown --lib
cp target/wasm32-unknown-unknown/release/unoci.wasm worker/src/unoci.wasm

cd web && npm install && npm run build && cd ..
cd worker && npm install
npx cf deploy
```

Set `UNOCI_ALLOW_ALL = "true"` to allow arbitrary public registries.

#### Environment variables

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
| `UNOCI_ALLOW_ALL` | `false` | Allow any public OCI registry (useful for private instances) |
| `UNOCI_ALLOWLIST` | none | Comma-separated extra allowed `registry/repo` entries |
| `UNOCI_BLOCKLIST` | none | Comma-separated blocked `registry/repo` entries |
| `UNOCI_BLOCKED_DIGESTS` | none | Comma-separated revoked `sha256:...` digests (returns `451`) |
| `MAX_IMAGE_UNPACKED_MIB` | `384` | Hard unpacked image size cap |
| `MAX_LAYER_INODES` | `80000` | Hard inode cap per layer |
| `MAX_LAYER_COMPRESSED_BYTES` | `104857600` | Hard compressed layer download cap |
| `MAX_TOTAL_CACHED_IMAGES` | `200` | Maximum cached images (`0` = unlimited) |

### Security

- **SSRF protection.** Upstream registries, `WWW-Authenticate` token endpoints, and redirects must use `https://` on port 443. Private IPs, `localhost`, `.local`, `.internal`, and URL credentials are blocked. `Authorization` headers are stripped on cross-origin redirects.
- **Strict validation and size limits.** Image refs, digests, and tar entries are validated before use. Streaming download caps, unpacked size caps, inode caps, and symlink depth limits stop malformed or zip-bomb layers mid-stream.
- **Allowlist and revocation.** The public `unoci.dev` instance serves popular Docker Hub images mirrored on `mirror.gcr.io` plus exact repositories listed in `allowlist.json`. Cached objects expire automatically and can be audited or revoked via `scripts/admin.mjs`.

---

## Testing

```bash
# CLI integration tests
(cd cli && bun install && bun test --timeout 90000)

# Compare the same commands on Docker and unoci (Node 24.20+, local Docker and Compose)
node --test tests/docker-parity.mjs

# Edge proxy & EROFS tests
bun tests/verify-erofs.mjs
bun tests/security.mjs
```
