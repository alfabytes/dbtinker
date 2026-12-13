import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Pencil, Trash2, Unplug } from "lucide-react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ipc,
  type AppCloseRequest,
  type AppError,
  type ConnectionProfile,
  type ExportFormat,
  type HostKeyPolicy,
  type ResolvedSecrets,
  type SecretKind,
  type SplitNode,
} from "./lib/ipc";
import {
  parseImportedProfiles,
  serializeProfilesForExport,
} from "./lib/profiles-io";
import { resolveTheme, watchTheme } from "./lib/themes";
import { useConnectionsStore } from "./state/connections";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  useWorkspaceStore,
} from "./state/workspace";
import { useStagedEditsStore } from "./state/staged-edits";
import { useQueryLogStore } from "./state/query-log";
import { toast } from "./state/toast";
import { Toaster } from "@/components/ui/toaster";
import { QueryLogDrawer } from "./components/QueryLog/QueryLogDrawer";
import { ConnectionBar } from "./components/ConnectionBar/ConnectionBar";
import { ConnectionRail } from "./components/ConnectionRail/ConnectionRail";
import {
  ConnectionModal,
  type ConnectionFormMode,
  type ConnectionIntent,
} from "./components/ConnectionModal/ConnectionModal";
import {
  ConnectionTypeModal,
  type ConnectionTypeOption,
} from "./components/ConnectionModal/ConnectionTypeModal";
import {
  ImportUrlModal,
  type ImportedUrlDraft,
} from "./components/ConnectionModal/ImportUrlModal";
import { StartScreen } from "./components/StartScreen/StartScreen";
import { PromptSecretModal } from "./components/ConnectionModal/PromptSecretModal";
import { SshHostKeyModal } from "./components/ConnectionModal/SshHostKeyModal";
import { Button } from "@/components/ui/button";
import { Modal } from "./components/ConnectionModal/Modal";
import {
  SchemaSidebar,
  openSavedQuery,
  openSchemaObject,
} from "./components/SchemaSidebar/SchemaSidebar";
import { RedisSidebar } from "./components/Redis/RedisSidebar";
import {
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisKeyTab,
  openRedisPubSubTab,
} from "./components/Redis/redis-tree";
import {
  openErDiagramTab,
  openMonitorTab,
  openSchemaDiffTab,
} from "./lib/tab-openers";
import { SettingsModal } from "./components/Settings/SettingsModal";
import { ShortcutsModal } from "./components/Settings/ShortcutsModal";
import { MongoSidebar } from "./components/Mongo/MongoSidebar";
import {
  openMongoCollectionTab,
  openMongoConsoleTab,
} from "./components/Mongo/mongo-helpers";
import {
  SplitWorkspace,
  type WorkspaceSlots,
} from "./components/SplitWorkspace/SplitWorkspace";
import {
  CommandPalette,
  type PaletteItem,
} from "./components/CommandPalette/CommandPalette";
import { CreateDatabaseModal } from "./components/DdlModals/CreateDatabaseModal";
import { DropDatabaseModal } from "./components/DdlModals/DropDatabaseModal";
import { CreateTableModal } from "./components/DdlModals/CreateTableModal";
import { CreateStatementModal } from "./components/DdlModals/CreateStatementModal";
import { SqlDumpModal } from "./components/DdlModals/SqlDumpModal";
import { ExportModal } from "./components/DataGrid/ExportModal";
import {
  TableActionModal,
  type TableActionKind,
} from "./components/DdlModals/TableActionModal";

type DdlModalState =
  | { kind: "create-db" }
  | { kind: "drop-db" }
  | { kind: "create-table" }
  | { kind: "sql-dump" }
  | {
      kind: "table-action";
      action: TableActionKind;
      schema?: string | null;
      table: string;
    }
  | {
      kind: "create-sql";
      objectKind: "table" | "view";
      schema: string;
      name: string;
    }
  | {
      kind: "export-table";
      schema: string;
      table: string;
      format: ExportFormat;
    };

type ConnectionEditorState = {
  profile?: ConnectionProfile;
  initialSecrets?: ResolvedSecrets;
  initialMode?: ConnectionFormMode;
  isNew?: boolean;
  source?: "type" | "url";
};
type Attempt = {
  profile: ConnectionProfile;
  secrets: ResolvedSecrets;
  intent: ConnectionIntent;
  policy?: HostKeyPolicy;
  fingerprint?: string;
  persisted: boolean;
};
type Prompt =
  | { kind: "secret"; missing: SecretKind[] }
  | {
      kind: "host";
      data: Extract<AppError, { kind: "unknownSshHostKey" }>["data"];
    };
function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "kind" in error) {
    const value = error as AppError;
    if ("data" in value && typeof value.data === "string") return value.data;
    if (value.kind === "sql") return value.data.message;
    return value.kind === "keychainUnavailable"
      ? "The OS keychain is unavailable."
      : `Connection failed (${value.kind}).`;
  }
  return error instanceof Error ? error.message : String(error);
}
const sessionIds = (request: AppCloseRequest) => [
  ...new Set([
    ...request.openTransactionSessionIds,
    ...request.runningSqlSessionIds,
  ]),
];
function findPaneTabIds(node: SplitNode, paneId: string): string[] | null {
  if (node.type === "pane") return node.id === paneId ? node.tabIds : null;
  return (
    findPaneTabIds(node.first, paneId) ?? findPaneTabIds(node.second, paneId)
  );
}
function findPaneIdForTab(node: SplitNode, tabId: string): string | null {
  if (node.type === "pane") return node.tabIds.includes(tabId) ? node.id : null;
  return (
    findPaneIdForTab(node.first, tabId) ?? findPaneIdForTab(node.second, tabId)
  );
}

