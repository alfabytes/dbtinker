# dbtinker

A lightweight, open-source (MIT) cross-platform desktop database client built with **Tauri v2**, **Rust**, and **React**.

## Supported Engines

- **PostgreSQL**
- **MySQL / MariaDB**
- **SQLite**
- **Redis** (and Valkey)

## Features

- **Multi-Connection Workspace:** Open multiple databases side by side in a single window via the left connection rail, with per-connection tabs and isolated Query Logs.
- **Data Grid & Inline Editing:** Virtualized grid with column resizing, zebra striping, structured & raw `WHERE` filters, primary-key foreign-key quick peek, staged edits with SQL preview (`⌘S` to commit), and CSV / JSON / SQL `INSERT` export.
- **Schema & DDL Management:** Browse schemas, tables, views, and functions; inspect and alter table structure, indexes, and foreign keys; create/rename/truncate/drop tables and databases.
- **SQL Editor:** CodeMirror 6 editor with dialect-aware schema autocompletion, smart `Run All` / `Run Selection` (`⌘↵`), saved queries, and explicit transaction controls (`Commit` / `Rollback` / `Reset Session`).
- **Redis Keyspace Explorer:** Non-blocking `SCAN` browser with `:` namespace tree & alphabetically sorted flat view, type-aware editors (String with Pretty JSON, Hash, List, Set, Sorted Set, Stream), TTL management, and a multi-line Redis Command Console (`⌘↵`).
- **Security & Reliability:** OS Keychain credential storage (passwords are never written to disk), TLS (`disable` / `prefer` / `require` / `verify-ca` / `verify-full` + custom CA cert), single-hop SSH tunnels with `known_hosts` verification, read-only mode, TCP keepalives, and bounded command timeouts with automatic reconnect.
- **Real-Time Query Log:** Collapsible, drag-resizable bottom drawer (`⌘J`) showing every executed SQL/Redis statement with timing, row counts, search, Copy, and Open in Editor.

## Development

### Prerequisites

- **Node.js** 20+ and **pnpm** 10+
- **Rust** stable toolchain (`rustup`)
- Platform Tauri v2 prerequisites (Xcode Command Line Tools on macOS, WebView2/MSVC on Windows, WebKitGTK on Linux)

### Run locally

```bash
pnpm install
pnpm tauri dev
```

### Run tests & checks

```bash
# Frontend tests, typecheck, and production bundle
pnpm test
pnpm build

# Rust unit tests and clippy
cd src-tauri
cargo test --lib
cargo clippy --all-targets -- -D warnings
```

### Build desktop installers

```bash
pnpm tauri build
```

## License

MIT — see [LICENSE](LICENSE).
