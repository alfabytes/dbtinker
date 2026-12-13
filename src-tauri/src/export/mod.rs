use std::borrow::Cow;
use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde::ser::{Serialize, SerializeMap, Serializer};

use crate::error::AppError;
use crate::sql::{
    build_table_select, format_sql_literal, quote_ident, quote_qualified, validate_ident,
    validate_optional_schema, ParameterizedQuery,
};
use crate::types::{
    CellValue, Engine, ExportFormat, ExportScope, ExportSummary, TableExportRequest,
    TablePageRequest,
};

/// Callback invoked periodically with the cumulative number of exported rows.
pub type ExportProgressFn = Box<dyn Fn(u64) + Send + Sync>;

const PROGRESS_INTERVAL_ROWS: u64 = 500;

struct CountingWriter<W> {
    inner: W,
    bytes_written: u64,
}

impl<W> CountingWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            bytes_written: 0,
        }
    }
}

impl<W: Write> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.bytes_written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn map_csv_err(err: csv::Error) -> AppError {
    AppError::Io(err.to_string())
}

fn format_csv_cell(cell: &CellValue) -> Cow<'_, str> {
    match cell {
        CellValue::Null => Cow::Borrowed(""),
        CellValue::Bool(b) => Cow::Borrowed(if *b { "true" } else { "false" }),
        CellValue::Int(s) | CellValue::Decimal(s) | CellValue::Temporal(s) => Cow::Borrowed(s),
        CellValue::Float(f) => Cow::Owned(f.to_string()),
        CellValue::Text { value, .. } | CellValue::Json { value, .. } => Cow::Borrowed(value),
        CellValue::Binary { preview_hex, .. } => Cow::Owned(format!("0x{preview_hex}")),
    }
}

/// Streaming CSV exporter backed by `csv::Writer`.
pub struct CsvExporter<W: Write> {
    writer: csv::Writer<W>,
}

impl<W: Write> CsvExporter<W> {
    pub fn new(columns: &[String], writer: W) -> Result<Self, AppError> {
        let mut csv_writer = csv::Writer::from_writer(writer);
        if !columns.is_empty() {
            csv_writer.write_record(columns).map_err(map_csv_err)?;
        }
        Ok(Self { writer: csv_writer })
    }

    pub fn write_row(&mut self, row: &[CellValue]) -> Result<(), AppError> {
        for cell in row {
            let field = format_csv_cell(cell);
            self.writer
                .write_field(field.as_bytes())
                .map_err(map_csv_err)?;
        }
        self.writer.write_record(None::<&[u8]>).map_err(map_csv_err)
    }

    pub fn finish(mut self) -> Result<W, AppError> {
        self.writer.flush()?;
        self.writer
            .into_inner()
            .map_err(|err| AppError::Io(err.into_error().to_string()))
    }
}

struct JsonCellRef<'a>(&'a CellValue);

impl Serialize for JsonCellRef<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            CellValue::Null => serializer.serialize_none(),
            CellValue::Bool(b) => serializer.serialize_bool(*b),
            CellValue::Int(s) => {
                if let Ok(i) = s.parse::<i64>() {
                    serializer.serialize_i64(i)
                } else if let Ok(u) = s.parse::<u64>() {
                    serializer.serialize_u64(u)
                } else {
                    serializer.serialize_str(s)
                }
            }
            CellValue::Float(f) => {
                if f.is_finite() {
                    serializer.serialize_f64(*f)
                } else {
                    serializer.serialize_none()
                }
            }
            CellValue::Decimal(s) | CellValue::Temporal(s) => serializer.serialize_str(s),
            CellValue::Text { value, .. } => serializer.serialize_str(value),
            CellValue::Json { value, .. } => match serde_json::from_str::<serde_json::Value>(value)
            {
                Ok(parsed) => parsed.serialize(serializer),
                Err(_) => serializer.serialize_str(value),
            },
            CellValue::Binary { preview_hex, .. } => {
                serializer.serialize_str(&format!("0x{preview_hex}"))
            }
        }
    }
}

