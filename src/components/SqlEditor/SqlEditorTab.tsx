import { useEffect, useRef, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { AlignLeft, FileSpreadsheet, FolderOpen, GitBranch, Play, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  completionStatus,
} from "@codemirror/autocomplete";
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder,
  type DecorationSet,
} from "@codemirror/view";
import {
  ipc,
  type AppError,
  type ExecutionBatchResult,
  type SqlTab,
} from "../../lib/ipc";
import { resolveTheme, watchTheme, type Theme } from "../../lib/themes";
import { useConnectionsStore } from "../../state/connections";
import { useSettingsStore } from "../../state/settings";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { errorText } from "../DataGrid/cells";
import {
  buildExplainStatement,
  extractSqlParameters,
  extractStatementAtCursor,
  formatSqlText,
  interpolateSqlParameters,
  type SqlParamBinding,
} from "../../lib/sql-tools";
import {
  confirmProductionWrite,
  isDestructiveSql,
} from "../../lib/safety-guard";
import { SqlParamsModal } from "./SqlParamsModal";
import { ResultPane } from "./ResultPane";
import { SaveQueryModal } from "./SaveQueryModal";
import { buildSqlExtension } from "./schema-completion";
import { AiPromptBar } from "../AiAssistant/AiPromptBar";
import { buildSchemaContextForAi } from "../../lib/ai-assistant";
import "./sql-editor.css";

const SCRATCHPAD_DEBOUNCE_MS = 150;
const getDefaultRowLimit = () => useSettingsStore.getState().defaultRowLimit;
const EXPANDED_ROW_LIMIT = 10_000;

const setErrorLineEffect = StateEffect.define<number | null>();

const errorLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setErrorLineEffect)) {
        const lineNo = effect.value;
        if (
          lineNo == null ||
          lineNo < 1 ||
          lineNo > transaction.state.doc.lines
        ) {
          return Decoration.none;
        }
        const line = transaction.state.doc.line(lineNo);
        return Decoration.set([
          Decoration.line({
            attributes: {
              class: "cm-error-line",
              "data-error-line": String(lineNo),
            },
          }).range(line.from),
        ]);
      }
    }
    if (transaction.docChanged) {
      return Decoration.none;
    }
    return decorations.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

function buildEditorTheme(theme: Theme) {
  const isDark = theme === "dark";
  const focusedSelection = isDark
    ? "color-mix(in srgb, var(--primary) 42%, transparent)"
    : "color-mix(in srgb, var(--primary) 24%, transparent)";
  const unfocusedSelection = isDark
    ? "color-mix(in srgb, var(--primary) 26%, transparent)"
    : "color-mix(in srgb, var(--primary) 14%, transparent)";
  return EditorView.theme(
    {
      "&": {
        backgroundColor: "var(--bg)",
        color: "var(--text)",
      },
      ".cm-content": {
        caretColor: "var(--text)",
        padding: "8px 0",
        fontSize: "var(--editor-font-size, 13px)",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--text)",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
        {
          backgroundColor: focusedSelection,
        },
      ".cm-selectionBackground": {
        backgroundColor: unfocusedSelection,
      },
      ".cm-content ::selection": {
        backgroundColor: focusedSelection,
      },
      ".cm-tooltip": {
        backgroundColor: "var(--raised)",
        border: "1px solid var(--border)",
        color: "var(--text)",
      },
      ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
        backgroundColor: "var(--accent-soft)",
        color: "var(--text)",
      },
    },
    { dark: isDark },
  );
}

function resolveErrorLine(
  docText: string,
  docLines: number,
  errorLine: number,
  statement?: string,
): number | null {
  if (!Number.isFinite(errorLine) || errorLine < 1 || docLines < 1) {
    return null;
  }
  if (statement) {
    const stmtLines = statement.split("\n").length;
    const offset = docText.indexOf(statement);
    if (offset >= 0 && errorLine <= stmtLines) {
      const startLine = docText.slice(0, offset).split("\n").length;
      return Math.min(docLines, Math.max(1, startLine + errorLine - 1));
    }
  }
  return Math.min(docLines, Math.max(1, errorLine));
}

function extractSavedQueryId(tabId: string): string | undefined {
  if (!tabId.startsWith("query:")) return undefined;
  const rest = tabId.slice("query:".length);
  const colonIdx = rest.indexOf(":");
  const candidate = colonIdx >= 0 ? rest.slice(0, colonIdx) : rest;
  return candidate || undefined;
}

type LastRunSpec =
  | {
      mode: "cursor";
      sql: string;
      cursorOffset: number;
      selection?: string;
    }
  | {
      mode: "script";
      sql: string;
    };

