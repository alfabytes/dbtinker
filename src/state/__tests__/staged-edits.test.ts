import { beforeEach, describe, expect, it } from 'vitest';
import type { CellValue, RowKey } from '../../lib/ipc';
import { useStagedEditsStore } from '../staged-edits';

const key: RowKey = [['id', { kind: 'int', value: '9007199254740993' }]];
const value = (text: string): CellValue => ({
  kind: 'text', value: { value: text, truncated: false, byteLen: text.length },
});
const state = useStagedEditsStore.getState;

beforeEach(() => useStagedEditsStore.setState({ tabs: {}, commits: {}, closingTabs: {} }));

describe('staged edits', () => {
  it('coalesces repeated cell edits and removes the edit when reverted', () => {
    state().stageCellEdit('grid', key, 'name', value('a'), value('b'));
    state().stageCellEdit('grid', key, 'name', value('b'), value('c'));
    expect(state().pendingCount('grid')).toBe(1);
    expect(state().toStagedOps('grid')).toEqual([
      { op: 'update', pk: key, changes: [['name', value('c')]] },
    ]);
    state().stageCellEdit('grid', key, 'name', value('c'), value('a'));
    expect(state().pendingCount('grid')).toBe(0);
  });

  it('removes a staged insert from the pending operations when its row is deleted', () => {
    const insertId = state().stageInsertRow('grid', [['name', value('new')]]);
    expect(state().toStagedOps('grid')).toEqual([
      { op: 'insert', values: [['name', value('new')]] },
    ]);
    state().toggleDeleteRow('grid', insertId);
    expect(state().toStagedOps('grid')).toEqual([]);
  });

  it('keeps exact composite primary key values even when an update changes a key column', () => {
    const pk: RowKey = [...key, ['amount', { kind: 'decimal', value: '0.000000000000000001' }]];
    const newId: CellValue = { kind: 'int', value: '9007199254740994' };
    state().stageCellEdit('grid', pk, 'id', pk[0][1], newId);
    expect(state().toStagedOps('grid')).toEqual([
      { op: 'update', pk: [
        ['id', { kind: 'int', value: '9007199254740993' }],
        ['amount', { kind: 'decimal', value: '0.000000000000000001' }],
      ], changes: [['id', newId]] },
    ]);
    state().toggleDeleteRow('grid', pk);
    expect(state().toStagedOps('grid')).toEqual([{ op: 'delete', pk }]);
    state().toggleDeleteRow('grid', pk);
    expect(state().pendingCount('grid')).toBe(1);
  });
});

it('locks the submitted snapshot until a commit settles and keeps failure state', async () => {
  state().stageCellEdit('grid', key, 'name', value('a'), value('b'));
  let reject!: (error: unknown) => void;
  const pending = state().commitTab(
    'grid',
    () =>
      new Promise((_, no) => {
        reject = no;
      }),
  );
  state().stageCellEdit('grid', key, 'name', value('a'), value('c'));
  state().stageInsertRow('grid');
  state().toggleDeleteRow('grid', key);
  state().clearTab('grid');
  expect(state().toStagedOps('grid')).toEqual([
    { op: 'update', pk: key, changes: [['name', value('b')]] },
  ]);
  expect(
    await state().commitTab('grid', async () => {
      throw new Error('duplicate executed');
    }),
  ).toBe(false);
  expect(state().lockTabsForClose(['grid'])).toBeUndefined();
  reject(new Error('failed'));
  expect(await pending).toBe(false);
  expect(state().pendingCount('grid')).toBe(1);
  expect(state().commits.grid.error).toEqual(new Error('failed'));
  const release = state().lockTabsForClose(['grid'])!;
  expect(await state().commitTab('grid', async () => {})).toBe(false);
  release();
  expect(await state().commitTab('grid', async () => {})).toBe(true);
  expect(state().pendingCount('grid')).toBe(0);
  expect(state().commits.grid.revision).toBe(1);
});
