# Start Screen & Split-Pane Close Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Beekeeper Studio–style Start Screen (saved/recent connections sidebar + inline connection form & URL import) whenever no database is connected, and add safe split-pane closing (`×` button, `Cmd+W` on empty split panes, and auto-collapse on drag).

**Architecture:** Extract the connection editor form out of `ConnectionModal` into a shared `ConnectionForm` component used both inline inside a new `StartScreen` (rendered by `App.tsx` whenever `openConnections` is empty) and inside `ConnectionModal` (when already connected). Persist an optional `lastConnectedAt` Unix epoch timestamp on `ConnectionProfile` in Rust/TS to drive the Recent list across restarts, and add guarded `closePane` + `moveTab` auto-collapse in `useWorkspaceStore` / `SplitWorkspace` / `App.tsx`.

**Tech Stack:** Rust (`serde`, Tauri v2), React 19, TypeScript, Zustand, Tailwind CSS v4 / CSS variables, Lucide icons, Vitest, Testing Library, pnpm.

**Spec:** [docs/superpowers/specs/2026-12-05-start-screen-and-pane-close-design.md](../specs/2026-12-05-start-screen-and-pane-close-design.md)

## Global Constraints

- Backward-compatible `connections.json`: `last_connected_at` (`lastConnectedAt`) must default to `None` / `undefined` when absent so existing profiles load cleanly.
- Secrets (DB password, SSH password, SSH passphrase) must never be written to `connections.json` when stamping `lastConnectedAt`.
- Whenever `Object.keys(openConnections).length === 0`, `App` always renders `StartScreen` first (even if `workspace.json` holds restored tabs); connecting to any database transitions immediately into the workspace with restored tabs intact.
- `StartScreen` supports both light and dark themes via existing CSS custom properties and contains zero upgrade banners, telemetry, accounts, or demo-database seeding.
- Existing `PromptSecretModal`, `SshHostKeyModal`, and `ConnectionModal` (when already connected) workflows must keep working unchanged.
- Closing a split pane with dirty staged table edits, an active table commit, or an open SQL transaction must run the same confirmation/blocking guard and best-effort `ipc.closeSqlSession` cleanup as tab close and app quit.

## Review Focus

- **Legacy `connections.json` & editing a recently connected profile:** Loading a profile JSON without `lastConnectedAt` must succeed, and editing/saving an already-connected profile must preserve its `lastConnectedAt` instead of wiping it from the Recent list (pinned in Task 1).
- **Closing a split pane containing a dirty table tab or open SQL transaction:** Clicking `×` Close Pane on a multi-tab split pane must lock all tabs in that pane, block if a table commit is in flight, prompt before discarding dirty edits or open transactions, and still remove the pane if `ipc.closeSqlSession` rejects (pinned in Task 2).
- **Dragging the last tab out of a split pane & `Cmd+W` on single vs split empty panes:** Dragging the only tab from pane A to pane B must collapse pane A without losing the tab, while `Cmd+W` on an empty single root pane must be a safe no-op and `Cmd+W` on an empty split pane must close only that pane (pinned in Task 2).
- **Connecting from Start Screen when secrets or SSH host-key trust are required:** Clicking a saved/recent profile or submitting the inline `ConnectionForm` on `StartScreen` must still open `PromptSecretModal` / `SshHostKeyModal` cleanly and transition to the workspace with restored tabs bound once connect succeeds (pinned in Task 3).
- **Disconnecting the last active connection returns to Start Screen with updated Recent list:** Disconnecting the final open connection must return to `StartScreen` and display that connection at the top of `RECENT` without needing an app restart (pinned in Task 3).

---

## File Structure

### Rust Backend (`src-tauri/`)
- Modify: `src-tauri/src/types.rs` — add optional `#[serde(default)] pub last_connected_at: Option<u64>` to `ConnectionProfile`.
- Modify: `src-tauri/src/commands/connections.rs` — preserve `last_connected_at` in `save_profile`, stamp Unix epoch seconds via `record_last_connected` on successful `connect_profile`.
- Modify: `src-tauri/src/commands/tests.rs` — unit tests for `last_connected_at` serde compatibility, `save_profile` preservation, and `record_last_connected`.

