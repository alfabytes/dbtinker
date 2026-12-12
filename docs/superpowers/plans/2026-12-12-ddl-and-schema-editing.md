# Cross-Dialect DDL & Editable Schema Management Implementation Plan

> **For agentic workers:** Follow TDD (write/update failing tests first, implement cleanly, verify after every task) and keep commits atomic per task.

**Goal:** Add full Beekeeper-style DDL capabilities across PostgreSQL, MySQL/MariaDB, and SQLite: Create/Drop Database, Create/Rename/Truncate/Drop Table, and editable `StructureView` (Add/Edit/Drop Columns, Add/Drop Indexes, Add/Drop Foreign Keys) with staged SQL previews, while strictly enforcing connection-level `readOnly: true` protection.

**Architecture:**
- **Rust backend:** Add DDL DTOs in `types.rs`, a pure cross-dialect DDL builder in `sql/ddl.rs` (dialect quoting, semicolon/injection validation via `split_statements`, referential-action allowlist, honest SQLite guardrails), `DatabaseDriver` write methods across `postgres.rs` / `mysql.rs` / `sqlite.rs` (all guarded by `is_read_only()`), and Tauri preview/execute commands in `commands/ddl.rs`.
- **React frontend:** Add IPC wrappers in `src/lib/ipc.ts`, shadcn modals in `src/components/DdlModals/` (`CreateDatabaseModal`, `DropDatabaseModal`, `CreateTableModal`, `TableActionModal`), wire `+` create buttons & table row `•••` actions in `SchemaSidebar` + `Drop database…` in `ConnectionBar` + tab cleanup in `App.tsx`, and upgrade `StructureView` with staged schema editing (`Columns`, `Indexes`, `Relations`) + bottom Staged Schema Changes bar (`Preview SQL`, `Discard`, `Apply`).

**Tech Stack:** Rust (`tokio-postgres`, `mysql_async`, `rusqlite`, Tauri v2), React 19, TypeScript, Zustand, Tailwind CSS v4, shadcn/ui + Radix primitives, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-12-ddl-and-schema-editing-design.md`

---

### Task 1: Rust DDL DTOs & Cross-Dialect SQL Generator (`sql/ddl.rs`)

**Files:**
- Modify: `src-tauri/src/types.rs`
- Modify: `src-tauri/src/sql/mod.rs`
- Create: `src-tauri/src/sql/ddl.rs`

**Steps:**
1. **Add DDL DTOs in `src-tauri/src/types.rs`**
   - `ColumnDef`, `CreateDatabaseRequest`, `CreateTableRequest`, `TableDdlOp`, `TableActionPreview` (all `#[serde(rename_all = "camelCase")]`, tagged enums `snake_case`).
2. **Expose `pub(crate) fn quote_string_literal` & `pub mod ddl;` in `src-tauri/src/sql/mod.rs`**
3. **Create `src-tauri/src/sql/ddl.rs`**
   - Implement validation helpers:
     - `validate_expr_fragment(engine, label, expr)`: rejects NUL bytes and checks `split_statements(engine, expr).len() == 1` (and no unquoted trailing/embedded `;`) so type/default inputs cannot smuggle extra SQL statements.
     - `validate_ascii_token(label, value)`: `[A-Za-z0-9_-]+` for PG encoding / MySQL charset & collation.
     - `normalize_fk_action(action)`: allowlists `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL`, `SET DEFAULT`.
   - Implement builders:
     - `render_create_database(engine, req) -> Result<Vec<String>, AppError>`
     - `render_drop_database(engine, name) -> Result<Vec<String>, AppError>`
     - `render_create_table(engine, req) -> Result<Vec<String>, AppError>`
     - `render_rename_table(engine, schema, old_name, new_name) -> Result<Vec<String>, AppError>`
     - `render_truncate_table(engine, schema, table) -> Result<Vec<String>, AppError>`
     - `render_drop_table(engine, schema, table) -> Result<Vec<String>, AppError>`
     - `render_table_ddl(engine, schema, table, ops) -> Result<Vec<String>, AppError>`
   - Add thorough unit tests covering Postgres, MySQL, and SQLite for every operation, tricky identifier quoting, semicolon smuggling rejection, FK action allowlisting, and SQLite unsupported-operation errors.
4. **Verify & commit Task 1**
   - `cargo test --manifest-path src-tauri/Cargo.toml ddl`
   - Commit: `feat(sql): add cross-dialect DDL DTOs and SQL generator`

---

### Task 2: Rust Driver Methods, Tauri Commands & Integration Tests