export default function App({ slots }: { slots?: WorkspaceSlots }) {
  const connections = useConnectionsStore();
  const workspace = useWorkspaceStore();
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("");
  const [managerOpen, setManagerOpen] = useState(false);
  const [pickerModal, setPickerModal] = useState<"type" | "url" | null>(null);
  const [editor, setEditor] = useState<ConnectionEditorState>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [paletteRedisKeys, setPaletteRedisKeys] = useState<
    { key: string; keyType: string }[]
  >([]);
  const [paletteMongoCols, setPaletteMongoCols] = useState<string[]>([]);
  const [ddlModal, setDdlModal] = useState<DdlModalState | null>(null);
  const [busy, setBusy] = useState(false);
  const [connectingProfileId, setConnectingProfileId] = useState<string | null>(
    null,
  );
  const [switchingDatabase, setSwitchingDatabase] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [showHome, setShowHome] = useState(false);
  const [modalMessage, setModalMessage] = useState("");
  const [prompt, setPrompt] = useState<Prompt>();
  const attempt = useRef<Attempt | null>(null);
  const unboundQueryTab = useRef<string | undefined>(undefined);
  const lifecycleBusy = useRef(false);
  const refreshingRef = useRef(false);
  const active = connections.activeConnectionId
    ? connections.openConnections[connections.activeConnectionId]
    : undefined;
  const report = useCallback(
    (error: unknown) => setNotice(errorMessage(error)),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const results = await Promise.allSettled([
        useConnectionsStore.getState().loadProfiles(),
        useConnectionsStore.getState().checkKeychain(),
        ipc.loadWorkspace(),
        useConnectionsStore.getState().loadSavedQueries(),
      ]);
      if (cancelled) return;
      if (results[2].status === "fulfilled")
        useWorkspaceStore.getState().restoreWorkspace(results[2].value);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") report(failure.reason);
      setReady(true);
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [report]);
  useEffect(() => watchTheme(workspace.theme), [workspace.theme]);
  const toggleTheme = () =>
    workspace.setTheme(
      resolveTheme(workspace.theme) === "dark" ? "light" : "dark",
    );
  function startSidebarResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = useWorkspaceStore.getState().sidebarWidth;
    setResizingSidebar(true);
    const onMove = (moveEvent: MouseEvent) => {
      const viewportCap = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.floor(window.innerWidth * 0.55),
      );
      useWorkspaceStore
        .getState()
        .setSidebarWidth(startWidth + (moveEvent.clientX - startX), viewportCap);
    };
    const onUp = () => {
      setResizingSidebar(false);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }
  const toggleSidebar = () => {
    const state = useWorkspaceStore.getState();
    state.setSidebarOpen(!state.sidebarOpen);
  };

  function handleSelectConnectionType(option: ConnectionTypeOption) {
    cancelAttempt();
    setPickerModal(null);
    setModalMessage("");
    setEditor({
      isNew: true,
      source: "type",
      initialMode: "form",
      profile: {
        id: crypto.randomUUID(),
        name: "",
        engine: option.engine,
        host:
          option.engine === "sqlite" || option.engine === "duckdb"
            ? undefined
            : "localhost",
        port: option.defaultPort,
        database: undefined,
        username: undefined,
        filePath: option.engine === "duckdb" ? ":memory:" : undefined,
        sslMode:
          option.engine === "sqlite" ||
          option.engine === "duckdb" ||
          option.engine === "redis" ||
          option.engine === "mongo"
            ? "disable"
            : "prefer",
        readOnly: false,
        saveSecret: true,
      },
    });
  }
  function handleImportUrl(draft: ImportedUrlDraft) {
    cancelAttempt();
    setPickerModal(null);
    setModalMessage("");
    const engine = draft.profile.engine ?? "postgres";
    setEditor({
      isNew: true,
      source: "url",
      initialMode: "form",
      initialSecrets: draft.password
        ? { dbPassword: draft.password }
        : undefined,
      profile: {
        id: crypto.randomUUID(),
        name: draft.profile.name ?? draft.profile.database ?? "",
        engine,
        host: draft.profile.host ?? "localhost",
        port:
          draft.profile.port ??
          (engine === "mysql"
            ? 3306
            : engine === "redis"
              ? 6379
              : engine === "mongo"
                ? 27017
                : 5432),
        database: draft.profile.database,
        username: draft.profile.username,
        sslMode:
          draft.profile.sslMode ??
          (engine === "redis" || engine === "mongo" ? "disable" : "prefer"),
        readOnly: false,
        saveSecret: true,
      },
    });
  }
  function cancelAttempt() {
    attempt.current = null;
    setPrompt(undefined);
    setBusy(false);
    setConnectingProfileId(null);
  }
  function closeManager() {
    unboundQueryTab.current = undefined;
    setManagerOpen(false);
  }
  async function runAttempt(current: Attempt) {
    if (attempt.current !== current) return;
    setBusy(true);
    setConnectingProfileId(
      current.intent === "connect" ? current.profile.id : null,
    );
    setPrompt(undefined);
    setModalMessage("");
    setNotice("");
    try {
      if (current.intent === "test") {
        await ipc.testConnection(
          current.profile,
          current.secrets,
          current.policy,
          current.fingerprint,
        );
        if (attempt.current !== current) return;
        setModalMessage("Connection successful.");
      } else {
        if (!current.persisted) {
          const previous = Object.values(
            useConnectionsStore.getState().openConnections,
          ).find((connection) => connection.profileId === current.profile.id);
          if (
            previous &&
            current.intent === "connect" &&
            !(await disconnect(previous.connectionId, { keepTabs: true }))
          ) {
            cancelAttempt();
            return;
          }
          if (attempt.current !== current) return;
          try {
            current.profile = await useConnectionsStore
              .getState()
              .saveProfile(
                current.profile,
                current.profile.saveSecret ? current.secrets : undefined,
              );
          } catch (error) {
            if ((error as AppError)?.kind !== "keychainUnavailable")
              throw error;
            useConnectionsStore.setState({ keychainAvailable: false });
            current.profile = await useConnectionsStore
              .getState()
              .saveProfile({ ...current.profile, saveSecret: false });
            setNotice(
              "Keychain unavailable. Credentials are being used in memory only.",
            );
          }
          current.persisted = true;
          setEditor((prev) =>
            prev
              ? {
                  ...prev,
                  isNew: false,
                  source: undefined,
                  profile: current.profile,
                }
              : prev,
          );
          if (previous && current.intent === "save")
            setNotice("Profile saved. Changes apply after disconnecting and reconnecting.");
        }
        if (attempt.current !== current) return;
        if (current.intent === "connect") {
          const connection = await useConnectionsStore
            .getState()
            .connect(
              current.profile.id,
              current.secrets,
              current.policy,
              current.fingerprint,
            );
          if (attempt.current !== current) return;
          for (const tab of Object.values(useWorkspaceStore.getState().tabs)) {
            const requestedQuery =
              tab.type === "sql" && !tab.profileId && tab.id === unboundQueryTab.current;
            if (tab.profileId === current.profile.id || requestedQuery)
              useWorkspaceStore
                .getState()
                .updateTab(tab.id, {
                  profileId: connection.profileId,
                  connectionId: connection.connectionId,
                  disconnected: false,
                });
          }
          void useConnectionsStore
            .getState()
            .refreshSchema(connection.connectionId)
            .catch(report);
          if (
            connection.engine !== "sqlite" &&
            connection.engine !== "duckdb"
          ) {
            void useConnectionsStore
              .getState()
              .refreshDatabases(connection.connectionId)
              .catch(report);
          }
          setShowHome(false);
        }
        setEditor(undefined);
        closeManager();
      }
      if (attempt.current === current) {
        attempt.current = null;
        setBusy(false);
        setConnectingProfileId(null);
      }
    } catch (error) {
      if (attempt.current !== current) return;
      const value = error as AppError;
      if (value?.kind === "secretRequired")
        setPrompt({ kind: "secret", missing: value.data.missing });
      else if (value?.kind === "unknownSshHostKey")
        setPrompt({ kind: "host", data: value.data });
      else {
        attempt.current = null;
        setBusy(false);
        setConnectingProfileId(null);
        setModalMessage(errorMessage(error));
        report(error);
      }
    }
  }
  function submit(
    profile: ConnectionProfile,
    secrets: ResolvedSecrets,
    intent: ConnectionIntent,
  ) {
    setEditor((prev) => (prev ? { ...prev, profile } : prev));
    const current: Attempt = { profile, secrets, intent, persisted: false };
    attempt.current = current;
    void runAttempt(current);
  }
  function reconnect(profileId: string, tabId?: string) {
    if (busy) return;
    const state = useConnectionsStore.getState();
    if (!profileId && tabId) {
      unboundQueryTab.current = tabId;
      profileId = state.activeConnectionId
        ? (state.openConnections[state.activeConnectionId]?.profileId ?? "")
        : "";
      if (!profileId) {
        setNotice("Choose a connection for this query.");
        setManagerOpen(true);
        return;
      }
    }
    const profile = state.profiles.find((profile) => profile.id === profileId);
    if (!profile) {
      setNotice(
        "This tab’s connection profile is unavailable. Add a connection first.",
      );
      setManagerOpen(true);
      return;
    }
    const current: Attempt = {
      profile,
      secrets: {},
      intent: "connect",
      persisted: true,
    };
    attempt.current = current;
    void runAttempt(current);
  }
  function retrySecrets(secrets: ResolvedSecrets) {
    const current = attempt.current;
    if (current) {
      current.secrets = { ...current.secrets, ...secrets };
      void runAttempt(current);
    }
  }
  function trust(policy: HostKeyPolicy) {
    const current = attempt.current;
    if (current && prompt?.kind === "host") {
      current.policy = policy;
      current.fingerprint = prompt.data.fingerprintSha256;
      void runAttempt(current);
    }
  }

  const closeTab = useCallback(
    async (paneId: string, tabId: string) => {
      if (lifecycleBusy.current) return;
      lifecycleBusy.current = true;
      let release: (() => void) | undefined;
      try {
        const tab = useWorkspaceStore.getState().tabs[tabId];
        if (!tab) return;
        release = useStagedEditsStore.getState().lockTabsForClose([tabId]);
        if (!release) {
          setNotice(
            "A table commit is in progress. Wait for it to finish, then retry.",
          );
          return;
        }
        const activity = await ipc.getSqlActivity();
        const work = useWorkspaceStore
          .getState()
          .hasUnsavedWork(useStagedEditsStore.getState(), sessionIds(activity));
        if (
          (work.dirtyTabs.includes(tabId) || work.openTxTabs.includes(tabId)) &&
          !window.confirm(
            "Close this tab? Staged edits will be discarded and active SQL work will be stopped and rolled back.",
          )
        )
          return;
        if (tab.type === "sql") {
          try {
            await ipc.closeSqlSession(tab.sessionId ?? tab.id);
          } catch (error) {
            report(error);
          }
        }
        useStagedEditsStore.getState().clearTab(tabId);
        useWorkspaceStore.getState().closeTab(paneId, tabId);
        await useWorkspaceStore.getState().flushWorkspace();
      } catch (error) {
        report(error);
      } finally {
        release?.();
        lifecycleBusy.current = false;
      }
    },
    [report],
  );
  const closePane = useCallback(
    async (paneId: string) => {
      if (lifecycleBusy.current) return;
      const snapshot = useWorkspaceStore.getState();
      if (snapshot.layout.type !== "split") return;
      const paneTabIds = findPaneTabIds(snapshot.layout, paneId);
      if (!paneTabIds) return;
      lifecycleBusy.current = true;
      let release: (() => void) | undefined;
      try {
        if (paneTabIds.length > 0) {
          release = useStagedEditsStore
            .getState()
            .lockTabsForClose(paneTabIds);
          if (!release) {
            setNotice(
              "A table commit is in progress. Wait for it to finish, then retry.",
            );
            return;
          }
          const activity = await ipc.getSqlActivity();
          const work = useWorkspaceStore
            .getState()
            .hasUnsavedWork(
              useStagedEditsStore.getState(),
              sessionIds(activity),
            );
          const hasDirty = paneTabIds.some(
            (id) =>
              work.dirtyTabs.includes(id) || work.openTxTabs.includes(id),
          );
          if (
            hasDirty &&
            !window.confirm(
              "Close this pane? Staged edits will be discarded and active SQL work will be stopped and rolled back.",
            )
          )
            return;
          const liveTabs = useWorkspaceStore.getState().tabs;
          const sqlTabs = paneTabIds
            .map((id) => liveTabs[id])
            .filter((tab): tab is Extract<typeof tab, { type: "sql" }> =>
              tab?.type === "sql",
            );
          const closeResults = await Promise.allSettled(
            sqlTabs.map((tab) => ipc.closeSqlSession(tab.sessionId ?? tab.id)),
          );
          const failedClose = closeResults.find(
            (result) => result.status === "rejected",
          );
          if (failedClose?.status === "rejected") report(failedClose.reason);
          for (const id of paneTabIds) {
            useStagedEditsStore.getState().clearTab(id);
          }
        }
        useWorkspaceStore.getState().closePane(paneId);
        await useWorkspaceStore.getState().flushWorkspace();
      } catch (error) {
        report(error);
      } finally {
        release?.();
        lifecycleBusy.current = false;
      }
    },
    [report],
  );
  const closeApp = useCallback(
    async (activity: AppCloseRequest) => {
      if (lifecycleBusy.current) return;
      lifecycleBusy.current = true;
      let release: (() => void) | undefined;
      try {
        release = useStagedEditsStore
          .getState()
          .lockTabsForClose([
            ...new Set([
              ...Object.keys(useWorkspaceStore.getState().tabs),
              ...Object.keys(useStagedEditsStore.getState().commits),
            ]),
          ]);
        if (!release) {
          setNotice(
            "A table commit is in progress. Wait for it to finish, then retry.",
          );
          return;
        }
        const ids = sessionIds(activity);
        const work = useWorkspaceStore
          .getState()
          .hasUnsavedWork(useStagedEditsStore.getState(), ids);
        if (
          (work.dirtyTabs.length || work.openTxTabs.length) &&
          !window.confirm(
            "Quit DBTinker? Staged edits will be discarded and active SQL work will be stopped and rolled back. SQL scratchpads are saved.",
          )
        )
          return;
        const closeResults = await Promise.allSettled(
          Object.values(useWorkspaceStore.getState().tabs)
            .filter((tab) => tab.type === "sql")
            .map((tab) => ipc.closeSqlSession(tab.sessionId ?? tab.id)),
        );
        const firstCloseError = closeResults.find(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        if (firstCloseError) report(firstCloseError.reason);
        await useWorkspaceStore.getState().flushWorkspace();
        await ipc.confirmAppClose(
          ids,
          useWorkspaceStore.getState().snapshotWorkspace(),
        );
      } catch (error) {
        report(error);
      } finally {
        release?.();
        lifecycleBusy.current = false;
      }
    },
    [report],
  );
  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const cleanups: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise
        .then((unlisten) => {
          if (disposed) unlisten();
          else cleanups.push(unlisten);
        })
        .catch(report);
    };
    const closeActive = () => {
      const connState = useConnectionsStore.getState();
      if (Object.keys(connState.openConnections).length === 0) return;
      const activeConn = connState.activeConnectionId
        ? connState.openConnections[connState.activeConnectionId]
        : undefined;
      const state = useWorkspaceStore.getState();
      const activeTab = state.activeTabId
        ? state.tabs[state.activeTabId]
        : undefined;
      if (
        state.activeTabId &&
        (!activeConn ||
          !activeTab?.profileId ||
          activeTab.profileId === activeConn.profileId)
      ) {
        void closeTab(state.activePaneId, state.activeTabId);
      } else if (state.layout.type === "split") {
        void closePane(state.activePaneId);
      }
    };
    register(
      ipc.onAppCloseRequested((request) => {
        void closeApp(request);
      }),
    );
    register(ipc.onCloseTabRequested(closeActive));
    register(
      ipc.onQueryLog((entry) => {
        useQueryLogStore.getState().push(entry);
      }),
    );
    function keydown(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        document.querySelector('[role="dialog"]')
      )
        return;
      if (event.key.toLowerCase() === "b") {
        event.preventDefault();
        toggleSidebar();
      }
      if (event.key.toLowerCase() === "j") {
        event.preventDefault();
        useQueryLogStore.getState().toggle();
      }
      if (event.key.toLowerCase() === "w") {
        event.preventDefault();
        closeActive();
      }
      if (event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
      if (event.key === "/") {
        event.preventDefault();
        setShortcutsOpen(true);
      }
    }
    document.addEventListener("keydown", keydown);
    return () => {
      disposed = true;
      cleanups.forEach((cleanup) => cleanup());
      document.removeEventListener("keydown", keydown);
    };
  }, [ready, closeApp, closePane, closeTab, report]);

  async function disconnect(
    connectionId: string,
    options?: { keepTabs?: boolean },
  ) {
    if (lifecycleBusy.current) return false;
    lifecycleBusy.current = true;
    let release: (() => void) | undefined;
    try {
      const targetConn =
        useConnectionsStore.getState().openConnections[connectionId];
      const tabs = Object.values(useWorkspaceStore.getState().tabs).filter(
        (tab) =>
          tab.connectionId === connectionId ||
          (targetConn && tab.profileId === targetConn.profileId),
      );
      release = useStagedEditsStore
        .getState()
        .lockTabsForClose(tabs.map((tab) => tab.id));
      if (!release) {
        setNotice(
          "A table commit is in progress. Wait for it to finish, then retry.",
        );
        return false;
      }
      const work = useWorkspaceStore
        .getState()
        .hasUnsavedWork(
          useStagedEditsStore.getState(),
          sessionIds(await ipc.getSqlActivity()),
        );
      if (
        tabs.some(
          (tab) =>
            work.dirtyTabs.includes(tab.id) || work.openTxTabs.includes(tab.id),
        ) &&
        !window.confirm(
          "Disconnect? Staged edits will be discarded and active SQL work will be stopped and rolled back.",
        )
      )
        return false;
      const closeResults = await Promise.allSettled(
        tabs
          .filter((tab) => tab.type === "sql")
          .map((tab) => ipc.closeSqlSession(tab.sessionId ?? tab.id)),
      );
      const firstCloseError = closeResults.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (firstCloseError) report(firstCloseError.reason);
      try {
        await useConnectionsStore.getState().disconnect(connectionId);
      } finally {
        for (const tab of tabs) {
          useStagedEditsStore.getState().clearTab(tab.id);
        }
        if (options?.keepTabs) {
          for (const tab of tabs) {
            useWorkspaceStore.getState().updateTab(tab.id, {
              connectionId: undefined,
              disconnected: true,
              ...(tab.type === "sql"
                ? { sessionId: undefined, inTransaction: false }
                : {}),
            });
          }
        } else {
          if (targetConn) {
            useWorkspaceStore
              .getState()
              .closeProfileTabs(targetConn.profileId);
          } else {
            for (const tab of tabs) {
              const paneId = findPaneIdForTab(
                useWorkspaceStore.getState().layout,
                tab.id,
              );
              if (paneId) {
                useWorkspaceStore.getState().closeTab(paneId, tab.id);
              }
            }
          }
          useQueryLogStore.getState().clear(connectionId);
        }
        if (
          Object.keys(useConnectionsStore.getState().openConnections).length ===
          0
        ) {
          setShowHome(false);
        }
        await useWorkspaceStore.getState().flushWorkspace();
      }
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally {
      release?.();
      lifecycleBusy.current = false;
    }
  }
  async function deleteProfile(profile: ConnectionProfile) {
    if (!window.confirm(`Delete “${profile.name}”?`)) return;
    const connected = Object.values(
      useConnectionsStore.getState().openConnections,
    ).find((connection) => connection.profileId === profile.id);
    if (connected && !(await disconnect(connected.connectionId))) return;
    try {
      await useConnectionsStore.getState().deleteProfile(profile.id);
      if (editor?.profile?.id === profile.id) setEditor(undefined);
    } catch (error) {
      report(error);
    }
  }
  function newQuery(paneId?: string) {
    const state = useConnectionsStore.getState();
    const connection = state.activeConnectionId
      ? state.openConnections[state.activeConnectionId]
      : undefined;
    if (!connection) {
      setManagerOpen(true);
      return;
    }
    if (connection.engine === "redis") {
      openRedisConsoleTab(connection, "", paneId);
      return;
    }
    if (connection.engine === "mongo") {
      openMongoConsoleTab(connection, '{\n  "ping": 1\n}', paneId);
      return;
    }
    useWorkspaceStore
      .getState()
      .openTab(
        {
          id: crypto.randomUUID(),
          title: "Untitled query",
          type: "sql",
          profileId: connection.profileId,
          connectionId: connection.connectionId,
          disconnected: false,
          sql: "",
        },
        paneId,
      );
  }
  async function switchDatabase(connectionId: string, database: string) {
    if (lifecycleBusy.current) return;
    const current = useConnectionsStore.getState().openConnections[connectionId];
    if (!current || current.database === database) return;
    lifecycleBusy.current = true;
    setSwitchingDatabase(true);
    let release: (() => void) | undefined;
    try {
      const tabs = Object.values(useWorkspaceStore.getState().tabs).filter(
        (tab) => tab.connectionId === connectionId,
      );
      release = useStagedEditsStore
        .getState()
        .lockTabsForClose(tabs.map((tab) => tab.id));
      if (!release) {
        setNotice(
          "A table commit is in progress. Wait for it to finish, then retry.",
        );
        return;
      }
      const work = useWorkspaceStore
        .getState()
        .hasUnsavedWork(
          useStagedEditsStore.getState(),
          sessionIds(await ipc.getSqlActivity()),
        );
      if (
        tabs.some(
          (tab) =>
            work.dirtyTabs.includes(tab.id) || work.openTxTabs.includes(tab.id),
        ) &&
        !window.confirm(
          "Switch database? Staged edits will be discarded, open table tabs will be closed, and active SQL transactions will be rolled back.",
        )
      )
        return;
      await useConnectionsStore
        .getState()
        .switchDatabase(connectionId, database);
      const currentTabs = Object.values(
        useWorkspaceStore.getState().tabs,
      ).filter((tab) => tab.connectionId === connectionId);
      for (const tab of currentTabs) {
        if (tab.type === "sql") {
          useWorkspaceStore.getState().updateTab(tab.id, {
            sessionId: undefined,
            inTransaction: false,
          });
        } else if (
          tab.type === "redis_console" ||
          tab.type === "redis_info" ||
          tab.type === "mongo_console"
        ) {
          // Keep Redis console, server info, and MongoDB console tabs open across DB switches
        } else {
          useStagedEditsStore.getState().clearTab(tab.id);
          const paneId = findPaneIdForTab(
            useWorkspaceStore.getState().layout,
            tab.id,
          );
          if (paneId) {
            useWorkspaceStore.getState().closeTab(paneId, tab.id);
          }
        }
      }
      await useWorkspaceStore.getState().flushWorkspace();
      await useConnectionsStore.getState().refreshSchema(connectionId);
    } catch (error) {
      report(error);
    } finally {
      release?.();
      setSwitchingDatabase(false);
      lifecycleBusy.current = false;
    }
  }
  async function refresh() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      if (active) {
        await connections.refreshSchema(active.connectionId);
        if (active.engine !== "sqlite" && active.engine !== "duckdb") {
          await connections.refreshDatabases(active.connectionId);
        }
      }
      await useConnectionsStore.getState().loadSavedQueries();
    } catch (error) {
      report(error);
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }
  useEffect(() => {
    if (active?.profileId) {
      useWorkspaceStore.getState().activateProfile(active.profileId);
    }
  }, [active?.profileId]);
  useEffect(() => {
    if (!paletteOpen) return;
    void useConnectionsStore.getState().loadSavedQueries().catch(report);
    if (active?.engine === "redis") {
      void ipc
        .redisScanKeys(active.connectionId, "*", 0, 200)
        .then((res) =>
          setPaletteRedisKeys(
            res.keys.map((k) => ({ key: k.key, keyType: k.keyType })),
          ),
        )
        .catch(() => {});
    } else if (active?.engine === "mongo") {
      void ipc
        .mongoListCollections(active.connectionId)
        .then((cols) => setPaletteMongoCols(cols.map((c) => c.name)))
        .catch(() => {});
    }
  }, [paletteOpen, active?.connectionId, active?.engine, report]);
  const commands: PaletteItem[] = [
    { id: "new-query", label: "New Query Tab", onSelect: () => newQuery() },
    {
      id: "split-right",
      label: "Split Right",
      onSelect: () => workspace.splitPane(workspace.activePaneId, "horizontal"),
    },
    {
      id: "split-down",
      label: "Split Down",
      onSelect: () => workspace.splitPane(workspace.activePaneId, "vertical"),
    },
    { id: "sidebar", label: "Toggle Sidebar", onSelect: toggleSidebar },
    {
      id: "query-log",
      label: "Toggle Query Log",
      onSelect: () => useQueryLogStore.getState().toggle(),
    },
    { id: "theme", label: "Toggle Theme", onSelect: toggleTheme },
    {
      id: "settings",
      label: "Open Settings (⌘,)",
      detail: "preferences & AI",
      onSelect: () => setSettingsOpen(true),
    },
    {
      id: "shortcuts",
      label: "Keyboard Shortcuts (⌘/)",
      detail: "help",
      onSelect: () => setShortcutsOpen(true),
    },
    { id: "refresh", label: "Refresh Schema", onSelect: () => void refresh() },
    {
      id: "connection",
      label: "New Connection",
      onSelect: () => {
        setPickerModal("type");
      },
    },
    ...connections.profiles.map((profile) => ({
      id: `connection:${profile.id}`,
      label: profile.name,
      detail: profile.engine,
      onSelect: () => reconnect(profile.id),
    })),
    ...connections.savedQueries.map((query) => ({
      id: `query:${query.id}`,
      label: query.title,
      detail: "Saved query",
      onSelect: () => {
        const scope = Object.values(connections.openConnections).find(
          (connection) =>
            connection.profileId === query.connectionId ||
            connection.connectionId === query.connectionId,
        );
        const target = query.connectionId ? scope : active;
        if (target && target.connectionId !== active?.connectionId) {
          connections.setActiveConnection(target.connectionId);
        }
        openSavedQuery(query, target);
      },
    })),
  ];
  if (active) {
    commands.push({
      id: "open-server-monitor",
      label: "Open Server Monitor",
      detail: "monitor · queries & storage",
      onSelect: () => openMonitorTab(active),
    });

    const isSqlEngine =
      active.engine === "postgres" ||
      active.engine === "mysql" ||
      active.engine === "sqlite" ||
      active.engine === "duckdb";

    if (isSqlEngine) {
      commands.push(
        {
          id: "open-er-diagram",
          label: "Open Schema ER Diagram",
          detail: "action",
          onSelect: () => openErDiagramTab(active),
        },
        {
          id: "open-schema-diff",
          label: "Open Schema Diff",
          detail: "action",
          onSelect: () => openSchemaDiffTab(active),
        },
        {
          id: "export-sql-dump",
          label: "Export SQL Dump…",
          detail: "action",
          onSelect: () => setDdlModal({ kind: "sql-dump" }),
        },
      );
      for (const node of connections.schemaCache[active.connectionId]?.schemas ??
        []) {
        for (const table of node.tables) {
          commands.push({
            id: JSON.stringify(["table", node.name, table.name]),
            label: `${node.name}.${table.name}`,
            detail: "table",
            onSelect: () => openSchemaObject(active, "table", node.name, table.name),
          });
          for (const col of table.columns ?? []) {
            commands.push({
              id: JSON.stringify(["column", node.name, table.name, col]),
              label: col,
              detail: `column · ${node.name}.${table.name}`,
              keywords: `${node.name}.${table.name}.${col}`,
              searchOnly: true,
              onSelect: () =>
                openSchemaObject(active, "table", node.name, table.name),
            });
          }
        }
        for (const view of node.views) {
          commands.push({
            id: JSON.stringify(["view", node.name, view.name]),
            label: `${node.name}.${view.name}`,
            detail: "view",
            onSelect: () => openSchemaObject(active, "view", node.name, view.name),
          });
          for (const col of view.columns ?? []) {
            commands.push({
              id: JSON.stringify(["view-column", node.name, view.name, col]),
              label: col,
              detail: `column · ${node.name}.${view.name}`,
              keywords: `${node.name}.${view.name}.${col}`,
              searchOnly: true,
              onSelect: () =>
                openSchemaObject(active, "view", node.name, view.name),
            });
          }
        }
        for (const fnName of node.functions) {
          commands.push({
            id: JSON.stringify(["function", node.name, fnName]),
            label: `${node.name}.${fnName}`,
            detail: "function",
            onSelect: () => openSchemaObject(active, "function", node.name, fnName),
          });
        }
      }
    } else if (active.engine === "redis") {
      commands.push(
        {
          id: "redis-server-info",
          label: "Open Redis Server Info",
          detail: "redis",
          onSelect: () => openRedisInfoTab(active),
        },
        {
          id: "redis-console",
          label: "New Redis Console",
          detail: "redis",
          onSelect: () => openRedisConsoleTab(active),
        },
        {
          id: "redis-pubsub",
          label: "Open Redis Pub/Sub",
          detail: "redis",
          onSelect: () => openRedisPubSubTab(active),
        },
      );
      for (const entry of paletteRedisKeys) {
        commands.push({
          id: `redis-key:${entry.key}`,
          label: entry.key,
          detail: `redis · ${entry.keyType}`,
          onSelect: () => openRedisKeyTab(active, entry.key),
        });
      }
    } else if (active.engine === "mongo") {
      commands.push({
        id: "mongo-console",
        label: "New MongoDB Console",
        detail: "mongo",
        onSelect: () => openMongoConsoleTab(active),
      });
      for (const colName of paletteMongoCols) {
        commands.push({
          id: `mongo-col:${colName}`,
          label: colName,
          detail: "mongo · collection",
          onSelect: () => openMongoCollectionTab(active, colName),
        });
      }
    }

    const availableDbs = connections.databasesCache[active.connectionId] ?? [];
    for (const db of availableDbs) {
      if (db !== active.database) {
        commands.push({
          id: `switch-db:${db}`,
          label: `Switch Database → ${db}`,
          detail: active.name,
          searchOnly: true,
          onSelect: () => void switchDatabase(active.connectionId, db),
        });
      }
    }
  }
  const openConnectionList = Object.values(connections.openConnections);
  const hasOpenConnections = openConnectionList.length > 0;
  const connectedProfileIds = new Set(
    openConnectionList.map((entry) => entry.profileId),
  );
  const startScreenElement = (
    <StartScreen
      profiles={connections.profiles}
      connectedProfileIds={connectedProfileIds}
      connectingProfileId={connectingProfileId}
      busy={busy}
      theme={workspace.theme}
      notice={editor && notice === modalMessage ? "" : notice}
      editingProfileId={editor?.isNew ? undefined : editor?.profile?.id}
      onCancelConnect={cancelAttempt}
      onStartNew={() => setPickerModal("type")}
      onStartImportUrl={() => setPickerModal("url")}
      onEditProfile={(profile) => {
        cancelAttempt();
        setModalMessage("");
        setEditor({ profile, initialMode: "form" });
      }}
      onConnectProfile={(profileId) => {
        const live = openConnectionList.find(
          (entry) => entry.profileId === profileId,
        );
        if (live) {
          connections.setActiveConnection(live.connectionId);
          setShowHome(false);
          return;
        }
        reconnect(profileId);
      }}
      onDeleteProfile={(profileId) => {
        const target = connections.profiles.find(
          (entry) => entry.id === profileId,
        );
        if (target) void deleteProfile(target);
      }}
      onExportProfiles={() => {
        void (async () => {
          try {
            const path = await saveDialog({
              title: "Export Connection Profiles",
              defaultPath: "dbtinker-profiles.json",
              filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (!path) return;
            const json = serializeProfilesForExport(
              useConnectionsStore.getState().profiles,
            );
            await ipc.writeTextFile(path, json);
            toast.success(
              `Exported ${useConnectionsStore.getState().profiles.length} profiles (no passwords included)`,
            );
          } catch (error) {
            report(error);
          }
        })();
      }}
      onImportProfiles={() => {
        void (async () => {
          try {
            const picked = await openDialog({
              title: "Import Connection Profiles",
              multiple: false,
              directory: false,
              filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (typeof picked !== "string") return;
            const content = await ipc.readImportFile(picked);
            const imported = parseImportedProfiles(content);
            for (const profile of imported) {
              await useConnectionsStore.getState().saveProfile(profile);
            }
            toast.success(
              `Imported ${imported.length} connection profile${imported.length === 1 ? "" : "s"}`,
            );
          } catch (error) {
            report(error);
          }
        })();
      }}
      onOpenSettings={() => setSettingsOpen(true)}
      onToggleTheme={toggleTheme}
      onDismissNotice={() => setNotice("")}
    />
  );
  return (
    <div className="app-shell" aria-busy={!ready || busy}>
      {!ready ? (
        <div className="loading-state">Opening workspace…</div>
      ) : !hasOpenConnections ? (
        startScreenElement
      ) : (
        <>
          <div className="app-frame">
            <ConnectionRail
              connections={openConnectionList}
              activeId={connections.activeConnectionId}
              showingHome={showHome}
              onShowHome={() => setShowHome(true)}
              onSelectConnection={(id) => {
                connections.setActiveConnection(id);
                setShowHome(false);
              }}
              onAddConnection={() => setManagerOpen(true)}
              onDisconnectConnection={(id) => {
                if (active?.connectionId === id) setDdlModal(null);
                void disconnect(id);
              }}
            />
            {showHome ? (
              startScreenElement
            ) : (
              <div className="app-workspace">
                <ConnectionBar
                  active={active}
                  sidebarOpen={workspace.sidebarOpen}
                  onConnect={() => setManagerOpen(true)}
                  onEdit={() => {
                    const profile = connections.profiles.find(
                      (profile) => profile.id === active?.profileId,
                    );
                    if (profile) {
                      setEditor({ profile });
                      setModalMessage("");
                    }
                  }}
                  onOpenMonitor={() => {
                    if (active) openMonitorTab(active);
                  }}
                  onSqlDump={() => {
                    if (active) {
                      setDdlModal({ kind: "sql-dump" });
                    }
                  }}
                  onDropDatabase={() => {
                    if (active && !active.readOnly) {
                      setDdlModal({ kind: "drop-db" });
                    }
                  }}
                  onDisconnect={() => {
                    if (active) {
                      setDdlModal(null);
                      void disconnect(active.connectionId);
                    }
                  }}
                  onSearch={() => setPaletteOpen(true)}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onOpenShortcuts={() => setShortcutsOpen(true)}
                  onToggleTheme={toggleTheme}
                  onToggleSidebar={toggleSidebar}
                />
                {notice && (
                  <div role="status" className="app-notice">
                    <span>{notice}</span>
                    <button
                      onClick={() => setNotice("")}
                      aria-label="Dismiss message"
                    >
                      ×
                    </button>
                  </div>
                )}
                <div className="app-body">
                  {workspace.sidebarOpen && (
                    <div
                      className="sidebar-resizable-wrap"
                      style={{ width: workspace.sidebarWidth }}
                    >
                      {active?.engine === "redis" ? (
                        <RedisSidebar
                          connection={active}
                          databases={
                            connections.databasesCache[active.connectionId]
                          }
                          switchingDatabase={switchingDatabase}
                          onSwitchDatabase={(database) => {
                            void switchDatabase(active.connectionId, database);
                          }}
                        />
                      ) : active?.engine === "mongo" ? (
                        <MongoSidebar
                          connection={active}
                          databases={
                            connections.databasesCache[active.connectionId]
                          }
                          switchingDatabase={switchingDatabase}
                          onSwitchDatabase={(database) => {
                            void switchDatabase(active.connectionId, database);
                          }}
                        />
                      ) : (
                        <SchemaSidebar
                          connection={active}
                          schema={
                            active
                              ? connections.schemaCache[active.connectionId]
                              : undefined
                          }
                          databases={
                            active
                              ? connections.databasesCache[active.connectionId]
                              : undefined
                          }
                          switchingDatabase={switchingDatabase}
                          refreshing={refreshing}
                          savedQueries={connections.savedQueries}
                          onRefresh={() => void refresh()}
                          onSwitchDatabase={(database) => {
                            if (active)
                              void switchDatabase(active.connectionId, database);
                          }}
                          onCreateDatabase={() => {
                            if (active && !active.readOnly) {
                              setDdlModal({ kind: "create-db" });
                            }
                          }}
                          onCreateTable={() => {
                            if (active && !active.readOnly) {
                              setDdlModal({ kind: "create-table" });
                            }
                          }}
                          onOpenErDiagram={(schemaName) => {
                            if (active) {
                              openErDiagramTab(active, schemaName);
                            }
                          }}
                          onOpenSchemaDiff={() => {
                            if (active) {
                              openSchemaDiffTab(active);
                            }
                          }}
                          onTableAction={(action, schema, table) => {
                            if (!active || active.readOnly) return;
                            const matchingTabs = Object.values(
                              useWorkspaceStore.getState().tabs,
                            ).filter(
                              (tab) =>
                                tab.type === "table" &&
                                tab.connectionId === active.connectionId &&
                                tab.table === table &&
                                (!schema ||
                                  !tab.schema ||
                                  tab.schema === schema),
                            );
                            const commits =
                              useStagedEditsStore.getState().commits;
                            if (
                              matchingTabs.some((t) => commits[t.id]?.pending)
                            ) {
                              setNotice(
                                "A table commit is in progress. Wait for it to finish, then retry.",
                              );
                              return;
                            }
                            const hasDirty = matchingTabs.some(
                              (t) =>
                                useStagedEditsStore
                                  .getState()
                                  .pendingCount(t.id) > 0,
                            );
                            if (
                              hasDirty &&
                              !window.confirm(
                                `Continue? Staged row edits on “${table}” will be discarded.`,
                              )
                            ) {
                              return;
                            }
                            setDdlModal({
                              kind: "table-action",
                              action,
                              schema,
                              table,
                            });
                          }}
                          onShowCreateStatement={(objectKind, schema, name) => {
                            if (active) {
                              setDdlModal({
                                kind: "create-sql",
                                objectKind,
                                schema,
                                name,
                              });
                            }
                          }}
                          onExportTable={(schema, table, format) => {
                            if (active) {
                              setDdlModal({
                                kind: "export-table",
                                schema,
                                table,
                                format,
                              });
                            }
                          }}
                          onNewConnection={() => setManagerOpen(true)}
                        />
                      )}
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize sidebar"
                        aria-valuemin={MIN_SIDEBAR_WIDTH}
                        aria-valuemax={MAX_SIDEBAR_WIDTH}
                        aria-valuenow={workspace.sidebarWidth}
                        tabIndex={0}
                        title="Drag to resize sidebar (double-click to reset)"
                        className={`sidebar-resizer${resizingSidebar ? " active" : ""}`}
                        onMouseDown={startSidebarResize}
                        onDoubleClick={() =>
                          workspace.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)
                        }
                        onKeyDown={(event) => {
                          if (event.key === "ArrowLeft") {
                            event.preventDefault();
                            workspace.setSidebarWidth(
                              workspace.sidebarWidth - 16,
                            );
                          } else if (event.key === "ArrowRight") {
                            event.preventDefault();
                            workspace.setSidebarWidth(
                              workspace.sidebarWidth + 16,
                            );
                          } else if (event.key === "Home") {
                            event.preventDefault();
                            workspace.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
                          }
                        }}
                      />
                    </div>
                  )}
                  <SplitWorkspace
                    slots={slots}
                    activeProfileId={active?.profileId}
                    onReconnect={reconnect}
                    onCloseTab={(paneId, tabId) => void closeTab(paneId, tabId)}
                    onClosePane={(paneId) => void closePane(paneId)}
                    onNewQuery={newQuery}
                    onActivateConnection={connections.setActiveConnection}
                    onSwitchDatabase={(connectionId, database) =>
                      void switchDatabase(connectionId, database)
                    }
                  />
                </div>
                <QueryLogDrawer
                  activeConnectionId={active?.connectionId}
                  onOpenInSql={(sql, connectionId) => {
                    const target =
                      useConnectionsStore.getState().openConnections[
                        connectionId
                      ] ?? active;
                    if (!target) return;
                    if (target.engine === "redis") {
                      openRedisConsoleTab(target, sql);
                      return;
                    }
                    if (target.engine === "mongo") {
                      openMongoConsoleTab(target, sql);
                      return;
                    }
                    useWorkspaceStore.getState().openTab({
                      id: crypto.randomUUID(),
                      type: "sql",
                      title: "Query from log",
                      profileId: target.profileId,
                      connectionId: target.connectionId,
                      disconnected: false,
                      sql,
                    });
                  }}
                />
              </div>
            )}
          </div>
          {managerOpen && !editor && !prompt && !pickerModal && (
            <Modal title="Connections" onCancel={closeManager} flushBody>
              <div className="saved-connections min-h-0 flex-1 overflow-y-auto px-5 py-2">
                {connections.profiles.map((profile) => {
                  const live = Object.values(connections.openConnections).find(
                    (entry) => entry.profileId === profile.id,
                  );
                  const isActive =
                    !!live &&
                    live.connectionId === active?.connectionId &&
                    !showHome;
                  const displayDb = live?.database ?? profile.database;
                  return (
                    <div className="saved-connection" key={profile.id}>
                      <span
                        className="env-dot"
                        style={{
                          backgroundColor:
                            profile.envTag?.color ?? "var(--muted)",
                        }}
                      />
                      <div className="saved-connection-info">
                        <div className="flex items-center gap-1.5">
                          <strong className="truncate text-[13px] font-medium text-foreground">
                            {profile.name}
                          </strong>
                          <span className="shrink-0 rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {profile.engine === "postgres"
                              ? "postgres"
                              : profile.engine}
                          </span>
                          {live && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
                              <span
                                className="size-1.5 rounded-full bg-emerald-500"
                                aria-hidden="true"
                              />
                              {isActive ? "Active" : "Connected"}
                            </span>
                          )}
                        </div>
                        <small>
                          {profile.engine === "sqlite" ||
                          profile.engine === "duckdb"
                            ? profile.filePath || ":memory:"
                            : `${profile.username ? `${profile.username}@` : ""}${profile.host ?? ""}${displayDb ? ` / ${displayDb}` : ""}`}
                        </small>
                      </div>
                      <div className="saved-connection-actions">
                        {live ? (
                          !isActive && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={busy}
                              aria-label={`Switch to ${profile.name}`}
                              onClick={() => {
                                connections.setActiveConnection(
                                  live.connectionId,
                                );
                                setShowHome(false);
                                closeManager();
                              }}
                            >
                              Switch
                            </Button>
                          )
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 gap-1.5 px-2.5 text-xs"
                            disabled={busy}
                            aria-label={`Connect ${profile.name}`}
                            onClick={() => reconnect(profile.id)}
                          >
                            {connectingProfileId === profile.id ? (
                              <>
                                <Loader2
                                  size={12}
                                  className="animate-spin"
                                  aria-hidden="true"
                                />
                                Connecting…
                              </>
                            ) : (
                              "Connect"
                            )}
                          </Button>
                        )}
                        <div className="flex items-center gap-0.5 pl-0.5">
                          {live && (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="size-7 text-muted-foreground hover:text-foreground"
                              disabled={busy}
                              aria-label={`Disconnect ${profile.name}`}
                              title="Disconnect"
                              onClick={() => {
                                if (active?.connectionId === live.connectionId) {
                                  setDdlModal(null);
                                }
                                void disconnect(live.connectionId);
                              }}
                            >
                              <Unplug size={13} aria-hidden="true" />
                            </Button>
                          )}
                          <Button
                            size="icon"
                            variant="ghost"
                            className="size-7 text-muted-foreground hover:text-foreground"
                            disabled={busy}
                            aria-label={`Edit ${profile.name}`}
                            title="Edit connection"
                            onClick={() => {
                              cancelAttempt();
                              setEditor({ profile });
                              setModalMessage("");
                            }}
                          >
                            <Pencil size={13} aria-hidden="true" />
                          </Button>
                          <Button
                            size="icon"
                            variant="ghost"
                            className="size-7 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            disabled={busy}
                            aria-label={`Delete ${profile.name}`}
                            title="Delete connection"
                            onClick={() => void deleteProfile(profile)}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {!connections.profiles.length && (
                  <p className="px-2 py-2 text-xs text-muted-foreground">
                    No saved connections.
                  </p>
                )}
              </div>
              <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
                <Button type="button" variant="outline" onClick={closeManager}>
                  Close
                </Button>
                <Button type="button" onClick={() => setPickerModal("type")}>
                  New connection
                </Button>
              </div>
            </Modal>
          )}
          <CommandPalette
            items={commands}
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
          />
        </>
      )}
      {editor && (() => {
        const backTo = editor.isNew ? editor.source : undefined;
        return (
          <ConnectionModal
            key={editor.profile?.id ?? "new"}
            hidden={!!prompt || !!pickerModal || paletteOpen || !!ddlModal}
            profile={editor.profile}
            initialSecrets={editor.initialSecrets}
            isNew={editor.isNew}
            keychainAvailable={connections.keychainAvailable}
            busy={busy}
            message={modalMessage}
            initialMode={editor.initialMode}
            onSubmit={submit}
            onCancel={() => {
              cancelAttempt();
              setEditor(undefined);
            }}
            onBack={
              backTo
                ? () => {
                    cancelAttempt();
                    setModalMessage("");
                    setEditor(undefined);
                    setPickerModal(backTo);
                  }
                : undefined
            }
          />
        );
      })()}
      {pickerModal === "type" && (
        <ConnectionTypeModal
          onSelect={handleSelectConnectionType}
          onCancel={() => setPickerModal(null)}
        />
      )}
      {pickerModal === "url" && (
        <ImportUrlModal
          onImport={handleImportUrl}
          onCancel={() => setPickerModal(null)}
        />
      )}
      {prompt?.kind === "secret" && (
        <PromptSecretModal
          missing={prompt.missing}
          onSubmit={retrySecrets}
          onCancel={cancelAttempt}
        />
      )}
      {prompt?.kind === "host" && (
        <SshHostKeyModal
          {...prompt.data}
          onTrustOnce={() => trust("trust_once")}
          onTrustAndSave={() => trust("trust_and_save")}
          onCancel={cancelAttempt}
        />
      )}
      {active && ddlModal?.kind === "create-db" && (
        <CreateDatabaseModal
          connection={active}
          onCreated={async (database, switchAfter) => {
            setDdlModal(null);
            toast.success(`Database "${database}" created`);
            try {
              await useConnectionsStore
                .getState()
                .refreshDatabases(active.connectionId);
              if (switchAfter) {
                await switchDatabase(active.connectionId, database);
              }
            } catch (error) {
              report(error);
            }
          }}
          onCancel={() => setDdlModal(null)}
        />
      )}
      {active && ddlModal?.kind === "drop-db" && (
        <DropDatabaseModal
          connection={active}
          databases={connections.databasesCache[active.connectionId] ?? []}
          onDropped={async () => {
            setDdlModal(null);
            toast.success("Database dropped");
            try {
              await useConnectionsStore
                .getState()
                .refreshDatabases(active.connectionId);
            } catch (error) {
              report(error);
            }
          }}
          onCancel={() => setDdlModal(null)}
        />
      )}
      {active && ddlModal?.kind === "create-table" && (
        <CreateTableModal
          connection={active}
          schemas={(
            connections.schemaCache[active.connectionId]?.schemas ?? []
          ).map((s) => s.name)}
          onCreated={async (schemaName, tableName) => {
            setDdlModal(null);
            toast.success(`Table "${tableName}" created`);
            try {
              await useConnectionsStore
                .getState()
                .refreshSchema(active.connectionId);
              openSchemaObject(
                active,
                "table",
                schemaName ??
                  (active.engine === "postgres"
                    ? "public"
                    : active.engine === "mysql"
                      ? (active.database ?? "")
                      : "main"),
                tableName,
              );
            } catch (error) {
              report(error);
            }
          }}
          onCancel={() => setDdlModal(null)}
        />
      )}
      {active && ddlModal?.kind === "table-action" && (
        <TableActionModal
          connection={active}
          action={ddlModal.action}
          schema={ddlModal.schema}
          table={ddlModal.table}
          onCompleted={async (newName) => {
            const target = ddlModal;
            setDdlModal(null);
            if (target.action === "rename" && newName) {
              toast.success(`Renamed table "${target.table}" to "${newName}"`);
            } else if (target.action === "truncate") {
              toast.success(`Truncated table "${target.table}"`);
            } else if (target.action === "drop") {
              toast.success(`Dropped table "${target.table}"`);
            }
            try {
              const matchingTabs = Object.values(
                useWorkspaceStore.getState().tabs,
              ).filter(
                (tab) =>
                  tab.type === "table" &&
                  tab.connectionId === active.connectionId &&
                  tab.table === target.table &&
                  (!target.schema ||
                    !tab.schema ||
                    tab.schema === target.schema),
              );
              if (target.action === "rename" || target.action === "drop") {
                for (const tab of matchingTabs) {
                  useStagedEditsStore.getState().clearTab(tab.id);
                  const paneId = findPaneIdForTab(
                    useWorkspaceStore.getState().layout,
                    tab.id,
                  );
                  if (paneId) {
                    useWorkspaceStore.getState().closeTab(paneId, tab.id);
                  }
                }
                await useWorkspaceStore.getState().flushWorkspace();
              } else if (target.action === "truncate") {
                for (const tab of matchingTabs) {
                  useStagedEditsStore.getState().clearTab(tab.id);
                  useStagedEditsStore.getState().bumpRevision(tab.id);
                }
              }
              await useConnectionsStore
                .getState()
                .refreshSchema(active.connectionId);
              if (target.action === "rename" && newName) {
                openSchemaObject(
                  active,
                  "table",
                  target.schema ?? "",
                  newName,
                );
              }
            } catch (error) {
              report(error);
            }
          }}
          onCancel={() => setDdlModal(null)}
        />
      )}
      {ddlModal?.kind === "sql-dump" && active && (
        <SqlDumpModal
          connection={active}
          schemaTree={connections.schemaCache[active.connectionId]}
          onClose={() => setDdlModal(null)}
        />
      )}
      {ddlModal?.kind === "create-sql" && active && (
        <CreateStatementModal
          connection={active}
          schema={ddlModal.schema}
          name={ddlModal.name}
          objectKind={ddlModal.objectKind}
          onOpenInSql={(sql, title) => {
            useWorkspaceStore.getState().openTab({
              id: crypto.randomUUID(),
              type: "sql",
              title,
              profileId: active.profileId,
              connectionId: active.connectionId,
              disconnected: false,
              sql,
            });
          }}
          onCancel={() => setDdlModal(null)}
        />
      )}
      {ddlModal?.kind === "export-table" && active && (
        <ExportModal
          connectionId={active.connectionId}
          initialFormat={ddlModal.format}
          initialScope="full_table"
          request={{
            schema: ddlModal.schema || null,
            table: ddlModal.table,
            filters: [],
            rawWhere: null,
            sorts: [],
            page: 1,
            pageSize: 100,
          }}
          onClose={() => setDdlModal(null)}
        />
      )}
      {settingsOpen && (
        <SettingsModal onClose={() => setSettingsOpen(false)} />
      )}
      {shortcutsOpen && (
        <ShortcutsModal onClose={() => setShortcutsOpen(false)} />
      )}
      <Toaster />
    </div>
  );
}
