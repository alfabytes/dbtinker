import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { diffSchemas } from "../../lib/schema-diff";
import type { TableStructure } from "../../lib/ipc";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const makeTable = (
  name: string,
  cols: { name: string; dataType: string; nullable: boolean }[],
): TableStructure => ({
  schema: "public",
  name,
  kind: "table",
  columns: cols.map((c, idx) => ({
    ...c,
    isPrimaryKey: idx === 0,
    isForeignKey: false,
    isGenerated: false,
  })),
  foreignKeys: [],
  indexes: [],
  checkConstraints: [],
  ddl: `CREATE TABLE "${name}" (id bigint PRIMARY KEY);`,
});

describe("Phase B: Schema Diff engine", () => {
  it("detects added, modified, and removed tables and generates dialect migration SQL", () => {
    const source = [
      makeTable("users", [
        { name: "id", dataType: "bigint", nullable: false },
        { name: "email", dataType: "varchar(255)", nullable: false },
        { name: "role", dataType: "text", nullable: true },
      ]),
      makeTable("audit_logs", [
        { name: "id", dataType: "bigint", nullable: false },
      ]),
    ];
    const target = [
      makeTable("users", [
        { name: "id", dataType: "bigint", nullable: false },
        { name: "email", dataType: "text", nullable: true },
        { name: "legacy_col", dataType: "text", nullable: true },
      ]),
      makeTable("obsolete_tbl", [
        { name: "id", dataType: "bigint", nullable: false },
      ]),
    ];

    const result = diffSchemas(source, target, "postgres", "public");
    expect(result.addedCount).toBe(1);
    expect(result.modifiedCount).toBe(1);
    expect(result.removedCount).toBe(1);
    expect(result.migrationSql).toContain('CREATE TABLE "audit_logs"');
    expect(result.migrationSql).toContain(
      'ALTER TABLE "public"."users" ADD COLUMN "role" text;',
    );
    expect(result.migrationSql).toContain(
      'ALTER TABLE "public"."users" ALTER COLUMN "email" TYPE varchar(255);',
    );
    expect(result.migrationSql).toContain(
      'ALTER TABLE "public"."users" ALTER COLUMN "email" SET NOT NULL;',
    );
    expect(result.migrationSql).toContain('-- DROP TABLE "public"."obsolete_tbl";');
  });

  it("reports identical schemas with zero diffs", () => {
    const tables = [
      makeTable("users", [{ name: "id", dataType: "bigint", nullable: false }]),
    ];
    const result = diffSchemas(tables, tables, "mysql", "app");
    expect(result.diffs).toHaveLength(0);
    expect(result.migrationSql).toBe("");
  });
});

// Keep render/fireEvent/screen imported for future component tests without unused warnings
void render;
void fireEvent;
void screen;
