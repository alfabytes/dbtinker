# Cross-Dialect DDL & Editable Schema Management

**Date:** 2026-12-12
**Status:** Proposed
**Branch:** `feat/dbtinker-v1`

## 1. Overview

Unlocks full Beekeeper-style schema and database management across PostgreSQL, MySQL/MariaDB, and SQLite while strictly preserving connection-level `readOnly: true` protection and staged SQL preview safety:

1. **Database Management (PostgreSQL & MySQL):**
   - **Create Database:** `+` button beside the sidebar database switcher opens a modal with live SQL preview and an option to switch into the newly created database immediately.
   - **Drop Database:** Accessible from the `ConnectionBar` `•••` menu, guarded by selecting a non-active database, typing its exact name, and reviewing the generated `DROP DATABASE` SQL.
2. **Table Management (PostgreSQL, MySQL & SQLite):**
   - **Create Table:** `+` button on the sidebar `ENTITIES` header opens a clean table builder modal (name, schema, dynamic columns with Name / Type / Nullable / Default / PK) with live SQL preview.
   - **Rename / Truncate / Drop Table:** Hover/focus `•••` menu on sidebar table rows opens guarded modals with live SQL preview (typed table name required for Truncate and Drop).
3. **Editable `StructureView` with Staged DDL + SQL Preview:**
   - **Columns tab:** `+ Column`, inline edit (Name, Type, Nullable, Default, Comment), and Drop (`×` / Undo).
   - **Indexes tab:** `+ Index` (name, columns, Unique) and Drop (`×` / Undo) for non-primary indexes.
   - **Relations tab:** `+ Relation` (constraint name, columns, referenced schema/table/columns, `ON DELETE`, `ON UPDATE`) and Drop (`×` / Undo).
   - **Staged Schema Changes bar:** Shared bottom bar (`N pending schema changes`, `Preview SQL`, `Discard`, `Apply`) showing exact dialect SQL before execution and refreshing both `StructureView` and `SchemaSidebar` on success.

---

## 2. Backend Architecture (Rust)

### 2.1 Shared DDL Types (`src-tauri/src/types.rs`)
Add serde `camelCase` DTOs:
- `ColumnDef`: `{ name: String, data_type: String, nullable: bool, default_expr: Option<String>, is_primary_key: bool, comment: Option<String> }`
- `CreateDatabaseRequest`: `{ name: String, encoding: Option<String>, charset: Option<String>, collation: Option<String> }`
- `CreateTableRequest`: `{ schema: Option<String>, name: String, columns: Vec<ColumnDef> }`
- `TableDdlOp` (`#[serde(tag = "op", rename_all = "snake_case")]`):
  - `AddColumn { column: ColumnDef }`
  - `AlterColumn { old_name: String, original: ColumnDef, column: ColumnDef }`
  - `DropColumn { name: String }`
  - `AddIndex { name: String, columns: Vec<String>, unique: bool }`
  - `DropIndex { name: String }`
  - `AddForeignKey { name: String, columns: Vec<String>, referenced_schema: Option<String>, referenced_table: String, referenced_columns: Vec<String>, on_delete: Option<String>, on_update: Option<String> }`
  - `DropForeignKey { name: String }`

### 2.2 Cross-Dialect DDL Generator (`src-tauri/src/sql/ddl.rs`)
Pure, heavily unit-tested SQL generator using `quote_ident`, `quote_qualified`, `validate_ident`, `validate_optional_schema`, and `quote_string_literal` from `src-tauri/src/sql/mod.rs`:

- **Input safety:**
  - All identifiers validated via `validate_ident` (non-empty, no NUL bytes) and dialect-quoted.
  - Data types and default expressions validated against NUL bytes and verified via `split_statements(engine, ...)` to contain **no unquoted statement-terminating semicolons** (preventing multi-statement smuggling).
  - Foreign key actions strictly allowlisted: `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL`, `SET DEFAULT`.
  - Optional DB encoding / charset / collation validated as safe ASCII identifier/token characters (`[A-Za-z0-9_-]+`).
- **Dialect rules:**

