# syntax=docker/dockerfile:1

# ---- 1. 构建前端静态产物 ----
FROM node:26-bookworm AS frontend
RUN npm install -g pnpm@12.21.0
WORKDIR /build/app/frontend
COPY app/frontend/package.json app/frontend/pnpm-lock.yaml app/frontend/pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY app/frontend/ ./
RUN pnpm run build

# ---- 2. 构建后端 release 二进制 ----
FROM rust:1.100-bookworm AS backend
# aws-lc-sys（rustls 加密后端）构建依赖 cmake；rust 官方镜像不带 cmake。
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build/rust-backend
# 先只拷贝依赖清单并编译占位 crate，让依赖编译层在源码改动时保持命中缓存。
COPY rust-backend/Cargo.toml rust-backend/Cargo.lock ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    mkdir -p src \
    && printf 'fn main() {}\n' > src/main.rs \
    && printf '\n' > src/lib.rs \
    && cargo build --release --locked \
    && rm -rf src
COPY rust-backend/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo build --release --locked

# ---- 3. 运行镜像 ----
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=backend /build/rust-backend/target/release/multiagent-backend /usr/local/bin/multiagent-backend
COPY --from=frontend /build/app/frontend/dist /app/frontend/dist

# 默认监听容器外可达地址；SQLite 数据落在 /app/data（可挂载卷持久化）。
# 镜像内无 podman/docker，显式关闭容器沙箱，运行/终端使用模拟模式。
ENV HOST=0.0.0.0 \
    PORT=8080 \
    FRONTEND_DIST=/app/frontend/dist \
    DATABASE_URL=sqlite://data/multiagent.db \
    SANDBOX_ENABLED=false

RUN useradd --create-home --shell /usr/sbin/nologin app \
    && mkdir -p /app/data \
    && chown -R app:app /app
USER app

EXPOSE 8080

CMD ["multiagent-backend"]
