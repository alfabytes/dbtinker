# Connection URI Field Retention & Divider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep pasted/typed URLs visible in `ConnectionForm`'s `Connection URI` input, place `Name` + `Engine` above it with a clean `— or —` divider separating `Connection URI` from the manual network fields, hide `Connection URI` for SQLite, and show an inline hint for invalid URI input.

**Architecture:** Single-component refactor in `src/components/ConnectionModal/ConnectionForm.tsx` keeping `uri` as ephemeral React state (never persisted), parsing on `onChange` without clearing `uri`, clearing `uri` when manually switching `Engine`, and keeping manual field edits independent.

**Tech Stack:** React 19, TypeScript, Tailwind CSS v4, shadcn/ui (`Input`, `Label`, `Select`), Vitest + Testing Library.

**Spec:** [docs/superpowers/specs/2026-12-12-connection-uri-divider-design.md](../specs/2026-12-12-connection-uri-divider-design.md)

## Global Constraints

- Frontend-only change in `ConnectionForm.tsx` and frontend tests; zero Rust/IPC changes.
- Never persist raw `Connection URI` text to `connections.json` or `localStorage`.
- Manual edits to `Host`, `Port`, `Username`, `Database`, `Password`, or `SSL mode` must remain independent and never be overwritten unless `Connection URI` is edited again.
- Hide `Connection URI` and the `— or —` divider when `Engine === "sqlite"`.

## Review Focus

- **Pasted URI retained while fields populate:** Pasting `postgres://alice:secret@db.example:5440/warehouse?sslmode=require` into `Connection URI` must keep the exact pasted string in `Connection URI` while filling `Host`, `Port`, `Username`, `Database`, `Password`, and `SSL mode` (pinned in Task 1).
- **Manual edits win after URI paste:** Editing `Port` or `Database` after pasting a URI must submit the edited field values without re-parsing or reverting from `Connection URI` (pinned in Task 1).
- **Invalid URI shows non-blocking hint:** Typing an invalid URI shows an inline hint and clears it once empty or valid, without blocking submission when manual fields are filled (pinned in Task 1).
- **Engine switch clears stale URI and hides URI for SQLite:** Manually switching `Engine` clears `uri` alongside `secrets`, and switching to `SQLite` hides both `Connection URI` and the `— or —` divider (pinned in Task 1).
- **Passwordless URI edit preserves manually typed password:** If a valid pasted/edited URI omits a password, existing `secrets.dbPassword` is preserved rather than wiped (pinned in Task 1).

---

## File Structure

- Modify: `src/components/ConnectionModal/ConnectionForm.tsx` — Reorder `Name`/`Engine` above `Connection URI`, keep `uri` populated on parse, render `— or —` divider between `Connection URI` and network fields, show non-blocking invalid-URI hint, hide `Connection URI` + divider for SQLite, clear `uri` on manual `Engine` change.
- Test: `src/components/__tests__/workspace-shell.test.tsx`, `src/components/__tests__/connection-picker-modals.test.tsx`.

---

### Task 1: Retain Connection URI, Add `— or —` Divider, and Hide URI for SQLite in `ConnectionForm`

**Files:**
- Modify: `src/components/ConnectionModal/ConnectionForm.tsx`
- Test: `src/components/__tests__/workspace-shell.test.tsx`, `src/components/__tests__/connection-picker-modals.test.tsx`

**Interfaces:**
- Consumes: `parseConnectionUri` (`src/lib/uri-parser.ts`), shadcn `Input` / `Label` / `Select` (`@/components/ui/*`)
- Produces: Updated `ConnectionForm` layout (`Name` + `Engine` → `Connection URI` + inline hint → `— or —` divider → `Host`/`Port`/`Username`/`Database`/`Password` for non-SQLite; `Name` + `Engine` → `Database file` for SQLite) with retained `uri` state.

- [ ] **Step 1: Add failing tests in `workspace-shell.test.tsx` and `connection-picker-modals.test.tsx`**

- In `src/components/__tests__/workspace-shell.test.tsx`: assert that after pasting `postgres://alice:secret@db.example:5440/warehouse?sslmode=require` into `Connection URI`, the `Connection URI` input **retains** that exact value (`expect(uriInput.value).toBe(...)`) and the `or` divider is rendered.
- In `src/components/__tests__/connection-picker-modals.test.tsx`: add test `"retains Connection URI on paste, keeps manual edits independent, shows invalid-URI hint, and hides URI for SQLite"`:
  - Renders `ConnectionModal` for PostgreSQL: pastes valid URI → verifies URI remains in box + `Host`/`Port`/`Database`/`Password` populated → edits `Port` to `5439` and submits `Connect` → asserts `port: 5439` (manual edit wins).
  - Enters invalid URI `"not-a-uri"` → asserts inline hint `/postgres:\/\/|mysql:\/\//i` appears; clears URI → hint disappears.
  - Switches `Engine` to `SQLite` → asserts `queryByLabelText("Connection URI")` is `null` and `queryByText("or")` is `null`; switches back to `PostgreSQL` → asserts `Connection URI` input is empty (stale URI cleared).

- [ ] **Step 2: Run targeted tests to verify RED**

Run: `pnpm test src/components/__tests__/workspace-shell.test.tsx src/components/__tests__/connection-picker-modals.test.tsx`
Expected: FAIL (`uriInput.value` is `""` instead of pasted URI; `Connection URI` still shown for SQLite)

- [ ] **Step 3: Implement the layout, retained `uri` state, inline hint, and divider in `ConnectionForm.tsx`**

- Move `Name` and `Engine` into the first `grid-cols-2` row.
- When `profile.engine === "sqlite"`, render `Database file` directly below `Name` + `Engine` (no `Connection URI`, no divider).
- When `profile.engine !== "sqlite"`, render:
  1. `Connection URI` field whose `onChange` calls `setUri(next)` and, if `parseConnectionUri(next.trim())` succeeds, patches `rest` and updates `secrets.dbPassword` when `password` is present — **without calling `setUri("")`**. Compute `const uriInvalid = uri.trim().length > 0 && !parseConnectionUri(uri.trim());` and render a quiet `<p className="text-[11px] text-destructive">Enter a valid postgres://, postgresql://, or mysql:// URI.</p>` when `uriInvalid` (plus `aria-invalid={uriInvalid || undefined}` on `Input`).
  2. `<div className="flex items-center gap-3 text-[11px] text-muted-foreground" role="separator"><span className="h-px flex-1 bg-border" /><span>or</span><span className="h-px flex-1 bg-border" /></div>`.
  3. The `Host`, `Port`, `Username`, `Database`, `Password` grid below the divider.
- Inside `Engine`'s `onValueChange`, call `setUri("")` alongside `setSecrets({})`.

- [ ] **Step 4: Run full frontend verification suite**

Run:
```bash
pnpm test
pnpm tsc --noEmit
pnpm build
```
Expected: All 10 test suites pass (108+ tests, 0 stderr warnings), 0 TypeScript errors, clean Vite production build.

- [ ] **Step 5: Commit**

```bash
git add src/components/ConnectionModal/ConnectionForm.tsx src/components/__tests__/workspace-shell.test.tsx src/components/__tests__/connection-picker-modals.test.tsx
git commit -m "feat: retain Connection URI text with divider and hide URI for SQLite"
```
