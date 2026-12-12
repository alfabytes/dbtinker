# shadcn/ui Design System & Control Overhaul — Design

**Date:** 2026-12-12  
**Size:** Focused frontend UI overhaul (Tailwind v4 + shadcn/ui across all 18 form/modal/input components; no Rust backend changes)

## Intent & Why

The current inputs, native WebKit `<select>` boxes, checkboxes, buttons, and modals use hand-rolled unlayered CSS in `src/index.css`. This produces mismatched control heights (native `<select>` shorter than `<input>`), a harsh thick green `:focus-visible` outline, and tall modals (`New connection`) whose action footer scrolls out of view.

Adopting standard **shadcn/ui** with Radix primitives and Tailwind CSS v4 brings crisp, consistent heights, subtle focus rings, custom light/dark dropdown menus, and pinned modal footers across the entire app while keeping `dbtinker` clean and lightweight.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Set up canonical **shadcn/ui** for Vite + React 19 + Tailwind CSS v4: `components.json`, `@/*` path alias in `tsconfig.json` & `vite.config.ts` & `vitest.config.ts`, `src/lib/utils.ts` (`cn`), and neutral **Zinc** light & dark `@theme inline` tokens in `src/index.css` synced with `[data-theme="dark"]`.
  - Move legacy element rules (`button`, `input`, `select`, `textarea`, `label`, `:focus-visible`) into `@layer base` (or remove redundant ones) so Tailwind v4 utilities always take precedence without breaking specialized workspace surfaces (CodeMirror, virtualized DataGrid cells).
  - Add reusable shadcn/ui primitives under `src/components/ui/`:
    - `button.tsx` (`default`, `secondary`, `outline`, `ghost`, `destructive`; sizes `default`, `sm`, `xs`, `icon`)
    - `input.tsx` (`h-8` / `h-9` crisp rounded-md border, subtle `focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]`)
    - `textarea.tsx`
    - `label.tsx` (`@radix-ui/react-label`)
    - `select.tsx` (`@radix-ui/react-select` — exact height match with `Input`, Lucide chevron, styled light/dark popover menu with checkmarks)
    - `checkbox.tsx` (`@radix-ui/react-checkbox` — crisp rounded square + Lucide check icon)
    - `dialog.tsx` (`@radix-ui/react-dialog` — flex-column layout with pinned header, scrollable body, and pinned footer so action buttons never scroll off-screen)
  - Migrate all 18 components with inputs, selects, textareas, checkboxes, buttons, and modals to use these primitives:
    - **Connection modals & forms:** `Modal.tsx` (rebuilt over `Dialog` with `hidden` support for stacked modals), `ConnectionForm.tsx`, `ConnectionModal.tsx`, `ConnectionTypeModal.tsx`, `ImportUrlModal.tsx`, `PromptSecretModal.tsx`, `SshHostKeyModal.tsx`, and the `Connections` modal in `App.tsx`.
    - **Navigation & filters:** `StartScreen.tsx` (New Connection / Import buttons, Filter input, theme button), `ConnectionBar.tsx`, `SchemaSidebar.tsx` (Filter input, Refresh/Connect buttons), `CommandPalette.tsx` (Search modal + input).
    - **DataGrid & SQL Editor:** `FilterBar.tsx` (column/operator selects, value & raw `WHERE` inputs, buttons), `DataGridTab.tsx` (rows-per-page select, staged-changes & SQL preview modals, pagination buttons), `CellEditor.tsx`, `CellInspectorPopover.tsx`, `FkQuickPeekPopover.tsx`, `ExportModal.tsx` (format/scope selects, destination input, buttons), `ResultPane.tsx` (export/action controls), `SaveQueryModal.tsx` (title input, scope select, buttons).
  - Keep existing `envTag` user-chosen colors for Prod/Dev environment dots and bars, while moving the app chrome & primary controls to shadcn's crisp Neutral/Zinc palette.
