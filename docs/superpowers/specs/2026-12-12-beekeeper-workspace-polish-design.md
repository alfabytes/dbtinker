# Beekeeper-Inspired Workspace Polish: Database Switcher, Tabbed Structure View, Cleaner Toolbar & Filters

**Date:** 2026-12-12
**Status:** Proposed
**Branch:** `feat/dbtinker-v1`

## 1. Overview

Four focused UX improvements inspired by Beekeeper Studio while keeping `dbtinker` lightweight, clean, and uncluttered:

1. **Optional Database + Sidebar Database Switcher:** Connecting without specifying a database now resolves the actual connected database (or none on MySQL), lists available server databases, and lets users switch databases in place from a dropdown at the top of `SchemaSidebar` (PostgreSQL and MySQL; hidden for single-file SQLite).
2. **Tabbed Read-Only Structure View:** Replaces the sparse vertical stack in `StructureView` with Beekeeper-style horizontal sub-tabs (`Columns | Indexes | Relations | Constraints | DDL`), column search filtering, refresh/copy actions, and compact shadcn-styled tables with clear PK/FK/Nullable badges.
3. **Remove `+ Connect` While Connected:** Removes the `+ Connect` button from `ConnectionBar` once inside a connected workspace, keeping multi-connection access via `⌘/Ctrl K` and the `•••` connection menu (`Manage connections…`).
4. **Remove `Raw WHERE`:** Removes the `Raw WHERE` toggle and freeform SQL input from `FilterBar`, leaving only the structured `+ Filter` builder.

---

## 2. Feature 1: Optional Database & Sidebar Database Switcher

### 2.1 Backend Architecture (Rust)

#### Driver Trait (`src-tauri/src/drivers/mod.rs`)
Add three methods to `DatabaseDriver`:

```rust
async fn current_database(&self) -> Result<Option<String>, AppError>;
async fn list_databases(&self) -> Result<Vec<String>, AppError>;
async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError>;
```

#### Driver Behavior by Engine

| Engine | `current_database()` | `list_databases()` | `switch_database(db)` |
| --- | --- | --- | --- |
| **PostgreSQL** | `SELECT current_database()` (returns e.g. `Some("postgres")` even when `profile.database` was omitted) | `SELECT datname FROM pg_database WHERE datistemplate = false AND datallowconn = true ORDER BY datname` | Clones live `tokio_postgres::Config` (preserving in-memory password, TLS config, and active SSH tunnel port), sets `dbname(db)`, opens & verifies the new browsing `(Client, AbortHandle)` **first**; only on success drains old `PostgresSession`s, swaps config + browsing client, and aborts the previous transport. |
| **MySQL / MariaDB** | `SELECT DATABASE()` (`None` when connected with no database; `Some(db)` once selected) | `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('mysql', 'information_schema', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME` | Clones stored `OptsBuilder` (preserving in-memory password, SSL/downgrade state, read-only setup, and SSH tunnel port), sets `db_name(Some(db))`, creates & verifies a new `Pool` via `timed_browse` **first**; only on success drains old `MysqlSession`s, swaps builder/opts/pool, and disconnects the previous `Pool`. |
| **SQLite** | `Ok(None)` | `Ok(vec![])` | `Err(AppError::Validation("SQLite connections are bound to a single file".into()))` |

