# dbtinker v1 — Design Document

**Date:** 2026-12-05
**Status:** Ready for user approval (builder-reviewed)

---

## 1. Intent & The Why

`dbtinker` is an open-source, cross-platform desktop database client inspired by [DB Atelier](https://dbatelier.app/features/).

Existing database clients force an uncomfortable trade-off:
- Commercial modern clients like DB Atelier feel clean, fast, and lightweight, but gate basic daily-driver use (more than 3 connections or 3 tabs) behind paid plans.
- Established open-source clients like DBeaver are feature-rich but heavy, visually cluttered, and overly complex for day-to-day browsing and querying.

`dbtinker` exists to deliver a **genuinely lightweight, clean, uncluttered, open-source** desktop client with no paywalls and no artificial limits.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals (v1 — Daily-Driver Core)
- **Lightweight cross-platform desktop app** running on macOS (Apple Silicon & Intel), Windows, and Linux.
- **Unlimited connections & tabs**, with multiple database connections open simultaneously and instant switching.
- **Three built-in database engines:** PostgreSQL, MySQL/MariaDB, and SQLite.
- **Secure connection management:** SSL/TLS support, single-hop SSH tunnels (private key or password), OS keychain credential storage (with memory-only prompt fallback), optional environment color tags, and a Read-Only connection toggle.
- **Clean, low-chrome workspace:** Collapsible Schema Browser (schemas/databases, tables, views, functions, saved queries), arbitrary horizontal/vertical resizable split panes with draggable tabs, workspace & scratchpad restore on relaunch (lazy-reconnect), global `Cmd+K` Command Palette, and light/dark themes following the OS.
- **Read-only Structure & Definition inspection:** Quiet `Data | Structure` toggle on table/view tabs (columns, types, defaults, indexes, constraints/FKs) and read-only SQL definition viewer for functions and views.
- **Fast SQL Editor:** Stateful per-tab database sessions, dialect-aware syntax highlighting, schema-aware autocomplete, run-selection/statement-at-cursor or multi-statement script, query cancellation, execution timing & row counts, and local saved queries.
- **Fast Virtualized Data Grid:** Server-side pagination, filtering, multi-column sorting, **staged inline editing** (cell edits, row inserts, row deletes with exact SQL preview and transactional Commit/Discard), Foreign Key Quick Peek, and streaming CSV/JSON/SQL export.

### Non-Goals (Deferred Past v1)
To keep v1 focused, clean, and shippable, the following DB Atelier features are explicitly deferred to later phases:
- Editable Schema / Table DDL & Foreign Key structure editor (v1 inspection is strictly read-only)
- Auto-generated ERD diagram viewer
- Visual Query Builder
- Opt-in AI tab completion and inline natural-language instructions
- MCP server
- Extension / plugin SDK
- SQL Server (MSSQL) and cloud-provider OAuth wizards (standard PostgreSQL URLs/SSL for Neon, Supabase, etc. work out of the box)
- CSV/JSON data import
- Multi-jump SSH (`ProxyJump` bastion chains)
- Custom encrypted local vault / master-password store (OS keychain or memory-only prompt-on-connect only)
- User accounts, cloud sync, or team sharing

### Anti-Goals (Failure Conditions)
Even if all features technically work, `dbtinker` fails if it:
1. **Feels heavy or cluttered:** Dense nested toolbars, modal wizards for common tasks, slow startup, or Electron/JVM-level idle memory usage.
2. **Freezes on real databases:** Loading unbounded tables or query results into WebView memory, or blocking the UI thread during query execution, schema introspection, or large exports.
3. **Makes accidental writes easy:** Silently committing inline edits on cell blur, or relying solely on UI hiding to enforce Read-Only connections.
4. **Leaks secrets or phones home:** Writing passwords/passphrases in plaintext on disk, or emitting telemetry/analytics.

---

## 3. Constraints

- **Target platforms:** macOS, Windows, Linux.
- **License:** MIT *(our call — user can override before repo init)*.
- **Privacy & offline-first:** Zero telemetry, zero external network traffic other than user-configured database and SSH endpoints.
- **Local dev environment (verified):** Node 24 / pnpm 12, Rust 1.100 / Cargo, Docker 29 (available for real Postgres/MySQL integration tests).

---

## 4. Approaches Considered

Three cross-platform desktop architectures were evaluated. (Per-OS native UIs were dropped because maintaining three UI codebases kills open-source velocity; JVM stacks were dropped for memory/startup heaviness; pure-Rust GUI toolkits like GPUI/egui were dropped because building a rich SQL editor, split-pane dock, and spreadsheet grid from scratch delays v1 dramatically.)

All three approaches share a modern web UI layer (**React + TypeScript**, **CodeMirror 6** for SQL editing, **TanStack Virtual** for grid virtualization) and differ in shell and backend:

| Approach | Summary | Trade-offs |
|---|---|---|
| **1. Tauri v2 (Rust backend + TS UI)** *(Selected)* | Native OS webview (WKWebView / WebView2 / WebKitGTK) + Rust async backend (`tokio-postgres`, `mysql_async`, `rusqlite`, `russh`, `keyring`). | Tiny installer (~10–20 MB), low RAM (~50–80 MB), fast startup, strong desktop plugin/updater ecosystem, clean Rust driver traits for future engines/MCP. Trades off two languages across an IPC boundary, slower Rust compiles, and minor cross-OS webview rendering differences. |
| **2. Wails (Go backend + TS UI)** | Native OS webview + Go backend (`pgx`, `go-sql-driver/mysql`, `modernc.org/sqlite`, `x/crypto/ssh`, `go-keyring`). | Similar small footprint with faster backend compiles and easier OSS contributor onboarding, but smaller desktop plugin/ecosystem maturity than Tauri v2. |
| **3. Electron (Node/TS backend + TS UI)** | Bundled Chromium + Node (`pg`, `mysql2`, `better-sqlite3`, `ssh2`). | Single language and pixel-identical rendering everywhere, but ~100–150 MB bundle and ~200–350 MB baseline RAM — directly undermining the lightweight goal. |

**Decision:** User selected **Approach 1: Tauri v2**.

---

## 5. Product & UX Design

### 5.1 Workspace Layout & Session Persistence

Minimal chrome, three main regions, plus the global `Cmd+K` Command Palette overlay:

```text
+------------------------------------------------------------------------------+
| [● prod-db ▼] [● local-pg] [+ Connect]             [Cmd+K Search...] [☀/☾]  |
|============================= (subtle env color bar) =========================|
+------------------+-----------------------------------+-----------------------+
| Filter tables... | [users ×] [orders ×] [+ SQL]  [◫] | [query_1.sql ×]   [◫] |
|                  |-----------------------------------+-----------------------|
| ▾ public         | [Data | Structure] Filter: [...]  | SELECT u.id, u.email  |
|   ⊞ users        |-----------------------------------| FROM users u          |
|   ⊞ orders       | id | email      | org_id   | ...  | WHERE u.active = true |
|   ⊞ products     | 1  | a@acme.io  | 42 [↗]   | ...  | LIMIT 50;             |
|   ◫ active_users | 2* | b@acme.io* | 42 [↗]   | ...  |-----------------------|
|   ƒ calc_total   | 3  | NULL       | 17 [↗]   | ...  | [▶ Run ⌘↵] [IN TX] 14m|
|                  |                                   | [Result 1] [Messages] |
| ▾ Saved Queries  |                                   | id | email            |
|   ≡ revenue.sql  |-----------------------------------| 1  | a@acme.io        |
|                  | 1-100 of 4,210  [< 1/43 >] [Exp]  | 2  | b@acme.io        |
|                  |-----------------------------------|                       |
| [↻ Refresh]      | ● 1 pending edit [Preview SQL] [Discard] [Commit ⌘S]      |
+------------------+-----------------------------------+-----------------------+
```

- **Top connection strip:** Shows open connections as compact tabs/pills with optional environment color dots (e.g., red for Prod, green for Local) and a Read-Only lock icon when active. Clicking switches the sidebar's active connection without closing any open tabs or disconnecting others.
- **Collapsible Schema Browser (`Cmd+B`):** Filter input at top, tree grouped by schema (PostgreSQL), database (MySQL), or main/attached (SQLite) → Tables, Views, Functions, plus Saved Queries.
  - Clicking a **Table** or **View** opens or focuses a Table tab in the active pane.
  - Clicking a **Function** opens a read-only Definition tab showing its formatted SQL source *(user decision)*.
- **Split-Pane Workspace:** Recursive binary split layout (arbitrary horizontal and vertical splits with draggable dividers). Each pane owns a tab strip supporting drag-to-reorder within a pane and drag-to-move across panes. Every tab shows a subtle color dot identifying which connection it belongs to.
- **Workspace & Scratchpad Restore *(user decision)*:**
  - On exit (and debounced on change), the split-pane tree, open tab descriptors, active tab/pane IDs, and unsaved SQL scratchpad buffers are persisted to `workspace.json` in `app_data_dir`.
  - On relaunch, tabs restore immediately in a **disconnected / lazy-reconnect** state so startup stays instant and never fires OS keychain or SSH prompts automatically. Clicking a restored tab's **Reconnect** action (or running a query in a restored SQL tab) connects its profile on demand.
  - Quitting the app (`onCloseRequested`) or closing a tab with uncommitted staged edits or an open SQL transaction prompts to confirm *(our call)*.
- **Command Palette (`Cmd+K` / `Ctrl+K`):** Fuzzy-searches tables, views, functions, saved queries, open/saved connections, and workspace actions (New Query Tab, Split Right, Split Down, Toggle Sidebar, Toggle Theme, Refresh Schema).

### 5.2 Connections, SSH, SSL & Security

- **Profile storage *(our call)*:** Non-secret connection metadata is stored locally in `connections.json` under Tauri's `app_config_dir`.
- **Credential handling *(our call)*:**
  - Connection profiles have a `"Save password in OS keychain"` toggle (enabled by default when OS keychain is available). Saved secrets (DB password, SSH password, SSH private key passphrase) are stored exclusively in the OS keychain via `keyring`, keyed by `dbtinker:<profile_uuid>:<secret_type>` — never written to disk in plaintext.
  - If the user opts out of saving a secret, or if the OS keychain daemon is unavailable at runtime (e.g., minimal Linux desktop environments without Secret Service), `dbtinker` falls back cleanly to an **in-memory prompt-on-connect** dialog. Prompted secrets live only in RAM for the active connection lifetime and are cleared on disconnect/exit.
- **Connection fields by engine:**
  - **PostgreSQL:** Name, host, port (default `5432`), database, username, password, SSL mode (`disable`, `prefer`, `require`, `verify-ca`, `verify-full`, optional custom CA cert file), optional SSH tunnel, environment label/color, Read-Only flag. Supports pasting a `postgres://` URI to prefill fields *(our call)*.
  - **MySQL / MariaDB:** Name, host, port (default `3306`), database, username, password, SSL mode (`disabled`, `preferred`, `required`, `verify-ca`, `verify-identity`, optional CA cert), optional SSH tunnel, environment label/color, Read-Only flag. Supports `mysql://` URI prefill *(our call)*.
  - **SQLite:** Name, file path (native file picker), environment label/color, Read-Only flag.
- **Single-hop SSH tunnels:** Host, port (default `22`), username, auth method (private key file + optional passphrase, or password). Connecting opens a local TCP forwarder on `127.0.0.1:0` (ephemeral port) via `russh`, routes the DB driver through it, and tears it down automatically on disconnect or app exit.
- **Host key verification *(our call)*:** Verify SSH server host keys against `~/.ssh/known_hosts`; on unknown host key, prompt the user with the fingerprint (trust once / trust & save to `known_hosts` / cancel) rather than silently disabling verification.
- **Connection testing:** "Test Connection" runs a real handshake (including SSH tunnel if configured) and returns actionable error messages (distinguishing SSH auth, TLS cert, network timeout, and DB auth failures).
- **Read-Only enforcement:** Enforced in both UI and Rust backend:
  - UI hides/disables inline editing controls and shows a subtle lock badge.
  - Rust backend rejects `commit_staged_changes` for read-only connections.
  - SQLite opens with `SQLITE_OPEN_READ_ONLY`.
  - PostgreSQL sets `default_transaction_read_only = on` on the session; MySQL sets `SET SESSION TRANSACTION READ ONLY` *(our call)* so even raw SQL mutations in stateful SQL Editor tabs are blocked by the database engine itself.

### 5.3 Data Grid, Read-Only Structure & Staged Inline Editing

- **Data | Structure Toggle *(user decision)*:**
  - Each Table/View tab includes a clean segmented toggle in its header: **Data** (default) and **Structure** (read-only).
  - **Structure view** displays:
    - Columns table (name, data type, nullable, default expression, PK/FK badges, comment)
    - Indexes list (name, columns, unique/primary flag, type)
    - Foreign Keys & Constraints list (name, columns → referenced table/columns, `ON DELETE` / `ON UPDATE` rules, check constraints)
    - Raw `CREATE TABLE` / `CREATE VIEW` DDL preview (with a one-click Copy SQL button).
  - Clicking a **Function** in the Schema Browser or `Cmd+K` opens a lightweight read-only **Definition tab** displaying its signature and SQL source (`pg_get_functiondef`, `SHOW CREATE FUNCTION`, etc.) with Copy and "Open in SQL Editor" actions.
- **Server-side pagination *(our call)*:** Loads 100 rows per page by default (configurable: 50 / 100 / 500 / 1000) via `LIMIT`/`OFFSET`. Total row count uses exact `COUNT(*)` for filtered views and small tables, or fast catalog estimates (`reltuples` / `TABLE_ROWS`) above a configurable threshold *(builder detail)* so opening multi-million-row tables stays instant.
- **Virtualization:** Both rows and columns are virtualized via `@tanstack/react-virtual`.
- **Filtering & Sorting:**
  - Quick filter bar supporting structured conditions (`column`, operator `=`, `!=`, `>`, `>=`, `<`, `<=`, `LIKE`/`ILIKE`, `IS NULL`, `IS NOT NULL`, `IN`, value) combined with `AND`, plus a toggle to type a raw `WHERE` clause directly.
  - Multi-column sorting via clicking column headers (`Shift+Click` adds secondary/tertiary sort columns).
- **Cell display & inspection *(our call)*:**
  - Distinct visual treatments for `NULL` (muted italic badge), empty string `""`, booleans, monospace right-aligned numbers, and `<binary N bytes>`.
  - Values exceeding a display preview threshold (e.g., 10 KB for long text/JSON) are truncated in the page payload with an `is_truncated` flag; opening the cell inspector popover fetches the full value on demand (by table PK for Data Grid tabs, or from the Rust result buffer for SQL Editor tabs).
  - Double-clicking or pressing `Enter` on an editable cell opens inline edit (or a multiline/JSON popover editor for long/JSON values); `Set NULL` is available via shortcut/context menu.
- **Staged Changes Workflow *(user decision)*:**
  - Edits, inserted rows (`+ Add Row`), and marked-for-deletion rows are buffered in client-side tab state and highlighted visually (modified cell accent, inserted row tint, deleted row strikethrough).
  - Whenever pending changes > 0, a compact bottom action bar appears: `N pending changes · [Preview SQL] [Discard] [Commit ⌘S]`.
  - **SQL Preview:** Calls backend `preview_staged_changes` so the exact dialect-quoted SQL statements shown in the preview modal are generated by the same Rust code that executes them.
  - **Commit (`Cmd+S`):** Backend executes all staged `DELETE`/`UPDATE`/`INSERT` statements inside a single database transaction (`BEGIN ... COMMIT`), rolling back atomically on any error and returning the database error message without wiping the user's staged edits so they can fix and retry. On success, clears staged state and refreshes the current page.
  - **Tables without a Primary Key & Views *(our call)*:** Cannot safely address individual rows for `UPDATE`/`DELETE`. Views and PostgreSQL/MySQL tables with no primary key (and SQLite `WITHOUT ROWID` tables with no PK) disable inline editing with a quiet `"Read-only (no primary key)"` or `"Read-only (view)"` badge; browsing, filtering, sorting, structure inspection, and exporting remain fully available. (Standard SQLite tables fall back to `_rowid_` when no explicit PK exists.)
  - **Unsaved edits guard:** Changing page, filter, sort, or closing a dirty tab prompts to Commit or Discard staged changes first.
- **Foreign Key Quick Peek:**
  - Schema introspection records foreign key constraints for each table.
  - Cells on FK columns (when non-null) display a subtle arrow badge on hover/focus.
  - Clicking the badge queries the referenced table by its target key and displays the referenced row as a clean key-value popover, with an **"Open table filtered"** action that opens/focuses the referenced table tab filtered to that row.
- **Export (CSV / JSON / SQL `INSERT`):**
  - **From Table tabs:** Export modal chooses format (`CSV`, `JSON`, or `SQL INSERT`), scope (`Current page`, `Current filtered result`, or `Full table`), and destination via native OS Save dialog. Rust streams rows in chunks directly to disk with progress events and a Cancel button — never buffering full tables in WebView memory.
  - **From SQL Editor result tabs *(our call)*:** Exports the fetched rows directly from the tab's Rust result buffer (never re-executing potentially slow or non-idempotent SQL like `INSERT ... RETURNING *`).

### 5.4 SQL Editor, Stateful Sessions & Saved Queries

- **Stateful Per-Tab Sessions *(user decision)*:**
  - Each SQL Editor tab lazily acquires its own pinned database session (`session_id`) upon first query execution, separate from the connection's shared pool (used by Data Grid, schema introspection, FK peek, and streaming table exports) so a slow query or open transaction never blocks browsing.
  - Because the session is pinned per tab, sequential `Cmd+Enter` workflows (`BEGIN;` → `UPDATE ...;` → `SELECT ...;` → `ROLLBACK;`, `CREATE TEMP TABLE`, `SET search_path`, MySQL `USE db`) persist naturally across runs.
  - The editor status bar tracks and displays the session's transaction state (e.g., an amber `IN TRANSACTION` pill with quick `Commit` / `Rollback` buttons when a transaction is open). Closing a tab or quitting with an active transaction warns the user and rolls back/closes the pinned session cleanly on confirmation.
  - A subtle "Reset session" action lets the user drop and recreate the pinned session if needed (and frees the DB connection when switching a tab's target connection).
- **Editor:** CodeMirror 6 configured per tab with the connection's SQL dialect (PostgreSQL, MySQL, SQLite), syntax highlighting, bracket matching, and schema-aware autocomplete (schemas, tables, views, columns, and table aliases populated from the connection's cached schema metadata).
- **Execution & Multi-Statement Semantics *(our call)*:**
  - `Cmd+Enter` / `Ctrl+Enter`: executes the selected text if non-empty, otherwise parses and runs the single statement at the cursor.
  - `Cmd+Shift+Enter` / `Ctrl+Shift+Enter`: splits the buffer into statements using a **dialect-aware Rust SQL splitter** (correctly handling single/double-quoted strings, `--` and `/* */` comments, Postgres `$$dollar-quoted$$` blocks, and MySQL routine bodies) and executes them sequentially in autocommit mode (respecting any explicit `BEGIN`/`COMMIT` written by the user; never wrapping arbitrary scripts in an implicit transaction).
  - **Error handling:** Stops immediately on the first failing statement and reports the error (highlighting the error line/offset when reported by the database) alongside results of any prior statements that succeeded.
  - **Multi-result display:** Result pane shows compact sub-tabs (`Result 1`, `Result 2`, ... for statements returning rows, plus a `Messages` tab listing every executed statement's timing, row count/affected count, or error).
  - **Ad-hoc row cap & Rust result buffer *(our call)*:** Each statement's grid result is capped at **1,000 rows** by default (with a clear truncation banner and a one-click option to re-run with a higher cap up to 10,000 rows, or add `LIMIT`). The Rust backend keeps a bounded per-tab result buffer (`query_result_id`) holding the fetched rows' full untruncated cell values in memory (dropped immediately on re-run or tab close), powering both **truncated cell inspection** and **safe CSV/JSON/SQL export** without ever re-running the user's SQL.
  - **Cancellation:** Running queries display an inline elapsed timer and a **Cancel** button (`Esc`) triggering engine-native cancellation (PostgreSQL cancel token, MySQL `KILL QUERY` via side-channel connection, SQLite `InterruptHandle`).
- **Saved Queries *(our call)*:** Stored locally in `saved_queries.json` under Tauri's `app_data_dir` (id, title, sql, optional `connection_id` scope, updated timestamp). Accessible from the Schema Browser sidebar and `Cmd+K`.

---

## 6. Technical Architecture (Tauri v2)

### 6.1 Repository Layout

```text
dbtinker/
├── package.json              # Frontend scripts & deps (pnpm)
├── index.html
├── vite.config.ts
├── src/                      # React + TypeScript frontend
│   ├── main.tsx
│   ├── App.tsx
│   ├── lib/
│   │   ├── ipc.ts            # Typed wrappers over Tauri invoke() & listen()
│   │   └── themes.ts         # Light/dark theme sync with OS
│   ├── state/
│   │   ├── connections.ts    # Open connections, schema caches
│   │   ├── workspace.ts      # Binary split-pane tree, tabs, lazy restore, active pane
│   │   └── staged-edits.ts   # Per-tab staged edits state machine
│   └── components/
│       ├── ConnectionBar/
│       ├── ConnectionModal/  # Profile editor, URI prefill, prompt-on-connect dialog
│       ├── SchemaSidebar/
│       ├── SplitWorkspace/
│       ├── DataGrid/         # Virtualized grid, filter bar, Structure view, FK popover, staged bar
│       ├── DefinitionView/   # Read-only Function / View DDL viewer
│       ├── SqlEditor/        # CodeMirror 6 wrapper, schema autocomplete, multi-result pane
│       └── CommandPalette/
└── src-tauri/                # Rust backend (Tauri v2)
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── main.rs
        ├── lib.rs            # App setup, state registration, close guard, command handlers
        ├── error.rs          # Typed serializable AppError
        ├── types.rs          # Shared DTOs (CellValue, SchemaTree, TableStructure, etc.)
        ├── drivers/
        │   ├── mod.rs        # DatabaseDriver + SqlSession traits & connection registry
        │   ├── postgres.rs   # tokio-postgres + rustls (shared pool + pinned SQL sessions)
        │   ├── mysql.rs      # mysql_async + TLS (shared pool + pinned SQL sessions)
        │   └── sqlite.rs     # rusqlite worker threads (shared reader/writer + pinned SQL sessions)
        ├── ssh/
        │   └── mod.rs        # russh local port forwarder & known_hosts verification
        ├── keychain/
        │   └── mod.rs        # OS keychain wrapper (keyring) + graceful unavailable detection
        ├── storage/
        │   └── mod.rs        # connections.json, saved_queries.json, workspace.json persistence
        ├── sql/
        │   ├── mod.rs        # Dialect quoting, filter/sort builder
        │   ├── split.rs      # Dialect-aware SQL statement splitter & cursor statement finder
        │   └── dml.rs        # Staged-change SQL generator & transactional executor
        ├── export/
        │   └── mod.rs        # Streaming CSV / JSON / SQL INSERT writers (DB stream & result buffer)
        └── commands/         # Tauri #[tauri::command] entry points
```

### 6.2 Core Rust Abstractions

#### `DatabaseDriver` & `SqlSession` Traits
Every database engine implements two clean async traits so adding engines (e.g., SQL Server) or future extensions/MCP tools requires zero frontend driver logic:

1. **`DatabaseDriver`** (backed by a small shared pool per active connection for non-blocking browsing):
   - `introspect_schema() -> SchemaTree` (schemas/databases, tables, views, functions, columns, PKs, FKs)
   - `get_table_structure(schema, table) -> TableStructure` (columns, types, defaults, indexes, constraints, FKs, DDL)
   - `get_object_definition(kind, schema, name) -> ObjectDefinition` (function/view SQL source)
   - `fetch_table_page(req: TablePageRequest) -> TablePage`
   - `fetch_table_cell_value(req: TableCellFetchRequest) -> CellValue` (for truncated large text/JSON cells)
   - `peek_foreign_key(req: FkPeekRequest) -> Option<RowRecord>`
   - `preview_staged_changes(ops: Vec<StagedOp>) -> Vec<String>`
   - `commit_staged_changes(ops: Vec<StagedOp>) -> CommitSummary`
   - `stream_table_export(req: TableExportRequest, progress_cb) -> ExportSummary`
   - `open_sql_session(session_id: SessionId) -> Box<dyn SqlSession>`
   - `disconnect() -> ()` (closes pool, all pinned sessions, and any SSH tunnel)

2. **`SqlSession`** (one pinned connection per active SQL Editor tab, lazily acquired on first run):
   - `execute_statements(exec_id: ExecId, statements: Vec<String>, row_limit: usize) -> ExecutionBatchResult` (returns per-statement result handles, capped preview rows, timing, affected counts, errors, and updated `in_transaction: bool` state)
   - `cancel_execution(exec_id: ExecId) -> ()`
   - `fetch_buffered_cell(result_id, row_idx, col_idx) -> CellValue` (untruncated cell from bounded Rust result buffer)
   - `export_buffered_result(result_id, format, dest_path) -> ExportSummary`
   - `close() -> ()` (rolls back any open transaction and drops result buffers)

#### Lossless `CellValue` Representation
JavaScript `number` loses precision above `2^53 - 1`, which silently corrupts 64-bit integer IDs (`BIGINT`) and financial `DECIMAL`/`NUMERIC` values if serialized naively. All cell values cross the Tauri IPC boundary as a tagged union:
- `Null`
- `Bool(bool)`
- `Int(String)` — exact decimal string for integers (preserves `i64`/`u64` safely)
- `Float(f64)`
- `Decimal(String)` — exact string for `NUMERIC`/`DECIMAL`
- `Text { value: String, truncated: bool, byte_len: usize }`
- `Json { value: String, truncated: bool, byte_len: usize }`
- `Temporal(String)` — ISO-formatted date/time/timestamp
- `Binary { byte_len: usize, preview_hex: String }`

#### Staged-Edit Targeting & Safety
Every `StagedOp` uses the table's primary key values (captured verbatim from the loaded `CellValue` row snapshot) as the `WHERE` predicate for `UPDATE` and `DELETE`:
- `preview_staged_changes` returns human-readable SQL with dialect-correct identifier quoting and literal formatting.
- `commit_staged_changes` executes parameterized statements inside a single transaction (`BEGIN ... COMMIT`) on one connection, rolling back on any failure. Drivers verify affected row count == 1 per single-row `UPDATE`/`DELETE` op so concurrent row deletion doesn't silently succeed as a no-op *(our call)*.

### 6.3 Testing & Verification Strategy

- **Rust unit tests:** Dialect identifier quoting & escaping, dialect-aware SQL statement splitting (including Postgres `$$` dollar-quoting, comments, strings), filter/sort SQL generation (injection safety via bound parameters), staged-change DML preview & execution logic, `CellValue` JSON serialization round-trips, Read-Only guard checks, bounded result buffer eviction.
- **Rust integration tests:**
  - SQLite: temporary file DBs covering full lifecycle (schema introspection, table structure/DDL, pagination, filter/sort, staged insert/update/delete + rollback on constraint error, FK peek, stateful `BEGIN`/`ROLLBACK` SQL sessions, multi-statement stop-on-error, read-only enforcement, query cancel, CSV/JSON/SQL export).
  - PostgreSQL & MySQL: Docker-backed integration test suite verifying real wire-protocol behavior, `BIGINT`/`NUMERIC`/`JSONB`/`BYTEA` fidelity, SSL/TLS, `get_table_structure` & function definitions, stateful transactions, session-level `READ ONLY` enforcement, and query cancellation.
- **Frontend tests (Vitest):** Binary split-pane tree mutations (split, resize, close, drag tab across panes), workspace serialization/restore in lazy-reconnect state, staged-edit dirty state machine, Command Palette fuzzy matching.

---

## 7. Ownership of Decisions

### Decided by User
- Open-source alternative to DB Atelier, prioritizing simplicity, cleanliness, and lightweight performance over feature bloat.
- Cross-platform desktop target (macOS, Windows, Linux).
- Architecture: **Tauri v2** (Rust backend + React/TypeScript frontend).
- v1 scope: PostgreSQL, MySQL/MariaDB, SQLite; SSL & SSH tunnels; OS keychain; schema browser; tabbed + split-pane workspace; `Cmd+K` command palette; SQL editor with schema-aware autocomplete; virtualized data grid with filter, sort, staged inline editing + SQL preview, FK quick peek, and CSV/JSON/SQL export.
- Deferred past v1: editable schema/FK editor, ERD generator, visual query builder, AI completion, MCP server, extensions.
- Editing model: Staged changes with SQL preview, Commit/Discard, environment color tags, and Read-Only connection toggle.
- SQL Editor sessions: Stateful per-tab DB sessions (preserving `BEGIN`/`ROLLBACK`, temp tables, `SET search_path`/`USE db` across runs).
- Structure inspection: Read-only `Data | Structure` toggle on table/view tabs and read-only SQL definition viewer for functions/views.
- Workspace restore: Restore split layout, open tabs, and unsaved SQL scratchpads on relaunch in a disconnected / lazy-reconnect state.

### Proposed Defaults (Our Calls — Correct If Needed)
- **License:** MIT.
- **Themes:** Light and dark modes following OS preference, with manual toggle.
- **SSH tunnels:** Single-hop (private key or password) with `~/.ssh/known_hosts` host key verification + interactive trust prompt.
- **Connection URI prefill:** Paste `postgres://` or `mysql://` URLs to populate fields.
- **Keychain fallback:** Optional `"Save password in OS keychain"` toggle; when unchecked or when OS keychain is unavailable (e.g., minimal Linux WMs), falls back to in-memory prompt-on-connect (never writes plaintext secrets to disk; no custom encrypted vault in v1).
- **Read-Only enforcement:** Enforced in Rust backend + engine-level read-only sessions (`default_transaction_read_only = on` on Postgres, `SET SESSION TRANSACTION READ ONLY` on MySQL, `SQLITE_OPEN_READ_ONLY` on SQLite).
- **Tables without Primary Keys & Views:** Browse/filter/structure/export allowed, inline cell editing disabled with a quiet badge (SQLite falls back to `_rowid_`).
- **Pagination & large cells:** 100 rows/page default; large text/JSON (>10 KB) truncated in page fetches and loaded on demand in cell inspector.
- **Ad-hoc SQL result cap & buffer:** 1,000 rows default display cap (expandable up to 10,000) backed by a bounded per-tab Rust result buffer so cell inspection and result export work safely without re-executing SQL.
- **Multi-statement execution (`Cmd+Shift+Enter`):** Dialect-aware Rust statement splitter (handles `$$` dollar quotes, comments, strings), sequential autocommit execution, stop on first error, multi-result sub-tabs + `Messages` execution log.
- **Row-mutation & quit safety:** Assert affected rows == 1 on single-row `UPDATE`/`DELETE` commits (rolling back on mismatch); prompt before closing tabs or quitting with uncommitted staged edits or open SQL transactions.
- **Storage locations:** `connections.json` in `app_config_dir`; `saved_queries.json` and `workspace.json` in `app_data_dir`.

### Left to the Builder
- Exact Rust crate versions and pool sizing / TLS library specifics (`rustls` vs `native-tls` where custom CA certs require it).
- Exact Tailwind CSS component styling tokens, icon set (e.g., Lucide), and accessible UI primitive library (Radix / Base UI).
- Exact CodeMirror 6 autocomplete ranking heuristics and exact catalog SQL queries per engine.
- Tauri v2 capability permissions manifest (`src-tauri/capabilities/`), bundling config, and CI build matrix.
- Exact large-table row-count estimation threshold, truncation preview byte limit, and streaming export chunk size.
