# Two-Step Connection Modal Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move `New connection` and `Edit connection` into a popup `ConnectionModal` on the Start Screen as well as the connected workspace, adding a `Back` button on Step 2 to return to `Select Connection Type` or `Import from URL`.

**Architecture:** Lift `ConnectionModal` to the top level of `App.tsx` beside `ConnectionTypeModal` and `ImportUrlModal`, remove inline form rendering from `StartScreen.tsx`, and track `source?: "type" | "url"` on `editor` state so Step 2 renders a `Back` action that cancels any active attempt and returns to the Step 1 picker.

**Tech Stack:** React 19, TypeScript, CSS custom properties, Vitest, Testing Library, pnpm.

**Spec:** [docs/superpowers/specs/2026-12-12-connection-modal-flow-design.md](../specs/2026-12-12-connection-modal-flow-design.md)

## Global Constraints

- Reuse existing `Modal`, `ConnectionModal`, `ConnectionForm`, `ConnectionTypeModal`, and `ImportUrlModal` components; no Rust backend changes.
- Preserve dialog accessibility (`role="dialog"`, `aria-modal="true"`, `Escape` closes, focus trap).
- Never persist URL passwords or runtime secrets to disk/`localStorage`; discard draft secrets when cancelling or going back.
- Never show a `Back` button (or `Delete` button) in the wrong mode: `Back` appears only when `onBack` is supplied (new drafts from `type` or `url`), never when editing an existing saved profile; unsaved drafts never show `Delete`.
- Never allow stacked modals to overlap: hide `ConnectionModal` whenever `prompt` or `pickerModal` is open.

## Review Focus

- **In-flight attempt cancellation on `Back`:** Clicking `Back` while a `Test Connection` or `Connect` attempt is in flight must call `cancelAttempt()` and clear `modalMessage` so no stale response leaks onto the picker or next draft (pinned in Task 2).
- **Edit connection reconnect failure preserves state without duplicate status banners:** Editing a connected profile, entering a bad DB name, and hitting `Connect` disconnects and transitions to `StartScreen` underneath while keeping the exact mounted `Edit connection` dialog with the edited input and a single `role="status"` error banner (pinned in Task 2).
- **Modal stacking guard (`prompt` and `pickerModal`):** Opening `PromptSecretModal`, `SshHostKeyModal`, or `Cmd+K` → `New Connection` while `ConnectionModal` is open must hide the `ConnectionModal` container (`hidden={!!prompt || !!pickerModal}`) so dialogs never overlap (pinned in Task 2).
- **`Escape` dismissal from Step 2 modal:** Pressing `Escape` inside Step 2 (`New connection` modal) cancels cleanly and leaves the Start Screen Welcome view visible with no lingering dialog (pinned in Task 2).
- **Source-aware `Back` routing:** `Back` from a `Select Connection Type` draft returns to `Select Connection Type`; `Back` from an `Import from URL` draft returns to `Import from URL`; editing an existing saved profile shows no `Back` button (pinned in Tasks 1 & 2).

---

## File Structure

- Modify: `src/components/ConnectionModal/ConnectionForm.tsx` — Remove unused `variant` / `onDelete` inline header branch; add optional `onBack?: () => void` button inside `.modal-actions` (disabled when `busy`).
- Modify: `src/components/ConnectionModal/ConnectionModal.tsx` — Simplify `ConnectionModalProps` to `ConnectionFormProps` and forward `onBack` cleanly.
- Modify: `src/index.css` — Style `.modal-action-back` (`margin-right: auto`) so `Back` sits cleanly on the left side of `.modal-actions`.
- Modify: `src/components/StartScreen/StartScreen.tsx` — Remove inline `ConnectionForm` rendering and form-specific props; always render the Welcome view on the right pane; accept `editingProfileId?: string` to highlight the edited profile in the sidebar.
- Modify: `src/components/StartScreen/start-screen.css` — Remove dead `.start-editor-scroll`, `.start-editor-card`, `.inline-form-header`, and `.uri-highlight` rules.
- Modify: `src/App.tsx` — Define local `ConnectionEditorState` (with `source?: "type" | "url"`), lift `ConnectionModal` to the top level beside `ConnectionTypeModal`/`ImportUrlModal` with `hidden={!!prompt || !!pickerModal}`, wire `onBack` to cancel attempt + reopen `editor.source`, and suppress duplicate `StartScreen` `notice` when `editor && notice === modalMessage`.
- Modify: `src/components/__tests__/connection-picker-modals.test.tsx`, `src/components/__tests__/start-screen.test.tsx`, `src/components/__tests__/app-shell.test.tsx` — Update existing inline-form assertions to popup modal assertions and add tests covering `Back` routing, `Escape`, modal stacking, and reconnect failure preservation.

---

### Task 1: Add `onBack` to `ConnectionForm` / `ConnectionModal` and Simplify `StartScreen` to Welcome-Only

