import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../lib/ipc';
import { useStagedEditsStore } from '../staged-edits';
import { useWorkspaceStore, type SqlTab } from '../workspace';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

const tab = (id: string): SqlTab => ({
  id, type: 'sql', title: id, profileId: 'local', sql: 'SELECT 1;', inTransaction: false,
});

beforeEach(() => {
  useWorkspaceStore.getState().restoreWorkspace({ tabs: [], sidebarOpen: true });
  useStagedEditsStore.setState({ tabs: {} });
  vi.clearAllMocks();
});

describe('workspace', () => {
  it('splits in both directions, clamps resize, and collapses a pane emptied by closing a tab', () => {
    const state = useWorkspaceStore.getState;
    const first = state().activePaneId;
    state().openTab(tab('left'));
    state().openTab(tab('right'));
    const right = state().splitPane(first, 'horizontal')!;
    const bottom = state().splitPane(right, 'vertical')!;
    const root = state().layout;
    expect(root).toMatchObject({
      type: 'split', direction: 'horizontal',
      second: { type: 'split', direction: 'vertical' },
    });
    state().resizeSplit(root.id, 0);
    expect(state().layout).toMatchObject({ ratio: 0.15 });
    state().resizeSplit(root.id, 1);
    expect(state().layout).toMatchObject({ ratio: 0.85 });
    state().moveTab(first, right, 'right', 0);
    state().moveTab(right, bottom, 'right', 0);
    state().openTab(tab('top'), right);
    expect(state().layout).toMatchObject({
      first: { tabIds: ['left'] },
      second: { first: { tabIds: ['top'] }, second: { tabIds: ['right'] } },
    });
    state().closeTab(bottom, 'right');
    expect(state().layout).toMatchObject({
      first: { tabIds: ['left'] },
      second: { type: 'pane', id: right, tabIds: ['top'] },
    });
  });

  it('restores split tabs and scratchpads without connecting, even if a saved tab was active', () => {
    const connect = vi.spyOn(ipc, 'connectProfile');
    const state = useWorkspaceStore.getState;
    state().restoreWorkspace({
      layout: {
        id: 'root', type: 'split', direction: 'vertical', ratio: 0.6,
        first: { id: 'top', type: 'pane', tabIds: ['one'], activeTabId: 'one' },
        second: { id: 'bottom', type: 'pane', tabIds: ['two'], activeTabId: 'two' },
      },
      tabs: [
        { ...tab('one'), connectionId: 'previous-session', inTransaction: true },
        { ...tab('two'), sql: '-- unsaved scratchpad\nSELECT now();' },
      ],
      activePaneId: 'bottom', activeTabId: 'two', sidebarOpen: false,
    });
    expect(state()).toMatchObject({
      layout: { type: 'split', ratio: 0.6 },
      activePaneId: 'bottom', activeTabId: 'two', sidebarOpen: false,
      tabs: {
        one: { disconnected: true, inTransaction: false },
        two: { disconnected: true, sql: '-- unsaved scratchpad\nSELECT now();' },
      },
    });
    expect(state().tabs.one.connectionId).toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    connect.mockRestore();
  });

  it('reports dirty editing tabs and transaction sessions, including sessions known only to the backend', () => {
    const state = useWorkspaceStore.getState;
    state().openTab(tab('tx'));
    state().updateTab('tx', { inTransaction: true });
    state().openTab({ id: 'grid', type: 'table', title: 'Grid', profileId: 'local', table: 'items' });
    useStagedEditsStore.getState().stageInsertRow('grid', []);
    expect(state().hasUnsavedWork(useStagedEditsStore.getState(), ['tx', 'backend-session'])).toEqual({
      dirtyTabs: ['grid'], openTxTabs: ['tx', 'backend-session'],
    });
  });

  it('flushes the latest snapshot only after the previous save has settled', async () => {
    const state = useWorkspaceStore.getState;
    let finishPrevious!: () => void;
    const saved: Array<string | undefined> = [];
    const save = vi.spyOn(ipc, 'saveWorkspace').mockImplementationOnce(async (snapshot) => {
      await new Promise<void>((resolve) => { finishPrevious = resolve; });
      saved.push(snapshot.tabs[0]?.type === 'sql' ? snapshot.tabs[0].sql : undefined);
    }).mockImplementationOnce(async (snapshot) => {
      saved.push(snapshot.tabs[0]?.type === 'sql' ? snapshot.tabs[0].sql : undefined);
    });

    state().openTab(tab('scratchpad'));
    const firstSave = state().flushWorkspace();
    await vi.waitFor(() => expect(finishPrevious).toBeTypeOf('function'));
    state().updateTab('scratchpad', { sql: 'SELECT 2;' });
    const finalSave = state().flushWorkspace();
    expect(saved).toEqual([]);
    finishPrevious();
    await Promise.all([firstSave, finalSave]);
    expect(saved).toEqual(['SELECT 1;', 'SELECT 2;']);
    save.mockRestore();
  });
});