- **Non-Goals:**
  - Rewriting CodeMirror 6 styling internals or the virtualized DataGrid table cell layout engine.
  - Any Rust backend or IPC contract changes.
  - Adding animations/heavy libraries beyond `tw-animate-css` / lightweight CSS transitions.
- **Anti-Goals:**
  - Breaking modal stacking (`ConnectionModal` hidden under `PromptSecretModal`, `SshHostKeyModal`, `CommandPalette`, or `ConnectionTypeModal`) when Radix `Dialog` portals into `document.body`.
  - Breaking keyboard accessibility (`Escape` dismissal, `Tab` focus trap, label-to-control association via `htmlFor`/`id`).
  - Leaving half the app in old green-tinted CSS and half in shadcn Zinc.

## Constraints

- React 19, Vite 6, Tailwind CSS v4 (`@tailwindcss/vite`), Vitest + jsdom.
- Preserve zero-telemetry, lightweight desktop feel, and all existing user workflows & keyboard shortcuts (`Cmd+K`, `Cmd+B`, `Cmd+W`, `Cmd+S`, `Cmd+Enter`, `Escape`).

## Approaches Considered

- **Approach 1 — Full shadcn/ui + Radix primitives (`Select`, `Checkbox`, `Dialog`, `Label`, `Input`, `Textarea`, `Button`) (Selected):** Authentic shadcn/ui look and feel across closed controls and open dropdown menus, matching control heights, custom checkboxes, accessible Radix dialogs with pinned footers. Trades off ~5 small Radix packages and updating ~9 Vitest select assertions (plus jsdom pointer/scroll shims).
- **Approach 2 — Zero-Radix shadcn/ui (`NativeSelect` + styled native checkbox/modal):** Zero new UI deps and zero test rewrites, but native OS `<select>` popup menus diverge visually from shadcn's dark/light menus. Rejected.

## Decisions

- **Decided by user:** Approach 1 (full shadcn/ui + Radix primitives) across all forms, inputs, selects, buttons, and modals.
- **Our calls:**
  - **Palette:** Standard shadcn **Neutral/Zinc** tokens in light and dark modes (replacing the green-tinted surface and thick green `:focus-visible` outline), while preserving custom `envTag` color dots/bars and semantic status colors (amber staged edit, green insert, red delete/destructive).
  - **Density for desktop client:** Use compact desktop sizing (`h-8` / `text-[13px]` in forms & modals, `h-7` / `text-xs` in dense toolbars like `FilterBar`, `SchemaSidebar`, and pagination) so `dbtinker` keeps its crisp, lightweight DB Atelier density rather than feeling like a spacious marketing form.
  - **Pinned modal footer & portal hiding:** `Modal` wraps Radix `Dialog` with a flex-column shell (`max-h-[88vh] flex flex-col`) so the form body scrolls cleanly while the footer (`Back / Cancel / Test Connection / Save / Connect`) stays pinned. `Modal` accepts `hidden?: boolean` — when `true`, it sets `hidden` on its portaled overlay/content and ignores `Escape`/outside clicks while keeping form state mounted.
  - **Form labels & testing:** Wire explicit `id` / `htmlFor` on every `Label` + `Input` / `SelectTrigger` / `Checkbox` so `getByLabelText(...)` and label-click focus work identically for users and tests; add standard Radix jsdom shims (`hasPointerCapture`, `setPointerCapture`, `releasePointerCapture`, `scrollIntoView`, `ResizeObserver`) in a single Vitest setup file (`src/test/setup.ts`).

## Left to the Builder

- Exact Tailwind class strings inside `src/components/ui/*` following canonical shadcn/ui v4 styling.
- Exact `oklch` / hex values for Zinc light/dark tokens and mapping of legacy `--bg`/`--surface`/`--raised`/`--border`/`--text`/`--muted`/`--accent` CSS variables to the new shadcn tokens so DataGrid/CodeMirror/StartScreen stay visually unified.
- Exact updates to the ~9 existing Vitest select/checkbox assertions to interact with Radix `Select`/`Checkbox` roles cleanly.