interface TabRuntimeState {
  connectionId?: string;
  sessionId: string;
  inTransaction: boolean;
  generation: number;
  activeExecId: string | null;
  cancelledExecId: string | null;
  startedAt: number | null;
  batch?: ExecutionBatchResult;
  isExplain: boolean;
  topError: AppError | string | null;
  statusNote: string;
  errorLine: number | null;
  lastRun: LastRunSpec | null;
  savedQueryId?: string;
  listeners: Set<() => void>;
}

const tabRuntimeMap = new Map<string, TabRuntimeState>();

function notifyRuntime(runtime: TabRuntimeState) {
  for (const listener of runtime.listeners) {
    listener();
  }
}

function getOrCreateRuntime(tab: SqlTab): TabRuntimeState {
  let runtime = tabRuntimeMap.get(tab.id);
  if (!runtime) {
    runtime = {
      connectionId: tab.connectionId,
      sessionId: tab.sessionId ?? tab.id,
      inTransaction: !!tab.inTransaction,
      generation: 0,
      activeExecId: null,
      cancelledExecId: null,
      startedAt: null,
      batch: undefined,
      isExplain: false,
      topError: null,
      statusNote: "",
      errorLine: null,
      lastRun: null,
      savedQueryId: extractSavedQueryId(tab.id),
      listeners: new Set(),
    };
    tabRuntimeMap.set(tab.id, runtime);
  }
  return runtime;
}

function transitionTabConnection(
  tabId: string,
  runtime: TabRuntimeState,
  nextConnectionId: string | undefined,
  nextSessionId: string,
): boolean {
  const prevConnectionId = runtime.connectionId;
  const prevSessionId = runtime.sessionId;
  const prevExecId = runtime.activeExecId;
  const prevCancelled = runtime.cancelledExecId;
  if (prevConnectionId === nextConnectionId) return false;

  runtime.connectionId = nextConnectionId;
  runtime.sessionId = nextSessionId;
  runtime.inTransaction = false;
  runtime.generation++;
  runtime.activeExecId = null;
  runtime.cancelledExecId = null;
  runtime.startedAt = null;
  runtime.batch = undefined;
  runtime.isExplain = false;
  runtime.topError = null;
  runtime.statusNote = "";
  runtime.errorLine = null;
  runtime.lastRun = null;

  if (prevConnectionId && nextConnectionId) {
    if (prevExecId && prevCancelled !== prevExecId) {
      void ipc.cancelSqlExecution(prevSessionId, prevExecId).catch(() => {});
    }
    void ipc.closeSqlSession(prevSessionId).catch(() => {});
  }

  const storeEntry = useWorkspaceStore.getState().tabs[tabId];
  if (storeEntry?.type === "sql" && storeEntry.inTransaction) {
    useWorkspaceStore
      .getState()
      .updateTab(tabId, { sessionId: nextSessionId, inTransaction: false });
  }

  notifyRuntime(runtime);
  return true;
}

useWorkspaceStore.subscribe((state, prevState) => {
  if (state.tabs === prevState.tabs) return;
  for (const [id, runtime] of tabRuntimeMap.entries()) {
    const entry = state.tabs[id];
    if (!entry || entry.type !== "sql") {
      tabRuntimeMap.delete(id);
      continue;
    }
    if (entry.connectionId !== runtime.connectionId) {
      transitionTabConnection(
        id,
        runtime,
        entry.connectionId,
        entry.sessionId ?? entry.id,
      );
    }
  }
});

useConnectionsStore.subscribe((state, prevState) => {
  if (state.openConnections === prevState.openConnections) return;
  for (const [id, runtime] of tabRuntimeMap.entries()) {
    const connId = runtime.connectionId;
    if (!connId) continue;
    const prevConn = prevState.openConnections[connId];
    const nextConn = state.openConnections[connId];
    if (prevConn && nextConn && prevConn.database !== nextConn.database) {
      runtime.inTransaction = false;
      runtime.generation++;
      runtime.activeExecId = null;
      runtime.cancelledExecId = null;
      runtime.startedAt = null;
      runtime.batch = undefined;
      runtime.isExplain = false;
      runtime.topError = null;
      runtime.statusNote = "";
      runtime.errorLine = null;
      runtime.lastRun = null;
      const storeEntry = useWorkspaceStore.getState().tabs[id];
      if (storeEntry?.type === "sql") {
        runtime.sessionId = storeEntry.sessionId ?? storeEntry.id;
      }
      notifyRuntime(runtime);
    }
  }
});

