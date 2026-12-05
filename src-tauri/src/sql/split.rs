use std::borrow::Cow;

use crate::types::Engine;

/// Trimmed SQL statement slice paired with its `[start_byte, end_byte)` range in the source buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqlStatementSpan {
    pub sql: String,
    pub start_byte: usize,
    pub end_byte: usize,
}

#[inline]
fn next_char_end(sql: &str, idx: usize) -> usize {
    sql.get(idx..)
        .and_then(|s| s.chars().next())
        .map_or(sql.len(), |ch| idx + ch.len_utf8())
}

#[inline]
fn is_pg_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

#[inline]
fn is_pg_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

fn match_postgres_dollar_tag(sql: &str, start: usize) -> Option<&str> {
    let bytes = sql.as_bytes();
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    if start > 0 && is_pg_ident_cont(bytes[start - 1]) {
        return None;
    }
    match bytes.get(start + 1).copied() {
        Some(b'$') => Some(&sql[start..start + 2]),
        Some(first) if is_pg_ident_start(first) => {
            let mut j = start + 2;
            while j < bytes.len() && is_pg_ident_cont(bytes[j]) {
                j += 1;
            }
            if bytes.get(j) == Some(&b'$') {
                Some(&sql[start..=j])
            } else {
                None
            }
        }
        _ => None,
    }
}

fn push_trimmed_statement(stmts: &mut Vec<SqlStatementSpan>, sql: &str, start: usize, end: usize) {
    let raw = &sql[start..end];
    let trimmed = raw.trim_end();
    if !trimmed.is_empty() {
        let end_byte = start + trimmed.len();
        stmts.push(SqlStatementSpan {
            sql: trimmed.to_string(),
            start_byte: start,
            end_byte,
        });
    }
}

fn mysql_delimiter_directive(sql: &str, start: usize) -> Option<(Cow<'_, str>, usize)> {
    let tail = &sql[start..];
    let keyword_len = if tail.as_bytes().get(..9)?.eq_ignore_ascii_case(b"delimiter") {
        9
    } else {
        return None;
    };
    let line_end = tail.find('\n').unwrap_or(tail.len());
    let arguments = tail.get(keyword_len..line_end)?;
    if !arguments.starts_with(char::is_whitespace)
        || !sql[..start]
            .rsplit('\n')
            .next()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        return None;
    }
    let argument = arguments.trim_start();
    let Some(quote @ ('\'' | '"' | '`')) = argument.chars().next() else {
        return Some((
            Cow::Borrowed(argument.split_whitespace().next()?),
            start + line_end,
        ));
    };

    let mut chars = argument[quote.len_utf8()..].chars();
    let mut delimiter = String::new();
    while let Some(ch) = chars.next() {
        if ch == quote {
            return (!delimiter.is_empty()).then_some((Cow::Owned(delimiter), start + line_end));
        }
        delimiter.push(if ch == '\\' { chars.next()? } else { ch });
    }
    None
}