**Files:**
- Modify: `src/components/ConnectionModal/ConnectionForm.tsx`
- Modify: `src/components/ConnectionModal/ConnectionModal.tsx`
- Modify: `src/index.css`
- Modify: `src/components/StartScreen/StartScreen.tsx`
- Modify: `src/components/StartScreen/start-screen.css`
- Test: `src/components/__tests__/connection-picker-modals.test.tsx`, `src/components/__tests__/start-screen.test.tsx`

**Interfaces:**
- Consumes: `Modal` from `src/components/ConnectionModal/Modal.tsx`, `ConnectionProfile` / `ResolvedSecrets` from `src/lib/ipc.ts`
- Produces:
  - `ConnectionFormProps`: `{ profile?, initialSecrets?, isNew?, keychainAvailable, busy?, message?, initialMode?, onSubmit, onCancel, onBack?: () => void }` (no `variant`, no `onDelete`)
  - `ConnectionModalProps = ConnectionFormProps`
  - `StartScreenProps`: `{ profiles, busy, theme, notice, editingProfileId?: string, nowMs?, onStartNew, onStartImportUrl, onEditProfile, onConnectProfile, onDeleteProfile, onToggleTheme, onDismissNotice }`

- [ ] **Step 1: Update and add failing tests in `connection-picker-modals.test.tsx` and `start-screen.test.tsx`**

In `src/components/__tests__/connection-picker-modals.test.tsx`:
- Update the two `ConnectionForm` tests to render `<ConnectionModal ... />` (removing `variant="inline"` and `onDelete`), verifying `"New connection"` dialog heading, no `Delete` button, preserved `initialSecrets`, and SQLite→PostgreSQL engine switch defaults.
- Add test `"renders a Back button in ConnectionModal only when onBack is provided and disables it while busy"`:
  - Renders `<ConnectionModal isNew={true} keychainAvailable={true} onSubmit={vi.fn()} onCancel={vi.fn()} onBack={onBack} />`, asserts `Back` button calls `onBack` on click.
  - Rerenders with `busy={true}`, asserts `Back` button is disabled.
  - Rerenders without `onBack` (edit mode `isNew={false}`), asserts `queryByRole("button", { name: "Back" })` is `null`.

In `src/components/__tests__/start-screen.test.tsx`:
- Update existing `StartScreen` test props to the simplified `StartScreenProps` (removing `keychainAvailable`, `modalMessage`, `editing`, `onCancelEdit`, `onSubmitForm`).
- Replace the two inline-form tests with `"always renders the Welcome view while highlighting editingProfileId and wiring Edit/Delete sidebar actions"`:
  - Renders `<StartScreen ... editingProfileId="pg-local" />`, asserts `"Welcome to dbtinker"` remains visible, no inline `ConnectionForm` inputs exist (`queryByLabelText("Host")` is `null`), `pg local` row has class `selected`, clicking `Edit pg local` calls `onEditProfile(sampleProfiles[1])`, and clicking `Delete pg local` calls `onDeleteProfile("pg-local")`.

- [ ] **Step 2: Run targeted Vitest tests to verify they fail**

Run: `pnpm test src/components/__tests__/connection-picker-modals.test.tsx src/components/__tests__/start-screen.test.tsx`
Expected: FAIL (`onBack` button not rendered; `StartScreen` props mismatch)

- [ ] **Step 3: Update `ConnectionForm.tsx`, `ConnectionModal.tsx`, `src/index.css`, `StartScreen.tsx`, and `start-screen.css`**

- `ConnectionForm.tsx`: remove `variant`, `onDelete`, and the `variant === "inline"` header block; add `onBack?: () => void` prop; render `{onBack && <button type="button" className="modal-action-back" disabled={busy} onClick={onBack}>Back</button>}` as the first child of `.modal-actions`.
- `ConnectionModal.tsx`: simplify `ConnectionModalProps = ConnectionFormProps` and pass `{...props}` straight to `<ConnectionForm {...props} />`.
- `src/index.css`: add `.modal-action-back { margin-right: auto; }` right next to `.modal-actions`.
- `StartScreen.tsx`: remove `StartScreenEditing`, `ConnectionForm` import, inline editor branch, and form-related props; accept `editingProfileId?: string` and use `editingProfileId === profile.id` for `.selected`; always render `.start-welcome` in `.start-main`.
- `start-screen.css`: remove `.start-editor-scroll`, `.start-editor-card`, `.inline-form-header*`, and `.uri-highlight`.

- [ ] **Step 4: Run targeted Vitest tests to verify they pass**

Run: `pnpm test src/components/__tests__/connection-picker-modals.test.tsx src/components/__tests__/start-screen.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/components/ConnectionModal/ConnectionForm.tsx src/components/ConnectionModal/ConnectionModal.tsx src/index.css src/components/StartScreen/StartScreen.tsx src/components/StartScreen/start-screen.css src/components/__tests__/connection-picker-modals.test.tsx src/components/__tests__/start-screen.test.tsx
git commit -m "feat: add Back support to ConnectionModal and remove inline form from StartScreen"
```

