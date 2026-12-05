import { useEffect, useRef, useState } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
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
import { useWorkspaceStore } from "../../state/workspace";
import { errorText } from "../DataGrid/cells";
import { ResultPane } from "./ResultPane";
import { SaveQueryModal } from "./SaveQueryModal";
import { buildSqlExtension } from "./schema-completion";
import "./sql-editor.css";

const SCRATCHPAD_DEBOUNCE_MS = 150;
const DEFAULT_ROW_LIMIT = 1_000;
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
  return EditorView.theme(
    {
      "&": {
        backgroundColor: "var(--bg)",
        color: "var(--text)",
      },
      ".cm-content": {
        caretColor: "var(--text)",
        padding: "8px 0",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--text)",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: "var(--accent-soft)",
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
    { dark: theme === "dark" },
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
  const [resolvedTheme, setResolvedTheme] = useState<Theme>(() =>
    resolveTheme(themePreference),
  );
  const [inTransaction, setInTransaction] = useState(
    !!currentTab.inTransaction,
  );
  const [runningExecId, setRunningExecId] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [batch, setBatch] = useState<ExecutionBatchResult>();
  const [topError, setTopError] = useState<AppError | string | null>(null);
  const [statusNote, setStatusNote] = useState("");
  const [saveOpen, setSaveOpen] = useState(false);
  const [savedQueryId, setSavedQueryId] = useState<string | undefined>(() =>
    extractSavedQueryId(currentTab.id),
  );

  const rootRef = useRef<HTMLElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const mountedRef = useRef(true);
  const runGenRef = useRef(0);
  const activeExecIdRef = useRef<string | null>(null);
  const cancelledExecIdRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(
    undefined,
  );
  const scratchpadTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingSqlRef = useRef<string | null>(null);
  const syncedSqlRef = useRef(currentTab.sql);
  const syncingExternalDocRef = useRef(false);
  const lastRunRef = useRef<LastRunSpec | null>(null);
  const prevConnectionIdRef = useRef(currentTab.connectionId);

  const handlersRef = useRef({
    runCursor: () => {},
    runScript: () => {},
    cancel: () => {},
    openSave: () => {},
  });

  function stopElapsedTimer() {
    if (timerRef.current !== undefined) {
      clearInterval(timerRef.current);
      timerRef.current = undefined;
    }
  }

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

  function syncTransactionState(nextInTx: boolean) {
    setInTransaction(nextInTx);
    useWorkspaceStore
      .getState()
      .updateTab(tab.id, { sessionId, inTransaction: nextInTx });
  }

  async function executeSpec(spec: LastRunSpec, rowLimit = DEFAULT_ROW_LIMIT) {
    const connectionId = currentTab.connectionId;
    if (!connectionId || activeExecIdRef.current) return;

    flushScratchpad();
    const execId = crypto.randomUUID();
    const generation = ++runGenRef.current;
    activeExecIdRef.current = execId;
    cancelledExecIdRef.current = null;
    setRunningExecId(execId);
    setElapsedMs(0);
    setTopError(null);
    setStatusNote("");
    setEditorErrorLine(null);

    const startedAt = Date.now();
    stopElapsedTimer();
    timerRef.current = setInterval(() => {
      if (mountedRef.current && activeExecIdRef.current === execId) {
        setElapsedMs(Date.now() - startedAt);
      }
    }, 100);

    try {
      const result =
        spec.mode === "cursor"
          ? await ipc.executeSqlCursor(
              connectionId,
              sessionId,
              execId,
              spec.sql,
              spec.cursorOffset,
              spec.selection,
              rowLimit,
            )
          : await ipc.executeSqlScript(
              connectionId,
              sessionId,
              execId,
              spec.sql,
              rowLimit,
            );

      if (!mountedRef.current || generation !== runGenRef.current) return;

      setBatch(result);
      syncTransactionState(result.inTransaction);

      const failed = result.results.find((stmt) => stmt.error);
      if (failed?.error?.kind === "sql" && failed.error.data.line != null) {
        const view = viewRef.current;
        if (view) {
          const docText = view.state.doc.toString();
          setEditorErrorLine(
            resolveErrorLine(
              docText,
              view.state.doc.lines,
              failed.error.data.line,
              failed.statement,
            ),
          );
        }
      }
    } catch (reason) {
      if (!mountedRef.current || generation !== runGenRef.current) return;
      const appErr = reason as AppError | undefined;
      if (appErr?.kind === "queryCancelled") {
        setStatusNote("Query cancelled.");
      } else {
        setTopError(appErr && typeof appErr === "object" && "kind" in appErr ? appErr : errorText(reason));
        if (appErr?.kind === "sql" && appErr.data.line != null) {
          const view = viewRef.current;
          if (view) {
            setEditorErrorLine(
              resolveErrorLine(
                view.state.doc.toString(),
                view.state.doc.lines,
                appErr.data.line,
              ),
            );
          }
        }
      }
    } finally {
      if (activeExecIdRef.current === execId) {
        activeExecIdRef.current = null;
        stopElapsedTimer();
        if (mountedRef.current) {
          setRunningExecId(null);
        }
      }
    }
  }

  function runCursor() {
    const view = viewRef.current;
    if (!view || activeExecIdRef.current) return;
    const state = view.state;
    const sqlText = state.doc.toString();
    const sel = state.selection.main;
    const rawSelected = sel.empty ? "" : state.sliceDoc(sel.from, sel.to);
    const selection = rawSelected.trim() ? rawSelected : undefined;
    const spec: LastRunSpec = {
      mode: "cursor",
      sql: sqlText,
      cursorOffset: sel.head,
      selection,
    };
    lastRunRef.current = spec;
    void executeSpec(spec, DEFAULT_ROW_LIMIT);
  }

  function runScript() {
    const view = viewRef.current;
    if (!view || activeExecIdRef.current) return;
    const spec: LastRunSpec = {
      mode: "script",
      sql: view.state.doc.toString(),
    };
    lastRunRef.current = spec;
    void executeSpec(spec, DEFAULT_ROW_LIMIT);
  }

  function runSessionControl(statement: "COMMIT" | "ROLLBACK") {
    if (activeExecIdRef.current) return;
    void executeSpec({ mode: "script", sql: statement }, DEFAULT_ROW_LIMIT);
  }

  function cancelExecution() {
    const execId = activeExecIdRef.current;
    if (!execId || cancelledExecIdRef.current === execId) return;
    cancelledExecIdRef.current = execId;
    void ipc.cancelSqlExecution(sessionId, execId).catch((reason) => {
      if (mountedRef.current) {
        setTopError(errorText(reason));
      }
    });
  }

  async function handleResetSession() {
    const connectionId = currentTab.connectionId;
    if (!connectionId || activeExecIdRef.current) return;
    runGenRef.current++;
    setTopError(null);
    setStatusNote("");
    setEditorErrorLine(null);
    try {
      await ipc.resetSqlSession(connectionId, sessionId);
      if (!mountedRef.current) return;
      setBatch(undefined);
      syncTransactionState(false);
      setStatusNote("Session reset.");
    } catch (reason) {
      if (mountedRef.current) {
        setTopError(errorText(reason));
      }
    }
  }

  handlersRef.current = {
    runCursor,
    runScript,
    cancel: cancelExecution,
    openSave: () => {
      if (!activeExecIdRef.current) {
        flushScratchpad();
        setSaveOpen(true);
      }
    },
  };

  useEffect(
    () => watchTheme(themePreference, setResolvedTheme),
    [themePreference],
  );

  useEffect(() => {
    setInTransaction(!!currentTab.inTransaction);
  }, [currentTab.inTransaction]);

  useEffect(() => {
    if (prevConnectionIdRef.current === currentTab.connectionId) return;
    prevConnectionIdRef.current = currentTab.connectionId;
    runGenRef.current++;
    activeExecIdRef.current = null;
    cancelledExecIdRef.current = null;
    lastRunRef.current = null;
    stopElapsedTimer();
    setRunningExecId(null);
    setElapsedMs(0);
    setBatch(undefined);
    setTopError(null);
    setStatusNote("");
    setInTransaction(!!currentTab.inTransaction);
    setEditorErrorLine(null);
  }, [currentTab.connectionId, currentTab.inTransaction]);

  // Mount CodeMirror 6 instance once per tab lifecycle
  useEffect(() => {
    mountedRef.current = true;
    const parent = mountRef.current;
    if (!parent) return;

    const initialState = EditorState.create({
      doc: currentTab.sql,
      extensions: [
        lineNumbers(),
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
          if (!update.docChanged || syncingExternalDocRef.current) return;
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

    return () => {
      mountedRef.current = false;
      runGenRef.current++;
      stopElapsedTimer();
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

  // Escape cancels running query when no modal is open
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        !activeExecIdRef.current ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }
      const insideThisTab = rootRef.current?.contains(event.target as Node);
      const activeId = useWorkspaceStore.getState().activeTabId;
      if (insideThisTab || activeId === tab.id || activeId === null) {
        event.preventDefault();
        handlersRef.current.cancel();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [tab.id]);

  const running = runningExecId !== null;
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
          <>
            <button
              type="button"
              className="primary"
              disabled={!currentTab.connectionId}
              title="Run selection or statement at cursor (⌘↵)"
              onClick={runCursor}
            >
              Run <kbd aria-hidden="true">⌘↵</kbd>
            </button>
            <button
              type="button"
              disabled={!currentTab.connectionId}
              title="Run full script (⇧⌘↵)"
              onClick={runScript}
            >
              Run Script <kbd aria-hidden="true">⇧⌘↵</kbd>
            </button>
          </>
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

      <div className="sql-editor-surface">
        <div className="sql-editor-mount" ref={mountRef} />
      </div>

      <ResultPane
        sessionId={sessionId}
        batch={batch}
        topError={topError}
        statusNote={statusNote}
        running={running}
        onFetchMore={
          lastRunRef.current
            ? () => {
                if (lastRunRef.current) {
                  void executeSpec(lastRunRef.current, EXPANDED_ROW_LIMIT);
                }
              }
            : undefined
        }
      />

      {saveOpen && (
        <SaveQueryModal
          initialId={savedQueryId}
          initialTitle={currentTab.title}
          sql={currentSql()}
          profileId={currentTab.profileId || undefined}
          onClose={() => setSaveOpen(false)}
          onSaved={(saved) => {
            setSavedQueryId(saved.id);
            useWorkspaceStore
              .getState()
              .updateTab(tab.id, { title: saved.title, sql: saved.sql });
            setSaveOpen(false);
          }}
        />
      )}
    </section>
  );
}
