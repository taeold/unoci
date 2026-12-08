# unoci

Boot any OCI image in [unkernel](https://github.com/pithings/unkernel).

`unoci.dev` converts public `linux/arm64` OCI images on demand into bootable `unkernel` distros, cached at the edge.

Live proxy and demo: https://unoci.dev

## Usage

Pass a `unoci.dev/v0/...` URL directly to `unkernel` in the browser, Node, or CLI. No extra SDK is required.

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

## What unoci does

`unkernel` boots from a read-only disk image streamed over HTTP Range requests. Standard container registries store images as stacked gzipped tarballs instead. `unoci` sits in between and bridges that gap on demand.

```mermaid
flowchart LR
  U["unkernel (browser / CLI)"] -- "HTTP 206 Range" --> P["unoci proxy"]
  P -- "first pull" --> R["OCI registry (Docker Hub / GHCR)"]
  P -- "cached blocks" --> S["Object storage (R2 / S3 / disk)"]
```

- **Converts OCI images on first pull.** Fetches `linux/arm64` layers from the registry, converts them into a bootable Linux filesystem (EROFS), and wires up container `ENV` and init scripts. Distroless images without `/bin/sh` (like `duckdb/duckdb`) automatically get a small BusyBox fallback layer underneath.
- **Streams only what your command reads.** Filesystem metadata sits up front for fast directory lookups, and file data is LZ4-compressed and fetched lazily over HTTP Range requests. A cold Python boot reads under 5% of the image.
- **Shares base layers across images.** Common layers (Alpine, Debian, Python) are stored once and reused across every image built on top of them.

## Publishing an image on GHCR

Any public `linux/arm64` image on GitHub Container Registry can be served through `unoci.dev`. See [`images/neovim/Dockerfile`](images/neovim/Dockerfile) and [`.github/workflows/images.yml`](.github/workflows/images.yml) for working examples.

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

2. Open a 1-line PR adding `"ghcr.io/<owner>/<repo>"` to [`allowlist.json`](allowlist.json).
3. Boot it with `https://unoci.dev/v0/ghcr.io/<owner>/<repo>:v1` (or pin its `@sha256:...` digest).

## Self-hosting

The proxy in [`proxy/`](proxy/) runs on Bun, Node, or Cloudflare Workers and supports three storage backends:

- **Local disk** (`proxy/storage/fs.ts`): stores cached images under `UNOCI_DATA_DIR`.
- **S3-compatible object storage** (`proxy/storage/s3.ts`): works with AWS S3, Cloudflare R2, Google Cloud Storage, MinIO, Tigris, and Backblaze B2.
- **Cloudflare R2 binding** (`proxy/storage/r2.ts`): native R2 adapter for Cloudflare Workers.

### Docker (local disk or S3)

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

### Cloudflare Workers

```bash
cargo build --release --target wasm32-unknown-unknown --lib
cp target/wasm32-unknown-unknown/release/unoci.wasm worker/src/unoci.wasm

cd web && npm install && npm run build && cd ..
cd worker && npm install
npx cf deploy
```

Set `UNOCI_ALLOW_ALL = "true"` to allow arbitrary public registries.

### Environment variables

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

## Security

- **SSRF protection.** Upstream registries, `WWW-Authenticate` token endpoints, and redirects must use `https://` on port 443. Private IPs, `localhost`, `.local`, `.internal`, and URL credentials are blocked. `Authorization` headers are stripped on cross-origin redirects.
- **Strict validation and size limits.** Image refs, digests, and tar entries are validated before use. Streaming download caps, unpacked size caps, inode caps, and symlink depth limits stop malformed or zip-bomb layers mid-stream.
- **Allowlist and revocation.** The public `unoci.dev` instance serves popular Docker Hub images mirrored on `mirror.gcr.io` plus exact repositories listed in [`allowlist.json`](allowlist.json). Cached objects expire automatically and can be audited or revoked via [`scripts/admin.mjs`](scripts/admin.mjs).

## Testing

```bash
# EROFS verification and Linux 7 boot test via unkernel
bun tests/verify-erofs.mjs

# Security, SSRF, Wasm limit, and storage backend tests
bun tests/security.mjs
```