/// Splits a SQL script into individual statements using a dialect-aware single-pass lexer.
///
/// Tracks single-quoted strings (`''` and MySQL `\'` / Postgres `E'...'`), double-quoted
/// identifiers, MySQL/SQLite backtick identifiers, SQLite bracket identifiers, `--` (and MySQL `#`)
/// line comments, `/* ... */` block comments (nested on Postgres), and Postgres `$tag$...$tag$`
/// dollar-quoted bodies. MySQL `DELIMITER` directives change the statement separator without
/// becoming SQL statements themselves.
pub fn split_statements(engine: Engine, sql: &str) -> Vec<SqlStatementSpan> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut stmt_start: Option<usize> = None;
    let mut stmts = Vec::new();
    let mut delimiter = Cow::Borrowed(";");

    while i < len {
        let b = bytes[i];

        if engine == Engine::Mysql && stmt_start.is_none() && matches!(b, b'd' | b'D') {
            if let Some((next_delimiter, line_end)) = mysql_delimiter_directive(sql, i) {
                delimiter = next_delimiter;
                i = line_end;
                continue;
            }
        }

        if sql[i..].starts_with(delimiter.as_ref()) {
            if let Some(start) = stmt_start.take() {
                push_trimmed_statement(&mut stmts, sql, start, i);
            }
            i += delimiter.len();
            continue;
        }

        // Skip whitespace outside/between statements; advance inside statements.
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b >= 0x80 {
            if let Some(ch) = sql[i..].chars().next() {
                if ch.is_whitespace() {
                    i += ch.len_utf8();
                    continue;
                }
            }
        }

        // Standard `--` line comment
        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            if i < len {
                i += 1;
            }
            continue;
        }

        // MySQL `#` line comment
        if engine == Engine::Mysql && b == b'#' {
            i += 1;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            if i < len {
                i += 1;
            }
            continue;
        }

        // Block comment `/* ... */` (nested on Postgres; MySQL `/*! ... */` counts as executable SQL)
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            if engine == Engine::Mysql && bytes.get(i + 2) == Some(&b'!') {
                stmt_start.get_or_insert(i);
            }
            if engine == Engine::Postgres {
                let mut depth = 1usize;
                i += 2;
                while i < len && depth > 0 {
                    if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                        depth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                        depth -= 1;
                        i += 2;
                    } else {
                        i = next_char_end(sql, i);
                    }
                }
            } else {
                i += 2;
                while i < len {
                    if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                        i += 2;
                        break;
                    }
                    i = next_char_end(sql, i);
                }
            }
            continue;
        }

        // Non-comment, non-whitespace token starts a statement if none is open.
        stmt_start.get_or_insert(i);

        // PostgreSQL `E'...'` / `e'...'` escape string literal
        if engine == Engine::Postgres
            && (b == b'E' || b == b'e')
            && bytes.get(i + 1) == Some(&b'\'')
            && (i == 0 || !is_pg_ident_cont(bytes[i - 1]))
        {
            i += 2;
            while i < len {
                if bytes[i] == b'\\' {
                    i = next_char_end(sql, i + 1);
                } else if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i = next_char_end(sql, i);
                }
            }
            continue;
        }

        // Single-quoted string literal `'...'`
        if b == b'\'' {
            let backslash_escapes = engine == Engine::Mysql;
            i += 1;
            while i < len {
                if backslash_escapes && bytes[i] == b'\\' {
                    i = next_char_end(sql, i + 1);
                } else if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i = next_char_end(sql, i);
                }
            }
            continue;
        }

        // Double-quoted identifier (or MySQL double-quoted string) `"..."`
        if b == b'"' {
            let backslash_escapes = engine == Engine::Mysql;
            i += 1;
            while i < len {
                if backslash_escapes && bytes[i] == b'\\' {
                    i = next_char_end(sql, i + 1);
                } else if bytes[i] == b'"' {
                    if bytes.get(i + 1) == Some(&b'"') {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i = next_char_end(sql, i);
                }
            }
            continue;
        }

        // Backtick-quoted identifier `` `...` `` (MySQL & SQLite)
        if matches!(engine, Engine::Mysql | Engine::Sqlite) && b == b'`' {
            i += 1;
            while i < len {
                if bytes[i] == b'`' {
                    if bytes.get(i + 1) == Some(&b'`') {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i = next_char_end(sql, i);
                }
            }
            continue;
        }

        // Bracket-quoted identifier `[...]` (SQLite)
        if engine == Engine::Sqlite && b == b'[' {
            i += 1;
            while i < len {
                if bytes[i] == b']' {
                    i += 1;
                    break;
                }
                i = next_char_end(sql, i);
            }
            continue;
        }

        // PostgreSQL dollar-quoted block `$tag$...$tag$`
        if engine == Engine::Postgres && b == b'$' {
            if let Some(tag) = match_postgres_dollar_tag(sql, i) {
                i += tag.len();
                while i < len {
                    if sql[i..].starts_with(tag) {
                        i += tag.len();
                        break;
                    }
                    i = next_char_end(sql, i);
                }
                continue;
            }
        }

        i = next_char_end(sql, i);
    }

    if let Some(start) = stmt_start {
        push_trimmed_statement(&mut stmts, sql, start, len);
    }

    stmts
}