### Frontend (`src/`)
- Modify: `src/lib/ipc.ts` — add `lastConnectedAt?: number | null` to `ConnectionProfile`.
- Modify: `src/state/connections.ts` — update in-memory profile `lastConnectedAt` upon successful `connect()`.
- Modify: `src/state/workspace.ts` — add `closePane(paneId: string)` and auto-collapse empty source pane in `moveTab`.
- Modify: `src/components/SplitWorkspace/PaneTabBar.tsx`, `src/components/SplitWorkspace/SplitWorkspace.tsx` — add `canClosePane` / `onClosePane` and `×` Close Pane button.
- Create: `src/components/ConnectionModal/ConnectionForm.tsx` — reusable connection form supporting `variant: "modal" | "inline"` and `initialMode: "form" | "uri"`.
- Modify: `src/components/ConnectionModal/ConnectionModal.tsx` — thin `<Modal>` wrapper around `ConnectionForm`.
- Create: `src/components/StartScreen/relative-time.ts` — pure relative-time formatter (`just now`, `5m ago`, `2h ago`, `3 days ago`, etc.).
- Create: `src/components/StartScreen/StartScreen.tsx`, `src/components/StartScreen/start-screen.css` — Beekeeper-style Start Screen (left: `+ New Connection`, filter, `SAVED`, `RECENT`, theme toggle; right: Welcome view with `+ New Connection` & `Import from URL` swapping inline to `ConnectionForm`).
- Modify: `src/App.tsx` — render `StartScreen` when `openConnections` is empty; wire guarded `closePane` and empty-pane `Cmd+W`.
- Create: `src/components/__tests__/start-screen.test.tsx`.
- Modify: `src/state/__tests__/workspace.test.ts`, `src/components/__tests__/workspace-shell.test.tsx`, `src/components/__tests__/app-shell.test.tsx`, `src/components/__tests__/sql-editor.test.tsx`.

---

### Task 1: Persistent `lastConnectedAt` on `ConnectionProfile` (Rust + TS)

**Files:**
- Modify: `src-tauri/src/types.rs:73-105`
- Modify: `src-tauri/src/commands/connections.rs:217-244, 338-357`
- Modify: `src-tauri/src/commands/tests.rs`
- Modify: `src/lib/ipc.ts:19-35`
- Modify: `src/state/connections.ts:75-94`

**Interfaces:**
- Consumes: existing `ConnectionProfile` (`types.rs` / `ipc.ts`), `AppStorage::load_profiles` / `save_profiles`, `useConnectionsStore.connect`
- Produces:
  - `ConnectionProfile.last_connected_at: Option<u64>` (`#[serde(default)]`, serialized as `lastConnectedAt`)
  - `pub(crate) fn record_last_connected(storage: &AppStorage, profile_id: &str, epoch_secs: u64) -> Result<(), AppError>` in `src-tauri/src/commands/connections.rs`
  - `ConnectionProfile.lastConnectedAt?: number | null` in `src/lib/ipc.ts`
  - `useConnectionsStore.connect(...)` stamps `lastConnectedAt: Math.floor(Date.now() / 1000)` on the matching in-memory profile upon connect success

- [ ] **Step 1: Write failing Rust unit tests in `src-tauri/src/commands/tests.rs`**

Add tests pinning Review Focus #1:
- `legacy_profile_without_last_connected_at_deserializes_and_record_updates_timestamp`: deserialize JSON missing `lastConnectedAt` into `ConnectionProfile` (`assert_eq!(p.last_connected_at, None)`), save it to a temp `AppStorage`, call `record_last_connected(&storage, &p.id, 1_765_000_000)`, reload, and assert `last_connected_at == Some(1_765_000_000)` and no secret fields appear in raw `connections.json`.
- `save_profile_preserves_existing_last_connected_at_when_incoming_is_none`: save a profile with `last_connected_at: Some(1_765_000_000)`, run `preserve_last_connected_at` (used by `save_profile`) with an edited copy having `last_connected_at: None`, and assert `Some(1_765_000_000)` is preserved.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test --manifest-path src-tauri/Cargo.toml commands::tests::`
Expected: FAIL (missing `last_connected_at` field and helper functions)

- [ ] **Step 3: Implement `last_connected_at` in Rust and `lastConnectedAt` in TS**

- `src-tauri/src/types.rs`: add `#[serde(default)] pub last_connected_at: Option<u64>` to `ConnectionProfile`. Update any struct literals in `src-tauri/` tests/code to include `last_connected_at: None` (check `cargo test --no-run`).
- `src-tauri/src/commands/connections.rs`:
  - In `save_profile`, when `existing` profile is found and `profile.last_connected_at.is_none()`, copy `existing.last_connected_at` onto `profile` before replacing.
  - Add `pub(crate) fn record_last_connected(storage: &AppStorage, profile_id: &str, epoch_secs: u64) -> Result<(), AppError>` that loads profiles, updates `last_connected_at = Some(epoch_secs)` on the matching entry, and saves.
  - In `connect_profile`, inside the post-open `storage_lock()` block after `register_connection(...)`, best-effort call `let _ = record_last_connected(&state.storage, &profile.id, now_epoch_secs());` (best-effort so a disk hiccup never breaks an already-opened DB connection).