| Operation | PostgreSQL | MySQL / MariaDB | SQLite |
| --- | --- | --- | --- |
| `CreateDatabase` | `CREATE DATABASE "db" [ENCODING 'UTF8']` | ``CREATE DATABASE `db` [CHARACTER SET ...] [COLLATE ...]`` | `Err(Validation)` (single file) |
| `DropDatabase` | `DROP DATABASE "db"` (blocks dropping active DB) | ``DROP DATABASE `db` `` (blocks dropping active DB) | `Err(Validation)` |
| `CreateTable` | `CREATE TABLE "s"."t" (...)` + `COMMENT ON COLUMN ...` | ``CREATE TABLE `s`.`t` (... COMMENT '...')`` | `CREATE TABLE "t" (...)` |
| `RenameTable` | `ALTER TABLE "s"."old" RENAME TO "new"` | ``RENAME TABLE `s`.`old` TO `s`.`new` `` | `ALTER TABLE "s"."old" RENAME TO "new"` |
| `TruncateTable` | `TRUNCATE TABLE "s"."t"` | ``TRUNCATE TABLE `s`.`t` `` | `DELETE FROM "s"."t"` |
| `DropTable` | `DROP TABLE "s"."t"` | ``DROP TABLE `s`.`t` `` | `DROP TABLE "s"."t"` |
| `AddColumn` | `ALTER TABLE ... ADD COLUMN ...` (+ `COMMENT ON COLUMN` if set) | `ALTER TABLE ... ADD COLUMN ... [COMMENT '...']` | `ALTER TABLE ... ADD COLUMN ...` |
| `AlterColumn` | Minimal `RENAME COLUMN` / `ALTER COLUMN TYPE` / `SET\|DROP NOT NULL` / `SET\|DROP DEFAULT` / `COMMENT ON COLUMN` | `ALTER TABLE ... CHANGE\|MODIFY COLUMN ...` | `RENAME COLUMN` supported; type/nullable/default change returns `Err(Validation)` |
| `DropColumn` | `ALTER TABLE ... DROP COLUMN "c"` | ``ALTER TABLE ... DROP COLUMN `c` `` | `ALTER TABLE ... DROP COLUMN "c"` |
| `AddIndex` | `CREATE [UNIQUE ]INDEX "i" ON "s"."t" (...)` | ``CREATE [UNIQUE ]INDEX `i` ON `s`.`t` (...)`` | `CREATE [UNIQUE ]INDEX ["s".]"i" ON "t" (...)` |
| `DropIndex` | `DROP INDEX ["s".]"i"` | ``DROP INDEX `i` ON `s`.`t` `` | `DROP INDEX ["s".]"i"` |
| `AddForeignKey` | `ALTER TABLE ... ADD CONSTRAINT "fk" FOREIGN KEY (...) REFERENCES ...` | Same with backticks | `Err(Validation)` (unsupported post-create) |
| `DropForeignKey` | `ALTER TABLE ... DROP CONSTRAINT "fk"` | ``ALTER TABLE ... DROP FOREIGN KEY `fk` `` | `Err(Validation)` |

### 2.3 Driver Methods & Tauri Commands
- Add to `DatabaseDriver` (`src-tauri/src/drivers/mod.rs`):
  - `create_database(&self, req: &CreateDatabaseRequest) -> Result<(), AppError>`
  - `drop_database(&self, name: &str) -> Result<(), AppError>`
  - `create_table(&self, req: &CreateTableRequest) -> Result<(), AppError>`
  - `rename_table(&self, schema: Option<&str>, old_name: &str, new_name: &str) -> Result<(), AppError>`
  - `truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError>`
  - `drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError>`
  - `apply_table_ddl(&self, schema: Option<&str>, table: &str, ops: &[TableDdlOp]) -> Result<(), AppError>`
- **Strict read-only enforcement:** Every write method checks `if self.is_read_only() { return Err(AppError::ReadOnlyBlocked); }` before running any SQL.
- **Transactional execution:**
  - `create_table` and `apply_table_ddl` execute inside a transaction on PostgreSQL (`BEGIN`/`COMMIT`/`ROLLBACK`) and SQLite (`BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`).
  - `create_database` and `drop_database` execute outside transactions (required by PostgreSQL).
  - MySQL executes statements sequentially (MySQL implicitly commits DDL).
