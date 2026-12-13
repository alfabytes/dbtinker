# Changelog

All notable changes to **dbtinker** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-13

Initial public open-source release of **dbtinker** — a lightweight, cross-platform desktop database client built with Tauri v2, Rust, and React.

### Supported Database Engines
- **PostgreSQL** — schemas, tables, views, functions, foreign keys, indexes, `EXPLAIN`, server monitor, and SQL dumps.
- **MySQL / MariaDB** — full browsing, inline editing, structure inspection, `EXPLAIN`, server monitor, and SQL dumps.
- **SQLite** — embedded local files and `:memory:` databases with bundled `rusqlite`.
- **DuckDB** — embedded `.duckdb` files and `:memory:` analytics, primary-key inline editing, and one-click `Query File` for `.parquet`, `.csv`, and `.json`.
- **Redis / Valkey** — non-blocking `SCAN` keyspace explorer (`:` namespace tree + flat view), auto-decoders (**Gzip**, **Zlib**, **Snappy**, **MessagePack**, **Base64-JSON**), folder bulk delete (`SCAN` + `UNLINK`), TTL editing, Server Info dashboard, live **Pub/Sub** listener/publisher, and multi-line Command Console.
- **MongoDB** — `mongodb://` and `mongodb+srv://` connections, JSON & Table document views, Extended JSON filters/sorting, inline CRUD, index viewer, stage-by-stage **Aggregation Pipeline Builder**, and JSON Command Console.

### Workspace & Data Grid
- Multi-connection workspace rail to keep multiple databases open side by side in a single window.
- Collapsible saved connection folders and secret-free JSON profile import/export.
- Virtualized data grid with drag-and-drop column reordering, column resizing, hide/show & sticky pin columns, zebra striping, and selection quick-stats (`Count` / `Sum` / `Avg` / `Min` / `Max` / `Nulls`).
- Structured and raw `WHERE` filtering, **Row Inspector** side drawer with pretty JSON & long-text editing, FK quick-peek, and staged inline edits with SQL preview (`⌘S` to commit).
- Multi-row **Copy As** (CSV, JSON, SQL `INSERT`, Markdown Table, TSV), **CSV / JSON Import**, and streaming export.

### SQL Editor, Schema Tools & Analytics
- CodeMirror 6 SQL editor with dialect-aware schema autocompletion, SQL formatting (`⌘⇧F`), `.sql` file loader, and named parameter prompts (`:param`, `{{var}}`).
- **Quick Charts** (`Table | Chart` toggle with Bar, Line, Area, and Pie charts + SVG export).
- **Visual `EXPLAIN` Plan Viewer** with execution tree breakdown and bottleneck warnings.
- **Schema Diff** with generated migration SQL, multi-table **SQL Dump**, and interactive **Schema ER Diagram** (1-hop focus mode, Keys-Only view, SVG export).
- **Local-First AI Query Assistant (`⌘I`)** supporting local **Ollama** or BYOK OpenAI, Anthropic, and Gemini (sends schema metadata only; API keys stored exclusively in OS Keychain) with one-click **Fix Error** and **Optimize**.

### Operations, Security & Polish
- **Server Monitor** tab for active queries/processes (with cancel/kill) and table/index storage size breakdowns.
- **Settings (`⌘,`)** for dynamic accent color theming, editor font size, default row limits, UTC/local timestamps, and AI provider settings, plus a searchable **Keyboard Shortcuts (`⌘/`)** modal.
- **Smarter `⌘K` Command Palette** searching tables, views, columns, Redis keys, MongoDB collections, saved queries, databases, and actions.
- Collapsible, drag-resizable **Query Log & Persistent Query History** drawer (`⌘J`).
- OS Keychain secret storage (passwords never written to disk), red `PROD` safety guard, TLS (`disable` / `prefer` / `require` / `verify-ca` / `verify-full` + custom CA), single-hop SSH tunnels with `known_hosts` verification, read-only mode, TCP keepalives, bounded timeouts with auto-reconnect, and GitHub Releases update checker.
