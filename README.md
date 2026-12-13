# dbtinker

[![CI](https://github.com/alfabytes/dbtinker/actions/workflows/ci.yml/badge.svg)](https://github.com/alfabytes/dbtinker/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alfabytes/dbtinker?include_prereleases&sort=semver)](https://github.com/alfabytes/dbtinker/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, open-source (MIT) cross-platform desktop database client built with **Tauri v2**, **Rust**, and **React**.

Fast startup, native Rust database drivers, ~48 MiB macOS app bundle, OS Keychain security, and zero telemetry.

---

## Supported Engines

| Engine | Browse & Edit | SQL / Query Console | Extras |
| --- | --- | --- | --- |
| **PostgreSQL** | Schemas, tables, views, functions, inline CRUD | CodeMirror 6, `EXPLAIN`, Quick Charts | Schema Diff, SQL Dump, ER Diagram, Server Monitor |
| **MySQL / MariaDB** | Databases, tables, views, functions, inline CRUD | CodeMirror 6, `EXPLAIN`, Quick Charts | Schema Diff, SQL Dump, ER Diagram, Server Monitor |
| **SQLite** | Local files & `:memory:`, inline CRUD | CodeMirror 6, `EXPLAIN`, Quick Charts | Schema Diff, SQL Dump, ER Diagram, Storage Stats |
| **DuckDB** | `.duckdb` files & `:memory:`, PK inline CRUD | CodeMirror 6, `EXPLAIN`, Quick Charts | One-click `Query File` (`.parquet` / `.csv` / `.json`) |
| **Redis / Valkey** | `SCAN` namespace tree & flat keyspace, TTL editor | Multi-line Command Console (`⌘↵`) | Binary auto-decoders (Gzip/Zlib/Snappy/MsgPack/Base64), **Pub/Sub**, Server Info |
| **MongoDB** | `mongodb://` & `+srv://`, Table & JSON views, CRUD | JSON Command Console (`⌘↵`) | Stage-by-stage **Aggregation Pipeline Builder**, Index viewer, Server Monitor |

---

## Installation

### Download Prebuilt Binaries

Download the latest installer for your platform from [GitHub Releases](https://github.com/alfabytes/dbtinker/releases):

- **macOS (Apple Silicon):** `dbtinker_<version>_aarch64.dmg`
- **macOS (Intel):** `dbtinker_<version>_x64.dmg`
- **Windows:** `.msi` or `.exe` installer
- **Linux:** `.AppImage`, `.deb`, or `.rpm`

> **macOS Gatekeeper note:** Open-source release builds are not notarized with an Apple Developer certificate. After dragging `dbtinker.app` into `/Applications`, run:
> ```bash
> xattr -cr /Applications/dbtinker.app
> ```

### Homebrew (macOS)

A Homebrew Cask formula is included at [`packaging/homebrew/dbtinker.rb`](packaging/homebrew/dbtinker.rb) for tap distribution.

### Build from Source

See [Development](#development) below.

---

## Features

- **Multi-Connection Workspace & Folders:** Open multiple databases side by side in a single window via the left connection rail, organize saved profiles into collapsible folders, and import/export connection profiles as secret-free JSON.
- **Data Grid, Row Inspector & Inline Editing:** Virtualized grid with drag-and-drop column reordering, column resizing, hide/show & sticky pin columns, selection quick-stats (`Count` / `Sum` / `Avg` / `Min` / `Max` / `Nulls`), zebra striping, structured & raw `WHERE` filters, **Row Inspector Side Drawer** with prev/next navigation and pretty JSON/long-text editing, FK quick-peek, staged edits with SQL preview (`⌘S` to commit), multi-row **Copy As** (CSV / JSON / SQL `INSERT` / Markdown / TSV), **CSV / JSON Import**, and streaming export.
- **Schema Diff, SQL Dump & ER Diagram:** Browse schemas, tables, views, and functions; inspect and alter table structure, indexes, and foreign keys; compare two schemas with generated migration SQL via **Schema Diff**; export multi-table **SQL Dumps**; visualize tables and foreign-key relationships in an interactive **Schema ER Diagram** with SVG export, 1-hop focus mode, and Keys-Only view.
- **SQL Editor, Charts, Visual EXPLAIN & Local-First AI:** CodeMirror 6 editor with dialect-aware schema autocompletion, **Quick Charts** (`Table | Chart` Bar/Line/Area/Pie + SVG export), **Visual `EXPLAIN` Plan Viewer** with bottleneck warnings, **SQL Formatter** (`⌘⇧F`), `Open .sql` script loader, DuckDB **Query File** (`.parquet` / `.csv` / `.json`), named parameter prompting (`:param` / `{{var}}`), and an inline **Local-First AI Assistant (`⌘I`)** supporting local **Ollama** or BYOK OpenAI / Anthropic / Gemini (schema metadata only, keys strictly in OS Keychain) with one-click **Fix Error** and **Optimize**.
- **Server Monitor, Redis Pub/Sub & MongoDB Aggregator:** Live **Server Monitor** tab for active queries/processes (with cancel/kill) and table/index storage size breakdowns across all engines; real-time **Redis Pub/Sub** listener & publisher; stage-by-stage **MongoDB Aggregation Pipeline Builder** with per-stage preview.
- **Customizable Themes, Settings & Keyboard Shortcuts:** Preferences modal (`⌘,`) for dynamic accent colors, editor font size, default row limits, UTC/local timestamp display, and AI provider config, plus a searchable **Keyboard Shortcuts** cheatsheet (`⌘/`).
- **Smarter `⌘K` Command Palette:** Ranked instant jump to tables, views, **columns across every table**, Redis keys, MongoDB collections, saved queries, database switching, and quick actions.
- **Security & Production Safety Guard:** OS Keychain credential storage (passwords are never written to disk or exported), red `PROD` safety guard with confirmation dialogs for destructive writes, TLS (`disable` / `prefer` / `require` / `verify-ca` / `verify-full` + custom CA cert), single-hop SSH tunnels with `known_hosts` verification, read-only mode, TCP keepalives, and bounded command timeouts with automatic reconnect.
- **Query Log & Persistent Query History:** Collapsible, drag-resizable bottom drawer (`⌘J`) with live session query logs plus persistent, searchable, pinnable query history across restarts.

---

## Essential Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` / `Ctrl+K` | Open Command Palette |
| `⌘↵` / `Ctrl+Enter` | Run SQL / Redis / MongoDB query |
| `⌘⇧F` / `Ctrl+Shift+F` | Format SQL query |
| `⌘I` / `Ctrl+I` | Toggle Local-First AI Query Assistant |
| `⌘S` / `Ctrl+S` | Commit staged grid changes |
| `⌘J` / `Ctrl+J` | Toggle Query Log & History drawer |
| `⌘,` / `Ctrl+,` | Open Settings |
| `⌘/` / `Ctrl+/` | Open Keyboard Shortcuts cheatsheet |

---

## Development

### Prerequisites

- **Node.js** 20+ and **pnpm** 10+
- **Rust** stable toolchain (`rustup`)
- Platform Tauri v2 prerequisites (Xcode Command Line Tools on macOS, WebView2/MSVC on Windows, WebKitGTK + CMake + OpenSSL dev headers on Linux — see [CONTRIBUTING.md](CONTRIBUTING.md))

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

---

## Contributing & Releases

- See [CONTRIBUTING.md](CONTRIBUTING.md) for setup instructions, architecture notes, and PR guidelines.
- See [CHANGELOG.md](CHANGELOG.md) for release history.

## License

MIT — see [LICENSE](LICENSE).
