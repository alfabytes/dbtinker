# Beekeeper-Style Sidebar Entity List & Active Table Highlight

**Date:** 2026-12-12
**Status:** Proposed
**Branch:** `feat/dbtinker-v1`

## 1. Overview

Redesign the table/object tree inside `SchemaSidebar` to match Beekeeper Studio's clean flat entity list while preserving `dbtinker`'s lightweight shadcn/ui Neutral/Zinc design system:

1. **`ENTITIES` header with count pill:** Uppercase `ENTITIES` heading paired with a compact pill badge showing the total count of visible tables, views, and functions.
2. **Flat schema folder tree (no nested `Tables` / `Views` / `Functions` sub-folders):** Objects sit directly inside their collapsible schema folder (`▾ 📁 public`), visually differentiated by color-coded icons:
   - **Tables:** Amber grid icon (`Grid3x3`)
   - **Views:** Sky-blue grid icon (`Grid3x3`)
   - **Functions:** Emerald sigma icon (`Sigma`)
3. **Inline expandable columns (`>` chevron on tables & views):** Clicking a table or view's left chevron expands its already-loaded `columns` inline (with an amber PK indicator for primary-key columns) without opening or switching tabs.
4. **Active table/object highlight:** Reads the active tab from `useWorkspaceStore` and highlights the matching table, view, function, or saved query row with a rounded surface pill (`bg-accent`, `aria-current="true"`).
5. **Filter input polish:** Adds a right-aligned funnel icon (`Filter`) inside the filter box and keeps system schemas hidden as today.

---

## 2. Detailed Design

### 2.1 Filter Row (`src/components/SchemaSidebar/SchemaSidebar.tsx`)
- Keep the top `[ Database ▼ ] [ ↻ ]` selector row unchanged for PostgreSQL and MySQL.
- In the filter row beneath it, wrap `<Input type="search" aria-label="Filter schema" placeholder="Filter" />` in a relative container with a right-aligned `<Filter size={13} />` icon (`pointer-events-none`). For SQLite, the `[ ↻ ]` refresh button remains beside the filter input.

### 2.2 `ENTITIES` Section & Flat Schema Tree
- When `connection && schema` and `objectCount > 0` (or `totalUnfilteredObjects > 0`), render an `ENTITIES` header row at the top of `.schema-tree`:
  - `ENTITIES` (`text-[11px] font-semibold tracking-wider text-foreground`)
  - Count pill (`rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground`) displaying `objectCount`.
- Each `SchemaNode` with visible objects renders a collapsible folder group (`collapsedSchemas: Record<string, boolean>`, open by default; auto-expanded while `filter` is non-empty):
  - Folder toggle `<button type="button" aria-expanded={!collapsed}>`:
    - `<ChevronDown size={13} />` when open, `<ChevronRight size={13} />` when collapsed
    - `<Folder size={14} className="shrink-0 fill-muted-foreground/60 text-muted-foreground/80" />`
    - Schema name (`truncate text-xs font-medium text-foreground/90`)
- Directly inside the schema folder (no intermediate `Tables` / `Views` / `Functions` groups), render objects in order **Tables → Views → Functions**:
  - **Table / View row:** Container `<div>` with rounded pill highlight (`bg-accent text-foreground font-medium` when active; `text-foreground/85 hover:bg-accent/50` when inactive):
    - Left toggle `<button type="button" aria-label="Toggle columns for <name>" aria-expanded={expanded}>` (`w-5 h-7 shrink-0`) rendering `<ChevronDown>` / `<ChevronRight>`.
    - Main open `<button type="button" aria-current={active ? "true" : undefined}>` (`flex-1 min-w-0 h-7`) rendering the color-coded `<Grid3x3 size={14} />` (`text-amber-500 dark:text-amber-400` for tables, `text-sky-500 dark:text-sky-400` for views) + `<span className="truncate">{name}</span>`.
    - When expanded, renders an indented column list (`ml-6 border-l border-border/60 pl-2.5 py-0.5`) listing each column in `font-mono text-[11px] text-muted-foreground`, with a subtle amber `<KeyRound size={11} />` + `PK` indicator on primary-key columns (`table.primaryKey.includes(col)`), or `"No columns"` if empty.
  - **Function row:** Same row container & active pill styling, with a `w-5 shrink-0` alignment spacer (no bogus column toggle) + main open `<button>` rendering emerald `<Sigma size={14} className="shrink-0 text-emerald-500 dark:text-emerald-400" />` + `<span className="truncate">{fnName}</span>`.
- **State reset:** Reset `collapsedSchemas` and `expandedEntities` whenever `connection?.connectionId` or `connection?.database` changes so old UI expansion state never leaks across connections or database switches.

### 2.3 Active Tab Matching
- Subscribe `SchemaSidebar` to the active tab via:
  ```ts
  const activeTab = useWorkspaceStore((state) =>
    state.activeTabId ? state.tabs[state.activeTabId] : undefined,
  );
  ```
- Match helper `isEntityActive(activeTab, connection, schemaName, kind, name)`:
  - Requires `connection && activeTab && activeTab.connectionId === connection.connectionId`.
  - If `activeTab.type === "table"`: matches when `(activeTab.objectKind ?? "table") === kind`, `activeTab.table === name`, and `(!activeTab.schema || activeTab.schema === schemaName)`.
  - If `activeTab.type === "definition"`: matches when `activeTab.kind === kind`, `activeTab.name === name`, and `(!activeTab.schema || activeTab.schema === schemaName)`.
  - This automatically highlights the active table even when opened via FK quick-navigation (separate filtered tab ID) or restored/reconnected tabs.
- Saved queries section (when `queries.length > 0`) renders with a matching `SAVED QUERIES` uppercase header + count pill and highlights the active query when `activeTab?.type === "sql"` matches that saved query's tab ID.

### 2.4 CSS Cleanup (`src/index.css`)
- Remove legacy `.schema-group`, `.object-group`, `.schema-tree button`, and `.schema-tree button > svg` rules from `@layer components` in `src/index.css` so Tailwind v4 utilities control row heights, chevron button widths, icon colors, and active pill backgrounds without specificity interference.
- Keep `.schema-sidebar`, `.sidebar-search`, `.schema-tree`, `.sidebar-empty`, and `.sidebar-footer` container rules cleanly intact.

---

## 3. Scope & Constraints

- **Frontend-only change:** Zero Rust backend or IPC changes (`TableSummary.columns` and `TableSummary.primaryKey` are already returned by PostgreSQL, MySQL, and SQLite drivers).
- **System schemas remain hidden:** Preserves existing fast, uncluttered schema introspection.

---

## 4. Verification Plan

- Update and expand [workspace-shell.test.tsx](file:///Users/tentanganakbahagia/.t3/worktrees/dbtinker/feat-dbtinker-v1-f144c2b999eea29f/src/components/__tests__/workspace-shell.test.tsx):
  - Verify `ENTITIES` header + count badge and flat schema folder layout (no `Tables` / `Views` / `Functions` sub-folders).
  - Verify clicking a table/view/function opens its tab and marks ONLY that active row with `aria-current="true"` (including switching active tabs and FK-filtered tabs).
  - Verify clicking `Toggle columns for <table>` expands inline columns with PK badge without opening/changing the active tab, and collapses cleanly on second click.
  - Verify collapsing/expanding a schema folder and filtering auto-reveals matching entities while updating the `ENTITIES` count.
- Run `pnpm test && pnpm tsc --noEmit && pnpm build`.
