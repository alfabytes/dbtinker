import {
  MySQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql,
  type SQLConfig,
  type SQLDialect,
  type SQLNamespace,
} from "@codemirror/lang-sql";
import type { Extension, Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { Engine, SchemaTree } from "../../lib/ipc";

function escapeNamespaceKey(name: string): string {
  return name.replaceAll(".", "\\.");
}

/**
 * Maps a cached `SchemaTree` (schemas, tables, views, and their columns)
 * into `@codemirror/lang-sql`'s `SQLNamespace` hierarchy.
 */
export function buildCodeMirrorSchema(tree: SchemaTree): SQLNamespace {
  return Object.fromEntries(
    tree.schemas.map((schema) => [
      escapeNamespaceKey(schema.name),
      Object.fromEntries(
        [...schema.tables, ...schema.views].map((object) => [
          escapeNamespaceKey(object.name),
          [...object.columns],
        ]),
      ),
    ]),
  );
}

export function dialectForEngine(engine?: Engine): SQLDialect {
  switch (engine) {
    case "postgres":
    case "duckdb":
      return PostgreSQL;
    case "mysql":
      return MySQL;
    case "sqlite":
      return SQLite;
    default:
      return StandardSQL;
  }
}

export function resolveDefaultSchema(
  tree?: SchemaTree,
  preferredDatabase?: string | null,
): string | undefined {
  if (!tree || tree.schemas.length === 0) return undefined;
  if (
    preferredDatabase &&
    tree.schemas.some((schema) => schema.name === preferredDatabase)
  ) {
    return preferredDatabase;
  }
  if (
    tree.engine === "postgres" &&
    tree.schemas.some((schema) => schema.name === "public")
  ) {
    return "public";
  }
  if (
    (tree.engine === "sqlite" || tree.engine === "duckdb") &&
    tree.schemas.some((schema) => schema.name === "main")
  ) {
    return "main";
  }
  return tree.schemas[0]?.name;
}

const TOKEN_DECORATIONS: Record<string, Decoration> = {
  Keyword: Decoration.mark({ class: "cm-sql-keyword" }),
  Type: Decoration.mark({ class: "cm-sql-type" }),
  Builtin: Decoration.mark({ class: "cm-sql-builtin" }),
  String: Decoration.mark({ class: "cm-sql-string" }),
  Bytes: Decoration.mark({ class: "cm-sql-string" }),
  Bits: Decoration.mark({ class: "cm-sql-number" }),
  Number: Decoration.mark({ class: "cm-sql-number" }),
  Bool: Decoration.mark({ class: "cm-sql-bool" }),
  Null: Decoration.mark({ class: "cm-sql-null" }),
  LineComment: Decoration.mark({ class: "cm-sql-comment" }),
  BlockComment: Decoration.mark({ class: "cm-sql-comment" }),
  QuotedIdentifier: Decoration.mark({ class: "cm-sql-quoted" }),
  SpecialVar: Decoration.mark({ class: "cm-sql-param" }),
  Operator: Decoration.mark({ class: "cm-sql-operator" }),
};

const MATCHING_BRACKET_DECO = Decoration.mark({ class: "cm-sql-bracket-match" });
const OPEN_TO_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSE_TO_OPEN: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function findMatchingBracket(
  text: string,
  pos: number,
): [number, number] | null {
  const candidates = [pos, pos - 1];
  for (const idx of candidates) {
    if (idx < 0 || idx >= text.length) continue;
    const ch = text[idx];
    if (ch in OPEN_TO_CLOSE) {
      const close = OPEN_TO_CLOSE[ch];
      let depth = 0;
      const limit = Math.min(text.length, idx + 10_000);
      for (let i = idx; i < limit; i++) {
        if (text[i] === ch) depth++;
        else if (text[i] === close && --depth === 0) return [idx, i];
      }
    } else if (ch in CLOSE_TO_OPEN) {
      const open = CLOSE_TO_OPEN[ch];
      let depth = 0;
      const limit = Math.max(0, idx - 10_000);
      for (let i = idx; i >= limit; i--) {
        if (text[i] === ch) depth++;
        else if (text[i] === open && --depth === 0) return [i, idx];
      }
    }
  }
  return null;
}

function buildTokenDecorations(
  view: EditorView,
  dialect: SQLDialect,
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const doc = view.state.doc;
  if (doc.length === 0) return Decoration.none;

  for (const { from, to } of view.visibleRanges) {
    if (to <= from) continue;
    const slice = doc.sliceString(from, to);
    const tree = dialect.language.parser.parse(slice);
    tree.iterate({
      enter(node) {
        const deco = TOKEN_DECORATIONS[node.name];
        if (deco && node.to > node.from) {
          ranges.push(deco.range(from + node.from, from + node.to));
        }
      },
    });
  }

  if (doc.length <= 50_000) {
    const full = doc.toString();
    const pair = findMatchingBracket(full, view.state.selection.main.head);
    if (pair) {
      ranges.push(
        MATCHING_BRACKET_DECO.range(pair[0], pair[0] + 1),
        MATCHING_BRACKET_DECO.range(pair[1], pair[1] + 1),
      );
    }
  }

  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

function sqlSyntaxHighlighter(dialect: SQLDialect): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildTokenDecorations(view, dialect);
      }
      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.selectionSet
        ) {
          this.decorations = buildTokenDecorations(update.view, dialect);
        }
      }
    },
    { decorations: (instance) => instance.decorations },
  );
}

export function buildSqlExtension(
  engine?: Engine,
  tree?: SchemaTree,
  preferredDatabase?: string | null,
): Extension {
  const dialect = dialectForEngine(engine);
  const config: SQLConfig = {
    dialect,
    schema: tree ? buildCodeMirrorSchema(tree) : undefined,
    defaultSchema: resolveDefaultSchema(tree, preferredDatabase),
    upperCaseKeywords: true,
  };
  return [sql(config), sqlSyntaxHighlighter(dialect)];
}
