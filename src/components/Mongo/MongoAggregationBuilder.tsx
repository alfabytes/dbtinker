import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { ipc } from "../../lib/ipc";
import { toast } from "../../state/toast";
import { formatMongoError } from "./mongo-helpers";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

export interface AggregationStage {
  id: string;
  operator: string;
  bodyJson: string;
  enabled: boolean;
}

const STAGE_TEMPLATES: Record<string, string> = {
  $match: '{\n  "status": "active"\n}',
  $group: '{\n  "_id": "$category",\n  "count": { "$sum": 1 }\n}',
  $sort: '{\n  "count": -1\n}',
  $project: '{\n  "_id": 1\n}',
  $limit: "20",
  $skip: "0",
  $unwind: '"$tags"',
  $count: '"total"',
  $addFields: '{\n  "computed": true\n}',
  $lookup:
    '{\n  "from": "other_collection",\n  "localField": "refId",\n  "foreignField": "_id",\n  "as": "joined"\n}',
};

export function compileAggregationPipeline(
  stages: AggregationStage[],
  upToIndex?: number,
): unknown[] {
  const slice =
    typeof upToIndex === "number" ? stages.slice(0, upToIndex + 1) : stages;
  const compiled: unknown[] = [];
  for (const stage of slice) {
    if (!stage.enabled) continue;
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(stage.bodyJson);
    } catch (err) {
      throw new Error(
        `Invalid JSON in ${stage.operator} stage: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    compiled.push({ [stage.operator]: parsedBody });
  }
  return compiled;
}

export function MongoAggregationBuilder({
  connectionId,
  collection,
}: {
  connectionId?: string;
  collection: string;
}) {
  const [stages, setStages] = useState<AggregationStage[]>(() => [
    {
      id: "stage-1",
      operator: "$match",
      bodyJson: "{}",
      enabled: true,
    },
    {
      id: "stage-2",
      operator: "$limit",
      bodyJson: "25",
      enabled: true,
    },
  ]);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState("");
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [error, setError] = useState("");

  function addStage(op = "$match") {
    setStages((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        operator: op,
        bodyJson: STAGE_TEMPLATES[op] ?? "{}",
        enabled: true,
      },
    ]);
  }

  function updateStage(id: string, patch: Partial<AggregationStage>) {
    setStages((prev) =>
      prev.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    );
  }

  function moveStage(index: number, delta: -1 | 1) {
    setStages((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  }

  async function runPipeline(upToIndex?: number) {
    if (!connectionId || running) return;
    setError("");
    let pipeline: unknown[];
    try {
      pipeline = compileAggregationPipeline(stages, upToIndex);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    setRunning(true);
    try {
      const res = await ipc.mongoRunCommand(
        connectionId,
        JSON.stringify({
          aggregate: collection,
          pipeline,
          cursor: {},
        }),
      );
      setElapsedMs(res.elapsedMs);
      try {
        const parsed = JSON.parse(res.outputJson) as {
          cursor?: { firstBatch?: unknown[] };
        };
        const docs = parsed.cursor?.firstBatch ?? parsed;
        setOutput(JSON.stringify(docs, null, 2));
      } catch {
        setOutput(res.outputJson);
      }
    } catch (err) {
      setError(formatMongoError(err));
    } finally {
      setRunning(false);
    }
  }

  async function copyPipeline() {
    try {
      const pipeline = compileAggregationPipeline(stages);
      await navigator.clipboard.writeText(JSON.stringify(pipeline, null, 2));
      toast.success("Copied aggregation pipeline JSON");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div
      className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2"
      aria-label="MongoDB Aggregation Pipeline Builder"
    >
      {/* Left: Stages */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            Pipeline Stages ({stages.filter((s) => s.enabled).length} active)
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => addStage("$match")}
            >
              <Plus size={12} aria-hidden="true" />
              Add Stage
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => void copyPipeline()}
            >
              <Copy size={11} aria-hidden="true" />
              Copy JSON
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 text-xs"
              disabled={running || !connectionId}
              onClick={() => void runPipeline()}
            >
              <Play size={11} aria-hidden="true" />
              {running ? "Running…" : "Run Pipeline"}
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          {stages.map((stage, idx) => (
            <div
              key={stage.id}
              className={`rounded-md border border-border bg-card p-2.5 ${
                stage.enabled ? "" : "opacity-55"
              }`}
            >
              <div className="mb-2 flex items-center gap-2">
                <Checkbox
                  checked={stage.enabled}
                  aria-label={`Enable stage ${idx + 1}`}
                  onCheckedChange={(v) =>
                    updateStage(stage.id, { enabled: v === true })
                  }
                />
                <span className="font-mono text-[11px] text-muted-foreground">
                  #{idx + 1}
                </span>
                <Select
                  value={stage.operator}
                  onValueChange={(op) =>
                    updateStage(stage.id, {
                      operator: op,
                      bodyJson: STAGE_TEMPLATES[op] ?? "{}",
                    })
                  }
                >
                  <SelectTrigger size="sm" className="h-7 w-36 font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.keys(STAGE_TEMPLATES).map((op) => (
                      <SelectItem key={op} value={op} className="font-mono text-xs">
                        {op}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="ml-auto flex items-center gap-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-[10px]"
                    title="Preview pipeline up to this stage"
                    disabled={running || !connectionId}
                    onClick={() => void runPipeline(idx)}
                  >
                    Preview
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    disabled={idx === 0}
                    aria-label="Move stage up"
                    onClick={() => moveStage(idx, -1)}
                  >
                    <ArrowUp size={11} />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    disabled={idx === stages.length - 1}
                    aria-label="Move stage down"
                    onClick={() => moveStage(idx, 1)}
                  >
                    <ArrowDown size={11} />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6 text-destructive hover:text-destructive"
                    aria-label="Remove stage"
                    onClick={() =>
                      setStages((prev) => prev.filter((s) => s.id !== stage.id))
                    }
                  >
                    <Trash2 size={11} />
                  </Button>
                </div>
              </div>
              <Textarea
                value={stage.bodyJson}
                onChange={(e) =>
                  updateStage(stage.id, { bodyJson: e.target.value })
                }
                rows={3}
                className="font-mono text-xs"
                aria-label={`Stage ${idx + 1} JSON body`}
              />
            </div>
          ))}
        </div>
      </div>

      {/* Right: Preview output */}
      <div className="flex flex-col overflow-hidden rounded-md border border-border bg-card">
        <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-1.5 text-xs">
          <span className="font-medium">Pipeline Result</span>
          {elapsedMs !== null && (
            <span className="font-mono text-[11px] text-muted-foreground">
              {elapsedMs}ms
            </span>
          )}
        </div>
        {error && (
          <div role="alert" className="m-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
            {error}
          </div>
        )}
        <pre className="min-h-[200px] flex-1 overflow-auto p-3 font-mono text-xs text-foreground">
          {output || "Click Run Pipeline or Preview on any stage to inspect results."}
        </pre>
      </div>
    </div>
  );
}
