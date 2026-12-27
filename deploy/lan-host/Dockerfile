# SMEazy POS Headless Linux / Raspberry Pi Host — Multi-stage Build
# Build from repository root:
#   docker build -f deploy/lan-host/Dockerfile -t smeazy-api:4.2.0 .

FROM rust:1.83-slim-bookworm AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends pkg-config ca-certificates && rm -rf /var/lib/apt/lists/*

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY migrations ./migrations

RUN cargo build --release -p smeazy-api -j 2

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && useradd --system --no-create-home --shell /usr/sbin/nologin smeazy \
    && mkdir -p /var/lib/smeazy \
    && chown -R smeazy:smeazy /var/lib/smeazy

COPY --from=builder /app/target/release/smeazy-api /usr/local/bin/smeazy-api

USER smeazy
WORKDIR /var/lib/smeazy

ENV DATABASE_PATH=/var/lib/smeazy/smeazy.db \
    BIND_ADDR=0.0.0.0 \
    PORT=8000 \
    SMEAZY_RUNTIME_MODE=HOST_SERVER \
    RUST_LOG=smeazy_api=info,tower_http=warn

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8000/health || exit 1

ENTRYPOINT ["/usr/local/bin/smeazy-api"]
