import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Download,
  KeyRound,
  Link2,
  Maximize2,
  Network,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  ipc,
  type ActiveConnection,
  type ErDiagramTab as ErDiagramTabModel,
  type TableStructure,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { openSchemaObject } from "../SchemaSidebar/SchemaSidebar";
import { errorText } from "../DataGrid/cells";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const CARD_WIDTH = 240;
const CARD_HEADER_H = 34;
const ROW_H = 24;
const CARD_PAD_BOTTOM = 8;
const GRID_GAP_X = 76;
const GRID_GAP_Y = 56;
const MAX_TABLES_IN_DIAGRAM = 48;

interface DiagramNode {
  table: string;
  schema: string;
  structure: TableStructure;
  x: number;
  y: number;
  height: number;
}

interface DiagramEdge {
  id: string;
  fromTable: string;
  fromCol: string;
  toTable: string;
  toCol: string;
  constraintName: string;
}

function cardHeight(structure: TableStructure): number {
  return CARD_HEADER_H + Math.max(1, structure.columns.length) * ROW_H + CARD_PAD_BOTTOM;
}

export function openErDiagramTab(
  connection: ActiveConnection,
  schema?: string | null,
  paneId?: string,
) {
  useWorkspaceStore.getState().openTab(
    {
      id: `er-diagram:${connection.profileId}:${schema ?? "default"}`,
      type: "er_diagram",
      title: schema ? `ER Diagram (${schema})` : "ER Diagram",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
      schema: schema ?? null,
    },
    paneId,
  );
}

function layoutNodes(
  schema: string,
  structures: TableStructure[],
): Record<string, DiagramNode> {
  // Sort connected tables (having FKs or referenced by FKs) first so relationships stay nearby
  const degree = new Map<string, number>();
  for (const s of structures) {
    for (const fk of s.foreignKeys) {
      degree.set(s.name, (degree.get(s.name) ?? 0) + 1);
      degree.set(fk.referencedTable, (degree.get(fk.referencedTable) ?? 0) + 1);
    }
  }
  const sorted = [...structures].sort(
    (a, b) =>
      (degree.get(b.name) ?? 0) - (degree.get(a.name) ?? 0) ||
      a.name.localeCompare(b.name),
  );

  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(sorted.length))));
  const colHeights = new Array<number>(cols).fill(40);
  const result: Record<string, DiagramNode> = {};

  for (const structure of sorted) {
    let bestCol = 0;
    for (let c = 1; c < cols; c += 1) {
      if (colHeights[c] < colHeights[bestCol]) bestCol = c;
    }
    const h = cardHeight(structure);
    const x = 48 + bestCol * (CARD_WIDTH + GRID_GAP_X);
    const y = colHeights[bestCol];
    result[structure.name] = {
      table: structure.name,
      schema,
      structure,
      x,
      y,
      height: h,
    };
    colHeights[bestCol] = y + h + GRID_GAP_Y;
  }

  return result;
}