/// Returns the statement spanning `byte_offset`, or the immediately preceding statement when
/// the cursor rests on a trailing semicolon/whitespace/comment (falling back to the first
/// statement when the cursor is in leading whitespace before it).
pub fn statement_at_offset(
    engine: Engine,
    sql: &str,
    byte_offset: usize,
) -> Option<SqlStatementSpan> {
    let stmts = split_statements(engine, sql);
    if stmts.is_empty() {
        return None;
    }

    let offset = byte_offset.min(sql.len());
    if let Some(spanning) = stmts
        .iter()
        .find(|s| s.start_byte <= offset && offset <= s.end_byte)
    {
        return Some(spanning.clone());
    }

    if let Some(prec_idx) = stmts.iter().rposition(|s| s.end_byte < offset) {
        if let Some(next_stmt) = stmts.get(prec_idx + 1) {
            let bytes = sql.as_bytes();
            let crossed_newline = bytes[stmts[prec_idx].end_byte..offset].contains(&b'\n');
            let on_next_line_indent = bytes[offset..next_stmt.start_byte]
                .iter()
                .all(|&b| b == b' ' || b == b'\t');
            if crossed_newline && on_next_line_indent {
                return Some(next_stmt.clone());
            }
        }
        return Some(stmts[prec_idx].clone());
    }

    stmts.into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Engine;

    #[test]
    fn splits_statements_across_quotes_comments_and_postgres_dollar_blocks() {
        let sql = "SELECT 'a;b', 'it''s;ok'; -- comment; ignored\n/* block ; */\nDO $body$ BEGIN PERFORM 1; END $body$; SELECT 2;";
        let stmts = split_statements(Engine::Postgres, sql);
        assert_eq!(stmts.len(), 3);
        assert!(stmts[0].sql.starts_with("SELECT 'a;b'"));
        assert!(stmts[1].sql.starts_with("DO $body$"));
        assert_eq!(stmts[2].sql, "SELECT 2");

        let offset_inside_do = sql.find("PERFORM").unwrap();
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, offset_inside_do)
                .unwrap()
                .sql,
            stmts[1].sql
        );
    }

    #[test]
    fn handles_mysql_backslash_escapes_backticks_and_hash_comments() {
        let sql =
            "SELECT 'it\\'s;ok', 'slash\\\\'; # hash ; comment\nSELECT `col;name` FROM `my``tbl`;";
        let stmts = split_statements(Engine::Mysql, sql);
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0].sql, "SELECT 'it\\'s;ok', 'slash\\\\'");
        assert_eq!(stmts[1].sql, "SELECT `col;name` FROM `my``tbl`");
    }

    #[test]
    fn keeps_mysql_routines_together_with_delimiter_directives() {
        let sql = concat!(
            "  DeLiMiTeR //\r\n",
            "CREATE PROCEDURE message() BEGIN\n",
            "  SELECT 'DELIMITER ; //'; # keep // inside this comment\n",
            "  SELECT 2;\n",
            "END//\n",
            "DELIMITER ;\n",
            "CALL message();\n",
        );
        let statements = split_statements(Engine::Mysql, sql);
        assert_eq!(statements.len(), 2);
        assert_eq!(
            statements[0].sql,
            "CREATE PROCEDURE message() BEGIN\n  SELECT 'DELIMITER ; //'; # keep // inside this comment\n  SELECT 2;\nEND"
        );
        assert_eq!(statements[1].sql, "CALL message()");
        assert_eq!(
            statement_at_offset(Engine::Mysql, sql, sql.find("SELECT 2").unwrap()),
            Some(statements[0].clone())
        );
    }

    #[test]
    fn handles_nested_block_comments_on_postgres_and_flat_on_mysql_sqlite() {
        let pg_sql = "/* outer /* nested ; comment */ still ; comment */ SELECT 1; SELECT 2";
        let pg_stmts = split_statements(Engine::Postgres, pg_sql);
        assert_eq!(pg_stmts.len(), 2);
        assert_eq!(pg_stmts[0].sql, "SELECT 1");
        assert_eq!(pg_stmts[1].sql, "SELECT 2");

        let sq_sql = "/* flat ; comment */ SELECT [a;b] FROM \"t\"\"1\";";
        let sq_stmts = split_statements(Engine::Sqlite, sq_sql);
        assert_eq!(sq_stmts.len(), 1);
        assert_eq!(sq_stmts[0].sql, "SELECT [a;b] FROM \"t\"\"1\"");
    }

    #[test]
    fn distinguishes_postgres_positional_params_and_identifiers_from_dollar_quotes() {
        let sql = "SELECT $1; DO $$ BEGIN PERFORM 1; END $$; SELECT a$b FROM t; SELECT E'a\\';b';";
        let stmts = split_statements(Engine::Postgres, sql);
        assert_eq!(stmts.len(), 4);
        assert_eq!(stmts[0].sql, "SELECT $1");
        assert_eq!(stmts[1].sql, "DO $$ BEGIN PERFORM 1; END $$");
        assert_eq!(stmts[2].sql, "SELECT a$b FROM t");
        assert_eq!(stmts[3].sql, "SELECT E'a\\';b'");
    }

    #[test]
    fn finds_statement_at_offset_inside_on_semicolon_and_trailing_whitespace() {
        let sql = "  SELECT 1;  \n  SELECT 2;   -- trailing\n";
        let stmts = split_statements(Engine::Postgres, sql);
        assert_eq!(stmts.len(), 2);
        for s in &stmts {
            assert_eq!(&sql[s.start_byte..s.end_byte], s.sql);
        }

        // Leading whitespace before first statement -> first statement
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, 0).unwrap().sql,
            "SELECT 1"
        );
        // Directly on semicolon and trailing whitespace after first statement -> first statement
        let semi_1 = sql.find(';').unwrap();
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, semi_1)
                .unwrap()
                .sql,
            "SELECT 1"
        );
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, semi_1 + 2)
                .unwrap()
                .sql,
            "SELECT 1"
        );
        // Leading indentation on the next line directly before second statement -> second statement
        let newline_pos = sql.find('\n').unwrap();
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, newline_pos + 1)
                .unwrap()
                .sql,
            "SELECT 2"
        );
        // Trailing comment / EOF -> second statement
        assert_eq!(
            statement_at_offset(Engine::Postgres, sql, sql.len())
                .unwrap()
                .sql,
            "SELECT 2"
        );
        // Comment-only / empty buffer -> None
        assert!(statement_at_offset(Engine::Postgres, " -- only comment ; ", 5).is_none());
    }
}
