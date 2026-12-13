# dbtinker

A lightweight, open-source (MIT) cross-platform desktop database client built with **Tauri v2**, **Rust**, and **React**.

## Supported Engines

- **PostgreSQL**
- **MySQL / MariaDB**
- **SQLite**
- **DuckDB** (embedded `.duckdb` files & `:memory:` analytics)
- **Redis** (and Valkey)
- **MongoDB**

## Features

- **Multi-Connection Workspace & Folders:** Open multiple databases side by side in a single window via the left connection rail, organize saved profiles into collapsible folders, and import/export connection profiles as secret-free JSON.
- **Data Grid, Row Inspector & Inline Editing:** Virtualized grid with column resizing, hide/show & pin columns, selection quick-stats (`Count`/`Sum`/`Avg`/`Min`/`Max`/`Nulls`), zebra striping, structured & raw `WHERE` filters, **Row Inspector Side Drawer** with prev/next navigation and pretty JSON/long-text editing, primary-key foreign-key quick peek, staged edits with SQL preview (`⌘S` to commit), multi-row **Copy As** (CSV / JSON / SQL `INSERT` / Markdown / TSV), **CSV / JSON Import**, and streaming export.
- **Schema Diff, SQL Dump & ER Diagram:** Browse schemas, tables, views, and functions; inspect and alter table structure, indexes, and foreign keys; compare two schemas with generated migration SQL via **Schema Diff**; export multi-table **SQL Dumps**; visualize tables and foreign-key relationships in an interactive **Schema ER Diagram** with SVG export, 1-hop focus mode, and Keys-Only view.
- **SQL Editor, Charts, Visual EXPLAIN & Local-First AI:** CodeMirror 6 editor with dialect-aware schema autocompletion, **Quick Charts** (`Table | Chart` Bar/Line/Area/Pie + SVG export), **Visual `EXPLAIN` Plan Viewer** with bottleneck warnings, **SQL Formatter** (`⌘⇧F`), `Open .sql` script loader, DuckDB **Query File** (`.parquet`/`.csv`/`.json`), named parameter prompting (`:param` / `{{var}}`), and an inline **Local-First AI Assistant (`⌘I`)** supporting local **Ollama** or BYOK OpenAI / Anthropic / Gemini (schema metadata only, keys strictly in OS Keychain) with one-click **Fix Error** and **Optimize**.
- **Server Monitor, Redis Pub/Sub & MongoDB Aggregator:** Live **Server Monitor** tab for active queries/processes (with cancel/kill) and table/index storage size breakdowns across all engines; real-time **Redis Pub/Sub** listener & publisher; stage-by-stage **MongoDB Aggregation Pipeline Builder** with per-stage preview.
- **Settings & Keyboard Shortcuts:** Preferences modal (`⌘,`) for accent colors, editor font size, default row limits, UTC/local timestamp display, and AI provider config, plus a searchable **Keyboard Shortcuts** cheatsheet (`⌘/`).
- **Smarter `⌘K` Command Palette:** Ranked instant jump to tables, views, **columns across every table**, Redis keys, MongoDB collections, saved queries, database switching, and quick actions.
- **Redis Keyspace Explorer:** Non-blocking `SCAN` browser with `:` namespace tree & alphabetically sorted flat view, binary value auto-decoders (**Gzip**, **Zlib**, **Snappy**, **MessagePack**, **Base64-JSON**), folder bulk delete (`SCAN` + `UNLINK`), **Server Info & Keyspace** dashboard, type-aware editors, TTL management, and a multi-line Redis Command Console (`⌘↵`).
- **MongoDB Document Explorer:** Database & collection browser (`mongodb://` & `mongodb+srv://`), JSON & Table document views, Extended JSON filter/sort/pagination, document insert/edit/delete, Indexes viewer, and a JSON Command Console (`⌘↵`).
- **Security & Production Safety Guard:** OS Keychain credential storage (passwords are never written to disk or exported), red `PROD` safety guard with confirmation dialogs for destructive writes, TLS (`disable` / `prefer` / `require` / `verify-ca` / `verify-full` + custom CA cert), single-hop SSH tunnels with `known_hosts` verification, read-only mode, TCP keepalives, and bounded command timeouts with automatic reconnect.
- **Query Log & Persistent Query History:** Collapsible, drag-resizable bottom drawer (`⌘J`) with live session query logs plus persistent, searchable, pinnable query history across restarts.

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
