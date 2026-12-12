# Beekeeper-Inspired Workspace Polish Implementation Plan

> **For agentic workers:** Follow TDD (write/update failing tests first, implement cleanly, run verification) and keep commits atomic per task.

**Goal:** Add Beekeeper-style optional database listing and in-place sidebar switching (PostgreSQL & MySQL), redesign `StructureView` into a clean read-only tabbed view (`Columns | Indexes | Relations | Constraints | DDL`), remove `+ Connect` from the connected `ConnectionBar`, and remove `Raw WHERE` from `FilterBar`.

**Architecture:**
- **Rust backend:** Extend `DatabaseDriver` with `current_database()`, `list_databases()`, and `switch_database(&str)` implemented inside `PostgresDriver`, `MysqlDriver`, and `SqliteDriver` so switching reuses live SSH tunnels and in-memory credentials and verifies the target database before mutating state. Scope MySQL `introspect_schema()` to the active database (`SELECT DATABASE()`). Expose `list_databases` and `switch_database` Tauri commands via `ConnectionRegistry`.
- **React frontend:** Add `databasesCache`, `refreshDatabases`, and `switchDatabase` to `useConnectionsStore`; wire guarded database switching in `App.tsx` (confirming on staged edits / open transactions, closing table/definition tabs on success, resetting SQL session bindings); add Beekeeper-style database `<Select>` + Refresh button in `SchemaSidebar`; remove `+ Connect` from `ConnectionBar` (moving `Manage connections…` into `•••`); redesign `StructureView` with horizontal sub-tabs, column filter, Refresh, and shadcn-styled tables; strip `Raw WHERE` from `FilterBar` and `DataGridTab`.

