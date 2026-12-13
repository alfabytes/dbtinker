import { create } from 'zustand';
import {
  ipc,
  type DefinitionTab, type ErDiagramTab, type LeafPane, type MongoCollectionTab, type MongoConsoleTab,
  type RedisConsoleTab, type RedisInfoTab, type RedisKeyTab, type SchemaDiffTab,
  type SplitBranch, type SplitDirection, type SplitNode, type SqlTab,
  type TableTab, type WorkspaceSnapshot, type WorkspaceTab,
} from '../lib/ipc';
import type { ThemePreference } from '../lib/themes';
import type { StagedEditsState } from './staged-edits';

export type { DefinitionTab, ErDiagramTab, LeafPane, MongoCollectionTab, MongoConsoleTab, RedisConsoleTab, RedisInfoTab, RedisKeyTab, SchemaDiffTab, SplitBranch, SplitDirection, SplitNode, SqlTab, TableTab, WorkspaceTab };
type TabPatch = Partial<
  Omit<TableTab, 'id' | 'type'> &
  Omit<DefinitionTab, 'id' | 'type'> &
  Omit<SqlTab, 'id' | 'type'> &
  Omit<RedisKeyTab, 'id' | 'type'> &
  Omit<RedisConsoleTab, 'id' | 'type'> &
  Omit<RedisInfoTab, 'id' | 'type'> &
  Omit<ErDiagramTab, 'id' | 'type'> &
  Omit<SchemaDiffTab, 'id' | 'type'> &
  Omit<MongoCollectionTab, 'id' | 'type'> &
  Omit<MongoConsoleTab, 'id' | 'type'>
>;

export interface UnsavedWork {
  dirtyTabs: string[];
  openTxTabs: string[];
}

export const DEFAULT_SIDEBAR_WIDTH = 240;
export const MIN_SIDEBAR_WIDTH = 180;
export const MAX_SIDEBAR_WIDTH = 600;
const SIDEBAR_WIDTH_STORAGE_KEY = 'dbtinker.sidebarWidth';

export function clampSidebarWidth(width: number, maxWidth = MAX_SIDEBAR_WIDTH): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  const upper = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(maxWidth)));
  return Math.round(Math.min(upper, Math.max(MIN_SIDEBAR_WIDTH, width)));
}