struct JsonRowRef<'a> {
    columns: &'a [String],
    row: &'a [CellValue],
}

impl Serialize for JsonRowRef<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let len = self.columns.len().min(self.row.len());
        let mut map = serializer.serialize_map(Some(len))?;
        for (col, val) in self.columns.iter().zip(self.row.iter()) {
            map.serialize_entry(col, &JsonCellRef(val))?;
        }
        map.end()
    }
}

/// Streaming JSON array exporter (`[\n  {...},\n  {...}\n]\n`).
pub struct JsonExporter<W: Write> {
    columns: Vec<String>,
    writer: W,
    wrote_any: bool,
}

impl<W: Write> JsonExporter<W> {
    pub fn new(columns: Vec<String>, writer: W) -> Result<Self, AppError> {
        Ok(Self {
            columns,
            writer,
            wrote_any: false,
        })
    }

    pub fn write_row(&mut self, row: &[CellValue]) -> Result<(), AppError> {
        if !self.wrote_any {
            self.writer.write_all(b"[\n  ")?;
            self.wrote_any = true;
        } else {
            self.writer.write_all(b",\n  ")?;
        }
        let mut ser = serde_json::Serializer::new(&mut self.writer);
        JsonRowRef {
            columns: &self.columns,
            row,
        }
        .serialize(&mut ser)
        .map_err(|err| AppError::Io(err.to_string()))?;
        Ok(())
    }

    pub fn finish(mut self) -> Result<W, AppError> {
        if self.wrote_any {
            self.writer.write_all(b"\n]\n")?;
        } else {
            self.writer.write_all(b"[]\n")?;
        }
        self.writer.flush()?;
        Ok(self.writer)
    }
}

/// Streaming `INSERT INTO ... VALUES (...);` exporter using dialect-quoted identifiers
/// and `sql::format_sql_literal`.
pub struct SqlInsertExporter<W: Write> {
    engine: Engine,
    qualified_table: String,
    quoted_columns_sql: Option<String>,
    col_count: usize,
    writer: W,
}

impl<W: Write> SqlInsertExporter<W> {
    pub fn new(
        engine: Engine,
        schema: Option<&str>,
        table_name: &str,
        columns: &[String],
        writer: W,
    ) -> Result<Self, AppError> {
        validate_optional_schema(schema)?;
        validate_ident("export table name", table_name)?;
        for col in columns {
            validate_ident("export column name", col)?;
        }

        let qualified_table = quote_qualified(engine, schema, table_name);
        let quoted_columns_sql = if columns.is_empty() {
            None
        } else {
            Some(
                columns
                    .iter()
                    .map(|c| quote_ident(engine, c))
                    .collect::<Vec<_>>()
                    .join(", "),
            )
        };

        Ok(Self {
            engine,
            qualified_table,
            quoted_columns_sql,
            col_count: columns.len(),
            writer,
        })
    }

