# 本地开发与 CI 对齐的常用命令入口。
# 用法：make check / make backend-test / make frontend-e2e ...

BACKEND_DIR ?= rust-backend
FRONTEND_DIR ?= app/frontend
CARGO ?= cargo
PNPM ?= pnpm

.PHONY: check backend-fmt backend-clippy backend-test backend-test-real-container \
	frontend-install frontend-lint frontend-typecheck frontend-build frontend-test \
	frontend-e2e

check: backend-fmt backend-clippy backend-test frontend-install frontend-lint \
	frontend-typecheck frontend-build frontend-test

backend-fmt:
	cd $(BACKEND_DIR) && $(CARGO) fmt --check

backend-clippy:
	cd $(BACKEND_DIR) && $(CARGO) clippy --locked --all-targets -- -D warnings

backend-test:
	cd $(BACKEND_DIR) && $(CARGO) test --locked

# 需要本机 podman/docker 且已拉取 rust:1-bookworm 镜像
backend-test-real-container:
	cd $(BACKEND_DIR) && ATOMS_REAL_CONTAINER_TESTS=1 $(CARGO) test --locked --test sandbox_api \
		run_python_artifact_in_real_container_when_enabled -- --nocapture

frontend-install:
	cd $(FRONTEND_DIR) && $(PNPM) install --frozen-lockfile

frontend-lint:
	cd $(FRONTEND_DIR) && $(PNPM) run lint

frontend-typecheck:
	cd $(FRONTEND_DIR) && $(PNPM) run typecheck

frontend-build:
	cd $(FRONTEND_DIR) && $(PNPM) run build

frontend-test:
	cd $(FRONTEND_DIR) && $(PNPM) run test

# playwright.config.ts 的 webServer 会自动启动 vite preview（127.0.0.1:4173）
frontend-e2e: frontend-build
	cd $(FRONTEND_DIR) && $(PNPM) exec playwright test tests/e2e/app.spec.ts
