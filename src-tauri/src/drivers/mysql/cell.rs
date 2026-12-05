use mysql_async::consts::{ColumnFlags, ColumnType::*};
use mysql_async::{Column, Row, Value};

use super::{binary_cell, json_cell, sql_error, text_cell};
use crate::error::AppError;
use crate::types::CellValue;

pub(super) fn bind(cells: &[CellValue]) -> Result<Vec<Value>, AppError> {
    cells
        .iter()
        .map(|cell| {
            Ok(match cell {
                CellValue::Null => Value::NULL,
                CellValue::Bool(value) => Value::Int(i64::from(*value)),
                CellValue::Int(value) => {
                    if let Ok(value) = value.parse::<i64>() {
                        Value::Int(value)
                    } else {
                        Value::UInt(
                            value.parse().map_err(|_| {
                                AppError::Validation("invalid MySQL integer".into())
                            })?,
                        )
                    }
                }
                CellValue::Float(value) => Value::Double(*value),
                CellValue::Temporal(value)
                | CellValue::Decimal(value)
                | CellValue::Text { value, .. }
                | CellValue::Json { value, .. } => Value::Bytes(value.as_bytes().to_vec()),
                CellValue::Binary {
                    preview_hex,
                    byte_len,
                } => {
                    if preview_hex.len() != byte_len.saturating_mul(2) {
                        return Err(AppError::Validation(
                            "binary parameter requires complete bytes".into(),
                        ));
                    }
                    Value::Bytes(
                        hex::decode(preview_hex).map_err(|_| {
                            AppError::Validation("invalid hexadecimal bytes".into())
                        })?,
                    )
                }
            })
        })
        .collect()
}

fn text(bytes: Vec<u8>) -> Result<String, AppError> {
    String::from_utf8(bytes).map_err(|err| sql_error(format!("invalid MySQL UTF-8 value: {err}")))
}

fn fraction(micros: u32, precision: u8) -> String {
    if !(1..=6).contains(&precision) {
        return String::new();
    }
    format!(".{micros:06}")[..=usize::from(precision)].to_owned()
}

fn decode(value: Value, column: &Column) -> Result<CellValue, AppError> {
    Ok(match value {
        Value::NULL => CellValue::Null,
        Value::Int(value) => CellValue::Int(value.to_string()),
        Value::UInt(value) => CellValue::Int(value.to_string()),
        Value::Float(value) => CellValue::Float(f64::from(value)),
        Value::Double(value) => CellValue::Float(value),
        Value::Date(year, month, day, hours, mins, secs, micros) => {
            let date = format!("{year:04}-{month:02}-{day:02}");
            let value = if matches!(column.column_type(), MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE) {
                date
            } else {
                format!(
                    "{date} {hours:02}:{mins:02}:{secs:02}{}",
                    fraction(micros, column.decimals())
                )
            };
            CellValue::Temporal(value)
        }
        Value::Time(negative, days, hours, mins, secs, micros) => {
            let hours = u64::from(days) * 24 + u64::from(hours);
            let sign = if negative { "-" } else { "" };
            CellValue::Temporal(format!(
                "{sign}{hours:02}:{mins:02}:{secs:02}{}",
                fraction(micros, column.decimals())
            ))
        }
        Value::Bytes(bytes) => match column.column_type() {
            MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_LONG | MYSQL_TYPE_INT24
            | MYSQL_TYPE_LONGLONG | MYSQL_TYPE_YEAR => CellValue::Int(text(bytes)?),
            MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => CellValue::Decimal(text(bytes)?),
            MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE => {
                let value = text(bytes)?;
                CellValue::Float(value.parse().map_err(|_| {
                    sql_error(format!("invalid MySQL floating-point value '{value}'"))
                })?)
            }
            MYSQL_TYPE_DATE
            | MYSQL_TYPE_NEWDATE
            | MYSQL_TYPE_TIME
            | MYSQL_TYPE_TIME2
            | MYSQL_TYPE_TIMESTAMP
            | MYSQL_TYPE_TIMESTAMP2
            | MYSQL_TYPE_DATETIME
            | MYSQL_TYPE_DATETIME2 => CellValue::Temporal(text(bytes)?),
            MYSQL_TYPE_JSON => json_cell(text(bytes)?),
            MYSQL_TYPE_BIT | MYSQL_TYPE_GEOMETRY => binary_cell(&bytes),
            _ if column.character_set() == 63
                || column.flags().contains(ColumnFlags::BINARY_FLAG) =>
            {
                // A textual column can use a binary collation. Only charset 63
                // denotes raw bytes in the MySQL protocol.
                if column.character_set() == 63 {
                    binary_cell(&bytes)
                } else {
                    text_cell(text(bytes)?)
                }
            }
            _ => text_cell(text(bytes)?),
        },
    })
}

pub(super) fn row_cells(row: Row) -> Result<Vec<CellValue>, AppError> {
    let columns = row.columns();
    row.unwrap()
        .into_iter()
        .zip(columns.iter())
        .map(|(value, column)| decode(value, column))
        .collect()
}