**Files:**
- Modify: `src-tauri/src/drivers/mod.rs`
- Modify: `src-tauri/src/drivers/sqlite.rs`
- Modify: `src-tauri/src/drivers/postgres.rs`
- Modify: `src-tauri/src/drivers/mysql.rs`
- Create: `src-tauri/src/commands/ddl.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/tests/sqlite_integration.rs`
- Modify: `src-tauri/tests/docker_drivers_integration.rs`

**Steps:**
1. **Extend `DatabaseDriver` in `src-tauri/src/drivers/mod.rs`**
   - Add `create_database`, `drop_database`, `create_table`, `rename_table`, `truncate_table`, `drop_table`, `apply_table_ddl` (plus default preview helpers or calling `sql::ddl::*` in commands).
   - Update `MockSwitchDriver` in `drivers/mod.rs` unit tests.
2. **Implement in `sqlite.rs`, `postgres.rs`, and `mysql.rs`**
   - Every write method checks `if self.is_read_only() { return Err(AppError::ReadOnlyBlocked); }` first.
   - `drop_database` in Postgres & MySQL verifies target DB != `current_database()` (returning `AppError::Validation` if attempting to drop the active DB).
   - Postgres wraps `create_table` and `apply_table_ddl` in a transaction (`BEGIN` / `COMMIT` / `ROLLBACK`), executes `create_database` / `drop_database` directly outside a transaction.
   - SQLite wraps `create_table` and `apply_table_ddl` in `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`.
   - MySQL executes generated DDL statements sequentially on a browsing connection.
3. **Create `src-tauri/src/commands/ddl.rs` and register commands in `commands/mod.rs` & `lib.rs`**
   - `preview_create_database`, `create_database`, `preview_drop_database`, `drop_database`, `preview_create_table`, `create_table`, `preview_table_action`, `rename_table`, `truncate_table`, `drop_table`, `preview_table_ddl`, `apply_table_ddl`.
   - Check `state.lifecycle()?.ensure_open()?` on all mutating commands.
4. **Add SQLite & live Docker PG/MySQL integration tests**
   - `sqlite_integration.rs`: `create_table`, `rename_table`, `truncate_table`, `drop_table`, `apply_table_ddl` (add/rename/drop column, add/drop index, rollback on invalid op), and `ReadOnlyBlocked`.
   - `docker_drivers_integration.rs`: PG & MySQL `create_database` / `drop_database` (including active DB guard), `create_table` / `rename_table` / `truncate_table` / `drop_table`, `apply_table_ddl` (add/alter/drop column, add/drop index, add/drop FK), and `ReadOnlyBlocked`.
