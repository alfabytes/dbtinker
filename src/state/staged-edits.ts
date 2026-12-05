import { create } from 'zustand';
import type { CellValue, ColumnValue, RowKey, StagedOp } from '../lib/ipc';

interface CellEdit {
  original: CellValue;
  value: CellValue;
}

export interface RowEdits { pk: RowKey; cells: Record<string, CellEdit> }
export interface InsertedRow { id: string; values: ColumnValue[] }
export interface TabEdits {
  edits: Record<string, RowEdits>;
  inserts: InsertedRow[];
  deletes: Record<string, RowKey>;
}

export interface StagedEditsState {
  tabs: Record<string, TabEdits>;
  stageCellEdit: (tabId: string, pk: RowKey, column: string, original: CellValue, value: CellValue) => void;
  stageInsertRow: (tabId: string, values?: ColumnValue[]) => string;
  updateInsertedCell: (tabId: string, insertId: string, column: string, value: CellValue) => void;
  toggleDeleteRow: (tabId: string, row: RowKey | string) => void;
  toStagedOps: (tabId: string) => StagedOp[];
  clearTab: (tabId: string) => void;
  pendingCount: (tabId: string) => number;
}

const emptyTab: TabEdits = { edits: {}, inserts: [], deletes: {} };

function cellIdentity(cell: CellValue): unknown {
  switch (cell.kind) {
    case 'null': return [cell.kind];
    case 'text':
    case 'json': return [cell.kind, cell.value.value, cell.value.truncated, cell.value.byteLen];
    case 'binary': return [cell.kind, cell.value.byteLen, cell.value.previewHex];
    default: return [cell.kind, cell.value];
  }
}

export function stagedRowId(pk: RowKey): string {
  return JSON.stringify(pk.map(([column, value]) => [column, cellIdentity(value)]));
}

function cellsEqual(a: CellValue, b: CellValue) {
  return JSON.stringify(cellIdentity(a)) === JSON.stringify(cellIdentity(b));
}

function countPending(tab: TabEdits) {
  let count = tab.inserts.length + Object.keys(tab.deletes).length;
  for (const [id, row] of Object.entries(tab.edits)) {
    if (!Object.hasOwn(tab.deletes, id)) count += Object.keys(row.cells).length;
  }
  return count;
}

export const useStagedEditsStore = create<StagedEditsState>()((set, get) => {
  function updateTab(tabId: string, update: (current: TabEdits) => TabEdits) {
    set(({ tabs }) => {
      const current = tabs[tabId] ?? emptyTab;
      const next = update(current);
      if (current === next) return { tabs };
      if (countPending(next) > 0) return { tabs: { ...tabs, [tabId]: next } };
      const remaining = { ...tabs };
      delete remaining[tabId];
      return { tabs: remaining };
    });
  }

  return {
    tabs: {},
    stageCellEdit: (tabId, pk, column, original, value) => {
      if (pk.length === 0) return;
      updateTab(tabId, (tab) => {
        const rowId = stagedRowId(pk);
        const current = tab.edits[rowId];
        let cells = { ...current?.cells };
        const base = Object.hasOwn(cells, column) ? cells[column].original : original;
        const edits = { ...tab.edits };
        if (cellsEqual(base, value)) {
          delete cells[column];
        } else {
          cells = { ...cells, [column]: { original: base, value } };
        }
        if (Object.keys(cells).length) edits[rowId] = { pk: current?.pk ?? pk, cells };
        else delete edits[rowId];
        return { ...tab, edits };
      });
    },
    stageInsertRow: (tabId, values = []) => {
      const id = crypto.randomUUID();
      updateTab(tabId, (tab) => ({ ...tab, inserts: [...tab.inserts, { id, values }] }));
      return id;
    },
    updateInsertedCell: (tabId, insertId, column, value) => {
      updateTab(tabId, (tab) => ({
        ...tab,
        inserts: tab.inserts.map((row) => {
          if (row.id !== insertId) return row;
          const values = new Map(row.values);
          values.set(column, value);
          return { ...row, values: [...values] };
        }),
      }));
    },
    toggleDeleteRow: (tabId, row) => {
      if (typeof row !== 'string' && row.length === 0) return;
      updateTab(tabId, (tab) => {
        if (typeof row === 'string') {
          return { ...tab, inserts: tab.inserts.filter(({ id }) => id !== row) };
        }
        const rowId = stagedRowId(row);
        const deletes = { ...tab.deletes };
        if (Object.hasOwn(deletes, rowId)) delete deletes[rowId];
        else deletes[rowId] = row;
        return { ...tab, deletes };
      });
    },
    toStagedOps: (tabId) => {
      const { deletes, edits, inserts } = get().tabs[tabId] ?? emptyTab;
      const ops: StagedOp[] = Object.values(deletes).map((pk) => ({ op: 'delete', pk }));
      for (const [rowId, { pk, cells }] of Object.entries(edits)) {
        if (Object.hasOwn(deletes, rowId)) continue;
        ops.push({ op: 'update', pk, changes: Object.entries(cells).map(([column, edit]) => [column, edit.value]) });
      }
      for (const { values } of inserts) ops.push({ op: 'insert', values });
      return ops;
    },
    clearTab: (tabId) => set(({ tabs }) => {
      if (!Object.hasOwn(tabs, tabId)) return { tabs };
      const remaining = { ...tabs };
      delete remaining[tabId];
      return { tabs: remaining };
    }),
    pendingCount: (tabId) => countPending(get().tabs[tabId] ?? emptyTab),
  };
});
