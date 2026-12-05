use std::fmt::Write;

use bytes::{Buf, BytesMut};
use tokio_postgres::types::{Format, FromSql, IsNull, Kind, ToSql, Type};
use tokio_postgres::Row;

use super::{binary_cell, json_cell, map_error, sql_error, text_cell};
use crate::error::AppError;
use crate::types::CellValue;

type CodecError = Box<dyn std::error::Error + Sync + Send>;

#[derive(Debug)]
pub(super) struct Param<'a>(pub &'a CellValue);

impl ToSql for Param<'_> {
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, CodecError> {
        match self.0 {
            CellValue::Null => return Ok(IsNull::Yes),
            CellValue::Bool(value) => {
                out.extend_from_slice(if *value { b"true" } else { b"false" })
            }
            CellValue::Text { value, .. }
            | CellValue::Json { value, .. }
            | CellValue::Temporal(value)
            | CellValue::Int(value)
            | CellValue::Decimal(value) => {
                out.extend_from_slice(value.as_bytes());
            }
            CellValue::Float(value) => out.extend_from_slice(value.to_string().as_bytes()),
            CellValue::Binary {
                byte_len,
                preview_hex,
            } => {
                if preview_hex.len() != byte_len.saturating_mul(2)
                    || !preview_hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                {
                    return Err("binary parameter requires complete hexadecimal bytes".into());
                }
                out.extend_from_slice(b"\\x");
                out.extend_from_slice(preview_hex.as_bytes());
            }
        }
        Ok(IsNull::No)
    }

    fn accepts(_: &Type) -> bool {
        true
    }

    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }

    tokio_postgres::types::to_sql_checked!();
}

struct RawCell<'a>(&'a [u8]);

impl<'a> FromSql<'a> for RawCell<'a> {
    fn from_sql(_: &Type, bytes: &'a [u8]) -> Result<Self, CodecError> {
        Ok(Self(bytes))
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

/// PostgreSQL NUMERIC stores a signed sequence of base-10000 digits.
fn numeric(mut bytes: &[u8]) -> Result<String, CodecError> {
    if bytes.len() < 8 {
        return Err("invalid PostgreSQL NUMERIC header".into());
    }
    let ndigits = usize::from(bytes.get_u16());
    let weight = i32::from(bytes.get_i16());
    let sign = bytes.get_u16();
    let scale = usize::from(bytes.get_u16());
    let special = match sign {
        0xC000 => Some("NaN"),
        0xD000 => Some("Infinity"),
        0xF000 => Some("-Infinity"),
        _ => None,
    };
    if let Some(special) = special {
        return Ok(special.into());
    }
    if bytes.len() != ndigits * 2 || !matches!(sign, 0x0000 | 0x4000) {
        return Err("invalid PostgreSQL NUMERIC payload".into());
    }
    let group_at = |position: i32| {
        usize::try_from(weight - position)
            .ok()
            .filter(|&idx| idx < ndigits)
            .map(|idx| u16::from_be_bytes([bytes[2 * idx], bytes[2 * idx + 1]]))
            .unwrap_or_default()
    };
    let mut value = String::new();
    if sign == 0x4000 {
        value.push('-');
    }
    let top = weight.max(0);
    write!(value, "{}", group_at(top))?;
    for position in (0..top).rev() {
        write!(value, "{:04}", group_at(position))?;
    }
    if scale != 0 {
        value.push('.');
        let whole_len = value.len();
        for idx in 1..=scale.div_ceil(4) {
            write!(value, "{:04}", group_at(-(idx as i32)))?;
        }
        value.truncate(whole_len + scale);
    }
    Ok(value)
}

fn pg_float(value: f64) -> CellValue {
    if value.is_finite() {
        CellValue::Float(value)
    } else {
        CellValue::Decimal(value.to_string())
    }
}

fn base_type(mut ty: &Type) -> &Type {
    while let Kind::Domain(base) = ty.kind() {
        ty = base;
    }
    ty
}

fn render<'a, T: FromSql<'a> + ToString>(ty: &Type, bytes: &'a [u8]) -> Result<String, CodecError> {
    T::from_sql(ty, bytes).map(|value| value.to_string())
}

fn temporal(ty: &Type, bytes: &[u8]) -> Result<String, CodecError> {
    use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};

    if ty == &Type::DATE && matches!(bytes, [0x7f, 0xff, 0xff, 0xff] | [0x80, 0, 0, 0])
        || matches!(*ty, Type::TIMESTAMP | Type::TIMESTAMPTZ)
            && matches!(
                bytes,
                [0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] | [0x80, 0, 0, 0, 0, 0, 0, 0]
            )
    {
        return Ok(if bytes[0] == 0x80 {
            "-infinity"
        } else {
            "infinity"
        }
        .into());
    }
    match *ty {
        Type::DATE => render::<NaiveDate>(ty, bytes),
        Type::TIME if bytes == 86_400_000_000i64.to_be_bytes() => Ok("24:00:00".into()),
        Type::TIME => render::<NaiveTime>(ty, bytes),
        Type::TIMESTAMP => render::<NaiveDateTime>(ty, bytes),
        Type::TIMESTAMPTZ => DateTime::<Utc>::from_sql(ty, bytes).map(|time| time.to_rfc3339()),
        Type::TIMETZ if bytes.len() == 12 => {
            let mut bytes = bytes;
            let micros = bytes.get_i64();
            let offset = -i64::from(bytes.get_i32());
            let time = temporal(&Type::TIME, &micros.to_be_bytes())?;
            let seconds = offset.abs();
            Ok(format!(
                "{time}{}{:02}:{:02}:{:02}",
                if offset < 0 { '-' } else { '+' },
                seconds / 3600,
                seconds / 60 % 60,
                seconds % 60
            ))
        }
        Type::INTERVAL if bytes.len() == 16 => {
            let mut bytes = bytes;
            let micros = bytes.get_i64();
            let days = bytes.get_i32();
            let months = bytes.get_i32();
            Ok(format!("{months} months {days} days {micros} microseconds"))
        }
        _ => Err("invalid PostgreSQL temporal payload".into()),
    }
}

