# dbtinker

A lightweight, open-source (MIT) cross-platform desktop database client built with **Tauri v2**, **Rust**, and **React**.

## Supported Engines

- **PostgreSQL**
- **MySQL / MariaDB**
- **SQLite**
- **Redis** (and Valkey)
- **MongoDB**

## Features

- **Multi-Connection Workspace:** Open multiple databases side by side in a single window via the left connection rail, with per-connection tabs and isolated Query Logs.
- **Data Grid & Inline Editing:** Virtualized grid with column resizing, zebra striping, structured & raw `WHERE` filters, primary-key foreign-key quick peek, staged edits with SQL preview (`⌘S` to commit), multi-row **Copy As** (CSV / JSON / SQL `INSERT` / Markdown / TSV), **CSV / JSON Import**, and streaming export.
- **Schema, DDL & ER Diagram:** Browse schemas, tables, views, and functions; inspect and alter table structure, indexes, and foreign keys; create/rename/truncate/drop tables and databases; visualize tables and foreign-key relationships in an interactive **Schema ER Diagram**.
- **SQL Editor:** CodeMirror 6 editor with dialect-aware schema autocompletion, **SQL Formatter** (`⌘⇧F`), **`EXPLAIN` Query Plan** runner, smart `Run All` / `Run Selection` (`⌘↵`), saved queries, and explicit transaction controls (`Commit` / `Rollback` / `Reset Session`).
- **Redis Keyspace Explorer:** Non-blocking `SCAN` browser with `:` namespace tree & alphabetically sorted flat view, binary value auto-decoders (**Gzip**, **Zlib**, **Snappy**, **MessagePack**, **Base64-JSON**), folder bulk delete (`SCAN` + `UNLINK`), **Server Info & Keyspace** dashboard, type-aware editors, TTL management, and a multi-line Redis Command Console (`⌘↵`).
- **MongoDB Document Explorer:** Database & collection browser (`mongodb://` & `mongodb+srv://`), JSON & Table document views, Extended JSON filter/sort/pagination, document insert/edit/delete, Indexes viewer, and a JSON Command Console (`⌘↵`).
- **Security & Reliability:** OS Keychain credential storage (passwords are never written to disk), TLS (`disable` / `prefer` / `require` / `verify-ca` / `verify-full` + custom CA cert), single-hop SSH tunnels with `known_hosts` verification, read-only mode, TCP keepalives, and bounded command timeouts with automatic reconnect.
- **Real-Time Query Log:** Collapsible, drag-resizable bottom drawer (`⌘J`) showing every executed SQL/Redis/MongoDB statement with timing, row counts, search, Copy, and Open in Editor.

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
