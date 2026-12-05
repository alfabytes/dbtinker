# Connection Type Picker & Import URL Modals Design

**Date:** 2026-12-05  
**Scope:** Small UX enhancement on `feat/dbtinker-v1` (on top of `c7df8e7`)

## Intent & Why

Match Beekeeper Studio's two-step new-connection flow: clicking **`+ New Connection`** opens a **`Select Connection Type`** popup modal first, and clicking **`Import from URL`** opens a focused **`Import from URL`** popup modal. After choosing a type or importing a URL, the popup closes and opens the connection form prefilled for that engine/URL (inline on the right side of `StartScreen` when disconnected, or inside `ConnectionModal` when already connected).

## Goals, Non-Goals, and Anti-Goals

**Goals:**
- **`ConnectionTypeModal` (`Select Connection Type`):**
  - Centered popup modal reusing `Modal.tsx` with autofocused `Search connection types` input.
  - Lists supported engines: **PostgreSQL** (`postgres`, port `5432`), **MySQL** (`mysql`, port `3306`), **MariaDB** (`mysql`, port `3306`), and **SQLite** (`sqlite`).
  - Supports click to select, double-click or `Enter` to confirm, `ArrowUp`/`ArrowDown` keyboard selection, `Escape` / `Cancel` to dismiss, and `Next` button (disabled when no matching item is selected).
  - Triggered from `StartScreen`'s `+ New Connection` buttons (sidebar + welcome), `Connections` modal's `New connection`, and `CommandPalette`'s `New Connection`.
- **`ImportUrlModal` (`Import from URL`):**
  - Centered popup modal reusing `Modal.tsx` with autofocused URL input (`postgres://user:pass@host:5432/database` or `mysql://...`), inline validation via `parseConnectionUri`, and `Cancel` / `Import`.
  - Shows a clear validation message if the pasted URL is not a valid `postgres://`, `postgresql://`, or `mysql://` URI.
  - On `Import`, closes the modal and opens the inline `ConnectionForm` on `StartScreen` prefilled with all parsed fields AND the parsed password (kept strictly in React state / memory, never written to disk unless saved to OS keychain).
- **`ConnectionForm`:** Accept optional `initialSecrets?: ResolvedSecrets` and `isNew?: boolean` so a newly picked type or imported URL starts with the exact prefilled fields while still showing `"New connection"` (and not showing a `Delete` button for an unsaved draft).

**Non-Goals:**
- No unsupported database engines (no SQL Server, TiDB, Redis, BigQuery, etc. in the picker).
- No backend Rust changes.

**Anti-Goals:**
- Never persist parsed URL passwords to `connections.json` or `localStorage`.
- Never show a `Delete` button on an unsaved connection draft created from the type picker or URL import.

## Approaches Considered

- **Approach A — Two dedicated modals (`ConnectionTypeModal` + `ImportUrlModal`) (Chosen):** Two focused, single-responsibility modals that match the clean Beekeeper layout without extra tab chrome and compose cleanly with both `StartScreen` and the connected workspace.
- **Approach B — Single combined tabbed modal (`Type | URL`):** Fewer files, but adds unnecessary tab UI that diverges from the Beekeeper reference. Rejected.

## Decisions

- Engine picker options: **PostgreSQL**, **MySQL**, **MariaDB** (maps to `Engine::Mysql`, default port `3306`), **SQLite**. First matching option is selected by default so pressing `Enter` works immediately.
- `ConnectionTypeModal` is also used when clicking `New connection` from the connected workspace (`Connections` modal / `CommandPalette`) before opening `ConnectionModal`.
- `ImportUrlModal` is opened from `StartScreen`'s `Import from URL` button; the existing inline `Connection URI` field in `ConnectionForm` remains available as a quick prefill shortcut.

## Left to the Builder

- Exact modal styling matching `start-screen.css` / `index.css` in both dark and light themes.
- Unit & integration tests covering `ConnectionTypeModal` (search, keyboard navigation, double-click, Next), `ImportUrlModal` (invalid URI error, valid URI passing parsed fields + in-memory password to `ConnectionForm`), and full `App.tsx` flows from both `StartScreen` and connected workspace.