- `src/lib/ipc.ts`: add `lastConnectedAt?: number | null;` to `ConnectionProfile`.
- `src/state/connections.ts`: in `connect(...)`, when `ipc.connectProfile` resolves, also update `profiles` in Zustand state so the connected profile's `lastConnectedAt` is set to `Math.floor(Date.now() / 1000)`.

- [ ] **Step 4: Run Rust tests, clippy, and TS typecheck**

Run:
```bash
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
pnpm tsc --noEmit
```
Expected: All Rust tests PASS, 0 clippy warnings, 0 TS errors.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/types.rs src-tauri/src/commands/ src/lib/ipc.ts src/state/connections.ts
git commit -m "feat: persist lastConnectedAt timestamp on connection profiles"
```

---

### Task 2: Split-Pane Close Ergonomics (`closePane`, `PaneTabBar` `×`, `Cmd+W`, `moveTab` Auto-Collapse)

**Files:**
- Modify: `src/state/workspace.ts:18-41, 198-222`
- Modify: `src/components/SplitWorkspace/PaneTabBar.tsx:5-113`
- Modify: `src/components/SplitWorkspace/SplitWorkspace.tsx:21-26, 179-185`
- Modify: `src/App.tsx:290-350, 401-428, 662-667`
- Modify: `src/state/__tests__/workspace.test.ts`
- Modify: `src/components/__tests__/workspace-shell.test.tsx`
- Modify: `src/components/__tests__/app-shell.test.tsx`

**Interfaces:**
- Consumes: `useWorkspaceStore`, `useStagedEditsStore` (`lockTabsForClose`, `pendingCount`, `clearTab`), `ipc.getSqlActivity`, `ipc.closeSqlSession`
- Produces:
  - `WorkspaceState.closePane: (paneId: string) => void` (no-op if `layout.type !== "split"` or pane not found; removes pane via `removePane`, deletes its `tabIds` from `tabs`, focuses a surviving pane, schedules `workspace.json` save)
  - `WorkspaceState.moveTab` auto-collapses `fromPane` when `fromPane !== toPane && stripped.tabIds.length === 0 && layout.type === "split"`
  - `PaneTabBarProps`: adds `canClosePane?: boolean` and `onClosePane?: (paneId: string) => void`; renders `<button className="icon-button" aria-label="Close pane" title="Close pane" onClick={() => onClosePane(pane.id)}><X size={14} /></button>` when `canClosePane && onClosePane`
  - `SplitWorkspaceProps`: adds `onClosePane?: (paneId: string) => void` (passes `canClosePane={layout.type === "split"}` down to `PaneTabBar`)
  - `App.tsx` guarded `closePane(paneId)`: finds all tabs in `paneId`, locks them via `lockTabsForClose`, checks dirty staged edits + open SQL transactions / running SQL, prompts if needed, closes SQL sessions best-effort (`Promise.allSettled`), clears staged edits, calls `workspace.closePane(paneId)`, and flushes workspace

- [ ] **Step 1: Write failing tests pinning Review Focus #2 and #3**

Add tests in:
- `src/state/__tests__/workspace.test.ts`:
  - `closePane removes a split pane and its tabs while ignoring the sole root pane`
  - `moveTab collapses the source split pane when its last tab is moved to another pane`
- `src/components/__tests__/workspace-shell.test.tsx`:
  - `shows a Close pane button only when split and invokes onClosePane`
- `src/components/__tests__/app-shell.test.tsx`:
  - `closes an empty split pane on Cmd+W without closing the sole root pane`
  - `guards closing a split pane with dirty staged edits or open SQL transaction and proceeds when closeSqlSession fails`

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `pnpm test src/state/__tests__/workspace.test.ts src/components/__tests__/workspace-shell.test.tsx src/components/__tests__/app-shell.test.tsx`
Expected: FAIL (`closePane` missing, Close pane button missing, empty split pane not collapsed)

- [ ] **Step 3: Implement `closePane`, `moveTab` auto-collapse, `PaneTabBar` `×`, and `App.tsx` guard + `Cmd+W`**

- `src/state/workspace.ts`:
  - Add `closePane(paneId)` removing `paneId` when `layout.type === 'split'`, deleting all `pane.tabIds` from `tabs`, selecting surviving `activePaneId` (or `firstPane(next)`), and persisting.
  - Update `moveTab`: after computing `stripped`, if `fromPane !== toPane && stripped.tabIds.length === 0 && layout.type === 'split'`, update `toPane` first and then call `removePane(..., fromPane)` so empty split panes never linger after dragging out their last tab.
- `src/components/SplitWorkspace/PaneTabBar.tsx` & `SplitWorkspace.tsx`:
  - Thread `rootIsSplit` (from `SplitWorkspace`'s top-level `layout.type === "split"`) and `onClosePane` into `PaneTabBar`; render the `Close pane` (`X`) button inside `.pane-actions` when `canClosePane && onClosePane`.
- `src/App.tsx`:
  - Add `closePane(paneId: string)` reusing the same lifecycle lock (`lifecycleBusy` + `useStagedEditsStore.getState().lockTabsForClose(tabIds)`), dirty/tx/running-SQL prompt, best-effort `Promise.allSettled` `ipc.closeSqlSession`, `clearTab`, `workspace.closePane(paneId)`, and `flushWorkspace()`.
  - Update `closeActive` (`Cmd+W` / native Close Tab): if `state.activeTabId`, call `closeTab(state.activePaneId, state.activeTabId)`; else if `state.layout.type === "split"`, call `closePane(state.activePaneId)`.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

Run: `pnpm test && pnpm tsc --noEmit`
Expected: All Vitest suites PASS, 0 TS errors.

- [ ] **Step 5: Commit**

```bash
git add src/state/workspace.ts src/components/SplitWorkspace/ src/App.tsx src/state/__tests__/workspace.test.ts src/components/__tests__/workspace-shell.test.tsx src/components/__tests__/app-shell.test.tsx
git commit -m "feat: add guarded closePane button, empty-pane Cmd+W, and drag auto-collapse"
```

---

### Task 3: Shared `ConnectionForm`, Beekeeper-Style `StartScreen`, and `App.tsx` Integration

**Files:**
- Create: `src/components/ConnectionModal/ConnectionForm.tsx`
- Modify: `src/components/ConnectionModal/ConnectionModal.tsx`
- Create: `src/components/StartScreen/relative-time.ts`
- Create: `src/components/StartScreen/StartScreen.tsx`
- Create: `src/components/StartScreen/start-screen.css`
- Modify: `src/App.tsx`
- Create: `src/components/__tests__/start-screen.test.tsx`
- Modify: `src/components/__tests__/app-shell.test.tsx`, `src/components/__tests__/sql-editor.test.tsx`

**Interfaces:**
- Consumes: `ConnectionProfile`, `ResolvedSecrets`, `parseConnectionUri`, `useConnectionsStore`, `useWorkspaceStore`, `resolveTheme` / `toggleTheme`, `ConnectionIntent`
- Produces:
  - `ConnectionForm({ profile, keychainAvailable, busy, message, initialMode, variant, onSubmit, onCancel, onDelete })`: shared form used by both `ConnectionModal` (`variant="modal"`) and `StartScreen` (`variant="inline"`). When `initialMode === "uri"`, focuses the connection URI input on mount and highlights the URL prefill section. Preserves `profile?.lastConnectedAt` when editing.
  - `formatRelativeTime(epochSecs: number, nowMs?: number): string` in `src/components/StartScreen/relative-time.ts`
  - `StartScreen({ profiles, keychainAvailable, busy, theme, notice, modalMessage, editing, onStartNew, onStartImportUrl, onEditProfile, onCancelEdit, onConnectProfile, onDeleteProfile, onSubmitForm, onToggleTheme, onDismissNotice })`:
    - Left sidebar: `+ New Connection` button, `Filter` input (filters both `SAVED` and `RECENT` by name, host, database, filePath, engine), **SAVED** list with count pill (`name`, subtitle, engine pill, env color bar, click to connect, Edit & Delete action buttons), **RECENT** list (profiles with `lastConnectedAt != null` sorted descending, max 6, with relative timestamp + engine pill, click to connect), bottom-left theme toggle button.
    - Right panel: when `editing === undefined`, shows centered `Welcome to dbtinker` with subtitle (`Start by adding a new connection. Or connect from a URL.`), **`+ New Connection`** and **`Import from URL`** buttons, and subtle footer `dbtinker 0.1.0`; when `editing` is set (`{ profile?: ConnectionProfile; initialMode?: "form" | "uri" }`), renders `ConnectionForm` inline (`variant="inline"`).
  - `App.tsx`: renders `StartScreen` whenever `ready && Object.keys(connections.openConnections).length === 0`, keeping `PromptSecretModal` and `SshHostKeyModal` overlaid on top; transitions immediately into `ConnectionBar` + `SchemaSidebar` + `SplitWorkspace` when any connection opens (with restored tabs bound to the connected profile).

- [ ] **Step 1: Write failing tests in `src/components/__tests__/start-screen.test.tsx`**

Test:
- `renders Beekeeper-style StartScreen with Saved, Recent (sorted by lastConnectedAt), Filter, and Welcome actions` (verifies `SAVED` count, `RECENT` ordering & relative time, filtering narrows both lists, and zero upgrade/upsell copy).
- `swaps right panel to inline ConnectionForm for + New Connection, Import from URL (focusing URI input), and Edit` (verifies inline form submit for `connect` / `save` / `test`, Cancel returning to Welcome, and Delete triggering `onDeleteProfile`).
- `formatRelativeTime` covers `<60s` (`just now`), minutes, hours, days, and months.

Also add end-to-end integration tests in `src/components/__tests__/app-shell.test.tsx` pinning Review Focus #4 & #5:
- Launching `<App />` with 0 open connections and restored workspace tabs shows `StartScreen` (without calling `ipc.connectProfile`), and clicking a saved connection opens `PromptSecretModal` / `SshHostKeyModal` when required and transitions into the workspace with restored tabs bound once connected.
- Disconnecting the last active connection returns to `StartScreen` with that connection now appearing in `RECENT`.
- Multi-connection workspace keeps showing `SplitWorkspace`'s `Reconnect` overlay on a tab whose profile is disconnected while another connection remains open.

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `pnpm test src/components/__tests__/start-screen.test.tsx`
Expected: FAIL (StartScreen & relative-time missing)

- [ ] **Step 3: Implement `ConnectionForm`, `ConnectionModal` wrapper, `StartScreen` + CSS, and `App.tsx` wiring**

- Extract `ConnectionForm.tsx` from `ConnectionModal.tsx` without duplicating form/validation/URI/SSH/file-picker logic; keep `ConnectionModal.tsx` as a thin `<Modal>` wrapper preserving `ConnectionModalProps` for existing callers/tests.
- Implement `relative-time.ts`, `StartScreen.tsx`, and `start-screen.css` (using existing theme CSS variables `--bg`, `--surface`, `--surface-2`, `--border`, `--text`, `--muted`, `--accent` so both light and dark modes match `dbtinker` cleanly and echo the Beekeeper Studio proportions).
- Update `App.tsx` so `Object.keys(connections.openConnections).length === 0` renders `StartScreen` (passing `editor`, `modalMessage`, `busy`, `notice`, theme toggle, connect/edit/delete/submit handlers), while keeping `PromptSecretModal` and `SshHostKeyModal` mounted at root so auth prompts & SSH fingerprint approval work seamlessly from `StartScreen`.
- Update existing disconnected-launch tests in `src/components/__tests__/app-shell.test.tsx` and `src/components/__tests__/sql-editor.test.tsx` to connect via `StartScreen` (clicking the saved profile in `StartScreen` instead of `Reconnect` when 0 connections are open) while keeping every behavioral assertion intact.

- [ ] **Step 4: Run full verification suite**

Run:
```bash
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
pnpm test
pnpm tsc --noEmit
pnpm build
```
Expected: 0 clippy warnings, all Rust tests PASS, all Vitest suites PASS with zero stderr warnings, 0 TS errors, clean Vite production build.

- [ ] **Step 5: Commit**

```bash
git add src/components/ConnectionModal/ src/components/StartScreen/ src/App.tsx src/components/__tests__/
git commit -m "feat: add Beekeeper-style start screen with inline connection form and recent list"
```
