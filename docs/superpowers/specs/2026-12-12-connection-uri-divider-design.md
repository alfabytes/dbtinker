# Connection URI Field Retention & Divider — Design

**Date:** 2026-12-12  
**Size:** Small change (single component `ConnectionForm.tsx` + tests)

## Intent & Why

Pasting a database URL into `Connection URI` inside `New connection` currently parses the URL into the fields below and immediately wipes the `Connection URI` input (`setUri("")`), which makes the paste feel broken. In addition, `Connection URI` sits directly above `Name` and `Engine` with no visual separation from the manual connection fields.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Place `Name` and `Engine` at the top of `ConnectionForm`.
  - For network engines (`postgres`, `mysql`), show `Connection URI`, followed by a clean horizontal `— or —` divider, followed by the manual fields (`Host`, `Port`, `Username`, `Database`, `Password`).
  - Keep pasted/typed text visible in `Connection URI` (never auto-clear on parse) while populating the fields below live when the URI is valid.
  - Show a quiet inline validation hint when `Connection URI` has non-empty invalid text.
  - Keep manual field edits independent (editing `Host`/`Port`/`Username`/`Database`/`Password`/`SSL mode` is never overwritten unless `Connection URI` itself is edited again).
  - Hide `Connection URI` and the `— or —` divider when `Engine` is `SQLite` (which uses a local file path), and clear ephemeral `uri` state when switching engines manually.
- **Non-Goals:**
  - No Rust backend or storage schema changes.
  - No `ImportUrlModal` changes (Start Screen `Import from URL` stays unchanged).
- **Anti-Goals:**
  - Never persist the raw `Connection URI` string (which may contain a password) to `connections.json` or `localStorage`.

## Approaches Considered

1. **Keep both visible with an `— or —` divider; URI stays in the box and fills fields live until edited (Selected):** Gives immediate visibility into both the pasted URI and parsed fields (`Host`, `Port`, `SSL mode`) without wiping the input, and lets users tweak individual fields freely.
2. **Parse-on-submit only / dim manual fields when URI is non-empty:** Clear either/or model, but hides parsed port/SSL/database values until after submit. Rejected.
3. **Segmented toggle (`Fields` | `Connection URI`):** Hides one mode at a time rather than separating both with a divider. Rejected.

## Decisions

- **Decided by user:** Approach 1 (`— or —` divider, URI stays visible in the box and fills fields live, manual field edits stay independent).
- **Our calls:**
  - Move `Name` + `Engine` above `Connection URI` so the divider cleanly separates `Connection URI` from the network connection parameters (`Host`, `Port`, `Username`, `Database`, `Password`).
  - Hide `Connection URI` and the divider when `Engine === "sqlite"`; clear `uri` alongside `secrets` when the user manually switches `Engine`.
  - Show a non-blocking inline hint if `Connection URI` is non-empty and invalid (so typing/pasting errors are immediately visible without blocking submission when manual fields are valid).

## Left to the Builder

- Exact Tailwind styling for the `— or —` divider (`flex items-center gap-3 text-[11px] text-muted-foreground` with `border-t border-border` lines) and test assertions in `workspace-shell.test.tsx` / `connection-picker-modals.test.tsx`.