function readStoredSidebarWidth(): number {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage?.getItem(SIDEBAR_WIDTH_STORAGE_KEY) : null;
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(Number(raw));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

interface WorkspaceState {
  layout: SplitNode;
  tabs: Record<string, WorkspaceTab>;
  activePaneId: string;
  activeTabId: string | null;
  activeTabByProfile: Record<string, string>;
  sidebarOpen: boolean;
  sidebarWidth: number;
  theme: ThemePreference;
  splitPane: (paneId: string, direction: SplitDirection) => string | undefined;
  resizeSplit: (branchId: string, ratio: number) => void;
  openTab: (tab: WorkspaceTab, paneId?: string) => void;
  updateTab: (tabId: string, patch: TabPatch) => void;
  closeTab: (paneId: string, tabId: string) => void;
  closeProfileTabs: (profileId: string) => void;
  closePane: (paneId: string) => void;
  moveTab: (fromPane: string, toPane: string, tabId: string, targetIndex: number) => void;
  setActivePane: (paneId: string) => void;
  setActiveTab: (paneId: string, tabId: string) => void;
  activateProfile: (profileId: string) => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number, maxWidth?: number) => void;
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

function withoutTab(
  pane: LeafPane,
  tabId: string,
  tabs?: Record<string, WorkspaceTab>,
): LeafPane {
  const closedProfile = tabs?.[tabId]?.profileId;
  const tabIds = pane.tabIds.filter((id) => id !== tabId);
  if (pane.activeTabId !== tabId) {
    return { ...pane, tabIds };
  }
  if (tabs && closedProfile) {
    const sameProfileBefore = pane.tabIds.filter(
      (id) => !tabs[id]?.profileId || tabs[id]?.profileId === closedProfile,
    );
    const sameProfileAfter = sameProfileBefore.filter((id) => id !== tabId);
    const closedIdx = sameProfileBefore.indexOf(tabId);
    const activeTabId =
      sameProfileAfter[closedIdx] ?? sameProfileAfter[closedIdx - 1] ?? null;
    return { ...pane, tabIds, activeTabId };
  }
  const index = pane.tabIds.indexOf(tabId);
  const activeTabId = tabIds[index] ?? tabIds[index - 1] ?? null;
  return { ...pane, tabIds, activeTabId };
}

function removeTabsFromLayout(
  node: SplitNode,
  removeIds: Set<string>,
): SplitNode | undefined {
  if (node.type === 'pane') {
    const tabIds = node.tabIds.filter((id) => !removeIds.has(id));
    const activeTabId =
      node.activeTabId && tabIds.includes(node.activeTabId)
        ? node.activeTabId
        : tabIds[0] ?? null;
    return { ...node, tabIds, activeTabId };
  }
  const first = removeTabsFromLayout(node.first, removeIds);
  const second = removeTabsFromLayout(node.second, removeIds);
  if (!first || !second) return first ?? second;
  if (first.type === 'pane' && first.tabIds.length === 0) return second;
  if (second.type === 'pane' && second.tabIds.length === 0) return first;
  return { ...node, first, second };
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
    activeTabByProfile: {},
    sidebarOpen: true,
    sidebarWidth: readStoredSidebarWidth(),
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
      const { layout, tabs, activePaneId, activeTabByProfile, setActiveTab } = get();
      const existing = findPane(layout, (pane) => pane.tabIds.includes(tab.id));
      if (existing) {
        setActiveTab(existing.id, tab.id);
        return;
      }
      const target = findPane(layout, (pane) => pane.id === (paneId ?? activePaneId)) ?? firstPane(layout);
      const pane = { ...target, tabIds: [...target.tabIds, tab.id], activeTabId: tab.id };
      const nextByProfile = tab.profileId
        ? { ...activeTabByProfile, [tab.profileId]: tab.id }
        : activeTabByProfile;
      persist({
        ...selectPane(updateNode(layout, target.id, () => pane), pane),
        tabs: { ...tabs, [tab.id]: tab },
        activeTabByProfile: nextByProfile,
      });
    },
    updateTab: (tabId, patch) => {
      const { tabs, activeTabByProfile } = get();
      if (!Object.hasOwn(tabs, tabId)) return;
      const updated = { ...tabs[tabId], ...patch };
      const nextByProfile =
        patch.profileId && updated.profileId
          ? { ...activeTabByProfile, [updated.profileId]: tabId }
          : activeTabByProfile;
      persist({
        tabs: { ...tabs, [tabId]: updated },
        activeTabByProfile: nextByProfile,
      });
    },
    closeTab: (paneId, tabId) => {
      const { layout, tabs, activePaneId, activeTabByProfile } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId && leaf.tabIds.includes(tabId));
      if (!pane) return;
      const closedProfile = tabs[tabId]?.profileId;
      const remaining = withoutTab(pane, tabId, tabs);
      const next = remaining.tabIds.length === 0 && layout.type === 'split'
        ? removePane(layout, paneId)
        : updateNode(layout, paneId, () => remaining);
      const active = findPane(next, (leaf) => leaf.id === activePaneId) ?? firstPane(next);
      const remainingTabs = { ...tabs };
      delete remainingTabs[tabId];
      const nextByProfile = { ...activeTabByProfile };
      if (closedProfile && nextByProfile[closedProfile] === tabId) {
        const replacement =
          remaining.activeTabId && remainingTabs[remaining.activeTabId]?.profileId === closedProfile
            ? remaining.activeTabId
            : Object.values(remainingTabs).find((t) => t.profileId === closedProfile)?.id;
        if (replacement) nextByProfile[closedProfile] = replacement;
        else delete nextByProfile[closedProfile];
      }
      persist({
        ...selectPane(next, active),
        tabs: remainingTabs,
        activeTabByProfile: nextByProfile,
      });
    },
    closeProfileTabs: (profileId) => {
      const { layout, tabs, activePaneId, activeTabByProfile } = get();
      const removeIds = new Set(
        Object.values(tabs)
          .filter((tab) => tab.profileId === profileId)
          .map((tab) => tab.id),
      );
      if (removeIds.size === 0) return;
      const nextLayout = removeTabsFromLayout(layout, removeIds) ?? makePane('main');
      const remainingTabs = { ...tabs };
      for (const id of removeIds) delete remainingTabs[id];
      const nextByProfile = { ...activeTabByProfile };
      delete nextByProfile[profileId];
      const active =
        findPane(nextLayout, (leaf) => leaf.id === activePaneId) ?? firstPane(nextLayout);
      persist({
        ...selectPane(nextLayout, active),
        tabs: remainingTabs,
        activeTabByProfile: nextByProfile,
      });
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
      const { layout, tabs, activeTabByProfile } = get();
      const pane = findPane(layout, (leaf) => leaf.id === paneId && leaf.tabIds.includes(tabId));
      if (!pane) return;
      const profileId = tabs[tabId]?.profileId;
      const nextByProfile = profileId
        ? { ...activeTabByProfile, [profileId]: tabId }
        : activeTabByProfile;
      persist({
        ...selectPane(updateNode(layout, paneId, () => ({ ...pane, activeTabId: tabId })), pane, tabId),
        activeTabByProfile: nextByProfile,
      });
    },
    activateProfile: (profileId) => {
      const { layout, tabs, activePaneId, activeTabByProfile } = get();
      const rememberedId = activeTabByProfile[profileId];
      const matchesProfile = (id: string) => {
        const t = tabs[id];
        return Boolean(t && (t.profileId === profileId || !t.profileId));
      };
      const preferredId =
        rememberedId && matchesProfile(rememberedId) ? rememberedId : undefined;
      const targetPane =
        (preferredId
          ? findPane(layout, (leaf) => leaf.tabIds.includes(preferredId))
          : undefined) ??
        findPane(layout, (leaf) => leaf.id === activePaneId && leaf.tabIds.some(matchesProfile)) ??
        findPane(layout, (leaf) => leaf.tabIds.some(matchesProfile));
      if (targetPane) {
        const nextTabId =
          preferredId ??
          (targetPane.activeTabId && matchesProfile(targetPane.activeTabId)
            ? targetPane.activeTabId
            : targetPane.tabIds.find(matchesProfile) ?? null);
        if (
          targetPane.id === activePaneId &&
          targetPane.activeTabId === nextTabId &&
          get().activeTabId === nextTabId
        ) {
          return;
        }
        const nextByProfile =
          nextTabId && tabs[nextTabId]?.profileId === profileId
            ? { ...activeTabByProfile, [profileId]: nextTabId }
            : activeTabByProfile;
        set({
          ...selectPane(
            updateNode(layout, targetPane.id, () => ({
              ...targetPane,
              activeTabId: nextTabId,
            })),
            targetPane,
            nextTabId,
          ),
          activeTabByProfile: nextByProfile,
        });
        return;
      }
      const fallbackPane =
        findPane(layout, (leaf) => leaf.id === activePaneId) ?? firstPane(layout);
      if (fallbackPane.activeTabId === null && get().activeTabId === null) {
        return;
      }
      set(
        selectPane(
          updateNode(layout, fallbackPane.id, () => ({
            ...fallbackPane,
            activeTabId: null,
          })),
          fallbackPane,
          null,
        ),
      );
    },
    setSidebarOpen: (sidebarOpen) => persist({ sidebarOpen }),
    setSidebarWidth: (width, maxWidth) => {
      const next = clampSidebarWidth(width, maxWidth);
      set({ sidebarWidth: next });
      try {
        window.localStorage?.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(next));
      } catch {
        /* Ignore storage restrictions. */
      }
    },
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
      const activeTabByProfile: Record<string, string> = {};
      if (activeTabId && tabs[activeTabId]?.profileId) {
        activeTabByProfile[tabs[activeTabId].profileId] = activeTabId;
      }
      for (const tab of Object.values(tabs)) {
        if (tab.profileId && !activeTabByProfile[tab.profileId]) {
          activeTabByProfile[tab.profileId] = tab.id;
        }
      }
      set({
        ...selectPane(updateNode(layout, activePane.id, () => ({ ...activePane, activeTabId })), activePane, activeTabId),
        tabs,
        activeTabByProfile,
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