**Tech Stack:** Rust (`tokio`, `tokio-postgres`, `mysql_async`, `rusqlite`, Tauri v2), React 19, TypeScript, Zustand, Tailwind CSS v4, shadcn/ui + Radix primitives, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-12-beekeeper-workspace-polish-design.md`

---

### Task 1: Rust Backend — Database Listing, Initial Resolution & In-Place Switching

**Files:**
- Modify: `src-tauri/src/drivers/network.rs`
- Modify: `src-tauri/src/drivers/mod.rs`
- Modify: `src-tauri/src/drivers/sqlite.rs`
- Modify: `src-tauri/src/drivers/postgres.rs`
- Modify: `src-tauri/src/drivers/mysql.rs`
- Modify: `src-tauri/src/commands/connections.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/tests/docker_drivers_integration.rs`

**Steps:**
1. **Add `Sessions::drain()` in `src-tauri/src/drivers/network.rs`**
   - Add `pub(super) fn drain(&self) -> Result<Vec<Arc<T>>, AppError>` that drains live `Weak<T>` entries via `std::mem::take(...)` without replacing `Some(...)` with `None`, plus a unit test verifying `register()` still succeeds after `drain()`.
2. **Extend `DatabaseDriver` & `ConnectionRegistry` in `src-tauri/src/drivers/mod.rs`**
   - Add `current_database(&self) -> Result<Option<String>, AppError>`, `list_databases(&self) -> Result<Vec<String>, AppError>`, and `switch_database(&self, database: &str) -> Result<Option<String>, AppError>` to `DatabaseDriver`.
   - Add `ConnectionRegistry::switch_database(&self, connection_id: &str, database: &str) -> Result<ActiveConnection, AppError>`:
     - Validate trimmed non-empty database name (`AppError::Validation`).
     - Look up driver and call `driver.switch_database(trimmed).await?`.
     - Acquire `connections.write()` then `sessions.write()`; verify `Arc::ptr_eq(&c.driver, &driver)` (fail cleanly if disconnected concurrently), update `meta.database = actual_db`, drain & close `RegisteredSession`s matching `connection_id`, and return the updated `ActiveConnection`.
   - Add unit tests in `drivers/mod.rs` with a mock driver covering successful switch (updates `meta.database`, closes sessions) and failed switch (preserves `meta.database` and existing sessions).
3. **Implement trait methods in `src-tauri/src/drivers/sqlite.rs`**
   - `current_database()` → `Ok(None)`
   - `list_databases()` → `Ok(Vec::new())`
   - `switch_database(_)` → `Err(AppError::Validation("SQLite connections are bound to a single file".into()))`
   - Add unit test in `sqlite.rs` asserting all three behaviors.
4. **Implement trait methods in `src-tauri/src/drivers/postgres.rs`**
   - Change `Settings.config` to `std::sync::RwLock<Config>` and `browsing_transport` to `std::sync::Mutex<tokio::task::AbortHandle>` (so `disconnect()` still aborts immediately before awaiting `browse.lock()`).
   - `current_database()` → `SELECT current_database()` returning `Option<String>`.
   - `list_databases()` → `SELECT datname FROM pg_database WHERE datistemplate = false AND datallowconn = true ORDER BY datname`.
   - `switch_database(database)`:
     - Reject empty trimmed name; check open; clone current `Config` and set `dbname(trimmed)`.
     - Open `(new_client, new_transport)` with `next_config` FIRST (reusing `self.settings.tls` and live SSH tunnel).
     - Lock `self.browse` and check `self.sessions.check_open()` (aborting `new_transport` if closed concurrently), swap `settings.config`, swap `browsing_transport` (aborting old transport), replace `*browse = Some(new_client)`, and drain/close existing `PostgresSession`s via `self.sessions.drain()?`.
     - Return `Ok(Some(trimmed.to_owned()))`.
5. **Implement trait methods & active-DB schema scoping in `src-tauri/src/drivers/mysql.rs`**
   - Wrap `(builder: OptsBuilder, opts: Opts, pool: Pool)` in `std::sync::RwLock<MysqlPoolState>` (stored with post-downgrade SSL state from `connect()`).
   - `current_database()` → `SELECT DATABASE()` returning `Option<String>`.
   - `list_databases()` → `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql','information_schema','performance_schema','sys') ORDER BY SCHEMA_NAME`.
   - `switch_database(database)`:
     - Reject empty trimmed name; check open; clone `OptsBuilder` with `.db_name(Some(trimmed.to_owned()))`, build `next_opts` & `next_pool = Pool::new(next_opts.clone())`.
     - Verify connectivity via `timed_browse(&next_pool).await` FIRST (disconnecting `next_pool` on error).
     - Check `self.sessions.check_open()` (disconnecting `next_pool` if closed concurrently), swap `MysqlPoolState`, drain & close existing `MysqlSession`s, and disconnect the old `Pool`.
     - Return `Ok(Some(trimmed.to_owned()))`.
   - Update `MysqlDriver::introspect_schema()` to query `SELECT DATABASE()`: return empty `SchemaTree` when `None`, or scope `COLUMNS` / `KEY_COLUMN_USAGE` / `TABLES` / `ROUTINES` queries to `WHERE ... = ?` for the active database.
6. **Wire Tauri commands in `src-tauri/src/commands/connections.rs` & `src-tauri/src/lib.rs`**
   - In `connect_profile`, set `database = driver.current_database().await.ok().flatten().or(profile_database)`.
   - Add `list_databases(state, connection_id)` and `switch_database(state, connection_id, database)` commands and register both in `lib.rs`.
7. **Add Docker integration tests in `src-tauri/tests/docker_drivers_integration.rs`**
   - Add tests verifying PostgreSQL and MySQL connect with `database: None`, `current_database()`, `list_databases()`, `switch_database("dbtinker_demo")`, scoped `introspect_schema()`, and failed switch preserving current connection.