#### Key Backend Details & Invariants
- **Preserving runtime secrets & SSH tunnels:** Because switching happens inside `PostgresDriver` / `MysqlDriver` using the already-authenticated config/builder and existing `SshTunnel`, switching databases works seamlessly even when `save_secret: false` (runtime-only password) or when SSH host key was approved with `trust_once` — zero re-prompting and zero tunnel teardown.
- **Failure atomicity:** Both drivers open and verify the new database connection *before* draining sessions or mutating browsing state. If the target database was dropped or access is denied, the current database connection and open tabs remain completely intact.
- **`Sessions::drain()` (`src-tauri/src/drivers/network.rs`):** Add a non-terminal `drain(&self) -> Result<Vec<Arc<T>>, AppError>` method alongside `take(&self)` so switching databases closes active pinned SQL sessions without permanently marking the driver closed.
- **MySQL `introspect_schema()` scoping (`src-tauri/src/drivers/mysql.rs`):**
  - Query `SELECT DATABASE()` on the browsing connection.
  - When `Some(db)`: introspect only `SCHEMA_NAME = ?` / `TABLE_SCHEMA = ?` / `ROUTINE_SCHEMA = ?` for that active database (matching PostgreSQL and Beekeeper Studio so the sidebar shows only the selected database's objects).
  - When `None` (connected without specifying a database): return an empty `SchemaTree { engine: Engine::Mysql, schemas: vec![] }` until the user picks a database from the sidebar dropdown.
- **Initial `ActiveConnection.database` (`src-tauri/src/commands/connections.rs`):**
  - On `connect_profile`, query `driver.current_database().await` (falling back to normalized `profile.database`) so `ActiveConnection.database` accurately reflects the connected database immediately (e.g., `"postgres"` on PostgreSQL when `profile.database` was blank, `None` on MySQL when blank).
- **Registry & Tauri Commands (`src-tauri/src/drivers/mod.rs`, `src-tauri/src/commands/connections.rs`, `src-tauri/src/lib.rs`):**
  - `ConnectionRegistry::switch_database(&self, connection_id: &str, database: &str) -> Result<ActiveConnection, AppError>`:
    1. Reject empty/whitespace-only database names with `AppError::Validation`.
    2. Look up driver; call `driver.switch_database(database).await?`.
    3. Under `connections.write()` + `sessions.write()`, verify the same driver is still registered (preventing a race with concurrent `disconnect`), update `meta.database = actual_db`, remove all `RegisteredSession`s for `connection_id`, and close any removed sessions.
    4. Return the updated `ActiveConnection`.
  - Expose two new Tauri commands in `commands/connections.rs` and register in `lib.rs`:
    - `list_databases(connection_id: String) -> Result<Vec<String>, AppError>`
    - `switch_database(connection_id: String, database: String) -> Result<ActiveConnection, AppError>`
  - **Saved profile unchanged:** `switch_database` updates only the live `ActiveConnection` in `ConnectionRegistry`; `profiles.json` is never modified.

### 2.2 Frontend State & Sidebar UI

#### IPC & Store (`src/lib/ipc.ts`, `src/state/connections.ts`)
- Add `ipc.listDatabases(connectionId)` and `ipc.switchDatabase(connectionId, database)`.
- Add `databasesCache: Record<string, string[]>` and actions `refreshDatabases(connectionId)` and `switchDatabase(connectionId, database)` to `useConnectionsStore` (clearing `databasesCache[connectionId]` on `disconnect`).
- After `connect` succeeds (and on manual Refresh), fetch both `refreshSchema(connectionId)` and (for non-SQLite connections) `refreshDatabases(connectionId)`.

#### Database Switch Lifecycle (`src/App.tsx`)
When the user selects a different database in `SchemaSidebar`:
1. Guard with `lifecycleBusy` and ignore no-op switches (`database === active.database`).
2. Find all tabs in `useWorkspaceStore` where `tab.connectionId === connectionId`.
3. Lock table/definition tabs via `useStagedEditsStore.getState().lockTabsForClose(...)`; if a table commit is in progress, show the existing commit-in-progress notice and abort.
4. Check `hasUnsavedWork(stagedStore, sessionIds(await ipc.getSqlActivity()))` across all tabs for `connectionId` (both staged table edits and open/running SQL transactions).
5. If any dirty tabs or open transactions exist, confirm via `window.confirm("Switch database? Staged edits will be discarded, open table tabs will be closed, and active SQL transactions will be rolled back.")`. If cancelled, abort without switching.
6. Call `useConnectionsStore.getState().switchDatabase(connectionId, database)`.
7. **Only on success:**
   - Clear staged edits and close all `table` and `definition` tabs belonging to `connectionId` (using a helper or looping over their pane IDs).
   - Keep `sql` tabs open (preserving scratchpad text) and reset their runtime session state (`sessionId: undefined, inTransaction: false`) so the next execution seamlessly opens a fresh session on the new database.
   - Refresh the schema tree (`refreshSchema(connectionId)`) and flush workspace persistence.
8. On error: leave all tabs untouched and surface the error via `report(error)`.

#### Sidebar UI (`src/components/SchemaSidebar/SchemaSidebar.tsx`)
- **Top header for PostgreSQL & MySQL:**
  - Compact row directly above `Filter objects…`:
    - shadcn `<Select>` displaying `connection.database ?? ""` with placeholder `"Select database…"`, `aria-label="Database"`, populated with `databases` (ensuring `connection.database` is included if non-empty even while the list is loading), disabled while switching.
    - Compact icon `<Button variant="outline" size="icon-xs" aria-label="Refresh schema" title="Refresh databases and schema">` with `<RefreshCw />` right beside the dropdown (mirroring Beekeeper Studio).
- **Top header for SQLite:**
  - No database dropdown; compact `<RefreshCw />` icon button sits beside `Filter objects…`.
- **Helpful empty states in `.schema-tree`:**
  - MySQL with no database selected (`connection.engine === "mysql" && !connection.database`): `"Select a database above to browse objects."`
  - Connected with loaded schema containing 0 visible objects (and no filter active, e.g., fresh PostgreSQL `postgres` DB): `"No tables, views, or functions in this database."`
- **Sidebar footer:** Clean read-only status label (`postgres · dbtinker_demo`, `mysql · no database`, or `sqlite`), removing the redundant bottom `Refresh` button.

---

## 3. Feature 2: Tabbed Read-Only Structure View

### Component (`src/components/DataGrid/StructureView.tsx` + `src/components/DataGrid/data-grid.css`)
Replace the vertical stack with a clean Beekeeper-inspired tabbed layout using existing `TableStructure` data and shadcn/ui primitives (`Button`, `Input`):

- **Sub-tab bar (horizontal, bottom-bordered):**
  - Five tabs with `role="tablist"` / `role="tab"` (`aria-selected`):
    1. `Columns` (`structure.columns.length`)
    2. `Indexes` (`structure.indexes.length`)
    3. `Relations` (`structure.foreignKeys.length`)
    4. `Constraints` (`structure.checkConstraints.length`)
    5. `DDL`
  - Active tab uses crisp bottom underline (`border-b-2 border-primary text-foreground font-medium`); inactive tabs use `text-muted-foreground hover:text-foreground`.
  - Count pills rendered subtly beside tab labels (`text-[10px] text-muted-foreground tabular-nums`).
- **Contextual sub-toolbar:**
  - `Columns` tab: compact `<Input type="search" placeholder="Filter columns…" aria-label="Filter columns" />` on the left (filters by column name, type, or comment); `Refresh` icon button + `Copy SQL` outline button on the right.
  - `Indexes` / `Relations` / `Constraints` tabs: right-aligned `Refresh` button.
  - `DDL` tab: right-aligned `Refresh` button + `Copy SQL` button (brief `"Copied"` label for 1.5s after clipboard copy).
- **Compact shadcn-styled data tables:**
  - Wrapped in a clean rounded card container (`rounded-md border border-border overflow-x-auto bg-card/30`) with subtle header surface (`bg-muted/40`), `border-b border-border/70` row dividers, and subtle row hover highlight.
  - **Columns table:**
    - `Name`: medium weight primary text (monospace-clean).
    - `Type`: monospace muted text (`font-mono text-xs text-muted-foreground`).
    - `Nullable`: subtle visual indicator (`Check` icon + sr-only `"Yes"` when nullable, muted `—` + sr-only `"No"` when NOT NULL).
    - `Default`: monospace value or muted `NULL` / `—` when absent.
    - `Keys`: compact inline badges (`PK`, `FK`, `GEN`) using subtle semantic tints (`bg-primary/10 text-primary` for PK, `bg-muted text-muted-foreground` for FK/GEN).
    - `Comment`: muted text or `—`.
    - Empty search state: `"No columns matching “…”."`
  - **Indexes table:** `Name`, `Columns` (monospace), `Properties` (`Primary` / `Unique` badges), `Type` (`btree`, etc.), with empty state `"No indexes on this table."`.
  - **Relations table:** `Name`, `Columns`, `References` (`schema.table (cols)`), `On Delete`, `On Update`, with empty state `"No foreign key relations."`.
  - **Constraints table:** `Name`, `Expression` (monospace code), with empty state `"No check constraints."`.
  - **DDL tab:** Clean bordered monospace `<pre>` block with full `structure.ddl`.
- **Refresh action:** Re-fetches `ipc.getTableStructure(tab.connectionId, tab.schema, tab.table)` cleanly with stale-request cancellation.

---

## 4. Feature 3: Remove `+ Connect` When Connected

- **Header (`src/components/ConnectionBar/ConnectionBar.tsx`):**
  - Remove the `<Button className="connect-button"><Plus /> Connect</Button>` element and unused `Plus` import.
  - Inside the `•••` `Connection actions` menu (when `active` is present), add a `Manage connections…` button calling `onConnect` (alongside `Edit connection` and `Disconnect`) so users still have a mouse-accessible path to add/switch connections while keeping the header bar clean and uncluttered.
  - `⌘/Ctrl K` Command Palette continues to provide instant `"New Connection"` and quick switching to any saved profile.

---

## 5. Feature 4: Remove `Raw WHERE`

- **`FilterBar.tsx` (`src/components/DataGrid/FilterBar.tsx`):**
  - Remove the `Raw WHERE` `<Checkbox>`, `<Label>`, `raw`/`where` state, `rawWhere` prop, and freeform `<Input aria-label="WHERE clause" />`.
  - Simplify callback signature to `onApply: (filters: FilterCondition[]) => void`.
  - Toolbar retains only `+ Filter` and `Apply filters`, followed by any structured column/operator/value rows.
- **`DataGridTab.tsx` (`src/components/DataGrid/DataGridTab.tsx`):**
  - Stop reading/writing `rawWhere` in `FilterBar` and `changeRequest` (always pass `rawWhere: null` / omit it on new requests).
  - Keep `raw_where: Option<String>` with `#[serde(default)]` in Rust `TablePageRequest` (and optional in `TableTab` TS type) so saved workspace files from prior versions deserialize cleanly without migration breakage.

---

## 6. Testing & Verification Plan

### Rust Tests
- Unit tests in `drivers/network.rs` for `Sessions::drain()` (drains live sessions while keeping driver open for subsequent `register()` calls).
- Unit tests in `drivers/sqlite.rs` verifying `current_database() == Ok(None)`, `list_databases() == Ok(vec![])`, and `switch_database(...)` returns `AppError::Validation`.
- Unit tests in `drivers/mod.rs` for `ConnectionRegistry::switch_database` (updates `ActiveConnection.database`, clears & closes prior `RegisteredSession`s, leaves state unchanged when driver `switch_database` errors).
- Docker integration tests in `tests/docker_drivers_integration.rs` (run against live local `dbtinker-postgres` and `dbtinker-mysql` containers!) verifying:
  - Postgres: connect with `database: None` → `current_database()` is `Some("postgres")`, `list_databases()` includes `"dbtinker_demo"`, `switch_database("dbtinker_demo")` succeeds, `introspect_schema()` sees `orders`/`users`/`organizations`, invalid DB switch fails without breaking the active connection.
  - MySQL: connect with `database: None` → `current_database()` is `None`, `introspect_schema()` is empty, `list_databases()` includes `"dbtinker_demo"`, `switch_database("dbtinker_demo")` succeeds, `introspect_schema()` returns only `"dbtinker_demo"` with its tables, invalid DB switch fails without breaking the active connection.

### Frontend Tests (`vitest`)
- `SchemaSidebar` & `app-shell.test.tsx`:
  - Renders database `<Select>` + refresh button for PostgreSQL and MySQL; omits database `<Select>` for SQLite.
  - Shows helpful empty states for MySQL with no selected DB and empty PostgreSQL DB.
  - Switching databases calls `ipc.switchDatabase`, closes table/definition tabs for that connection, keeps SQL tabs open with reset session state, refreshes schema, and prompts/aborts when staged edits or open transactions exist; leaves tabs intact on switch failure.
- `ConnectionBar` & `app-shell.test.tsx`:
  - Verifies `+ Connect` button is absent from the connected header bar, while `•••` menu exposes `Manage connections…`, `Edit connection`, and `Disconnect`.
- `StructureView` & `data-grid.test.tsx`:
  - Verifies horizontal sub-tabs (`Columns`, `Indexes`, `Relations`, `Constraints`, `DDL`) switch panels cleanly, `Filter columns` filters rows, PK/FK/Nullable indicators render accurately, empty states show when a section has no rows, Refresh re-fetches structure, and `Copy SQL` copies DDL.
- `FilterBar` & `data-grid.test.tsx`:
  - Verifies `Raw WHERE` checkbox and input are gone and structured filters apply and export cleanly.

### Manual Smoke Check
- Run `cargo test --manifest-path src-tauri/Cargo.toml` and Docker integration tests against `dbtinker-postgres` and `dbtinker-mysql`.
- Run `pnpm test && pnpm tsc --noEmit && pnpm build`.