export function ErDiagramTab({ tab }: { tab: ErDiagramTabModel }) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const schemaTree = useConnectionsStore((state) =>
    tab.connectionId ? state.schemaCache[tab.connectionId] : undefined,
  );

  const availableSchemas = useMemo(
    () => (schemaTree?.schemas ?? []).map((s) => s.name),
    [schemaTree],
  );
  const [selectedSchema, setSelectedSchema] = useState(
    tab.schema ?? availableSchemas[0] ?? "",
  );
  const [nodes, setNodes] = useState<Record<string, DiagramNode>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [hoveredTable, setHoveredTable] = useState<string | null>(null);
  const [focusedTable, setFocusedTable] = useState<string | null>(null);
  const [keysOnly, setKeysOnly] = useState(false);

  const dragRef = useRef<
    | { kind: "pan"; startX: number; startY: number; origX: number; origY: number }
    | { kind: "node"; table: string; startX: number; startY: number; origX: number; origY: number }
    | null
  >(null);

  const { spinning } = useMinSpin(loading);

  useEffect(() => {
    if (!selectedSchema && availableSchemas.length > 0) {
      setSelectedSchema(availableSchemas[0]);
    }
  }, [availableSchemas, selectedSchema]);

  const loadDiagram = useCallback(async () => {
    if (!tab.connectionId || !schemaTree) return;
    const schemaEntry =
      schemaTree.schemas.find((s) => s.name === selectedSchema) ??
      schemaTree.schemas[0];
    if (!schemaEntry) {
      setNodes({});
      return;
    }
    const tables = schemaEntry.tables.slice(0, MAX_TABLES_IN_DIAGRAM);
    if (tables.length === 0) {
      setNodes({});
      return;
    }

    setLoading(true);
    setError("");
    try {
      const structures: TableStructure[] = [];
      const batchSize = 8;
      for (let i = 0; i < tables.length; i += batchSize) {
        const slice = tables.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          slice.map((t) =>
            ipc.getTableStructure(tab.connectionId!, schemaEntry.name, t.name),
          ),
        );
        for (const res of results) {
          if (res.status === "fulfilled") {
            structures.push(res.value);
          }
        }
      }
      setNodes(layoutNodes(schemaEntry.name, structures));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, schemaTree, selectedSchema]);

  useEffect(() => {
    void loadDiagram();
  }, [loadDiagram]);

  const nodeList = useMemo(() => Object.values(nodes), [nodes]);

  const edges = useMemo<DiagramEdge[]>(() => {
    const list: DiagramEdge[] = [];
    for (const node of nodeList) {
      for (const fk of node.structure.foreignKeys) {
        if (!nodes[fk.referencedTable]) continue;
        list.push({
          id: `${node.table}.${fk.columns.join(",")}->${fk.referencedTable}.${fk.referencedColumns.join(",")}`,
          fromTable: node.table,
          fromCol: fk.columns[0] ?? "",
          toTable: fk.referencedTable,
          toCol: fk.referencedColumns[0] ?? "",
          constraintName: fk.name,
        });
      }
    }
    return list;
  }, [nodeList, nodes]);

  const filterLower = filter.trim().toLowerCase();

  const neighborhoodSet = useMemo(() => {
    if (!focusedTable) return null;
    const set = new Set<string>([focusedTable]);
    for (const edge of edges) {
      if (edge.fromTable === focusedTable) set.add(edge.toTable);
      if (edge.toTable === focusedTable) set.add(edge.fromTable);
    }
    return set;
  }, [focusedTable, edges]);

  async function handleExportSvg() {
    if (nodeList.length === 0) return;
    try {
      const destPath = await save({
        title: "Export ER Diagram SVG",
        defaultPath: `${selectedSchema || "schema"}_er_diagram.svg`,
        filters: [{ name: "SVG Image", extensions: ["svg"] }],
      });
      if (!destPath) return;

      const esc = (s: string) =>
        s
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;");

      const edgeColor =
        getComputedStyle(document.documentElement)
          .getPropertyValue("--primary")
          .trim() || "#8c0dce";
      const edgePaths = edges
        .map((edge) => {
          const src = nodes[edge.fromTable];
          const dst = nodes[edge.toTable];
          if (!src || !dst) return "";
          const srcIdx = Math.max(
            0,
            src.structure.columns.findIndex((c) => c.name === edge.fromCol),
          );
          const dstIdx = Math.max(
            0,
            dst.structure.columns.findIndex((c) => c.name === edge.toCol),
          );
          const sy = src.y + CARD_HEADER_H + srcIdx * ROW_H + ROW_H / 2;
          const dy = dst.y + CARD_HEADER_H + dstIdx * ROW_H + ROW_H / 2;
          const goRight = src.x <= dst.x;
          const sx = goRight ? src.x + CARD_WIDTH : src.x;
          const dx = goRight ? dst.x : dst.x + CARD_WIDTH;
          const curve = Math.max(48, Math.abs(dx - sx) * 0.45);
          const c1x = goRight ? sx + curve : sx - curve;
          const c2x = goRight ? dx - curve : dx + curve;
          return `<path d="M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${dy}, ${dx} ${dy}" fill="none" stroke="${edgeColor}" stroke-opacity="0.7" stroke-width="1.75"/>`;
        })
        .join("\n  ");

      const cardSvgs = nodeList
        .map((node) => {
          const fkSet = new Set(
            node.structure.foreignKeys.flatMap((fk) => fk.columns),
          );
          const cols = keysOnly
            ? node.structure.columns.filter(
                (c) => c.isPrimaryKey || c.isForeignKey || fkSet.has(c.name),
              )
            : node.structure.columns;
          const h =
            CARD_HEADER_H + Math.max(1, cols.length) * ROW_H + CARD_PAD_BOTTOM;
          const rowsSvg = cols
            .map((col, idx) => {
              const ry = node.y + CARD_HEADER_H + idx * ROW_H + 16;
              const prefix = col.isPrimaryKey
                ? "PK "
                : col.isForeignKey || fkSet.has(col.name)
                  ? "FK "
                  : "   ";
              return `<text x="${node.x + 10}" y="${ry}" font-family="ui-monospace, monospace" font-size="11" fill="#e4e4e7">${esc(prefix + col.name)}</text><text x="${node.x + CARD_WIDTH - 10}" y="${ry}" text-anchor="end" font-family="ui-monospace, monospace" font-size="10" fill="#a1a1aa">${esc(col.dataType)}</text>`;
            })
            .join("\n    ");
          return `<g>
    <rect x="${node.x}" y="${node.y}" width="${CARD_WIDTH}" height="${h}" rx="8" fill="#18181b" stroke="#3f3f46" stroke-width="1"/>
    <rect x="${node.x}" y="${node.y}" width="${CARD_WIDTH}" height="${CARD_HEADER_H}" rx="8" fill="#27272a"/>
    <text x="${node.x + 10}" y="${node.y + 21}" font-family="ui-monospace, monospace" font-size="12" font-weight="600" fill="#fafafa">${esc(node.table)}</text>
    ${rowsSvg}
  </g>`;
        })
        .join("\n  ");

      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasBounds.width}" height="${canvasBounds.height}" viewBox="0 0 ${canvasBounds.width} ${canvasBounds.height}">
  <rect width="100%" height="100%" fill="#09090b"/>
  ${edgePaths}
  ${cardSvgs}
</svg>`;
      await ipc.writeTextFile(destPath, svg);
      toast.success("Exported ER diagram SVG");
    } catch (err) {
      toast.error(errorText(err));
    }
  }

  function onCanvasPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      kind: "pan",
      startX: event.clientX,
      startY: event.clientY,
      origX: pan.x,
      origY: pan.y,
    };
  }

  const canvasRef = useRef<HTMLDivElement>(null);

  function onNodePointerDown(
    table: string,
    event: React.PointerEvent<HTMLDivElement>,
  ) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const node = nodes[table];
    if (!node) return;
    canvasRef.current?.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      kind: "node",
      table,
      startX: event.clientX,
      startY: event.clientY,
      origX: node.x,
      origY: node.y,
    };
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (drag.kind === "pan") {
      setPan({ x: drag.origX + dx, y: drag.origY + dy });
    } else {
      const nextX = Math.max(0, Math.round(drag.origX + dx / zoom));
      const nextY = Math.max(0, Math.round(drag.origY + dy / zoom));
      setNodes((prev) => {
        const target = prev[drag.table];
        if (!target) return prev;
        return {
          ...prev,
          [drag.table]: { ...target, x: nextX, y: nextY },
        };
      });
    }
  }

  function onPointerUp() {
    dragRef.current = null;
  }

  const canvasBounds = useMemo(() => {
    let maxX = 1200;
    let maxY = 800;
    for (const n of nodeList) {
      maxX = Math.max(maxX, n.x + CARD_WIDTH + 120);
      maxY = Math.max(maxY, n.y + n.height + 120);
    }
    return { width: maxX, height: maxY };
  }, [nodeList]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Network size={14} className="text-primary" />
          <span className="text-xs font-semibold text-foreground">
            Schema ER Diagram
          </span>
          {availableSchemas.length > 1 && (
            <Select value={selectedSchema} onValueChange={setSelectedSchema}>
              <SelectTrigger
                aria-label="ER Diagram schema"
                className="h-7 w-36 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {availableSchemas.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <span className="rounded bg-secondary px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
            {nodeList.length} {nodeList.length === 1 ? "table" : "tables"} ·{" "}
            {edges.length} {edges.length === 1 ? "relation" : "relations"}
          </span>
          {focusedTable && neighborhoodSet && (
            <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
              Focused: {focusedTable} ({neighborhoodSet.size - 1} linked)
              <button
                type="button"
                aria-label="Clear focus"
                onClick={() => setFocusedTable(null)}
                className="inline-flex border-0 bg-transparent p-0 text-primary hover:opacity-75"
              >
                <X size={11} />
              </button>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Input
            type="text"
            aria-label="Highlight table"
            placeholder="Highlight table…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="h-7 w-36 text-xs"
          />
          <Button
            type="button"
            variant={keysOnly ? "secondary" : "outline"}
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            aria-pressed={keysOnly}
            title="Show only Primary Key and Foreign Key columns"
            onClick={() => setKeysOnly((v) => !v)}
          >
            <KeyRound size={11} />
            Keys Only
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            disabled={nodeList.length === 0}
            title="Export ER Diagram as SVG"
            onClick={() => void handleExportSvg()}
          >
            <Download size={12} />
            SVG
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(0.35, Number((z - 0.1).toFixed(2))))}
          >
            <ZoomOut size={13} />
          </Button>
          <span className="w-10 text-center font-mono text-[11px] tabular-nums text-muted-foreground">
            {Math.round(zoom * 100)}%
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(2, Number((z + 0.1).toFixed(2))))}
          >
            <ZoomIn size={13} />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7"
            aria-label="Reset view"
            title="Reset zoom and pan"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            <Maximize2 size={12} />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7"
            aria-label="Refresh diagram"
            disabled={loading}
            onClick={() => void loadDiagram()}
          >
            <RefreshCw
              size={12}
              className={spinning ? REFRESH_SPIN_CLASS : undefined}
            />
          </Button>
        </div>
      </div>

      {/* Canvas */}
      <div
        ref={canvasRef}
        className="relative min-h-0 flex-1 overflow-hidden bg-[radial-gradient(circle,var(--border)_1px,transparent_1px)] [background-size:20px_20px] select-none"
        onPointerDown={(e) => {
          setFocusedTable(null);
          onCanvasPointerDown(e);
        }}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onWheel={(event) => {
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            const delta = event.deltaY < 0 ? 0.08 : -0.08;
            setZoom((z) => Math.min(2, Math.max(0.35, Number((z + delta).toFixed(2)))));
          }
        }}
      >
        {error ? (
          <div className="m-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {error}
          </div>
        ) : loading && nodeList.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            Building schema diagram…
          </div>
        ) : nodeList.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            No tables found in this schema.
          </div>
        ) : (
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "0 0",
              width: canvasBounds.width,
              height: canvasBounds.height,
              position: "relative",
            }}
          >
            {/* Relationship SVG layer */}
            <svg
              width={canvasBounds.width}
              height={canvasBounds.height}
              className="pointer-events-none absolute inset-0 overflow-visible"
            >
              {edges.map((edge) => {
                const src = nodes[edge.fromTable];
                const dst = nodes[edge.toTable];
                if (!src || !dst) return null;
                const srcIdx = Math.max(
                  0,
                  src.structure.columns.findIndex((c) => c.name === edge.fromCol),
                );
                const dstIdx = Math.max(
                  0,
                  dst.structure.columns.findIndex((c) => c.name === edge.toCol),
                );
                const sy = src.y + CARD_HEADER_H + srcIdx * ROW_H + ROW_H / 2;
                const dy = dst.y + CARD_HEADER_H + dstIdx * ROW_H + ROW_H / 2;

                const srcRight = src.x + CARD_WIDTH;
                const dstRight = dst.x + CARD_WIDTH;
                const isSelf = edge.fromTable === edge.toTable;
                const goRight = src.x <= dst.x;
                const sx = isSelf ? srcRight : goRight ? srcRight : src.x;
                const dx = isSelf ? dstRight : goRight ? dst.x : dstRight;
                const curve = isSelf
                  ? 56
                  : Math.max(48, Math.abs(dx - sx) * 0.45);
                const c1x = isSelf ? sx + curve : goRight ? sx + curve : sx - curve;
                const c2x = isSelf ? dx + curve : goRight ? dx - curve : dx + curve;
                const path = `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${dy}, ${dx} ${dy}`;
                const isHovered =
                  hoveredTable !== null &&
                  (edge.fromTable === hoveredTable ||
                    edge.toTable === hoveredTable);
                const isDimmedByFocus =
                  focusedTable !== null &&
                  edge.fromTable !== focusedTable &&
                  edge.toTable !== focusedTable;

                return (
                  <g key={edge.id} opacity={isDimmedByFocus ? 0.12 : 1}>
                    <path
                      d={path}
                      fill="none"
                      stroke={isHovered ? "var(--accent)" : "var(--primary)"}
                      strokeOpacity={isHovered ? 1 : 0.55}
                      strokeWidth={isHovered ? 2.5 : 1.75}
                    />
                    <circle
                      cx={sx}
                      cy={sy}
                      r={3.5}
                      fill="var(--primary)"
                    />
                    <circle
                      cx={dx}
                      cy={dy}
                      r={4}
                      fill="var(--background)"
                      stroke="var(--primary)"
                      strokeWidth={2}
                    />
                  </g>
                );
              })}
            </svg>

            {/* Table Cards */}
            {nodeList.map((node) => {
              const matchesFilter =
                !filterLower || node.table.toLowerCase().includes(filterLower);
              const inNeighborhood =
                !neighborhoodSet || neighborhoodSet.has(node.table);
              const fkColSet = new Set(
                node.structure.foreignKeys.flatMap((fk) => fk.columns),
              );
              const visibleCols = keysOnly
                ? node.structure.columns.filter(
                    (c) => c.isPrimaryKey || c.isForeignKey || fkColSet.has(c.name),
                  )
                : node.structure.columns;
              const isFocused = focusedTable === node.table;
              return (
                <div
                  key={node.table}
                  style={{
                    position: "absolute",
                    left: node.x,
                    top: node.y,
                    width: CARD_WIDTH,
                    opacity: matchesFilter && inNeighborhood ? 1 : 0.22,
                  }}
                  className={
                    isFocused
                      ? "rounded-lg border-2 border-primary bg-card shadow-lg transition-opacity"
                      : "rounded-lg border border-border bg-card shadow-md transition-opacity"
                  }
                  onPointerDown={(e) => onNodePointerDown(node.table, e)}
                  onMouseEnter={() => setHoveredTable(node.table)}
                  onMouseLeave={() => setHoveredTable(null)}
                >
                  <div
                    className="flex cursor-grab items-center justify-between rounded-t-lg border-b border-border bg-[var(--surface-elevated)] px-2.5 py-1.5 active:cursor-grabbing"
                    style={{ height: CARD_HEADER_H }}
                    title="Click to focus relations · Drag to move · Double-click to open table"
                    onClick={(e) => {
                      e.stopPropagation();
                      setFocusedTable((prev) =>
                        prev === node.table ? null : node.table,
                      );
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (connection) {
                        openSchemaObject(
                          connection,
                          "table",
                          node.schema,
                          node.table,
                        );
                      }
                    }}
                  >
                    <span className="truncate font-mono text-xs font-semibold text-foreground">
                      {node.table}
                    </span>
                    <span className="ml-2 shrink-0 text-[10px] text-muted-foreground tabular-nums">
                      {node.structure.columns.length} cols
                    </span>
                  </div>
                  <div className="py-1">
                    {visibleCols.map((col) => {
                      const isFk = col.isForeignKey || fkColSet.has(col.name);
                      return (
                        <div
                          key={col.name}
                          className="flex items-center justify-between gap-2 px-2.5 text-[11px]"
                          style={{ height: ROW_H }}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {col.isPrimaryKey ? (
                              <KeyRound
                                size={10}
                                className="shrink-0 text-amber-400"
                              />
                            ) : isFk ? (
                              <Link2
                                size={10}
                                className="shrink-0 text-primary"
                              />
                            ) : (
                              <span className="inline-block w-[10px] shrink-0" />
                            )}
                            <span
                              className="truncate font-mono text-foreground"
                              title={col.name}
                            >
                              {col.name}
                            </span>
                          </div>
                          <span
                            className="shrink-0 truncate font-mono text-[10px] text-muted-foreground"
                            title={col.dataType}
                          >
                            {col.dataType}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
