import { AlertTriangle, Clock, Layers } from "lucide-react";
import type { ExplainNode, ParsedExplainPlan } from "../../lib/explain-plan";

function PlanNodeCard({
  node,
  maxCost,
  depth,
}: {
  node: ExplainNode;
  maxCost: number;
  depth: number;
}) {
  const costRatio =
    maxCost > 0 && typeof node.totalCost === "number"
      ? Math.max(4, Math.min(100, Math.round((node.totalCost / maxCost) * 100)))
      : 0;
  const isHot = Boolean(node.warning) || costRatio >= 75;

  return (
    <div className={depth > 0 ? "ml-5 border-l border-border/70 pl-3" : ""}>
      <div
        className={`mb-2 rounded-md border px-3 py-2 text-xs ${
          node.warning
            ? "border-amber-500/40 bg-amber-500/5"
            : "border-border bg-card"
        }`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{node.label}</span>
          {node.relation && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {node.relation}
            </span>
          )}
          {node.warning && (
            <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
              <AlertTriangle size={10} aria-hidden="true" />
              {node.warning}
            </span>
          )}
          <span className="ml-auto flex items-center gap-3 font-mono text-[11px] text-muted-foreground">
            {typeof node.rows === "number" && (
              <span>rows: {node.rows.toLocaleString()}</span>
            )}
            {typeof node.totalCost === "number" && (
              <span>cost: {node.totalCost.toFixed(1)}</span>
            )}
            {typeof node.actualTimeMs === "number" && (
              <span className="text-foreground">
                {node.actualTimeMs.toFixed(2)} ms
              </span>
            )}
          </span>
        </div>

        {node.detail && (
          <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
            {node.detail}
          </p>
        )}

        {costRatio > 0 && (
          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={`h-full rounded-full ${
                isHot ? "bg-amber-500" : "bg-primary"
              }`}
              style={{ width: `${costRatio}%` }}
            />
          </div>
        )}
      </div>

      {node.children.map((child) => (
        <PlanNodeCard
          key={child.id}
          node={child}
          maxCost={maxCost}
          depth={depth + 1}
        />
      ))}
    </div>
  );
}

export function ExplainPlanView({ plan }: { plan: ParsedExplainPlan }) {
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-auto p-3"
      aria-label="Visual execution plan"
    >
      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Layers size={13} aria-hidden="true" />
          {plan.dialect} Execution Plan
        </span>
        {typeof plan.totalTimeMs === "number" && (
          <span className="inline-flex items-center gap-1 rounded bg-background px-2 py-0.5 font-mono text-[11px] text-foreground">
            <Clock size={11} aria-hidden="true" />
            {plan.totalTimeMs.toFixed(2)} ms
          </span>
        )}
        {plan.maxCost > 0 && (
          <span className="font-mono text-[11px] text-muted-foreground">
            Peak cost: {plan.maxCost.toFixed(1)}
          </span>
        )}
        {plan.warnings.length > 0 && (
          <span className="ml-auto inline-flex items-center gap-1 rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-500">
            <AlertTriangle size={11} aria-hidden="true" />
            {plan.warnings.length}{" "}
            {plan.warnings.length === 1 ? "warning" : "warnings"}
          </span>
        )}
      </div>

      <div>
        {plan.roots.map((root) => (
          <PlanNodeCard
            key={root.id}
            node={root}
            maxCost={plan.maxCost}
            depth={0}
          />
        ))}
      </div>
    </div>
  );
}
