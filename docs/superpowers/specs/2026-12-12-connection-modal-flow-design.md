# Two-Step Connection Modal Flow on Start Screen — Design

**Date:** 2026-12-12  
**Size:** Small change (frontend-only, 4 component files + CSS + tests)

## Intent & Why

On the Start Screen (`!hasOpenConnections`), clicking `+ New Connection` opens the `Select Connection Type` modal, but Step 2 (`New connection`) — and `Edit connection` — currently render inline inside the right pane of `StartScreen` instead of in a popup modal. Moving Step 2 into `ConnectionModal` everywhere gives a consistent Beekeeper-style two-step popup modal flow while keeping the Start Screen Welcome view visible underneath.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Always open `New connection` and `Edit connection` inside `ConnectionModal` (popup dialog) on both the Start Screen and the connected workspace.
  - Support a **Back** button on Step 2 (`New connection` modal) when launched from `Select Connection Type` or `Import from URL` so users can switch engine or re-import without starting over.
  - Keep `StartScreen` focused on saved/recent connections + the Welcome view (remove inline `ConnectionForm` rendering and unused inline form styles).
  - Hide `ConnectionModal` when `prompt` (`PromptSecretModal` / `SshHostKeyModal`) or `pickerModal` (`ConnectionTypeModal` / `ImportUrlModal`) is active so modals never stack awkwardly.
- **Non-Goals:**
  - No Rust backend changes or new database engines.
  - No changes to `ConnectionTypeModal` or `ImportUrlModal` search/validation behavior.
- **Anti-Goals:**
  - Never leave an in-flight connection/test attempt running after clicking `Back` or `Cancel`.
  - Never show `Back` when editing an existing saved connection profile.

## Constraints

- Reuse existing `Modal`, `ConnectionModal`, `ConnectionForm`, `ConnectionTypeModal`, and `ImportUrlModal` components.
- Preserve existing accessibility (`role="dialog"`, `aria-modal="true"`, `Escape` closes, focus trap) and keyboard navigation.

## Approaches Considered

- **Approach A — Lift `ConnectionModal` to top-level `App.tsx` + add `onBack` step transition (Selected):** Move `ConnectionModal` next to `ConnectionTypeModal` / `ImportUrlModal` at the bottom of `App.tsx`, track `source?: "type" | "url"` on `editor` state, add optional `onBack` to `ConnectionForm` / `ConnectionModal`, and remove inline form rendering from `StartScreen`. Small, surgical diff reusing tested components.
- **Approach B — Unified `ConnectionWizardModal` owning Step 1 and Step 2 inside one `<Modal>` shell:** Avoids backdrop remount between steps, but requires rewriting modal wiring and tests across four components for negligible visual benefit. Rejected.

## Decisions

- **Decided by user:** Two-step popup modal (`Select Connection Type` → `New connection` modal with `Back` button), using **Approach A**.
- **Our calls:**
  - Clicking `Back` from a `ConnectionTypeModal` draft returns to `Select Connection Type`; clicking `Back` from an `ImportUrlModal` draft returns to `Import from URL`. Both cancel any active attempt and clear `modalMessage`.
  - Remove the now-unused `variant="inline"` branch in `ConnectionForm` and `.start-editor-scroll` / `.start-editor-card` / `.inline-form-header` CSS rules in `start-screen.css` to keep the codebase clean.
  - Pass `editingProfileId?: string` to `StartScreen` only to keep the sidebar row highlight when editing an existing profile; deleting saved profiles remains accessible via the Start Screen sidebar row action and the `Connections` modal.
  - Update `StartScreen` and `App` tests to verify the popup modal flow and `Back` navigation in both disconnected and connected states.

## Left to the Builder

- Exact button spacing/placement of `Back` inside `.modal-actions` (left-aligned or leftmost action button, disabled while `busy`).
- Exact test cases for `Back` navigation, `Escape` dismissal, and modal hiding when stacked over/under prompts.