- **Preview & execute Tauri commands** (`src-tauri/src/commands/ddl.rs`, registered in `src-tauri/src/lib.rs`):
  - `preview_create_database(connection_id, req) -> Vec<String>`
  - `create_database(connection_id, req) -> ()`
  - `preview_drop_database(connection_id, name) -> Vec<String>`
  - `drop_database(connection_id, name) -> ()`
  - `preview_create_table(connection_id, req) -> Vec<String>`
  - `create_table(connection_id, req) -> ()`
  - `preview_table_action(connection_id, action) -> Vec<String>` (Rename / Truncate / Drop)
  - `rename_table(connection_id, schema, old_name, new_name) -> ()`
  - `truncate_table(connection_id, schema, table) -> ()`
  - `drop_table(connection_id, schema, table) -> ()`
  - `preview_table_ddl(connection_id, schema, table, ops) -> Vec<String>`
  - `apply_table_ddl(connection_id, schema, table, ops) -> ()`

---

## 3. Frontend Architecture (React + shadcn/ui)

### 3.1 IPC Wrappers (`src/lib/ipc.ts`)
Add matching TypeScript types (`ColumnDef`, `CreateDatabaseRequest`, `CreateTableRequest`, `TableDdlOp`, `TableActionPreview`) and `ipc.*` methods for all preview and execute commands.

### 3.2 Database Modals (`src/components/DdlModals/`)
- **`CreateDatabaseModal.tsx`:**
  - Triggered by the `+` icon button right beside `[ Database ▼ ] [ ↻ ]` in `SchemaSidebar` (hidden for SQLite; disabled when `connection.readOnly` or `switchingDatabase`).
  - Fields: Database name (required), optional Encoding (Postgres) or Charset / Collation (MySQL), checkbox `"Switch to new database after creating"` (checked by default), live SQL preview block.
  - On submit: calls `ipc.createDatabase(...)`, refreshes `databasesCache`, and optionally switches into the new database via `switchDatabase(...)`.
- **`DropDatabaseModal.tsx`:**
  - Triggered from `ConnectionBar` `•••` menu (`Drop database…`, shown for Postgres/MySQL when `!connection.readOnly`).
  - Dropdown of droppable databases (excluding the currently active database, with inline explanation if none available), typed confirmation input (`Type "<db>" to confirm`), live `DROP DATABASE ...;` preview, destructive `Drop Database` button.
  - On submit: calls `ipc.dropDatabase(...)` and refreshes `databasesCache`.

### 3.3 Table Modals (`src/components/DdlModals/`)
- **`CreateTableModal.tsx`:**
  - Triggered by a `+` icon button on the right side of the `ENTITIES` header in `SchemaSidebar` (disabled when `connection.readOnly`, or MySQL with no DB selected).
  - Fields: Table name, Schema selector (defaults to `public` on PG, active DB on MySQL, `main` on SQLite), dynamic column builder rows (Name, Type with quick placeholder/common suggestions, Nullable checkbox, Default, PK checkbox, remove button), `+ Add Column` button, live SQL preview panel (fetched via `ipc.previewCreateTable`), and `Create Table` button.
  - On submit: calls `ipc.createTable(...)`, refreshes schema, and opens the new table tab!
- **`TableActionModal.tsx`** (Rename / Truncate / Drop Table):
  - Triggered from a subtle `•••` action menu on hover/focus of table rows in `SchemaSidebar` (hidden when `connection.readOnly`).
  - **Rename:** New table name input + live SQL preview → calls `ipc.renameTable`, closes open tabs for the old table name, refreshes schema.
  - **Truncate:** Typed confirmation input + live SQL preview → calls `ipc.truncateTable`, refreshes schema.
  - **Drop:** Typed confirmation input + live SQL preview → calls `ipc.dropTable`, closes open tabs for the dropped table, refreshes schema.

