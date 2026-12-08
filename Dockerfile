# Multi-stage self-hosted unoci image (works on Cloud Run, Fly.io, Docker, Kubernetes).
# Uses the Rust->Wasm streaming tar-to-EROFS encoder and S3-compatible or local storage.

FROM rust:1.85-slim AS wasm-builder
WORKDIR /build
RUN rustup target add wasm32-unknown-unknown
COPY Cargo.toml Cargo.lock* ./
COPY src ./src
RUN cargo build --release --target wasm32-unknown-unknown --lib

FROM oven/bun:1-alpine AS runtime
WORKDIR /app

COPY --from=wasm-builder /build/target/wasm32-unknown-unknown/release/unoci.wasm ./unoci.wasm
COPY allowlist.json ./allowlist.json
COPY proxy ./proxy
COPY server ./server

RUN mkdir -p /var/cache/unoci && chown bun:bun /var/cache/unoci && chmod 0700 /var/cache/unoci
USER bun

ENV PORT=8080 \
    HOST=0.0.0.0 \
    UNOCI_WASM_PATH=/app/unoci.wasm \
    UNOCI_DATA_DIR=/var/cache/unoci

EXPOSE 8080
CMD ["bun", "server/index.ts"]
