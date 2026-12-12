# Beekeeper-Style Sidebar Entity List & Active Table Highlight Plan

> **For agentic workers:** Follow TDD (write/update tests, implement cleanly, run verification) and keep commits atomic.

**Goal:** Redesign `SchemaSidebar` into a Beekeeper-style flat `ENTITIES` schema tree with color-coded icons, inline expandable columns (with PK indicator), active table/view/function/query highlight, and funnel-icon filter input.

**Architecture:** Frontend-only change in `SchemaSidebar.tsx` and `src/index.css`. Subscribes `SchemaSidebar` to `useWorkspaceStore`'s active tab for active-row highlighting, uses already-loaded `TableSummary.columns` / `primaryKey` for inline column expansion, and removes legacy `.schema-tree` button CSS rules that conflict with Tailwind v4 utilities.

**Tech Stack:** React 19, TypeScript, Zustand, Tailwind CSS v4, shadcn/ui (`Input`, `Button`, `Select`), Lucide icons, Vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-12-sidebar-entity-list-design.md`

---

### Task 1: Redesign `SchemaSidebar` Entity Tree, Inline Columns & Active Table Highlight

**Files:**
- Modify: `src/components/SchemaSidebar/SchemaSidebar.tsx`
- Modify: `src/index.css`
- Modify: `src/components/__tests__/workspace-shell.test.tsx`

**Steps:**
1. **Clean up legacy sidebar tree CSS in `src/index.css`**
   - Remove `.schema-group`, `.schema-group > summary`, `.schema-group > button`, `.object-group`, `.object-group > summary`, `.object-group > summary span`, `.schema-tree button`, `.schema-tree button:hover`, `.schema-tree button > svg`, and `.schema-tree button > span` from `@layer components` so Tailwind utilities apply cleanly to chevron buttons, colored icons, and active pills.
2. **Redesign `SchemaSidebar.tsx`**
   - Subscribe to `activeTab` via `useWorkspaceStore((state) => (state.activeTabId ? state.tabs[state.activeTabId] : undefined))`.
   - Add pure helper `isEntityActive(activeTab, connection, schemaName, kind, name)` matching by `connectionId`, object kind (`table` / `view` / `function`), name, and optional schema.
   - Track `collapsedSchemas: Record<string, boolean>` and `expandedEntities: Record<string, boolean>`, resetting both in `useEffect` whenever `connection?.connectionId` or `connection?.database` changes.
   - Add right-aligned `<Filter size={13} />` icon inside the `Filter` search input wrapper.
   - Render `ENTITIES` uppercase header + count pill showing visible entity count (`objectCount`).
   - Render each matching `SchemaNode` as a collapsible folder (`ChevronDown`/`ChevronRight` + `Folder` + `node.name`, auto-expanded when `filter` is non-empty).
   - Directly inside each open schema folder, render Tables (`Grid3x3` amber), Views (`Grid3x3` sky), and Functions (`Sigma` emerald) with:
     - Active row pill highlight (`bg-accent text-foreground font-medium rounded-md`, `aria-current="true"` on the item button).
     - Expand chevron (`Toggle columns for <name>`, `aria-expanded`) on Tables & Views expanding an indented column list with amber `KeyRound` + `PK` indicator for primary-key columns (or `"No columns"`).
     - Alignment spacer on Functions (no column toggle).
   - Render `SAVED QUERIES` section with matching uppercase header + count pill and active highlight when the corresponding saved query tab is active.
3. **Update & expand tests in `src/components/__tests__/workspace-shell.test.tsx`**
   - Test `ENTITIES` count badge, flat folder structure (no `Tables`/`Views`/`Functions` sub-headers), active table/view/function highlight (`aria-current="true"`), FK-filtered active tab match, inline column expand/collapse with PK indicator without changing active tab, schema folder collapse/expand, and filter auto-expansion + count updates.
4. **Verify & commit**
   - Run `pnpm test && pnpm tsc --noEmit && pnpm build`.
   - Commit: `feat(ui): redesign sidebar entity list with Beekeeper flat tree, inline columns, and active highlight`