### 3.4 Editable `StructureView` (`src/components/DataGrid/StructureView.tsx`)
- Determines `editable = !connection?.readOnly && tab.objectKind !== "view"`.
- Maintains local staged DDL draft state (reset on table change or `Discard`):
  - `addedColumns: Array<{ id: string; column: ColumnDef }>`
  - `editedColumns: Record<string, ColumnDef>` (keyed by original column name)
  - `droppedColumns: Set<string>`
  - `addedIndexes: Array<{ id: string; name: string; columns: string[]; unique: boolean }>`
  - `droppedIndexes: Set<string>`
  - `addedForeignKeys: Array<{ id: string; name: string; columns: string; referencedSchema: string; referencedTable: string; referencedColumns: string; onDelete: string; onUpdate: string }>`
  - `droppedForeignKeys: Set<string>`
- Converts draft state into ordered `TableDdlOp[]` (`buildTableDdlOps`) cleanly: drops first or in safe order (drop FKs → drop indexes → drop columns → add/alter columns → add indexes → add FKs).
- **Columns tab:**
  - `+ Column` button adds a new editable row (auto-focused name input).
  - Existing columns render compact shadcn `<Input>` / `<Checkbox>` controls when `editable` (with SQLite disabling type/nullable/default on existing rows and showing a concise tooltip; generated columns remain read-only).
  - `×` button toggles drop state (strikethrough + Undo button).
- **Indexes tab:**
  - `+ Index` button adds an editable index draft row (name, columns input/helper, Unique checkbox).
  - Non-primary indexes have a `×` drop toggle (with Undo).
- **Relations tab:**
  - On Postgres/MySQL when `editable`: `+ Relation` button adds an editable FK draft row (name, column(s), referenced table `<Select>` from `schemaCache`, referenced column(s), `ON DELETE`, `ON UPDATE` selects); existing FKs have a `×` drop toggle (with Undo).
  - On SQLite: displays a concise note that SQLite does not support adding/dropping foreign keys after table creation.
- **Staged Schema Changes Bar (pinned at bottom of `StructureView` when `pendingOps.length > 0`):**
  - Displays pending count (`N pending schema change(s)`), `Preview SQL` (calls `ipc.previewTableDdl` and opens a `<Modal>` with the generated SQL), `Discard`, and `Apply` (calls `ipc.applyTableDdl`, refreshes structure + `useConnectionsStore.getState().refreshSchema(tab.connectionId)`).
  - Clicking `Refresh` while pending edits exist prompts confirmation before discarding unsaved schema edits.

---

## 4. Verification Plan

### Rust Tests
- Comprehensive unit tests in `src-tauri/src/sql/ddl.rs` covering PostgreSQL, MySQL, and SQLite SQL generation for all operations, identifier quoting, injection/semicolon rejection, referential action allowlisting, and SQLite unsupported-operation errors.
- SQLite integration tests in `src-tauri/tests/sqlite_integration.rs` verifying `create_table`, `rename_table`, `truncate_table`, `drop_table`, `apply_table_ddl` (add/rename/drop column, add/drop index, rollback on error), and `ReadOnlyBlocked` enforcement.
- Live Docker PostgreSQL 16 & MySQL 8.4 integration tests in `src-tauri/tests/docker_drivers_integration.rs` verifying `create_database` / `drop_database` (including blocking drop of active DB), `create_table` / `rename_table` / `truncate_table` / `drop_table`, and `apply_table_ddl` (add/alter/drop column, add/drop index, add/drop FK, read-only blocking).

### Frontend Tests (`vitest`)
- `CreateDatabaseModal` & `DropDatabaseModal`: validation, live SQL preview, switching on create, typed-name confirmation on drop, hidden/disabled for SQLite and read-only connections.
- `CreateTableModal` & `TableActionModal`: dynamic columns + PK, live SQL preview, rename/truncate/drop confirmation & tab cleanup.
- `StructureView` (`data-grid.test.tsx`): `+ Column` / inline edit / drop + undo, `+ Index` / drop, `+ Relation` / drop, staged bar count, `Preview SQL` modal, `Apply` calling `ipc.applyTableDdl` + refreshing structure & schema, `Discard`, read-only/view lock, and SQLite capability guards.
- Full checks: `cargo test`, `cargo clippy --all-targets -- -D warnings`, Docker PG & MySQL tests, `pnpm test`, `pnpm tsc --noEmit`, `pnpm build`.