export function SqlEditorTab({ tab }: { tab: SqlTab }) {
  const storeTab = useWorkspaceStore((state) => state.tabs[tab.id]);
  const currentTab = storeTab?.type === "sql" ? storeTab : tab;
  const themePreference = useWorkspaceStore((state) => state.theme);
  const connection = useConnectionsStore((state) =>
    currentTab.connectionId
      ? state.openConnections[currentTab.connectionId]
      : undefined,
  );
  const schemaTree = useConnectionsStore((state) =>
    currentTab.connectionId
      ? state.schemaCache[currentTab.connectionId]
      : undefined,
  );

  const sessionId = currentTab.sessionId ?? currentTab.id;
  const runtime = getOrCreateRuntime(currentTab);
  runtime.sessionId = sessionId;

  const [, forceRender] = useState(0);
  const [resolvedTheme, setResolvedTheme] = useState<Theme>(() =>
    resolveTheme(themePreference),
  );
  const [elapsedMs, setElapsedMs] = useState(() =>
    runtime.startedAt != null ? Math.max(0, Date.now() - runtime.startedAt) : 0,
  );
  const [hasSelection, setHasSelection] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [paramValues, setParamValues] = useState<
    Record<string, SqlParamBinding>
  >({});
  const [pendingParamRun, setPendingParamRun] = useState<{
    paramNames: string[];
    spec: LastRunSpec;
    rowLimit: number;
    options?: { isExplain?: boolean };
  } | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const scratchpadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingSqlRef = useRef<string | null>(null);
  const syncedSqlRef = useRef(currentTab.sql);
  const syncingExternalDocRef = useRef(false);

  const handlersRef = useRef({
    runCursor: () => {},
    runScript: () => {},
    formatSql: () => {},
    runExplain: () => {},
    cancel: () => {},
    openSave: () => {},
  });

  function flushScratchpad() {
    if (scratchpadTimerRef.current !== undefined) {
      clearTimeout(scratchpadTimerRef.current);
      scratchpadTimerRef.current = undefined;
    }
    if (pendingSqlRef.current !== null) {
      const nextSql = pendingSqlRef.current;
      pendingSqlRef.current = null;
      syncedSqlRef.current = nextSql;
      useWorkspaceStore.getState().updateTab(tab.id, { sql: nextSql });
    }
  }

  function setEditorErrorLine(lineNo: number | null) {
    const view = viewRef.current;
    if (view) {
      view.dispatch({ effects: setErrorLineEffect.of(lineNo) });
    }
  }

  function syncTransactionState(
    targetSessionId: string,
    nextInTx: boolean,
  ) {
    runtime.inTransaction = nextInTx;
    const existing = useWorkspaceStore.getState().tabs[tab.id];
    if (
      existing?.type === "sql" &&
      existing.sessionId === targetSessionId &&
      Boolean(existing.inTransaction) === nextInTx
    ) {
      return;
    }
    useWorkspaceStore
      .getState()
      .updateTab(tab.id, { sessionId: targetSessionId, inTransaction: nextInTx });
  }

  async function executeSpec(
    spec: LastRunSpec,
    rowLimit = getDefaultRowLimit(),
    options?: { isExplain?: boolean },
  ) {
    const connectionId = currentTab.connectionId;
    if (!connectionId || runtime.activeExecId) return;

    flushScratchpad();
    const tabId = tab.id;
    const execSessionId = sessionId;
    const wasInWorkspaceStore = Object.hasOwn(
      useWorkspaceStore.getState().tabs,
      tabId,
    );
    const execId = crypto.randomUUID();
    const generation = ++runtime.generation;

    runtime.connectionId = connectionId;
    runtime.sessionId = execSessionId;
    runtime.activeExecId = execId;
    runtime.cancelledExecId = null;
    runtime.startedAt = Date.now();
    runtime.isExplain = Boolean(options?.isExplain);
    runtime.topError = null;
    runtime.statusNote = "";
    runtime.errorLine = null;
    setEditorErrorLine(null);
    notifyRuntime(runtime);

    try {
      const result =
        spec.mode === "cursor"
          ? await ipc.executeSqlCursor(
              connectionId,
              execSessionId,
              execId,
              spec.sql,
              spec.cursorOffset,
              spec.selection,
              rowLimit,
            )
          : await ipc.executeSqlScript(
              connectionId,
              execSessionId,
              execId,
              spec.sql,
              rowLimit,
            );

      const liveStoreEntry = useWorkspaceStore.getState().tabs[tabId];
      const stillValidTab = liveStoreEntry
        ? liveStoreEntry.type === "sql" &&
          liveStoreEntry.connectionId === connectionId
        : !wasInWorkspaceStore && tabRuntimeMap.get(tabId) === runtime;
      if (!stillValidTab || generation !== runtime.generation) return;

      runtime.batch = result;
      syncTransactionState(execSessionId, result.inTransaction);

      const failed = result.results.find((stmt) => stmt.error);
      if (failed?.error?.kind === "sql" && failed.error.data.line != null) {
        const docText =
          viewRef.current?.state.doc.toString() ??
          (liveStoreEntry?.type === "sql" ? liveStoreEntry.sql : spec.sql);
        const docLines =
          viewRef.current?.state.doc.lines ?? docText.split("\n").length;
        runtime.errorLine = resolveErrorLine(
          docText,
          docLines,
          failed.error.data.line,
          failed.statement,
        );
        setEditorErrorLine(runtime.errorLine);
      }
      notifyRuntime(runtime);
    } catch (reason) {
      const liveStoreEntry = useWorkspaceStore.getState().tabs[tabId];
      const stillValidTab = liveStoreEntry
        ? liveStoreEntry.type === "sql" &&
          liveStoreEntry.connectionId === connectionId
        : !wasInWorkspaceStore && tabRuntimeMap.get(tabId) === runtime;
      if (!stillValidTab || generation !== runtime.generation) return;

      const appErr = reason as AppError | undefined;
      if (appErr?.kind === "queryCancelled") {
        runtime.statusNote = "Query cancelled.";
      } else {
        runtime.topError =
          appErr && typeof appErr === "object" && "kind" in appErr
            ? appErr
            : errorText(reason);
        if (appErr?.kind === "sql" && appErr.data.line != null) {
          const docText =
            viewRef.current?.state.doc.toString() ??
            (liveStoreEntry?.type === "sql" ? liveStoreEntry.sql : spec.sql);
          const docLines =
            viewRef.current?.state.doc.lines ?? docText.split("\n").length;
          runtime.errorLine = resolveErrorLine(
            docText,
            docLines,
            appErr.data.line,
          );
          setEditorErrorLine(runtime.errorLine);
        }
      }
      notifyRuntime(runtime);
    } finally {
      if (runtime.activeExecId === execId) {
        runtime.activeExecId = null;
        runtime.startedAt = null;
        notifyRuntime(runtime);
      }
    }
  }

  function dispatchWithGuards(
    spec: LastRunSpec,
    rowLimit: number,
    options?: { isExplain?: boolean },
  ) {
    const targetSql =
      spec.mode === "cursor" && spec.selection ? spec.selection : spec.sql;
    const paramNames = extractSqlParameters(targetSql);
    if (paramNames.length > 0) {
      setPendingParamRun({ paramNames, spec, rowLimit, options });
      return;
    }
    if (
      !options?.isExplain &&
      isDestructiveSql(targetSql) &&
      !confirmProductionWrite(connection, "run a write/DDL SQL statement")
    ) {
      return;
    }
    runtime.lastRun = spec;
    void executeSpec(spec, rowLimit, options);
  }

  function runSmart() {
    const view = viewRef.current;
    if (!view || runtime.activeExecId) return;
    const state = view.state;
    const sqlText = state.doc.toString();
    const sel = state.selection.main;
    const rawSelected = sel.empty ? "" : state.sliceDoc(sel.from, sel.to);
    const selection = rawSelected.trim() ? rawSelected : undefined;
    if (selection) {
      const spec: LastRunSpec = {
        mode: "cursor",
        sql: sqlText,
        cursorOffset: sel.head,
        selection,
      };
      dispatchWithGuards(spec, getDefaultRowLimit());
      return;
    }
    runScript();
  }

  function runScript() {
    const view = viewRef.current;
    if (!view || runtime.activeExecId) return;
    const spec: LastRunSpec = {
      mode: "script",
      sql: view.state.doc.toString(),
    };
    dispatchWithGuards(spec, getDefaultRowLimit());
  }

  async function openSqlFile() {
    if (runtime.activeExecId) return;
    try {
      const selected = await openFileDialog({
        title: "Open SQL Script",
        multiple: false,
        filters: [
          { name: "SQL Scripts", extensions: ["sql", "txt"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      const content = await ipc.readImportFile(selected);
      const view = viewRef.current;
      if (view) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: content },
        });
      }
      const fileName = selected.split(/[\\/]/).pop() ?? "script.sql";
      useWorkspaceStore
        .getState()
        .updateTab(tab.id, { sql: content, title: fileName });
      toast.success(`Loaded ${fileName}`);
    } catch (reason) {
      toast.error(errorText(reason));
    }
  }

  function formatEditorSql() {
    const view = viewRef.current;
    if (!view || runtime.activeExecId) return;
    const state = view.state;
    const sel = state.selection.main;
    const hasSelected =
      !sel.empty && state.sliceDoc(sel.from, sel.to).trim().length > 0;
    const source = hasSelected
      ? state.sliceDoc(sel.from, sel.to)
      : state.doc.toString();
    if (!source.trim()) return;
    try {
      const formatted = formatSqlText(source, connection?.engine);
      if (hasSelected) {
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: formatted },
          selection: { anchor: sel.from, head: sel.from + formatted.length },
        });
      } else {
        view.dispatch({
          changes: { from: 0, to: state.doc.length, insert: formatted },
        });
      }
      flushScratchpad();
    } catch (reason) {
      toast.error(errorText(reason));
    }
  }

  function runExplain() {
    const view = viewRef.current;
    if (!view || runtime.activeExecId || !currentTab.connectionId) return;
    const state = view.state;
    const sel = state.selection.main;
    const rawSelected = sel.empty ? "" : state.sliceDoc(sel.from, sel.to);
    const targetSql = rawSelected.trim()
      ? rawSelected
      : extractStatementAtCursor(state.doc.toString(), sel.head);
    try {
      const explainSql = buildExplainStatement(targetSql, connection?.engine);
      const spec: LastRunSpec = { mode: "script", sql: explainSql };
      runtime.lastRun = spec;
      void executeSpec(spec, getDefaultRowLimit(), { isExplain: true });
    } catch (reason) {
      toast.error(errorText(reason));
    }
  }

  function runSessionControl(statement: "COMMIT" | "ROLLBACK") {
    if (runtime.activeExecId) return;
    void executeSpec({ mode: "script", sql: statement }, getDefaultRowLimit());
  }

  function cancelExecution() {
    const execId = runtime.activeExecId;
    if (!execId || runtime.cancelledExecId === execId) return;
    runtime.cancelledExecId = execId;
    void ipc.cancelSqlExecution(runtime.sessionId, execId).catch((reason) => {
      if (tabRuntimeMap.get(tab.id) === runtime) {
        runtime.topError = errorText(reason);
        notifyRuntime(runtime);
      }
    });
  }

  async function handleResetSession() {
    const connectionId = currentTab.connectionId;
    if (!connectionId || runtime.activeExecId) return;
    const tabId = tab.id;
    const resetSessionId = sessionId;
    const wasInWorkspaceStore = Object.hasOwn(
      useWorkspaceStore.getState().tabs,
      tabId,
    );
    const generation = ++runtime.generation;
    runtime.topError = null;
    runtime.statusNote = "";
    runtime.errorLine = null;
    runtime.lastRun = null;
    setEditorErrorLine(null);
    notifyRuntime(runtime);
    const isCurrent = () => {
      if (
        tabRuntimeMap.get(tabId) !== runtime ||
        generation !== runtime.generation
      ) {
        return false;
      }
      const liveStoreEntry = useWorkspaceStore.getState().tabs[tabId];
      return liveStoreEntry
        ? liveStoreEntry.type === "sql" &&
            liveStoreEntry.connectionId === connectionId
        : !wasInWorkspaceStore;
    };
    try {
      await ipc.resetSqlSession(connectionId, resetSessionId);
      if (!isCurrent()) return;
      runtime.batch = undefined;
      runtime.statusNote = "Session reset.";
      syncTransactionState(resetSessionId, false);
      notifyRuntime(runtime);
    } catch (reason) {
      if (!isCurrent()) return;
      runtime.topError = errorText(reason);
      notifyRuntime(runtime);
    }
  }

  handlersRef.current = {
    runCursor: runSmart,
    runScript,
    formatSql: formatEditorSql,
    runExplain,
    cancel: cancelExecution,
    openSave: () => {
      if (!runtime.activeExecId) {
        flushScratchpad();
        setSaveOpen(true);
      }
    },
  };

  useEffect(() => {
    const listener = () => forceRender((tick) => tick + 1);
    runtime.listeners.add(listener);
    return () => {
      runtime.listeners.delete(listener);
    };
  }, [runtime]);

  useEffect(() => {
    if (!runtime.activeExecId || runtime.startedAt == null) {
      setElapsedMs(0);
      return;
    }
    const startedAt = runtime.startedAt;
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const interval = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 100);
    return () => clearInterval(interval);
  }, [runtime.activeExecId, runtime.startedAt]);

  useEffect(
    () => watchTheme(themePreference, setResolvedTheme),
    [themePreference],
  );

  useEffect(() => {
    if (currentTab.inTransaction !== undefined) {
      runtime.inTransaction = !!currentTab.inTransaction;
      forceRender((tick) => tick + 1);
    }
  }, [runtime, currentTab.inTransaction]);

  useEffect(() => {
    setEditorErrorLine(runtime.errorLine);
  }, [runtime.errorLine]);

  useEffect(() => {
    transitionTabConnection(
      tab.id,
      runtime,
      currentTab.connectionId,
      sessionId,
    );
  }, [tab.id, runtime, currentTab.connectionId, sessionId]);

  // Mount CodeMirror 6 instance once per mounted tab lifecycle
  useEffect(() => {
    const parent = mountRef.current;
    if (!parent) return;

    const supportsSelectionLayer =
      typeof Range !== "undefined" &&
      typeof Range.prototype.getClientRects === "function";

    const initialState = EditorState.create({
      doc: currentTab.sql,
      extensions: [
        lineNumbers(),
        ...(supportsSelectionLayer ? [drawSelection()] : []),
        highlightSpecialChars(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        closeBrackets(),
        autocompletion(),
        errorLineField,
        placeholder("Write SQL…"),
        EditorView.contentAttributes.of({
          "aria-label": "SQL query",
          "aria-multiline": "true",
        }),
        Prec.highest(
          keymap.of([
            {
              key: "Cmd-Enter",
              run: () => {
                handlersRef.current.runCursor();
                return true;
              },
            },
            {
              key: "Ctrl-Enter",
              run: () => {
                handlersRef.current.runCursor();
                return true;
              },
            },
            {
              key: "Cmd-Shift-Enter",
              run: () => {
                handlersRef.current.runScript();
                return true;
              },
            },
            {
              key: "Ctrl-Shift-Enter",
              run: () => {
                handlersRef.current.runScript();
                return true;
              },
            },
            {
              key: "Cmd-s",
              run: () => {
                handlersRef.current.openSave();
                return true;
              },
            },
            {
              key: "Ctrl-s",
              run: () => {
                handlersRef.current.openSave();
                return true;
              },
            },
            {
              key: "Cmd-Shift-f",
              run: () => {
                handlersRef.current.formatSql();
                return true;
              },
            },
            {
              key: "Ctrl-Shift-f",
              run: () => {
                handlersRef.current.formatSql();
                return true;
              },
            },
          ]),
        ),
        keymap.of([...closeBracketsKeymap, ...completionKeymap]),
        languageCompartment.current.of(
          buildSqlExtension(
            connection?.engine,
            schemaTree,
            connection?.database,
          ),
        ),
        themeCompartment.current.of(buildEditorTheme(resolvedTheme)),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            const selected =
              !sel.empty &&
              update.state.sliceDoc(sel.from, sel.to).trim().length > 0;
            setHasSelection(selected);
          }
          if (!update.docChanged || syncingExternalDocRef.current) return;
          runtime.errorLine = null;
          const nextSql = update.state.doc.toString();
          pendingSqlRef.current = nextSql;
          if (scratchpadTimerRef.current !== undefined) {
            clearTimeout(scratchpadTimerRef.current);
          }
          scratchpadTimerRef.current = setTimeout(() => {
            flushScratchpad();
          }, SCRATCHPAD_DEBOUNCE_MS);
        }),
      ],
    });

    const view = new EditorView({ state: initialState, parent });
    viewRef.current = view;
    setHasSelection(false);
    if (runtime.errorLine != null) {
      view.dispatch({ effects: setErrorLineEffect.of(runtime.errorLine) });
    }

    return () => {
      flushScratchpad();
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id]);

  // Reconfigure SQL dialect & schema completion when connection or schema cache updates
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.current.reconfigure(
        buildSqlExtension(
          connection?.engine,
          schemaTree,
          connection?.database,
        ),
      ),
    });
  }, [connection?.engine, connection?.database, schemaTree]);

  // Reconfigure CodeMirror light/dark theme when preference or OS theme changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.current.reconfigure(
        buildEditorTheme(resolvedTheme),
      ),
    });
  }, [resolvedTheme]);

  // Sync external tab.sql updates without disturbing active local edits
  useEffect(() => {
    const view = viewRef.current;
    if (!view || pendingSqlRef.current !== null) return;
    if (
      currentTab.sql !== syncedSqlRef.current &&
      currentTab.sql !== view.state.doc.toString()
    ) {
      syncedSqlRef.current = currentTab.sql;
      syncingExternalDocRef.current = true;
      try {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: currentTab.sql,
          },
        });
      } finally {
        syncingExternalDocRef.current = false;
      }
    }
  }, [currentTab.sql]);

  // Escape cancels running query in the focused pane when no modal or autocomplete popup is open
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        !runtime.activeExecId ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }
      if (
        viewRef.current &&
        completionStatus(viewRef.current.state) === "active"
      ) {
        return;
      }
      const targetElement =
        event.target instanceof Element
          ? event.target
          : (event.target as Node | null)?.parentElement ?? null;
      const owner = targetElement?.closest(".sql-editor-tab");
      if (owner) {
        if (owner !== rootRef.current) return;
      } else {
        const activeId = useWorkspaceStore.getState().activeTabId;
        if (activeId !== tab.id && activeId !== null) return;
      }
      event.preventDefault();
      handlersRef.current.cancel();
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [tab.id, runtime]);

  async function openDuckdbFileQuery() {
    try {
      const picked = await openFileDialog({
        title: "Query local Parquet / CSV / JSON file in DuckDB",
        multiple: false,
        directory: false,
        filters: [
          {
            name: "Data files",
            extensions: ["parquet", "csv", "tsv", "json", "jsonl", "ndjson"],
          },
        ],
      });
      if (typeof picked !== "string" || !picked) return;
      const escaped = picked.replace(/'/g, "''");
      const lower = picked.toLowerCase();
      const reader = lower.endsWith(".parquet")
        ? `read_parquet('${escaped}')`
        : lower.endsWith(".json") ||
            lower.endsWith(".jsonl") ||
            lower.endsWith(".ndjson")
          ? `read_json_auto('${escaped}')`
          : `read_csv_auto('${escaped}')`;
      const query = `SELECT * FROM ${reader} LIMIT 100;\n`;
      const view = viewRef.current;
      if (view) {
        const len = view.state.doc.length;
        const prefix = len > 0 && !view.state.doc.toString().endsWith("\n") ? "\n" : "";
        view.dispatch({
          changes: { from: len, to: len, insert: `${prefix}${query}` },
        });
      } else {
        useWorkspaceStore
          .getState()
          .updateTab(tab.id, { sql: `${currentTab.sql}\n${query}`.trimStart() });
      }
      toast.success("Inserted DuckDB file query");
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  const [aiBar, setAiBar] = useState<{
    mode: "generate" | "fix" | "optimize";
    errorMessage?: string;
    initialPrompt?: string;
  } | null>(null);

  useEffect(() => {
    function onAiShortcut(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.key.toLowerCase() !== "i"
      ) {
        return;
      }
      const targetElement =
        event.target instanceof Element
          ? event.target
          : (event.target as Node | null)?.parentElement ?? null;
      if (targetElement?.closest(".sql-editor-tab") !== rootRef.current) {
        return;
      }
      event.preventDefault();
      setAiBar((prev) => (prev ? null : { mode: "generate" }));
    }
    document.addEventListener("keydown", onAiShortcut);
    return () => document.removeEventListener("keydown", onAiShortcut);
  }, []);

  function replaceEditorSql(nextSql: string) {
    const view = viewRef.current;
    if (view) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextSql },
      });
    } else {
      useWorkspaceStore.getState().updateTab(tab.id, { sql: nextSql });
    }
  }

  function appendEditorSql(snippet: string) {
    const view = viewRef.current;
    if (view) {
      const len = view.state.doc.length;
      const prefix =
        len > 0 && !view.state.doc.toString().endsWith("\n") ? "\n\n" : "";
      view.dispatch({
        changes: { from: len, to: len, insert: `${prefix}${snippet}` },
      });
    } else {
      useWorkspaceStore.getState().updateTab(tab.id, {
        sql: `${currentTab.sql}\n\n${snippet}`.trimStart(),
      });
    }
  }

  const running = runtime.activeExecId !== null;
  const inTransaction = runtime.inTransaction;
  const currentSql = () =>
    viewRef.current?.state.doc.toString() ?? currentTab.sql;

  return (
    <section
      ref={rootRef}
      className="sql-editor-tab"
      role="region"
      aria-label={`${currentTab.title} SQL editor`}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          flushScratchpad();
        }
      }}
    >
      <div className="grid-toolbar sql-editor-toolbar">
        {running ? (
          <>
            <span className="sql-running-pill" role="status">
              Running · {(elapsedMs / 1000).toFixed(1)}s
            </span>
            <button
              type="button"
              onClick={cancelExecution}
              title="Cancel running query (Esc)"
            >
              Cancel
            </button>
          </>
        ) : (
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={!currentTab.connectionId}
            title={
              hasSelection
                ? "Run selected SQL (⌘↵)"
                : "Run all statements (⌘↵)"
            }
            onClick={runSmart}
          >
            <Play size={12} aria-hidden="true" />
            <span>{hasSelection ? "Run Selection" : "Run All"}</span>
            <kbd
              aria-hidden="true"
              className="ml-0.5 rounded bg-white/15 px-1 py-0.5 text-[10px] font-normal text-primary-foreground/90"
            >
              ⌘↵
            </kbd>
          </Button>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running || !currentTab.connectionId}
          title="Explain query plan for selection or statement at cursor"
          onClick={runExplain}
        >
          <GitBranch size={12} aria-hidden="true" />
          <span>Explain</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          title="Format SQL (⇧⌘F)"
          onClick={formatEditorSql}
        >
          <AlignLeft size={12} aria-hidden="true" />
          <span>Format</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          title="Load .sql script file into editor"
          onClick={() => void openSqlFile()}
        >
          <FolderOpen size={12} aria-hidden="true" />
          <span>Open .sql</span>
        </Button>

        <Button
          type="button"
          variant={aiBar ? "secondary" : "outline"}
          size="sm"
          disabled={running}
          title="Ask AI assistant (⌘I) — sends schema metadata only"
          onClick={() =>
            setAiBar((prev) => (prev ? null : { mode: "generate" }))
          }
        >
          <Sparkles size={12} aria-hidden="true" />
          <span>AI</span>
          <kbd className="ml-0.5 text-[10px] opacity-70">⌘I</kbd>
        </Button>

        {connection?.engine === "duckdb" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={running}
            title="Insert a DuckDB query for a local Parquet, CSV, or JSON file"
            onClick={() => void openDuckdbFileQuery()}
          >
            <FileSpreadsheet size={12} aria-hidden="true" />
            <span>Query File</span>
          </Button>
        )}

        {inTransaction && (
          <>
            <span className="sql-tx-badge" role="status">
              IN TRANSACTION
            </span>
            <button
              type="button"
              disabled={running || !currentTab.connectionId}
              onClick={() => runSessionControl("COMMIT")}
            >
              Commit
            </button>
            <button
              type="button"
              disabled={running || !currentTab.connectionId}
              onClick={() => runSessionControl("ROLLBACK")}
            >
              Rollback
            </button>
          </>
        )}

        <span className="bar-spacer" />

        {connection?.readOnly && (
          <span className="read-only-badge">Read-only</span>
        )}
        {connection?.engine && (
          <span className="sql-dialect-badge">{connection.engine}</span>
        )}

        <button
          type="button"
          disabled={running || !currentTab.connectionId}
          onClick={() => void handleResetSession()}
        >
          Reset Session
        </button>
        <button
          type="button"
          disabled={running}
          onClick={() => {
            flushScratchpad();
            setSaveOpen(true);
          }}
        >
          Save Query
        </button>
      </div>

      {aiBar && connection && (
        <AiPromptBar
          engine={connection.engine}
          mode={aiBar.mode}
          initialPrompt={aiBar.initialPrompt}
          currentQuery={currentSql()}
          errorMessage={aiBar.errorMessage}
          schemaContext={buildSchemaContextForAi(schemaTree)}
          onReplace={replaceEditorSql}
          onInsert={appendEditorSql}
          onClose={() => setAiBar(null)}
        />
      )}

      <div className="sql-editor-surface">
        <div className="sql-editor-mount" ref={mountRef} />
      </div>

      <ResultPane
        sessionId={sessionId}
        engine={connection?.engine}
        isExplain={runtime.isExplain}
        batch={runtime.batch}
        topError={runtime.topError}
        statusNote={runtime.statusNote}
        running={running}
        onFixWithAi={
          connection
            ? (errMsg) => setAiBar({ mode: "fix", errorMessage: errMsg })
            : undefined
        }
        onOptimizeWithAi={
          connection
            ? (planText) =>
                setAiBar({
                  mode: "optimize",
                  errorMessage: planText,
                })
            : undefined
        }
        onFetchMore={
          runtime.lastRun
            ? () => {
                if (runtime.lastRun) {
                  void executeSpec(runtime.lastRun, EXPANDED_ROW_LIMIT, {
                    isExplain: runtime.isExplain,
                  });
                }
              }
            : undefined
        }
      />

      {pendingParamRun && (
        <SqlParamsModal
          paramNames={pendingParamRun.paramNames}
          initialValues={paramValues}
          onCancel={() => setPendingParamRun(null)}
          onRun={(bindings) => {
            setParamValues((prev) => ({ ...prev, ...bindings }));
            const { spec, rowLimit, options } = pendingParamRun;
            setPendingParamRun(null);
            const rawTarget =
              spec.mode === "cursor" && spec.selection
                ? spec.selection
                : spec.sql;
            const resolvedSql = interpolateSqlParameters(rawTarget, bindings);
            if (
              !options?.isExplain &&
              isDestructiveSql(resolvedSql) &&
              !confirmProductionWrite(
                connection,
                "run a write/DDL SQL statement",
              )
            ) {
              return;
            }
            const resolvedSpec: LastRunSpec = {
              mode: "script",
              sql: resolvedSql,
            };
            runtime.lastRun = resolvedSpec;
            void executeSpec(resolvedSpec, rowLimit, options);
          }}
        />
      )}

      {saveOpen && (
        <SaveQueryModal
          initialId={runtime.savedQueryId}
          initialTitle={currentTab.title}
          sql={currentSql()}
          profileId={currentTab.profileId || undefined}
          onClose={() => setSaveOpen(false)}
          onSaved={(saved) => {
            runtime.savedQueryId = saved.id;
            useConnectionsStore.getState().upsertSavedQuery(saved);
            useWorkspaceStore
              .getState()
              .updateTab(tab.id, { title: saved.title, sql: saved.sql });
            notifyRuntime(runtime);
            setSaveOpen(false);
            toast.success(`Saved query "${saved.title}"`);
          }}
        />
      )}
    </section>
  );
}