    pub fn write_row(&mut self, row: &[CellValue]) -> Result<(), AppError> {
        match &self.quoted_columns_sql {
            None => match self.engine {
                Engine::Postgres | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => {
                    writeln!(
                        self.writer,
                        "INSERT INTO {} DEFAULT VALUES;",
                        self.qualified_table
                    )?;
                }
                Engine::Mysql => {
                    writeln!(
                        self.writer,
                        "INSERT INTO {} () VALUES ();",
                        self.qualified_table
                    )?;
                }
            },
            Some(cols_sql) => {
                let literals: Vec<String> = row
                    .iter()
                    .take(self.col_count)
                    .map(|cell| format_sql_literal(self.engine, cell))
                    .collect();
                writeln!(
                    self.writer,
                    "INSERT INTO {} ({cols_sql}) VALUES ({});",
                    self.qualified_table,
                    literals.join(", ")
                )?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> Result<W, AppError> {
        self.writer.flush()?;
        Ok(self.writer)
    }
}

enum AnyExporter<W: Write> {
    Csv(Box<CsvExporter<W>>),
    Json(JsonExporter<W>),
    SqlInsert(SqlInsertExporter<W>),
}

impl<W: Write> AnyExporter<W> {
    fn write_row(&mut self, row: &[CellValue]) -> Result<(), AppError> {
        match self {
            Self::Csv(e) => e.write_row(row),
            Self::Json(e) => e.write_row(row),
            Self::SqlInsert(e) => e.write_row(row),
        }
    }

    fn finish(self) -> Result<W, AppError> {
        match self {
            Self::Csv(e) => (*e).finish(),
            Self::Json(e) => e.finish(),
            Self::SqlInsert(e) => e.finish(),
        }
    }
}

/// Builds a validated, parameterized `SELECT *` statement matching `req.scope`
/// (`CurrentPage`, `Filtered`, or `FullTable`).
pub fn build_export_query(
    engine: Engine,
    req: &TableExportRequest,
) -> Result<ParameterizedQuery, AppError> {
    match req.scope {
        ExportScope::CurrentPage => build_table_select(
            engine,
            &TablePageRequest {
                schema: req.schema.clone(),
                table: req.table.clone(),
                filters: req.filters.clone(),
                raw_where: req.raw_where.clone(),
                sorts: req.sorts.clone(),
                page: req.page,
                page_size: req.page_size,
            },
        ),
        ExportScope::Filtered => {
            let mut q = build_table_select(
                engine,
                &TablePageRequest {
                    schema: req.schema.clone(),
                    table: req.table.clone(),
                    filters: req.filters.clone(),
                    raw_where: req.raw_where.clone(),
                    sorts: req.sorts.clone(),
                    page: 1,
                    page_size: 1,
                },
            )?;
            if let Some(stripped) = q.sql.strip_suffix(" LIMIT 1 OFFSET 0") {
                q.sql = stripped.to_string();
            }
            Ok(q)
        }
        ExportScope::FullTable => {
            let mut q = build_table_select(
                engine,
                &TablePageRequest {
                    schema: req.schema.clone(),
                    table: req.table.clone(),
                    filters: Vec::new(),
                    raw_where: None,
                    sorts: req.sorts.clone(),
                    page: 1,
                    page_size: 1,
                },
            )?;
            if let Some(stripped) = q.sql.strip_suffix(" LIMIT 1 OFFSET 0") {
                q.sql = stripped.to_string();
            }
            Ok(q)
        }
    }
}

/// Streams `row_iter` to `writer` in `format`, checking `cancel` and invoking `on_progress`
/// every 500 rows (plus a final completion callback).
#[allow(clippy::too_many_arguments)]
pub fn write_rows_stream<I, W, F>(
    format: ExportFormat,
    engine: Engine,
    table_name: &str,
    columns: &[String],
    row_iter: I,
    writer: W,
    cancel: &AtomicBool,
    on_progress: F,
) -> Result<ExportSummary, AppError>
where
    I: IntoIterator<Item = Result<Vec<CellValue>, AppError>>,
    W: Write,
    F: FnMut(u64),
{
    write_rows_stream_qualified(
        format,
        engine,
        None,
        table_name,
        columns,
        row_iter,
        writer,
        cancel,
        on_progress,
    )
}

/// Schema-aware variant of [`write_rows_stream`] used by table exports so `SQL INSERT`
/// qualifies `"schema"."table"` when a schema is specified.
#[allow(clippy::too_many_arguments)]
pub fn write_rows_stream_qualified<I, W, F>(
    format: ExportFormat,
    engine: Engine,
    schema: Option<&str>,
    table_name: &str,
    columns: &[String],
    row_iter: I,
    writer: W,
    cancel: &AtomicBool,
    mut on_progress: F,
) -> Result<ExportSummary, AppError>
where
    I: IntoIterator<Item = Result<Vec<CellValue>, AppError>>,
    W: Write,
    F: FnMut(u64),
{
    let started = Instant::now();
    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::QueryCancelled);
    }

    let counting = CountingWriter::new(writer);
    let mut exporter = match format {
        ExportFormat::Csv => AnyExporter::Csv(Box::new(CsvExporter::new(columns, counting)?)),
        ExportFormat::Json => AnyExporter::Json(JsonExporter::new(columns.to_vec(), counting)?),
        ExportFormat::SqlInsert => AnyExporter::SqlInsert(SqlInsertExporter::new(
            engine, schema, table_name, columns, counting,
        )?),
    };

    let mut rows_written: u64 = 0;
    for row_res in row_iter {
        if rows_written.is_multiple_of(PROGRESS_INTERVAL_ROWS) && cancel.load(Ordering::Relaxed) {
            return Err(AppError::QueryCancelled);
        }

        let row = row_res?;
        exporter.write_row(&row)?;
        rows_written += 1;

        if rows_written.is_multiple_of(PROGRESS_INTERVAL_ROWS) {
            on_progress(rows_written);
            if cancel.load(Ordering::Relaxed) {
                return Err(AppError::QueryCancelled);
            }
        }
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::QueryCancelled);
    }