5. **Verify & commit Task 2**
   - Run `cargo test --manifest-path src-tauri/Cargo.toml && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
   - Run live Docker PG & MySQL DDL integration tests.
   - Commit: `feat(backend): add DDL execution across drivers and Tauri commands`

---

### Task 3: Frontend IPC & Database/Table DDL Modals

**Files:**
- Modify: `src/lib/ipc.ts`
- Create: `src/components/DdlModals/CreateDatabaseModal.tsx`
- Create: `src/components/DdlModals/DropDatabaseModal.tsx`
- Create: `src/components/DdlModals/CreateTableModal.tsx`
- Create: `src/components/DdlModals/TableActionModal.tsx`
- Create: `src/components/__tests__/ddl-modals.test.tsx`

**Steps:**
1. **Add DDL types and `ipc.*` wrappers to `src/lib/ipc.ts`**
2. **Build `CreateDatabaseModal.tsx` and `DropDatabaseModal.tsx`**
   - Clean shadcn `Modal`, `Input`, `Label`, `Checkbox`, `Select`, `Button`, live SQL preview (debounced/effect-driven via `ipc.previewCreateDatabase` / `ipc.previewDropDatabase`), typed-name guard on Drop.
3. **Build `CreateTableModal.tsx` and `TableActionModal.tsx`**
   - `CreateTableModal`: table name, schema selector, dynamic column builder rows (Name, Type, Nullable, Default, PK, remove), `+ Add Column`, live SQL preview via `ipc.previewCreateTable`.
   - `TableActionModal`: handles `rename` (new name input), `truncate` (typed name confirmation), and `drop` (typed name confirmation) with live SQL preview via `ipc.previewTableAction`.
4. **Add unit tests in `src/components/__tests__/ddl-modals.test.tsx`**
5. **Verify & commit Task 3**
   - Run `pnpm vitest run src/components/__tests__/ddl-modals.test.tsx && pnpm tsc --noEmit`
   - Commit: `feat(ui): add Create/Drop Database and Create/Rename/Truncate/Drop Table modals`

---

### Task 4: Wire Sidebar `+` Buttons, Table Row `•••` Menu, `ConnectionBar` `Drop database…` & `App.tsx`

**Files:**
- Modify: `src/components/SchemaSidebar/SchemaSidebar.tsx`
- Modify: `src/components/ConnectionBar/ConnectionBar.tsx`
- Modify: `src/App.tsx`
- Modify: `src/components/__tests__/workspace-shell.test.tsx`
- Modify: `src/components/__tests__/app-shell.test.tsx`

**Steps:**
1. **Update `SchemaSidebar.tsx`**
   - Add `+` icon `<Button aria-label="Create database">` right beside `[ Database ▼ ] [ ↻ ]` (Postgres/MySQL only; disabled when `connection.readOnly` or `switchingDatabase`).
   - Add `+` icon `<Button aria-label="Create table">` on the right of the `ENTITIES` header (and in empty-database state when connected with an active DB on MySQL/PG/SQLite, disabled when `connection.readOnly`).
   - Add hover/focus `•••` menu on table rows (hidden when `connection.readOnly`) with `Rename table…`, `Truncate table…`, `Drop table…`.
2. **Update `ConnectionBar.tsx`**
   - Add `Drop database…` button inside the `•••` menu when `active && !active.readOnly && (active.engine === "postgres" || active.engine === "mysql")`.
3. **Wire modals and post-DDL lifecycle in `App.tsx`**
   - Manage `ddlModal` state (`create-db` | `drop-db` | `create-table` | `{ kind: "table-action", action, schema, table }`).
   - After `createDatabase`: refresh `databasesCache` and optionally call `switchDatabase`.
   - After `dropDatabase`: refresh `databasesCache`.
   - After `createTable`: refresh schema and open the newly created table tab.
   - After `renameTable` / `dropTable`: clear staged edits and close open tabs matching the affected table, flush workspace, and refresh schema.
   - After `truncateTable`: refresh schema (and close/refresh if needed).
4. **Update & add tests in `workspace-shell.test.tsx` & `app-shell.test.tsx`**
5. **Verify & commit Task 4**
   - Run `pnpm test && pnpm tsc --noEmit`
   - Commit: `feat(ui): wire database and table DDL actions in sidebar, connection bar, and app shell`

---

### Task 5: Editable `StructureView` with Staged DDL Bar & Full Verification

**Files:**
- Modify: `src/components/DataGrid/StructureView.tsx`
- Modify: `src/components/__tests__/data-grid.test.tsx`

**Steps:**
1. **Upgrade `StructureView.tsx` to support staged DDL editing**
   - Compute `editable = !connection?.readOnly && tab.objectKind !== "view"` and `isSqlite = connection?.engine === "sqlite"`.
   - Track local staged draft state (`addedColumns`, `editedColumns`, `droppedColumns`, `addedIndexes`, `droppedIndexes`, `addedForeignKeys`, `droppedForeignKeys`) and build deterministic `TableDdlOp[]` (`drop FKs → drop indexes → drop columns → add/alter columns → add indexes → add FKs`).
   - **Columns tab:** `+ Column` button, inline shadcn inputs/checkboxes for editable columns (on SQLite: allow Name rename on existing columns, disable Type/Nullable/Default with tooltip; generated columns stay read-only), `×` / Undo drop toggle.
   - **Indexes tab:** `+ Index` button adding draft index row (Name, Columns, Unique), `×` / Undo drop toggle on non-primary indexes.
   - **Relations tab:** On Postgres/MySQL, `+ Relation` button adding draft FK row (Name, Column(s), Referenced Table `<Select>` from `schemaCache`, Referenced Column(s), `ON DELETE`, `ON UPDATE`), `×` / Undo drop toggle on existing FKs; on SQLite, render a concise capability hint.
   - **Staged Schema Changes bar:** Pinned bottom bar when `pendingOps.length > 0` with count, `Preview SQL` (opens `<Modal>` showing `ipc.previewTableDdl`), `Discard`, and `Apply` (runs `ipc.applyTableDdl`, refreshes structure AND `useConnectionsStore.getState().refreshSchema(tab.connectionId)`).
   - Guard `Refresh` with `window.confirm` when staged schema changes are pending.
2. **Add comprehensive tests in `src/components/__tests__/data-grid.test.tsx`**
   - Add/edit/drop column + undo, add/drop index, add/drop FK, Preview SQL modal, Apply + sidebar schema refresh, Discard, read-only connection lock, view lock, and SQLite capability guards.
3. **Full Verification Suite**
   - `cargo test --manifest-path src-tauri/Cargo.toml`
   - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
   - Live Docker PG 16 & MySQL 8.4 DDL tests
   - `pnpm test && pnpm tsc --noEmit && pnpm build`
   - Commit: `feat(ui): make StructureView editable with staged DDL changes and SQL preview`