---

### Task 2: Lift `ConnectionModal` to Top-Level `App.tsx`, Wire Two-Step `Back` Transition, and Run Full Verification

**Files:**
- Modify: `src/App.tsx`
- Test: `src/components/__tests__/app-shell.test.tsx`

**Interfaces:**
- Consumes: `ConnectionModal` (with `onBack`), `StartScreen` (with `editingProfileId`), `ConnectionTypeModal`, `ImportUrlModal` from Task 1
- Produces:
  - Top-level `ConnectionModal` in `App.tsx` serving both `!hasOpenConnections` (`StartScreen`) and `hasOpenConnections` (workspace), hidden when `!!prompt || !!pickerModal`, with `source?: "type" | "url"` driving `onBack`.

- [ ] **Step 1: Update and add failing integration tests in `src/components/__tests__/app-shell.test.tsx`**

- Update `openNewConnectionForm(typePattern)` to return `await screen.findByRole("dialog", { name: "New connection" })` instead of `main`.
- Update the existing Start Screen tests:
  - Reconnect-failure test (~line 600): assert `Start screen` is visible underneath AND `Edit connection` dialog stays open with `"typo_db"`, error message `'database "typo_db" does not exist'`, and `screen.getAllByRole("status")` length `1` (no duplicate banner on `StartScreen`).
  - `Select Connection Type` → `New connection` modal test: assert Welcome screen stays visible behind the dialog, Step 2 opens inside `role="dialog", name="New connection"` with MySQL/3306, clicking `Back` closes `New connection` and reopens `Select Connection Type`, and pressing `Escape` in Step 2 closes the dialog cleanly back to Welcome.
  - `Import from URL` → `New connection` modal test: assert Step 2 opens inside `role="dialog", name="New connection"` with prefilled host/db/password, clicking `Back` reopens `Import from URL`, and re-importing + clicking `Connect` succeeds with `{ dbPassword: "url-pw" }` and `saveSecret: false`.
- Add test `"cancels an in-flight test attempt when clicking Back, hides ConnectionModal when pickerModal opens, and omits Back when editing a saved profile"`:
  - Opens `Edit Local` from Start Screen → asserts `Edit connection` dialog has no `Back` button.
  - Opens `New Connection` → picks `PostgreSQL` → starts a pending `testConnection` (unresolved promise) → verifies `Back` is disabled while `busy`, or cancels/resolves and verifies `Back` clears `modalMessage`; also verifies while `ConnectionModal` is open in connected mode and `Cmd+K` → `New Connection` opens `Select Connection Type`, the `ConnectionModal` wrapper has `hidden`.

- [ ] **Step 2: Run `app-shell.test.tsx` to verify failure**

Run: `pnpm test src/components/__tests__/app-shell.test.tsx`
Expected: FAIL (StartScreen still lacks modal dialog for Step 2, `Back` button missing)

- [ ] **Step 3: Update `src/App.tsx`**

- Define local `ConnectionEditorState`: `{ profile?: ConnectionProfile; initialSecrets?: ResolvedSecrets; initialMode?: ConnectionFormMode; isNew?: boolean; source?: "type" | "url" }`.
- In `handleSelectConnectionType`: set `source: "type"` on `editor`.
- In `handleImportUrl`: set `source: "url"` on `editor`.
- In `onEditProfile` (StartScreen) and `Edit` (Connections modal / ConnectionBar): leave `source` undefined so `Edit connection` has no `Back` button.
- Pass simplified props to `<StartScreen ... editingProfileId={editor?.isNew ? undefined : editor?.profile?.id} notice={editor && notice === modalMessage ? "" : notice} />`.
- Move `{editor && (<div hidden={!!prompt || !!pickerModal}><ConnectionModal ... onBack={editor.isNew && editor.source ? () => { const backTo = editor.source!; cancelAttempt(); setModalMessage(""); setEditor(undefined); setPickerModal(backTo); } : undefined} /></div>)}` out of the `hasOpenConnections` branch to the top level of `App.tsx`, directly above `{pickerModal === "type" && ...}`.
- Note: in `runAttempt` after `saveProfile` succeeds (`current.persisted = true`), clear `source: undefined` along with `isNew: false` so a profile that was already saved cannot click `Back` to duplicate it.

- [ ] **Step 4: Run full frontend verification suite**

Run:
```bash
pnpm test
pnpm tsc --noEmit
pnpm build
```
Expected: All Vitest suites PASS (0 stderr warnings), 0 TypeScript errors, clean Vite production build.

- [ ] **Step 5: Commit**

```bash
git add src/App.tsx src/components/__tests__/app-shell.test.tsx
git commit -m "feat: use two-step ConnectionModal popup flow on StartScreen with Back navigation"
```
