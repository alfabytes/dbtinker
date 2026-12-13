import { useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { BarChart3, Download, LineChart, PieChart, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ipc, type StatementResult } from "../../lib/ipc";
import { cellToNumber } from "../../lib/grid-stats";
import { cellText } from "../DataGrid/cells";
import { toast } from "../../state/toast";

export type ChartKind = "bar" | "line" | "area" | "pie";

const SERIES_COLORS = [
  "var(--primary)",
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
  "#f97316",
];

const MAX_POINTS = 60;

export function detectNumericColumns(result: StatementResult): number[] {
  const sample = result.rows.slice(0, 100);
  const numericIndices: number[] = [];
  for (let col = 0; col < result.columns.length; col += 1) {
    let valid = 0;
    let nonNull = 0;
    for (const row of sample) {
      const cell = row[col];
      if (!cell || cell.kind === "null") continue;
      nonNull += 1;
      if (cellToNumber(cell) !== null) valid += 1;
    }
    if (nonNull > 0 && valid / nonNull >= 0.7) {
      numericIndices.push(col);
    }
  }
  return numericIndices;
}

export function ResultChart({ result }: { result: StatementResult }) {
  const numericCols = useMemo(() => detectNumericColumns(result), [result]);
  const defaultX = useMemo(() => {
    const nonNum = result.columns.findIndex((_, idx) => !numericCols.includes(idx));
    return nonNum >= 0 ? nonNum : 0;
  }, [result.columns, numericCols]);
  const defaultY = numericCols[0] ?? 0;

  const [chartType, setChartType] = useState<ChartKind>("bar");
  const [xCol, setXCol] = useState<number>(defaultX);
  const [yCol, setYCol] = useState<number>(defaultY);
  const svgRef = useRef<SVGSVGElement>(null);

  const safeX = xCol < result.columns.length ? xCol : defaultX;
  const safeY =
    numericCols.includes(yCol) && yCol < result.columns.length ? yCol : defaultY;

  const points = useMemo(() => {
    return result.rows.slice(0, MAX_POINTS).map((row, idx) => {
      const label =
        row[safeX] && row[safeX]!.kind !== "null"
          ? cellText(row[safeX]!)
          : `#${idx + 1}`;
      const value = cellToNumber(row[safeY]) ?? 0;
      return { label, value };
    });
  }, [result.rows, safeX, safeY]);

  if (numericCols.length === 0 || points.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
        No numeric columns found in this result set to chart.
      </div>
    );
  }

  const width = 760;
  const height = 300;
  const pad = { top: 20, right: 24, bottom: 52, left: 60 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const minVal = Math.min(0, ...points.map((p) => p.value));
  const maxVal = Math.max(1, ...points.map((p) => p.value));
  const range = maxVal - minVal || 1;
  const yScale = (v: number) => pad.top + plotH - ((v - minVal) / range) * plotH;
  const zeroY = yScale(0);

  async function exportSvg() {
    if (!svgRef.current) return;
    try {
      const dest = await save({
        title: "Export chart as SVG",
        defaultPath: "query-chart.svg",
        filters: [{ name: "SVG Image", extensions: ["svg"] }],
      });
      if (!dest) return;
      const serializer = new XMLSerializer();
      const raw = serializer.serializeToString(svgRef.current);
      await ipc.writeTextFile(dest, raw);
      toast.success("Chart exported as SVG");
    } catch (err) {
      toast.error(String(err));
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" aria-label="Query result chart">
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-1" role="group" aria-label="Chart type">
          {(
            [
              ["bar", "Bar", BarChart3],
              ["line", "Line", LineChart],
              ["area", "Area", TrendingUp],
              ["pie", "Pie", PieChart],
            ] as const
          ).map(([kind, label, Icon]) => (
            <Button
              key={kind}
              type="button"
              size="sm"
              variant={chartType === kind ? "secondary" : "ghost"}
              className="h-7 px-2 text-[11px]"
              aria-pressed={chartType === kind}
              onClick={() => setChartType(kind)}
            >
              <Icon size={12} aria-hidden="true" />
              {label}
            </Button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Label</span>
          <Select value={String(safeX)} onValueChange={(v) => setXCol(Number(v))}>
            <SelectTrigger size="sm" className="h-7 w-36 text-[11px]" aria-label="X axis column">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {result.columns.map((col, idx) => (
                <SelectItem key={`${col}-${idx}`} value={String(idx)}>
                  {col}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">Value</span>
          <Select value={String(safeY)} onValueChange={(v) => setYCol(Number(v))}>
            <SelectTrigger size="sm" className="h-7 w-36 text-[11px]" aria-label="Y axis column">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {numericCols.map((idx) => (
                <SelectItem key={`${result.columns[idx]}-${idx}`} value={String(idx)}>
                  {result.columns[idx]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {result.rows.length > MAX_POINTS && (
          <span className="text-[11px] text-muted-foreground">
            First {MAX_POINTS} rows
          </span>
        )}

        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto h-7 px-2 text-[11px]"
          onClick={() => void exportSvg()}
        >
          <Download size={12} aria-hidden="true" />
          SVG
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
        {chartType === "pie" ? (
          (() => {
            const positive = points.filter((p) => p.value > 0).slice(0, 12);
            const total = positive.reduce((acc, p) => acc + p.value, 0) || 1;
            let angle = -Math.PI / 2;
            const cx = 150;
            const cy = 140;
            const r = 110;
            return (
              <svg
                ref={svgRef}
                viewBox="0 0 600 280"
                className="h-full max-h-[320px] w-full max-w-[680px]"
                xmlns="http://www.w3.org/2000/svg"
              >
                {positive.map((p, idx) => {
                  const slice = (p.value / total) * Math.PI * 2;
                  const start = angle;
                  const end = angle + slice;
                  angle = end;
                  const x1 = cx + r * Math.cos(start);
                  const y1 = cy + r * Math.sin(start);
                  const x2 = cx + r * Math.cos(end);
                  const y2 = cy + r * Math.sin(end);
                  const large = slice > Math.PI ? 1 : 0;
                  const color = SERIES_COLORS[idx % SERIES_COLORS.length]!;
                  const d =
                    positive.length === 1
                      ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
                      : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
                  return (
                    <g key={idx}>
                      <path d={d} fill={color} stroke="var(--bg)" strokeWidth="1.5">
                        <title>
                          {p.label}: {p.value.toLocaleString()} (
                          {((p.value / total) * 100).toFixed(1)}%)
                        </title>
                      </path>
                      <rect
                        x={300}
                        y={22 + idx * 20}
                        width={10}
                        height={10}
                        rx={2}
                        fill={color}
                      />
                      <text
                        x={318}
                        y={31 + idx * 20}
                        fontSize="11"
                        fill="currentColor"
                      >
                        {p.label.slice(0, 22)} — {p.value.toLocaleString()} (
                        {((p.value / total) * 100).toFixed(1)}%)
                      </text>
                    </g>
                  );
                })}
              </svg>
            );
          })()
        ) : (
          <svg
            ref={svgRef}
            viewBox={`0 0 ${width} ${height}`}
            className="h-full max-h-[340px] w-full max-w-[820px]"
            xmlns="http://www.w3.org/2000/svg"
          >
            {/* Horizontal grid lines */}
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const v = minVal + t * range;
              const y = yScale(v);
              return (
                <g key={t}>
                  <line
                    x1={pad.left}
                    y1={y}
                    x2={width - pad.right}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity="0.12"
                  />
                  <text
                    x={pad.left - 8}
                    y={y + 4}
                    textAnchor="end"
                    fontSize="10"
                    fill="currentColor"
                    fillOpacity="0.65"
                  >
                    {Number(v.toFixed(1)).toLocaleString()}
                  </text>
                </g>
              );
            })}

            {chartType === "bar" ? (
              (() => {
                const slot = plotW / Math.max(1, points.length);
                const barW = Math.max(4, Math.min(40, slot * 0.7));
                return points.map((p, idx) => {
                  const x = pad.left + idx * slot + (slot - barW) / 2;
                  const yTop = Math.min(zeroY, yScale(p.value));
                  const barH = Math.max(1, Math.abs(zeroY - yScale(p.value)));
                  return (
                    <g key={idx}>
                      <rect
                        x={x}
                        y={yTop}
                        width={barW}
                        height={barH}
                        rx={3}
                        fill="var(--primary)"
                      >
                        <title>
                          {p.label}: {p.value.toLocaleString()}
                        </title>
                      </rect>
                      {(points.length <= 16 || idx % Math.ceil(points.length / 12) === 0) && (
                        <text
                          x={x + barW / 2}
                          y={height - 16}
                          textAnchor="middle"
                          fontSize="10"
                          fill="currentColor"
                          fillOpacity="0.7"
                        >
                          {p.label.slice(0, 10)}
                        </text>
                      )}
                    </g>
                  );
                });
              })()
            ) : (
              (() => {
                const step = plotW / Math.max(1, points.length - 1);
                const coords = points.map((p, idx) => ({
                  x: points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * step,
                  y: yScale(p.value),
                  ...p,
                }));
                const linePath = coords
                  .map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x} ${c.y}`)
                  .join(" ");
                const areaPath =
                  coords.length > 0
                    ? `${linePath} L ${coords[coords.length - 1]!.x} ${zeroY} L ${coords[0]!.x} ${zeroY} Z`
                    : "";
                return (
                  <g>
                    {chartType === "area" && areaPath && (
                      <path d={areaPath} fill="var(--primary)" fillOpacity="0.2" />
                    )}
                    <path
                      d={linePath}
                      fill="none"
                      stroke="var(--primary)"
                      strokeWidth="2.2"
                      strokeLinejoin="round"
                    />
                    {coords.map((c, idx) => (
                      <g key={idx}>
                        <circle cx={c.x} cy={c.y} r="3.5" fill="var(--primary)">
                          <title>
                            {c.label}: {c.value.toLocaleString()}
                          </title>
                        </circle>
                        {(coords.length <= 16 || idx % Math.ceil(coords.length / 12) === 0) && (
                          <text
                            x={c.x}
                            y={height - 16}
                            textAnchor="middle"
                            fontSize="10"
                            fill="currentColor"
                            fillOpacity="0.7"
                          >
                            {c.label.slice(0, 10)}
                          </text>
                        )}
                      </g>
                    ))}
                  </g>
                );
              })()
            )}
          </svg>
        )}
      </div>
    </div>
  );
}
