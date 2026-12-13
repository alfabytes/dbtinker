# Contributing to dbtinker

Thank you for your interest in contributing to **dbtinker**! Every bug report, feature suggestion, documentation fix, and pull request is welcome.

## Prerequisites

- **Node.js** 20+ and **pnpm** 10+
- **Rust** stable toolchain via [`rustup`](https://rustup.rs/)
- Platform **Tauri v2** native dependencies:
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Linux (Ubuntu/Debian):**
    ```bash
    sudo apt-get install -y \
      build-essential cmake pkg-config libssl-dev \
      libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev \
      patchelf libsecret-1-dev
    ```
  - **Windows:** Visual Studio C++ Build Tools & WebView2 Runtime

## Local Development

```bash
# Install frontend dependencies
pnpm install

# Launch the Tauri desktop app in dev mode (hot-reloads React + recompiles Rust)
pnpm tauri dev
```

## Verification Before Opening a PR

All pull requests are checked by GitHub Actions CI. Please run these locally before submitting:

```bash
# Frontend tests, typecheck, and production bundle
pnpm test
pnpm build

# Rust unit tests and strict clippy lints
cd src-tauri
cargo test --lib
cargo clippy --all-targets -- -D warnings
```

## Architecture Overview

- `src/` — React 19 + TypeScript + Tailwind CSS v4 + Zustand frontend:
  - `src/components/` — UI modules (DataGrid, SqlEditor, RedisExplorer, MongoExplorer, SchemaDiff, ErDiagram, Monitor, Settings, etc.)
  - `src/lib/` — Pure TypeScript utilities (`ipc.ts`, `sql-tools.ts`, `explain-plan.ts`, `grid-stats.ts`, `ai-assistant.ts`, `update-checker.ts`, etc.)
  - `src/state/` — Zustand stores (`workspaceStore.ts`, `appStore.ts`, `settingsStore.ts`)
- `src-tauri/` — Rust Tauri v2 backend:
  - `src-tauri/src/drivers/` — Async database drivers (`postgres.rs`, `mysql.rs`, `sqlite.rs`, `duckdb.rs`, `redis.rs`, `mongodb.rs`)
  - `src-tauri/src/commands/` — Tauri IPC command handlers (`connection.rs`, `query.rs`, `grid.rs`, `schema.rs`, `redis.rs`, `mongo.rs`, `monitor.rs`, `ai.rs`, etc.)
  - `src-tauri/src/storage/` — Atomic JSON config persistence + OS Keychain (`keyring`) credential management
  - `src-tauri/src/tunnel/` — Single-hop SSH tunnel with `known_hosts` verification

## Security & Design Rules

1. **Never persist secrets to disk.** Database passwords, SSH passphrases, and AI API keys must always be stored in the OS Keychain via `src-tauri/src/storage/keychain.rs`.
2. **Never send row data to external AI endpoints.** The AI assistant only sends schema metadata and user prompts/SQL.
3. **Keep queries parameterized and bounded.** Always use safe identifier quoting per dialect and respect configured timeouts and read-only mode.
4. **No hardcoded theme colors.** Derive accent/focus/selection states from CSS custom properties (`var(--primary)`, `var(--accent)`, `var(--ring)`, etc.) so user-selected themes remain consistent.

## Submitting Changes

1. Fork the repository and create a topic branch from `main` (e.g. `feat/my-feature` or `fix/my-bug`).
2. Write focused tests covering new behavior or bug fixes (Vitest for frontend, `cargo test --lib` for Rust).
3. Ensure CI checks pass with zero warnings.
4. Open a pull request using the PR template and describe the motivation and testing performed.