    let counting = exporter.finish()?;
    if rows_written == 0 || !rows_written.is_multiple_of(PROGRESS_INTERVAL_ROWS) {
        on_progress(rows_written);
    }

    Ok(ExportSummary {
        rows_exported: rows_written,
        bytes_written: counting.bytes_written,
        dest_path: String::new(),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Publishes a complete sibling temporary file atomically after streaming succeeds.
#[allow(clippy::too_many_arguments)]
pub fn write_rows_to_path<I, F>(
    format: ExportFormat,
    engine: Engine,
    schema: Option<&str>,
    table_name: &str,
    columns: &[String],
    row_iter: I,
    dest_path: &Path,
    cancel: &AtomicBool,
    on_progress: F,
) -> Result<ExportSummary, AppError>
where
    I: IntoIterator<Item = Result<Vec<CellValue>, AppError>>,
    F: FnMut(u64),
{
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    let mut writer = BufWriter::new(temporary.as_file_mut());
    let mut summary = write_rows_stream_qualified(
        format,
        engine,
        schema,
        table_name,
        columns,
        row_iter,
        &mut writer,
        cancel,
        on_progress,
    )?;
    writer.flush()?;
    drop(writer);
    if cancel.load(Ordering::Acquire) {
        return Err(AppError::QueryCancelled);
    }
    temporary
        .persist(dest_path)
        .map_err(|err| AppError::from(err.error))?;
    summary.dest_path = dest_path.to_string_lossy().into_owned();
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::types::{ExportScope, FilterCondition, FilterOperator, SortSpec};

    fn sample_columns() -> Vec<String> {
        vec![
            "id".into(),
            "name".into(),
            "active".into(),
            "amount".into(),
            "meta".into(),
            "blob".into(),
        ]
    }

    fn sample_rows() -> Vec<Result<Vec<CellValue>, AppError>> {
        vec![
            Ok(vec![
                CellValue::Int("9007199254740993".into()),
                CellValue::text_from_str("Alice's \"Order\""),
                CellValue::Bool(true),
                CellValue::Decimal("12345678901234567890.123456".into()),
                CellValue::json_from_str(r#"{"role":"admin"}"#),
                CellValue::Binary {
                    byte_len: 2,
                    preview_hex: "cafe".into(),
                },
            ]),
            Ok(vec![
                CellValue::Int("2".into()),
                CellValue::Null,
                CellValue::Bool(false),
                CellValue::Float(42.5),
                CellValue::Temporal("2026-12-05T10:00:00Z".into()),
                CellValue::Null,
            ]),
        ]
    }

    #[test]
    fn streams_csv_json_and_dialect_sql_insert_accurately() {
        let cols = sample_columns();
        let cancel = AtomicBool::new(false);

        // CSV
        let mut csv_buf = Vec::new();
        let csv_sum = write_rows_stream(
            ExportFormat::Csv,
            Engine::Postgres,
            "order",
            &cols,
            sample_rows(),
            &mut csv_buf,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(csv_sum.rows_exported, 2);
        assert_eq!(csv_sum.bytes_written, csv_buf.len() as u64);
        let mut rdr = csv::Reader::from_reader(csv_buf.as_slice());
        assert_eq!(
            rdr.headers().unwrap().iter().collect::<Vec<_>>(),
            cols.iter().map(String::as_str).collect::<Vec<_>>()
        );
        let records: Vec<csv::StringRecord> = rdr.records().map(|r| r.unwrap()).collect();
        assert_eq!(&records[0][0], "9007199254740993");
        assert_eq!(&records[0][1], "Alice's \"Order\"");
        assert_eq!(&records[0][3], "12345678901234567890.123456");
        assert_eq!(&records[1][1], "");

        // JSON (including empty 0-row array)
        let mut empty_json = Vec::new();
        write_rows_stream(
            ExportFormat::Json,
            Engine::Sqlite,
            "order",
            &cols,
            Vec::new(),
            &mut empty_json,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(String::from_utf8(empty_json).unwrap().trim(), "[]");

        let mut json_buf = Vec::new();
        let json_sum = write_rows_stream(
            ExportFormat::Json,
            Engine::Sqlite,
            "order",
            &cols,
            sample_rows(),
            &mut json_buf,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(json_sum.rows_exported, 2);
        let parsed: Vec<serde_json::Value> = serde_json::from_slice(&json_buf).unwrap();
        assert_eq!(parsed[0]["id"].as_i64(), Some(9007199254740993));
        assert_eq!(
            parsed[0]["amount"].as_str(),
            Some("12345678901234567890.123456")
        );
        assert_eq!(parsed[0]["meta"]["role"], "admin");
        assert!(parsed[1]["name"].is_null());

        // SQL INSERT across Postgres, MySQL, and SQLite dialects (reusing sql::format_sql_literal)
        let mut pg_sql = Vec::new();
        write_rows_stream(
            ExportFormat::SqlInsert,
            Engine::Postgres,
            "order",
            &cols,
            sample_rows(),
            &mut pg_sql,
            &cancel,
            |_| {},
        )
        .unwrap();
        let pg_str = String::from_utf8(pg_sql).unwrap();
        assert!(pg_str.contains(
            r#"INSERT INTO "order" ("id", "name", "active", "amount", "meta", "blob") VALUES (9007199254740993, 'Alice''s "Order"', TRUE, 12345678901234567890.123456, '{"role":"admin"}', '\xcafe');"#
        ));

        let mut my_sql = Vec::new();
        write_rows_stream(
            ExportFormat::SqlInsert,
            Engine::Mysql,
            "order",
            &cols,
            sample_rows(),
            &mut my_sql,
            &cancel,
            |_| {},
        )
        .unwrap();
        let my_str = String::from_utf8(my_sql).unwrap();
        assert!(my_str.contains("INSERT INTO `order` (`id`, `name`"));
        assert!(my_str.contains("X'cafe'"));

        let mut sq_sql = Vec::new();
        write_rows_stream(
            ExportFormat::SqlInsert,
            Engine::Sqlite,
            "order",
            &cols,
            sample_rows(),
            &mut sq_sql,
            &cancel,
            |_| {},
        )
        .unwrap();
        let sq_str = String::from_utf8(sq_sql).unwrap();
        assert!(sq_str.contains("VALUES (9007199254740993, 'Alice''s \"Order\"', 1,"));
    }

    #[test]
    fn reports_progress_every_500_rows_and_honors_cancellation() {
        let cols = vec!["n".to_string()];
        let rows = (1..=1_250).map(|i| Ok(vec![CellValue::Int(i.to_string())]));
        let cancel = AtomicBool::new(false);
        let mut seen = Vec::new();
        let mut out = Vec::new();

        let sum = write_rows_stream(
            ExportFormat::Csv,
            Engine::Sqlite,
            "nums",
            &cols,
            rows,
            &mut out,
            &cancel,
            |n| seen.push(n),
        )
        .unwrap();
        assert_eq!(sum.rows_exported, 1_250);
        assert_eq!(seen, vec![500, 1_000, 1_250]);

        // Cancel triggered at 500-row progress callback aborts mid-stream
        let cancel_mid = Arc::new(AtomicBool::new(false));
        let cancel_trigger = cancel_mid.clone();
        let progress_mid = Arc::new(Mutex::new(Vec::new()));
        let progress_mid_clone = progress_mid.clone();
        let mut cancelled_out = Vec::new();

        let res = write_rows_stream(
            ExportFormat::Json,
            Engine::Sqlite,
            "nums",
            &cols,
            (1..=2_000).map(|i| Ok(vec![CellValue::Int(i.to_string())])),
            &mut cancelled_out,
            &cancel_mid,
            |n| {
                progress_mid_clone.lock().unwrap().push(n);
                if n >= 500 {
                    cancel_trigger.store(true, Ordering::Relaxed);
                }
            },
        );
        assert_eq!(res, Err(AppError::QueryCancelled));
        assert_eq!(*progress_mid.lock().unwrap(), vec![500]);
    }

    #[test]
    fn failed_row_preserves_destination_and_removes_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("old.csv");
        fs::write(&dest, b"old contents").unwrap();
        let rows = [
            Ok(vec![CellValue::Int("1".into())]),
            Err(AppError::Io("failed row".into())),
        ];
        assert!(write_rows_to_path(
            ExportFormat::Csv,
            Engine::Sqlite,
            None,
            "t",
            &["id".into()],
            rows,
            &dest,
            &AtomicBool::new(false),
            |_| {}
        )
        .is_err());
        assert_eq!(fs::read(&dest).unwrap(), b"old contents");
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[test]
    fn builds_export_queries_respecting_scope() {
        let base = TableExportRequest {
            schema: Some("public".into()),
            table: "order".into(),
            format: ExportFormat::Csv,
            scope: ExportScope::CurrentPage,
            filters: vec![FilterCondition {
                column: "status".into(),
                op: FilterOperator::Eq,
                value: Some("paid".into()),
            }],
            raw_where: None,
            sorts: vec![SortSpec {
                column: "id".into(),
                desc: true,
            }],
            page: 2,
            page_size: 50,
            dest_path: "/tmp/out.csv".into(),
        };

        let cur = build_export_query(Engine::Postgres, &base).unwrap();
        assert_eq!(
            cur.sql,
            r#"SELECT * FROM "public"."order" WHERE "status" = $1 ORDER BY "id" DESC LIMIT 50 OFFSET 50"#
        );
        assert_eq!(cur.params.len(), 1);

        let mut filtered_req = base.clone();
        filtered_req.scope = ExportScope::Filtered;
        let filt = build_export_query(Engine::Postgres, &filtered_req).unwrap();
        assert_eq!(
            filt.sql,
            r#"SELECT * FROM "public"."order" WHERE "status" = $1 ORDER BY "id" DESC"#
        );
        assert_eq!(filt.params.len(), 1);

        let mut full_req = base;
        full_req.scope = ExportScope::FullTable;
        let full = build_export_query(Engine::Postgres, &full_req).unwrap();
        assert_eq!(
            full.sql,
            r#"SELECT * FROM "public"."order" ORDER BY "id" DESC"#
        );
        assert!(full.params.is_empty());
    }
}
