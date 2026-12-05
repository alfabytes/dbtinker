# Start Screen & Split-Pane Close Design

**Date:** 2026-12-05  
**Scope:** Small UX enhancement on top of `dbtinker` v1 (`5f4f63d`)

## Intent & Why

Two friction points surfaced immediately on first launch of `dbtinker` v1:
1. Launching with no active database connection opens an empty workspace (`ConnectionBar` + empty `SchemaSidebar` + empty `SplitWorkspace`), forcing users to discover the `Connect` modal before seeing saved connections.
2. Splitting panes creates empty panes that have no **Close Pane** button, ignore `Cmd+W`, and stay behind when their last tab is dragged away—trapping users with unclosable empty panes.

Replacing the disconnected workspace with a Beekeeper Studio–style start screen makes connecting immediate and clean, while adding direct split-pane closing prevents trapped empty panes once connected.

## Goals, Non-Goals, and Anti-Goals

**Goals:**
- Always show a dedicated **Start Screen** whenever 0 database connections are active (on launch and after disconnecting the last active connection).
- Left sidebar of the Start Screen: `+ New Connection` button, instant `Filter` input, **SAVED** list (count badge, env color dot/accent, connection name, host/port or SQLite file subtitle, engine badge, click to connect, hover Edit/Delete actions), **RECENT** list (most recently connected profiles with relative timestamps), and theme toggle in the bottom-left footer.
- Right panel of the Start Screen: `Welcome to dbtinker` empty state with **`+ New Connection`** and **`Import from URL`** buttons; clicking either (or editing a saved profile) swaps the right panel to the inline `ConnectionForm` (keeping the Saved/Recent sidebar visible). `Import from URL` opens the inline form focused on the URI prefill input.
- Once any connection succeeds, transition into the normal workspace (`ConnectionBar` + `SchemaSidebar` + `SplitWorkspace`), preserving and restoring any saved workspace tabs as before.
- Add **Close Pane** ergonomics to `SplitWorkspace`:
  - Show a Close Pane (`×`) button in `PaneTabBar` whenever `layout.type === "split"` (2+ panes), running the existing unsaved-edits / open-transaction confirmation guard across all tabs in that pane before closing.
  - `Cmd+W` / native Close Tab closes the active split pane when it has no active tab and 2+ panes exist.
  - Dragging the last tab out of a split pane (`moveTab`) automatically collapses the now-empty source pane.

**Non-Goals:**
- No upgrade/upsell banners, accounts, cloud sync, or demo-database seeding.
- No changes to the connected workspace's `ConnectionBar`, `SchemaSidebar`, `DataGrid`, or `SqlEditor` workflows (beyond adding Close Pane).

**Anti-Goals:**
- Never write secrets (passwords/passphrases) into `connections.json` when recording `lastConnectedAt`.
- Never break existing `connections.json` files that lack `lastConnectedAt`.
- Never silently drop staged table edits or open SQL transactions when closing a split pane.

## Constraints

- Backward-compatible `ConnectionProfile` schema (`#[serde(default)] pub last_connected_at: Option<u64>` in Rust, optional `lastConnectedAt?: number | null` in TypeScript).
- Both light and dark themes (using existing CSS theme variables) must look cohesive on the Start Screen.
- Existing `PromptSecretModal` and `SshHostKeyModal` flows must continue working identically when connecting from the Start Screen.
- `ConnectionModal` must keep working as a modal when adding/editing a connection while already connected to another database.

## Approaches Considered

- **Approach A — Shared `ConnectionForm` + Persistent `lastConnectedAt` in `connections.json` (Chosen):** Extract the form internals from `ConnectionModal` into a reusable `ConnectionForm`, render a dedicated `StartScreen` in `App.tsx` when `openConnections` is empty, persist `lastConnectedAt` (epoch seconds) on `ConnectionProfile` in Rust on successful `connect_profile`, and bundle the Close Pane fix. Chosen for single-source-of-truth form logic and durable Recent history across restarts and dev/prod builds.
- **Approach B — Frontend-only Start Screen (`localStorage` Recent):** Avoids Rust changes, but splits connection metadata across `connections.json` and `localStorage`, risking stale/drifted Recent entries. Rejected.

## Decisions

- **Disconnected trigger:** Always show `StartScreen` when `Object.keys(connections.openConnections).length === 0`, even if `workspace.json` holds restored tabs; once connected, show the normal workspace with restored tabs intact.
- **Inline connection form:** Clicking `+ New Connection`, `Import from URL`, or a saved profile's Edit button renders `ConnectionForm` inline on the right side of `StartScreen` (with a `Cancel` / back action returning to the welcome view). Clicking a saved or recent connection row initiates connect immediately (opening `PromptSecretModal` / `SshHostKeyModal` if needed).
- **Recent connections:** Derived from saved `ConnectionProfile` entries with `lastConnectedAt != null`, sorted descending by `lastConnectedAt` (capped to e.g. 5–8 items), displayed with relative time (`just now`, `5m ago`, `2 days ago`). Filtered together with **SAVED** by the sidebar filter box.
- **Close Pane button (our call — confirm if you prefer empty-only):** Shown on every split pane whenever 2+ panes exist, closing all tabs in that pane through the existing dirty-edits / open-tx / active-commit guard before removing the pane.

## Left to the Builder

- Exact spacing, typography, and light/dark styling in CSS matching the existing `dbtinker` palette and the Beekeeper layout proportions.
- Relative time formatting helper for `RECENT` items.
- Unit & component tests covering: Start Screen rendering when disconnected (including with restored tabs), filter + Saved/Recent ordering, inline `+ New Connection` / `Import from URL` / Edit / Delete flows, transition to workspace on connect, `lastConnectedAt` persistence in Rust, and Close Pane button / `Cmd+W` on empty pane / `moveTab` auto-collapse + dirty-tab guard.
