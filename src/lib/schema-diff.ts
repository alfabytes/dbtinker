import type { ColumnInfo, Engine, IndexInfo, TableStructure } from "./ipc";

export interface ColumnDiff {
  kind: "added" | "removed" | "changed";
  column: string;
  source?: ColumnInfo;
  target?: ColumnInfo;
  changes?: string[];
}

export interface IndexDiff {
  kind: "added" | "removed";
  name: string;
  index: IndexInfo;
}

export interface TableDiff {
  kind: "added" | "removed" | "modified";
  table: string;
  columns: ColumnDiff[];
  indexes: IndexDiff[];
  statements: string[];
}

export interface SchemaDiffResult {
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  diffs: TableDiff[];
  migrationSql: string;
}

function quoteIdent(name: string, engine: Engine): string {
  if (engine === "mysql") {
    return `\`${name.replaceAll("`", "``")}\``;
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function qualTable(
  table: string,
  schema: string | null | undefined,
  engine: Engine,
): string {
  if (schema && engine !== "sqlite") {
    return `${quoteIdent(schema, engine)}.${quoteIdent(table, engine)}`;
  }
  return quoteIdent(table, engine);
}

function columnDefSql(col: ColumnInfo, engine: Engine): string {
  let def = `${quoteIdent(col.name, engine)} ${col.dataType}`;
  if (!col.nullable) def += " NOT NULL";
  if (col.defaultExpr) def += ` DEFAULT ${col.defaultExpr}`;
  return def;
}

function synthesizeCreateTable(
  structure: TableStructure,
  targetSchema: string | null | undefined,
  engine: Engine,
): string {
  if (structure.ddl?.trim()) {
    const trimmed = structure.ddl.trim();
    return trimmed.endsWith(";") ? trimmed : `${trimmed};`;
  }
  const qName = qualTable(structure.name, targetSchema, engine);
  const lines = structure.columns.map((c) => `  ${columnDefSql(c, engine)}`);
  const pkColumns = structure.columns
    .filter((c) => c.isPrimaryKey)
    .map((c) => c.name);
  if (pkColumns.length > 0) {
    const pkCols = pkColumns.map((c) => quoteIdent(c, engine)).join(", ");
    lines.push(`  PRIMARY KEY (${pkCols})`);
  }
  return `CREATE TABLE ${qName} (\n${lines.join(",\n")}\n);`;
}

export function diffSchemas(
  sourceTables: TableStructure[],
  targetTables: TableStructure[],
  targetEngine: Engine,
  targetSchema?: string | null,
): SchemaDiffResult {
  const srcByName = new Map(sourceTables.map((t) => [t.name, t]));
  const dstByName = new Map(targetTables.map((t) => [t.name, t]));
  const allNames = Array.from(
    new Set([...srcByName.keys(), ...dstByName.keys()]),
  ).sort((a, b) => a.localeCompare(b));

  const diffs: TableDiff[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;

  for (const name of allNames) {
    const src = srcByName.get(name);
    const dst = dstByName.get(name);
    const qTable = qualTable(name, targetSchema, targetEngine);

    if (src && !dst) {
      addedCount += 1;
      diffs.push({
        kind: "added",
        table: name,
        columns: src.columns.map((c) => ({
          kind: "added",
          column: c.name,
          source: c,
        })),
        indexes: src.indexes.map((idx) => ({
          kind: "added",
          name: idx.name,
          index: idx,
        })),
        statements: [synthesizeCreateTable(src, targetSchema, targetEngine)],
      });
      continue;
    }

    if (!src && dst) {
      removedCount += 1;
      diffs.push({
        kind: "removed",
        table: name,
        columns: [],
        indexes: [],
        statements: [`-- DROP TABLE ${qTable};`],
      });
      continue;
    }

    if (!src || !dst) continue;

    const colDiffs: ColumnDiff[] = [];
    const idxDiffs: IndexDiff[] = [];
    const statements: string[] = [];

    const srcCols = new Map(src.columns.map((c) => [c.name, c]));
    const dstCols = new Map(dst.columns.map((c) => [c.name, c]));

    for (const col of src.columns) {
      const targetCol = dstCols.get(col.name);
      if (!targetCol) {
        colDiffs.push({ kind: "added", column: col.name, source: col });
        statements.push(
          `ALTER TABLE ${qTable} ADD COLUMN ${columnDefSql(col, targetEngine)};`,
        );
      } else {
        const changes: string[] = [];
        if (col.dataType.toLowerCase() !== targetCol.dataType.toLowerCase()) {
          changes.push(`type: ${targetCol.dataType} → ${col.dataType}`);
        }
        if (col.nullable !== targetCol.nullable) {
          changes.push(
            `nullable: ${targetCol.nullable ? "NULL" : "NOT NULL"} → ${col.nullable ? "NULL" : "NOT NULL"}`,
          );
        }
        if ((col.defaultExpr ?? "") !== (targetCol.defaultExpr ?? "")) {
          changes.push(
            `default: ${targetCol.defaultExpr ?? "(none)"} → ${col.defaultExpr ?? "(none)"}`,
          );
        }
        if (changes.length > 0) {
          colDiffs.push({
            kind: "changed",
            column: col.name,
            source: col,
            target: targetCol,
            changes,
          });
          const qCol = quoteIdent(col.name, targetEngine);
          if (targetEngine === "postgres") {
            if (col.dataType.toLowerCase() !== targetCol.dataType.toLowerCase()) {
              statements.push(
                `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} TYPE ${col.dataType};`,
              );
            }
            if (col.nullable !== targetCol.nullable) {
              statements.push(
                `ALTER TABLE ${qTable} ALTER COLUMN ${qCol} ${col.nullable ? "DROP NOT NULL" : "SET NOT NULL"};`,
              );
            }
          } else if (targetEngine === "mysql") {
            statements.push(
              `ALTER TABLE ${qTable} MODIFY COLUMN ${columnDefSql(col, targetEngine)};`,
            );
          } else {
            statements.push(
              `-- SQLite: recreate ${qTable} to alter column ${qCol} (${changes.join(", ")})`,
            );
          }
        }
      }
    }

    for (const targetCol of dst.columns) {
      if (!srcCols.has(targetCol.name)) {
        colDiffs.push({
          kind: "removed",
          column: targetCol.name,
          target: targetCol,
        });
        statements.push(
          `-- ALTER TABLE ${qTable} DROP COLUMN ${quoteIdent(targetCol.name, targetEngine)};`,
        );
      }
    }

    const srcIdx = new Map(
      src.indexes.filter((i) => !i.primary).map((i) => [i.name, i]),
    );
    const dstIdx = new Map(
      dst.indexes.filter((i) => !i.primary).map((i) => [i.name, i]),
    );

    for (const [idxName, idx] of srcIdx.entries()) {
      if (!dstIdx.has(idxName)) {
        idxDiffs.push({ kind: "added", name: idxName, index: idx });
        const cols = idx.columns
          .map((c) => quoteIdent(c, targetEngine))
          .join(", ");
        statements.push(
          `CREATE ${idx.unique ? "UNIQUE " : ""}INDEX ${quoteIdent(idxName, targetEngine)} ON ${qTable} (${cols});`,
        );
      }
    }

    for (const [idxName, idx] of dstIdx.entries()) {
      if (!srcIdx.has(idxName)) {
        idxDiffs.push({ kind: "removed", name: idxName, index: idx });
        statements.push(
          targetEngine === "mysql"
            ? `-- DROP INDEX ${quoteIdent(idxName, targetEngine)} ON ${qTable};`
            : `-- DROP INDEX ${quoteIdent(idxName, targetEngine)};`,
        );
      }
    }

    if (colDiffs.length > 0 || idxDiffs.length > 0) {
      modifiedCount += 1;
      diffs.push({
        kind: "modified",
        table: name,
        columns: colDiffs,
        indexes: idxDiffs,
        statements,
      });
    }
  }

  const migrationSql = diffs
    .flatMap((d) => [`-- Table: ${d.table} (${d.kind})`, ...d.statements, ""])
    .join("\n")
    .trim();

  return {
    addedCount,
    removedCount,
    modifiedCount,
    diffs,
    migrationSql,
  };
}