fn decode(ty: &Type, value: &[u8]) -> Result<CellValue, CodecError> {
    let ty = base_type(ty);
    Ok(match *ty {
        Type::BOOL => CellValue::Bool(bool::from_sql(ty, value)?),
        Type::INT2 => CellValue::Int(render::<i16>(ty, value)?),
        Type::INT4 => CellValue::Int(render::<i32>(ty, value)?),
        Type::INT8 => CellValue::Int(render::<i64>(ty, value)?),
        Type::OID => CellValue::Int(render::<u32>(ty, value)?),
        Type::FLOAT4 => pg_float(f64::from(f32::from_sql(ty, value)?)),
        Type::FLOAT8 => pg_float(f64::from_sql(ty, value)?),
        Type::NUMERIC => CellValue::Decimal(numeric(value)?),
        Type::JSON => json_cell(std::str::from_utf8(value)?.to_owned()),
        Type::JSONB if value.first() == Some(&1) => {
            json_cell(std::str::from_utf8(&value[1..])?.to_owned())
        }
        Type::BYTEA => binary_cell(value),
        Type::DATE
        | Type::TIME
        | Type::TIMESTAMP
        | Type::TIMESTAMPTZ
        | Type::TIMETZ
        | Type::INTERVAL => CellValue::Temporal(temporal(ty, value)?),
        Type::UUID => text_cell(render::<uuid::Uuid>(ty, value)?),
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME | Type::UNKNOWN => {
            text_cell(std::str::from_utf8(value)?.to_owned())
        }
        _ if matches!(ty.kind(), Kind::Enum(_)) || ty.name() == "citext" => {
            text_cell(std::str::from_utf8(value)?.to_owned())
        }
        _ => binary_cell(value),
    })
}

pub(super) fn row_cell(row: &Row, index: usize) -> Result<CellValue, AppError> {
    let ty = row.columns()[index].type_();
    let value = row
        .try_get::<_, Option<RawCell<'_>>>(index)
        .map_err(map_error)?;
    value
        .map(|value| {
            decode(ty, value.0).map_err(|err| {
                sql_error(format!("could not decode PostgreSQL {}: {err}", ty.name()))
            })
        })
        .unwrap_or(Ok(CellValue::Null))
}

pub(super) fn row_cells(row: &Row) -> Result<Vec<CellValue>, AppError> {
    (0..row.len()).map(|index| row_cell(row, index)).collect()
}
