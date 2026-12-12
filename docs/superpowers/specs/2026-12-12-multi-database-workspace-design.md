# Multi-Database Workspace in One Window — Design Spec

## Goal
Make opening and working across multiple live database connections in a single `dbtinker` window effortless, clear, and safe — supporting side-by-side table/query comparison in split panes while keeping the UI lightweight and uncluttered.

## Decisions
- **Workspace model:** Shared workspace across all open connections (tabs from multiple connections can live side-by-side in the same tab bar or split panes).
- **Sidebar sync:** Focusing a connected tab (or clicking into a split pane whose active tab belongs to another live connection) automatically syncs the sidebar & `ConnectionBar` active connection to match. Clicking a connection pill directly in `ConnectionBar` switches the sidebar without closing or moving open tabs. Focusing a disconnected tab leaves the current active sidebar connection untouched.
- **Connection granularity:** One live connection per saved profile (multi-DB on the same server profile and multi-OS-window remain deferred and cleanly compatible later).
- **Backend impact:** None — `ConnectionRegistry`, `openConnections`, SQL sessions, and staged edits are already isolated by `connectionId`.

## UI & Behavior Design

### 1. Connection Bar (`src/components/ConnectionBar/ConnectionBar.tsx`)
- Wrap each open connection in a `.connection-pill-group` containing:
  - Main pill button (`.connection-pill`, `aria-pressed`): env color dot, connection `name`, subtle active database label (`/ <database>`) when connected to a named database (truncated cleanly), and read-only lock icon if `readOnly`.
  - Quick disconnect icon button (`.connection-pill-close`, `aria-label="Disconnect <name>"`, visible on hover/focus/active pill) calling `onDisconnectConnection(connection.connectionId)` with the existing unsaved-edits & SQL activity guards.
- Add a compact `+` icon button right after the connection pills (`aria-label="Open another connection"`, `title="Open another connection"`) that opens the Connections modal — keeping the bar sleek (no bulky `+ Connect` text button).
- Keep the `•••` connection menu (`Manage connections…`, `Edit connection`, `Drop database…`, `Disconnect`) intact for the active connection.

### 2. Connections Modal (`src/App.tsx`)
- For each saved profile, check whether it currently has an active entry in `openConnections`:
  - **Connected:** Display a subtle `Connected` badge next to the profile name, show the live active database in the subtitle if present, and offer `Active` (disabled when currently selected in sidebar) or `Switch` (focuses that connection and closes the modal) plus `Disconnect`.
  - **Disconnected:** Keep `Connect <name>` (connects alongside any already-open connections, activates it, and closes the modal).
- Preserve `Edit`, `Delete`, and `New connection` actions.

### 3. Tab Origin Badges (`src/components/SplitWorkspace/PaneTabBar.tsx`)
- Compute `showOrigin = Object.keys(openConnections).length > 1 || distinctProfileCount > 1`.
- When `showOrigin` is `false` (single connection workspace), tabs stay identical to today (`● users`).
- When `showOrigin` is `true`, each tab renders a compact muted `.pane-tab-origin` label showing the connection/profile name right after the tab title, plus a descriptive `title` tooltip (`<Connection> / <database> · <schema.object>`).

### 4. Auto-Sync Sidebar on Tab / Pane Focus (`src/App.tsx`, `src/components/SplitWorkspace/SplitWorkspace.tsx`, `src/components/SplitWorkspace/PaneTabBar.tsx`)
- Sync `activeConnectionId` to `tab.connectionId` whenever:
  1. `workspace.activeTabId` changes to a connected tab whose `connectionId` exists in `openConnections`, OR
  2. The user explicitly clicks a connected tab in `PaneTabBar` or focuses a pane whose active tab is connected (even if `activeTabId` was already that tab after the user briefly clicked another connection pill in `ConnectionBar`).
- Clicking a connection pill in `ConnectionBar` only updates `activeConnectionId` and never forces a tab switch.
- Focusing a disconnected tab leaves `activeConnectionId` unchanged.

## Verification
- Unit tests in `workspace-shell.test.tsx`: `ConnectionBar` pills (DB label, quick `×` disconnect, `+` open another connection), `PaneTabBar` origin badge visibility (hidden for 1 connection, shown for 2+ connections).
- Integration tests in `app-shell.test.tsx`: opening a second saved connection via `+`, seeing `Connected` / `Switch` / `Disconnect` in the Connections modal, side-by-side split tabs from two live connections with origin labels, auto-syncing sidebar when clicking tabs/panes from another connection, keeping sidebar independent when clicking a connection pill, and disconnecting one connection via pill `×` while the other remains live.
- `pnpm test`, `pnpm tsc --noEmit`, `pnpm build`.
