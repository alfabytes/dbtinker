# Connection Type Picker & Import URL Modals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Beekeeper-style `Select Connection Type` and `Import from URL` popup modals that feed pre-configured drafts into `ConnectionForm` (inline on `StartScreen` or in `ConnectionModal` when already connected).

**Architecture:** Create two standalone modal components (`ConnectionTypeModal` and `ImportUrlModal`) reusing `Modal.tsx` and `parseConnectionUri`, extend `ConnectionForm` with `isNew` and `initialSecrets` so unsaved drafts keep `"New connection"` title without a Delete button while carrying in-memory passwords, and wire both modals into `App.tsx`.

**Tech Stack:** React 19, TypeScript, CSS custom properties, Lucide icons, Vitest, Testing Library, pnpm.

**Spec:** [docs/superpowers/specs/2026-12-05-connection-picker-modals-design.md](../specs/2026-12-05-connection-picker-modals-design.md)

## Global Constraints

- Supported engines only: **PostgreSQL** (`postgres`, port `5432`), **MySQL** (`mysql`, port `3306`), **MariaDB** (`mysql`, port `3306`), **SQLite** (`sqlite`).
- Zero telemetry, zero unsupported engine stubs, zero Rust backend changes.
- Parsed URL passwords stay strictly in React memory (`initialSecrets.dbPassword`) and are never written to `connections.json` or `localStorage`.
- Unsaved drafts created via `ConnectionTypeModal` or `ImportUrlModal` must show `"New connection"` and must NOT show a `Delete` button.

## Review Focus

- **Unsaved draft from type picker or URL import must not show `Delete` or overwrite an existing profile:** Picking an engine or importing a URL creates a fresh UUID draft (`isNew: true`) with `"New connection"` heading and no `Delete` button (pinned in Tasks 1 & 2).
- **Parsed URL password stays in memory and reaches `Connect` / `Test Connection`:** Importing `postgres://alice:secret@host:5432/db` prefills `Password` via `initialSecrets` and passes `{ dbPassword: "secret" }` on submit without persisting secrets when keychain is off/unavailable (pinned in Task 2).
- **Keyboard & empty-search handling in `Select Connection Type`:** Filtering to a non-matching term disables `Next` cleanly and ignores `Enter`; `ArrowDown`/`ArrowUp` + `Enter` and double-click select and advance accurately (pinned in Task 1).
- **Connected workspace `New connection` also opens `Select Connection Type` first:** Clicking `New connection` inside the `Connections` modal or `CommandPalette` while connected opens `ConnectionTypeModal`, then opens `ConnectionModal` pre-set to the chosen engine (pinned in Task 2).
- **Closing/cancelling `Select Connection Type` or `Import from URL` restores prior screen cleanly:** Pressing `Cancel` or `Escape` dismisses the popup without clobbering the Start Screen welcome state or an active workspace (pinned in Task 2).

---

### Task 1: `ConnectionTypeModal`, `ImportUrlModal`, and `ConnectionForm` Draft Support

**Files:**
- Create: `src/components/ConnectionModal/ConnectionTypeModal.tsx`
- Create: `src/components/ConnectionModal/ImportUrlModal.tsx`
- Modify: `src/components/ConnectionModal/ConnectionForm.tsx`
- Modify: `src/components/ConnectionModal/ConnectionModal.tsx`
- Modify: `src/components/StartScreen/start-screen.css`
- Create: `src/components/__tests__/connection-picker-modals.test.tsx`

**Interfaces:**
- Produces:
  - `ConnectionTypeOption { id: "postgres" | "mysql" | "mariadb" | "sqlite"; label: string; engine: Engine; defaultPort?: number }`
  - `ConnectionTypeModal({ onSelect: (option: ConnectionTypeOption) => void; onCancel: () => void })`
  - `ImportUrlModal({ onImport: (draft: { profile: Partial<ConnectionProfile>; password?: string }) => void; onCancel: () => void })`
  - `ConnectionFormProps`: adds `isNew?: boolean` and `initialSecrets?: ResolvedSecrets` (title uses `isNew ?? !initial`; Delete button renders only when `!isNew && initial && onDelete`)

- [ ] **Step 1: Write failing tests in `src/components/__tests__/connection-picker-modals.test.tsx`**
- [ ] **Step 2: Run `pnpm test src/components/__tests__/connection-picker-modals.test.tsx` (verify RED)**
- [ ] **Step 3: Implement `ConnectionTypeModal.tsx`, `ImportUrlModal.tsx`, `ConnectionForm.tsx` (`isNew` + `initialSecrets`), `ConnectionModal.tsx`, and modal CSS**
- [ ] **Step 4: Run `pnpm test && pnpm tsc --noEmit` (verify GREEN)**
- [ ] **Step 5: Commit**

---

### Task 2: Wire `ConnectionTypeModal` & `ImportUrlModal` into `StartScreen` and `App.tsx`

**Files:**
- Modify: `src/components/StartScreen/StartScreen.tsx`
- Modify: `src/App.tsx`
- Modify: `src/components/__tests__/start-screen.test.tsx`
- Modify: `src/components/__tests__/app-shell.test.tsx`

**Interfaces:**
- Consumes: `ConnectionTypeModal`, `ImportUrlModal`, `ConnectionForm` (`isNew`, `initialSecrets`) from Task 1
- Produces:
  - `StartScreenEditing { profile?: ConnectionProfile; initialSecrets?: ResolvedSecrets; initialMode?: ConnectionFormMode; isNew?: boolean }`
  - `App.tsx`: `pickerModal: "type" | "url" | null` state; `+ New Connection` (Start Screen, Connections modal, CommandPalette) opens `ConnectionTypeModal` → sets `editor` to fresh draft for chosen engine (`isNew: true`); `Import from URL` opens `ImportUrlModal` → sets `editor` to parsed draft + `initialSecrets` (`isNew: true`).

- [ ] **Step 1: Write failing integration tests in `src/components/__tests__/app-shell.test.tsx`**
- [ ] **Step 2: Run `pnpm test src/components/__tests__/app-shell.test.tsx` (verify RED)**
- [ ] **Step 3: Implement wiring in `StartScreen.tsx` and `App.tsx`, update affected tests**
- [ ] **Step 4: Run full verification suite (`pnpm test && pnpm tsc --noEmit && pnpm build && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path src-tauri/Cargo.toml`)**
- [ ] **Step 5: Commit**