8. **Verify & commit Task 1**
   - Run `cargo test --manifest-path src-tauri/Cargo.toml`
   - Run `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
   - Run targeted Docker integration test against local `dbtinker-postgres` & `dbtinker-mysql`.
   - Commit: `feat(backend): add database listing, active DB resolution, and in-place switching`

---

### Task 2: Frontend — Sidebar Database Switcher, Switch Lifecycle & Remove `+ Connect`

**Files:**
- Modify: `src/lib/ipc.ts`
- Modify: `src/state/connections.ts`
- Modify: `src/components/SchemaSidebar/SchemaSidebar.tsx`
- Modify: `src/components/ConnectionBar/ConnectionBar.tsx`
- Modify: `src/App.tsx`
- Modify: `src/index.css`
- Modify: `src/components/__tests__/app-shell.test.tsx`
- Modify: `src/components/__tests__/workspace-shell.test.tsx`

**Steps:**
1. **Update IPC & Connections Store (`src/lib/ipc.ts`, `src/state/connections.ts`)**
   - Add `listDatabases(connectionId: string): Promise<string[]>` and `switchDatabase(connectionId: string, database: string): Promise<ActiveConnection>` to `ipc`.
   - Add `databasesCache: Record<string, string[]>`, `refreshDatabases(connectionId)`, and `switchDatabase(connectionId, database)` to `useConnectionsStore` (with stale-request guards matching `refreshSchema`, and clearing `databasesCache[connectionId]` on `disconnect`).
2. **Remove `+ Connect` from `ConnectionBar` (`src/components/ConnectionBar/ConnectionBar.tsx`)**
   - Remove the `<Button className="connect-button">` element and unused `Plus` import.
   - Add `Manage connections…` inside the `•••` connection actions menu calling `onConnect`.
3. **Add Beekeeper-style Database Switcher to `SchemaSidebar` (`src/components/SchemaSidebar/SchemaSidebar.tsx`, `src/index.css`)**
   - Add optional props `databases?: string[]`, `switchingDatabase?: boolean`, `onSwitchDatabase?: (database: string) => void`.
   - For `postgres` / `mysql` connections: render top row with shadcn `<Select>` (`aria-label="Database"`, placeholder `"Select database…"`, disabled while `switchingDatabase`) and `<Button variant="outline" size="icon-xs" aria-label="Refresh schema">` beside it; render `Filter objects…` row below.
   - For `sqlite` (or disconnected): omit database `<Select>`, render `Filter objects…` with the compact `<RefreshCw />` button beside it.
   - Add empty states for MySQL with no database selected (`"Select a database above to browse objects."`) and empty loaded schema (`"No tables, views, or functions in this database."`).
   - Simplify `.sidebar-footer` to show read-only engine/database status (`postgres · dbtinker_demo`, `mysql · no database`, or `sqlite`).
4. **Wire guarded database switch in `src/App.tsx`**
   - Fetch `refreshDatabases(connection.connectionId)` on connect (when `engine !== "sqlite"`) and on `refresh()`.
   - Implement `switchDatabase(connectionId: string, database: string)`:
     - Guard with `lifecycleBusy` and skip if `database === active?.database`.
     - Lock tabs via `useStagedEditsStore.getState().lockTabsForClose(...)` and check `hasUnsavedWork` (staged edits + open/running SQL transactions).
     - Prompt `window.confirm(...)` if dirty/in-tx; abort if cancelled.
     - Call `useConnectionsStore.getState().switchDatabase(connectionId, database)`.
     - On success: clear staged edits and close all `table` / `definition` tabs for `connectionId`; reset `sessionId: undefined, inTransaction: false` on `sql` tabs for `connectionId`; refresh schema and flush workspace.
     - On error: keep tabs untouched and call `report(error)`.
   - Pass `databases`, `switchingDatabase`, and `onSwitchDatabase` to `SchemaSidebar`.
5. **Update & add tests (`src/components/__tests__/app-shell.test.tsx`, `src/components/__tests__/workspace-shell.test.tsx`)**
   - Update existing test that clicked `+ Connect` in banner to use `••• → Manage connections…` and assert `+ Connect` is absent from the connected banner.
   - Add tests for:
     - Database `<Select>` rendered for Postgres/MySQL and omitted for SQLite.
     - MySQL empty-DB hint & Postgres empty-schema hint.
     - Successful database switch closes table/definition tabs, preserves SQL tab with reset session, updates active database, and refreshes schema.
     - Dirty/open-transaction confirm guard cancels switch on reject and proceeds on accept; failed IPC switch leaves tabs untouched.
6. **Verify & commit Task 2**
   - Run `pnpm test && pnpm tsc --noEmit`
   - Commit: `feat(ui): add sidebar database switcher and remove connected + Connect button`

---

### Task 3: Tabbed Read-Only `StructureView` Redesign

**Files:**
- Modify: `src/components/DataGrid/StructureView.tsx`
- Modify: `src/components/DataGrid/data-grid.css`
- Modify: `src/components/__tests__/data-grid.test.tsx`

**Steps:**
1. **Redesign `StructureView.tsx`**
   - Add local sub-tab state: `"columns" | "indexes" | "relations" | "constraints" | "ddl"` (resetting filter & copied feedback when table changes).
   - Render Beekeeper-style horizontal sub-tab bar (`role="tablist"`, `role="tab"`, `aria-selected`) with count pills for Columns, Indexes, Relations, Constraints, and DDL.
   - Render contextual sub-toolbar:
     - `Columns` tab: `<Input type="search" aria-label="Filter columns" placeholder="Filter columns…" />` + `Refresh` icon `<Button>` + `Copy SQL` `<Button>`.
     - `Indexes` / `Relations` / `Constraints`: `Refresh` icon `<Button>`.
     - `DDL`: `Refresh` icon `<Button>` + `Copy SQL` `<Button>` (shows `"Copied"` briefly after clipboard write).
   - Render compact shadcn-styled rounded bordered tables with subtle headers, row hover states, monospace types/expressions, `Check` / `—` nullable indicators (with accessible text), `PK` / `FK` / `GEN` badges, `Primary` / `Unique` index badges, and explicit empty states when a section has 0 items or 0 matching columns.
   - Support refreshing structure via a `refreshTick` state with stale-request cancellation.
2. **Clean up legacy `.structure-view` CSS rules in `src/components/DataGrid/data-grid.css`**
   - Remove redundant bare-table overrides that conflict with Tailwind v4 utilities while keeping `.structure-view` flex/overflow scrolling clean.
3. **Add comprehensive `StructureView` tests in `src/components/__tests__/data-grid.test.tsx`**
   - Verify sub-tab navigation (`Columns`, `Indexes`, `Relations`, `Constraints`, `DDL`), column search filtering + no-match state, PK/FK/Nullable badges, empty states, Refresh re-fetching `getTableStructure`, and `Copy SQL` copying DDL.
4. **Verify & commit Task 3**
   - Run `pnpm test && pnpm tsc --noEmit`
   - Commit: `feat(ui): redesign Structure view with Beekeeper-style sub-tabs and filter`

---

### Task 4: Remove `Raw WHERE` from `FilterBar` & `DataGridTab` + Full Verification

**Files:**
- Modify: `src/components/DataGrid/FilterBar.tsx`
- Modify: `src/components/DataGrid/DataGridTab.tsx`
- Modify: `src/components/__tests__/data-grid.test.tsx`

**Steps:**
1. **Simplify `FilterBar.tsx`**
   - Remove `Raw WHERE` `<Checkbox>`, `<Label>`, `raw`/`where` state, `rawWhere` prop, and `<Input aria-label="WHERE clause" />`.
   - Change `onApply` to `(filters: FilterCondition[]) => void`.
   - Clean up unused `Checkbox` / `Label` / `useId` imports.
2. **Update `DataGridTab.tsx`**
   - Stop initializing/passing `rawWhere` to `FilterBar` or storing it from `onApply` (keep `rawWhere: undefined` on requests).
   - Keep `TableTab.rawWhere` optional in `src/lib/ipc.ts` for backwards-compatible deserialization of existing saved workspaces.
3. **Update & add tests in `src/components/__tests__/data-grid.test.tsx`**
   - Replace the two `Raw WHERE` tests with tests asserting `Raw WHERE` is not rendered and structured filters apply, persist across remount, and pass to export cleanly.
4. **Full Verification Suite**
   - Run `cargo test --manifest-path src-tauri/Cargo.toml`
   - Run `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
   - Run Docker driver integration tests (`dbtinker-postgres` & `dbtinker-mysql`)
   - Run `pnpm test && pnpm tsc --noEmit && pnpm build`
   - Commit: `feat(ui): remove Raw WHERE toggle from table FilterBar`
