import { create } from 'zustand';
import {
  ipc,
  type DefinitionTab, type LeafPane, type SplitBranch, type SplitDirection, type SplitNode, type SqlTab,
  type TableTab, type WorkspaceSnapshot, type WorkspaceTab,
} from '../lib/ipc';
import type { ThemePreference } from '../lib/themes';
import type { StagedEditsState } from './staged-edits';

export type { DefinitionTab, LeafPane, SplitBranch, SplitDirection, SplitNode, SqlTab, TableTab, WorkspaceTab };
type TabPatch = Partial<Omit<TableTab, 'id' | 'type'> & Omit<DefinitionTab, 'id' | 'type'> & Omit<SqlTab, 'id' | 'type'>>;

export interface UnsavedWork {
  dirtyTabs: string[];
  openTxTabs: string[];
}

interface WorkspaceState {
  layout: SplitNode;
  tabs: Record<string, WorkspaceTab>;
  activePaneId: string;
  activeTabId: string | null;
  sidebarOpen: boolean;
  theme: ThemePreference;
  splitPane: (paneId: string, direction: SplitDirection) => string | undefined;
  resizeSplit: (branchId: string, ratio: number) => void;
  openTab: (tab: WorkspaceTab, paneId?: string) => void;
  updateTab: (tabId: string, patch: TabPatch) => void;
  closeTab: (paneId: string, tabId: string) => void;
  closePane: (paneId: string) => void;
  moveTab: (fromPane: string, toPane: string, tabId: string, targetIndex: number) => void;
  setActivePane: (paneId: string) => void;
  setActiveTab: (paneId: string, tabId: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setTheme: (theme: ThemePreference) => void;
  restoreWorkspace: (snapshot: WorkspaceSnapshot) => void;
  snapshotWorkspace: () => WorkspaceSnapshot;
  flushWorkspace: () => Promise<void>;
  hasUnsavedWork: (
    stagedStore: Pick<StagedEditsState, 'pendingCount'>, openTransactionSessionIds?: string[],
  ) => UnsavedWork;
}

const persistenceDelay = 300;
const makePane = (id: string): LeafPane => ({ type: 'pane', id, tabIds: [], activeTabId: null });
const firstPane = (node: SplitNode): LeafPane => node.type === 'pane' ? node : firstPane(node.first);
const clampRatio = (ratio: number) => Number.isFinite(ratio) ? Math.min(0.85, Math.max(0.15, ratio)) : 0.5;

function findPane(node: SplitNode, predicate: (pane: LeafPane) => boolean): LeafPane | undefined {
  if (node.type === 'pane') return predicate(node) ? node : undefined;
  return findPane(node.first, predicate) ?? findPane(node.second, predicate);
}

function updateNode(node: SplitNode, id: string, update: (node: SplitNode) => SplitNode): SplitNode {
  if (node.id === id) return update(node);
  if (node.type === 'pane') return node;
  const first = updateNode(node.first, id, update);
  const second = updateNode(node.second, id, update);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function removePane(node: SplitNode, id: string): SplitNode {
  if (node.type === 'pane') return node;
  if (node.first.id === id) return node.second;
  if (node.second.id === id) return node.first;
  const first = removePane(node.first, id);
  const second = removePane(node.second, id);
  return first === node.first && second === node.second ? node : { ...node, first, second };
}

function withoutTab(pane: LeafPane, tabId: string): LeafPane {
  const index = pane.tabIds.indexOf(tabId);
  const tabIds = pane.tabIds.filter((id) => id !== tabId);
  const activeTabId = pane.activeTabId === tabId ? tabIds[index] ?? tabIds[index - 1] ?? null : pane.activeTabId;
  return { ...pane, tabIds, activeTabId };
}

function restoreLayout(snapshot: WorkspaceSnapshot, tabs: Record<string, WorkspaceTab>) {
  const assigned = new Set<string>();
  const nodes = new Set<string>();
  function restore(node: SplitNode | null | undefined): SplitNode | undefined {
    if (!node || typeof node.id !== 'string' || nodes.has(node.id)) return undefined;
    nodes.add(node.id);
    if (node.type === 'pane' && Array.isArray(node.tabIds)) {
      const tabIds = node.tabIds.filter((id) => {
        if (!Object.hasOwn(tabs, id) || assigned.has(id)) return false;
        assigned.add(id);
        return true;
      });
      return { ...node, tabIds, activeTabId: tabIds.find((id) => id === node.activeTabId) ?? tabIds[0] ?? null };
    }
    if (node.type !== 'split') return undefined;
    const first = restore(node.first);
    const second = restore(node.second);
    if (!first || !second) return first ?? second;
    return {
      ...node, first, second,
      direction: node.direction === 'vertical' ? 'vertical' : 'horizontal',
      ratio: clampRatio(node.ratio),
    };
  }

  const layout = restore(snapshot.layout) ?? makePane('main');
  const orphans = Object.keys(tabs).filter((id) => !assigned.has(id));
  const first = firstPane(layout);
  return orphans.length > 0 ? updateNode(layout, first.id, () => ({
    ...first, tabIds: [...first.tabIds, ...orphans], activeTabId: first.activeTabId ?? orphans[0],
  })) : layout;
}

function withoutRuntimeState(tab: WorkspaceTab): WorkspaceTab {
  const copy = { ...tab };
  delete copy.connectionId;
  copy.disconnected = true;
  if (copy.type === 'sql') {
    copy.inTransaction = false;
    delete copy.sessionId;
  }
  return copy;
}

export const useWorkspaceStore = create<WorkspaceState>()((set, get) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingSave = Promise.resolve();
  let saveGeneration = 0;
  function cancelDebounce() {
    clearTimeout(timer);
    timer = undefined;
  }
  function snapshotWorkspace(): WorkspaceSnapshot {
    const { layout, tabs, activePaneId, activeTabId, sidebarOpen, theme } = get();
    return { layout, tabs: Object.values(tabs).map(withoutRuntimeState), activePaneId, activeTabId, sidebarOpen, theme };
  }
  function flushWorkspace() {
    cancelDebounce();
    const snapshot = snapshotWorkspace();
    const generation = ++saveGeneration;
    const save = pendingSave.then(() => {
      if (generation === saveGeneration) return ipc.saveWorkspace(snapshot);
    });
    pendingSave = save.catch(() => {});
    return save;
  }
  function scheduleSave() {
    cancelDebounce();
    timer = setTimeout(() => {
      void flushWorkspace().catch((error: unknown) => console.error('Could not save workspace', error));
    }, persistenceDelay);
  }
  function persist(update: Partial<WorkspaceState>) {
    set(update);
    scheduleSave();
  }
  function selectPane(layout: SplitNode, pane: LeafPane, tabId = pane.activeTabId) {
    return { layout, activePaneId: pane.id, activeTabId: tabId };
  }

  return {
    layout: makePane('main'),
    tabs: {},
    activePaneId: 'main',
    activeTabId: null,
    sidebarOpen: true,
    theme: 'system',
    snapshotWorkspace,
    flushWorkspace,
    splitPane: (paneId, direction) => {
      const { layout } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId);
      if (!pane) return;
      const second = makePane(crypto.randomUUID());
      const branch: SplitBranch = { id: crypto.randomUUID(), type: 'split', direction, ratio: 0.5, first: pane, second };
      persist(selectPane(updateNode(layout, paneId, () => branch), second));
      return second.id;
    },
    resizeSplit: (branchId, ratio) => {
      const { layout } = get();
      const next = updateNode(layout, branchId, (node) => node.type === 'split' ? { ...node, ratio: clampRatio(ratio) } : node);
      if (next !== layout) persist({ layout: next });
    },
    openTab: (tab, paneId) => {
      const { layout, tabs, activePaneId, setActiveTab } = get();
      const existing = findPane(layout, (pane) => pane.tabIds.includes(tab.id));
      if (existing) {
        setActiveTab(existing.id, tab.id);
        return;
      }
      const target = findPane(layout, (pane) => pane.id === (paneId ?? activePaneId)) ?? firstPane(layout);
      const pane = { ...target, tabIds: [...target.tabIds, tab.id], activeTabId: tab.id };
      persist({
        ...selectPane(updateNode(layout, target.id, () => pane), pane),
        tabs: { ...tabs, [tab.id]: tab },
      });
    },
    updateTab: (tabId, patch) => {
      const { tabs } = get();
      if (Object.hasOwn(tabs, tabId)) persist({ tabs: { ...tabs, [tabId]: { ...tabs[tabId], ...patch } } });
    },
    closeTab: (paneId, tabId) => {
      const { layout, tabs, activePaneId } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId && leaf.tabIds.includes(tabId));
      if (!pane) return;
      const remaining = withoutTab(pane, tabId);
      const next = remaining.tabIds.length === 0 && layout.type === 'split'
        ? removePane(layout, paneId)
        : updateNode(layout, paneId, () => remaining);
      const active = findPane(next, (leaf) => leaf.id === activePaneId) ?? firstPane(next);
      const remainingTabs = { ...tabs };
      delete remainingTabs[tabId];
      persist({ ...selectPane(next, active), tabs: remainingTabs });
    },
    closePane: (paneId) => {
      const { layout, tabs, activePaneId } = get();
      if (layout.type !== 'split') return;
      const pane = findPane(layout, (leaf) => leaf.id === paneId);
      if (!pane) return;
      const next = removePane(layout, paneId);
      const active = findPane(next, (leaf) => leaf.id === activePaneId) ?? firstPane(next);
      const remainingTabs = { ...tabs };
      for (const id of pane.tabIds) delete remainingTabs[id];
      persist({ ...selectPane(next, active), tabs: remainingTabs });
    },
    moveTab: (fromPane, toPane, tabId, targetIndex) => {
      const { layout } = get();
      const source = findPane(layout, (pane) => pane.id === fromPane);
      const target = findPane(layout, (pane) => pane.id === toPane);
      if (!source?.tabIds.includes(tabId) || !target) return;
      const stripped = withoutTab(source, tabId);
      const tabIds = [...(source === target ? stripped.tabIds : target.tabIds)];
      tabIds.splice(Math.max(0, Math.min(tabIds.length, targetIndex)), 0, tabId);
      const pane = { ...target, tabIds, activeTabId: tabId };
      let next = updateNode(layout, fromPane, () => stripped);
      next = updateNode(next, toPane, () => pane);
      if (fromPane !== toPane && stripped.tabIds.length === 0 && next.type === 'split') {
        next = removePane(next, fromPane);
      }
      persist(selectPane(next, pane));
    },
    setActivePane: (paneId) => {
      const { layout } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId);
      if (pane) persist(selectPane(layout, pane));
    },
    setActiveTab: (paneId, tabId) => {
      const { layout } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId && leaf.tabIds.includes(tabId));
      if (pane) persist(selectPane(updateNode(layout, paneId, () => ({ ...pane, activeTabId: tabId })), pane, tabId));
    },
    setSidebarOpen: (sidebarOpen) => persist({ sidebarOpen }),
    setTheme: (theme) => persist({ theme }),
    restoreWorkspace: (snapshot) => {
      cancelDebounce();
      saveGeneration++;
      const tabs = Object.fromEntries(snapshot.tabs.filter((tab) =>
        tab && typeof tab.id === 'string' && typeof tab.profileId === 'string'
        && (tab.type === 'table' || tab.type === 'definition' || tab.type === 'sql'),
      ).map((tab) => [tab.id, withoutRuntimeState(tab)]));
      const layout = restoreLayout(snapshot, tabs);
      const activePane = findPane(layout, (leaf) => leaf.id === snapshot.activePaneId)
        ?? findPane(layout, (leaf) => leaf.tabIds.some((id) => id === snapshot.activeTabId))
        ?? firstPane(layout);
      const activeTabId = activePane.tabIds.find((id) => id === snapshot.activeTabId) ?? activePane.activeTabId;
      set({
        ...selectPane(updateNode(layout, activePane.id, () => ({ ...activePane, activeTabId })), activePane, activeTabId),
        tabs,
        sidebarOpen: snapshot.sidebarOpen,
        theme: snapshot.theme === 'dark' || snapshot.theme === 'light' ? snapshot.theme : 'system',
      });
    },
    hasUnsavedWork: (stagedStore, openTransactionSessionIds = []) => {
      const dirtyTabs: string[] = [];
      const openSessions = new Set(openTransactionSessionIds);
      const openTxTabs: string[] = [];
      for (const tab of Object.values(get().tabs)) {
        if (stagedStore.pendingCount(tab.id) > 0) dirtyTabs.push(tab.id);
        if (tab.type === 'sql') {
          const backendInTransaction = openSessions.delete(tab.sessionId ?? tab.id);
          if (tab.inTransaction || backendInTransaction) openTxTabs.push(tab.id);
        }
      }
      return { dirtyTabs, openTxTabs: [...openTxTabs, ...openSessions] };
    },
  };
});
