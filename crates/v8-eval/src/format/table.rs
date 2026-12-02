//! Tabular projection (`console.table`) into bounded `V8Outbound::Table`
//! frames.

use super::{
	ConsoleLevel, InspectBudget, MAX_INSPECT_NODES, emit_console_args, emit_text_chunked,
	inspect::inspect_value, own_enum_string_keys, truncate_chars,
};
use crate::{
	protocol::V8Outbound,
	state::{emit_active_outbound, with_formatting_guard},
	v8_util::{AccessError, read_bounded_v8_string, safe_get, try_v8},
};

const MAX_TABLE_ROWS: usize = 500;
const MAX_TABLE_COLS: usize = 64;
const MAX_TABLE_CELL_CHARS: usize = 1024;
const MAX_TABLE_TOTAL_BYTES: usize = 512 * 1024;

pub fn emit_table<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	data: v8::Local<'s, v8::Value>,
	columns_filter: Option<v8::Local<'s, v8::Value>>,
) {
	if !data.is_object() || data.is_function() {
		emit_console_args(scope, ConsoleLevel::Log, &[data]);
		return;
	}
	let _ = with_formatting_guard(scope, |scope| {
		let entries = collect_table_entries(scope, data);
		if scope.is_execution_terminating() {
			return;
		}
		if entries.is_empty() {
			emit_text_chunked(scope, "(empty)\n".to_string());
			return;
		}

		let (cols, primitive_mode) = resolve_table_columns(scope, &entries, columns_filter);
		if scope.is_execution_terminating() {
			return;
		}
		let rows = build_table_rows(scope, entries, &cols, primitive_mode);
		if scope.is_execution_terminating() {
			return;
		}
		let mut heads = Vec::with_capacity(cols.len() + 1);
		heads.push("(index)".to_string());
		heads.extend(cols);
		emit_active_outbound(scope, |run_id| V8Outbound::Table { run_id, heads, rows });
	});
}

fn collect_table_entries<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	data: v8::Local<'s, v8::Value>,
) -> Vec<(String, v8::Local<'s, v8::Value>)> {
	let mut entries = Vec::new();
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(data) {
		let len = (arr.length() as usize).min(MAX_TABLE_ROWS);
		entries.reserve(len);
		for i in 0..len {
			if scope.is_execution_terminating() {
				return entries;
			}
			let val = match try_v8(scope, |tc| arr.get_index(tc, i as u32)) {
				Ok(v) => v,
				Err(AccessError::Thrown) => v8::undefined(scope).into(),
				Err(AccessError::Terminated) => return entries,
			};
			entries.push((i.to_string(), val));
		}
	} else if let Ok(obj) = v8::Local::<v8::Object>::try_from(data)
		&& let Ok(keys) = try_v8(scope, |tc| own_enum_string_keys(tc, obj))
	{
		let len = (keys.length() as usize).min(MAX_TABLE_ROWS);
		entries.reserve(len);
		for i in 0..len {
			if scope.is_execution_terminating() {
				return entries;
			}
			let key = match try_v8(scope, |tc| keys.get_index(tc, i as u32)) {
				Ok(k) => k,
				Err(AccessError::Thrown) => continue,
				Err(AccessError::Terminated) => return entries,
			};
			let key_str = read_bounded_v8_string(scope, key, MAX_TABLE_CELL_CHARS);
			let val = match safe_get(scope, obj, key) {
				Ok(v) => v,
				Err(AccessError::Thrown) => v8::undefined(scope).into(),
				Err(AccessError::Terminated) => return entries,
			};
			entries.push((key_str, val));
		}
	}
	entries
}

fn resolve_table_columns(
	scope: &mut v8::PinScope<'_, '_>,
	entries: &[(String, v8::Local<'_, v8::Value>)],
	columns_filter: Option<v8::Local<'_, v8::Value>>,
) -> (Vec<String>, bool) {
	if let Some(filter_val) = columns_filter
		&& let Ok(filter_arr) = v8::Local::<v8::Array>::try_from(filter_val)
	{
		let filter_len = (filter_arr.length() as usize).min(MAX_TABLE_COLS);
		let mut out = Vec::with_capacity(filter_len);
		for i in 0..filter_len {
			if scope.is_execution_terminating() {
				return (out, false);
			}
			let Ok(item) = try_v8(scope, |tc| filter_arr.get_index(tc, i as u32)) else {
				if scope.is_execution_terminating() {
					return (out, false);
				}
				continue;
			};
			out.push(read_bounded_v8_string(scope, item, MAX_TABLE_CELL_CHARS));
		}
		return (out, false);
	}

	let mut col_names: Vec<String> = Vec::new();
	let mut has_primitives = false;
	for (_, row) in entries {
		if scope.is_execution_terminating() {
			break;
		}
		if let Ok(arr) = v8::Local::<v8::Array>::try_from(*row) {
			let arr_len = (arr.length() as usize).min(MAX_TABLE_COLS);
			for i in 0..arr_len {
				if col_names.len() >= MAX_TABLE_COLS {
					break;
				}
				push_unique(&mut col_names, i.to_string());
			}
		} else if row.is_object()
			&& !row.is_function()
			&& let Ok(obj) = v8::Local::<v8::Object>::try_from(*row)
			&& let Ok(keys) = try_v8(scope, |tc| own_enum_string_keys(tc, obj))
		{
			let key_len = (keys.length() as usize).min(MAX_TABLE_COLS);
			for i in 0..key_len {
				if col_names.len() >= MAX_TABLE_COLS || scope.is_execution_terminating() {
					break;
				}
				if let Ok(key) = try_v8(scope, |tc| keys.get_index(tc, i as u32)) {
					let col = read_bounded_v8_string(scope, key, MAX_TABLE_CELL_CHARS);
					push_unique(&mut col_names, col);
				}
			}
		} else {
			has_primitives = true;
		}
	}

	let cols = if has_primitives && col_names.is_empty() {
		vec!["Values".to_string()]
	} else {
		col_names
	};
	let primitive_mode =
		has_primitives && cols.len() == 1 && cols[0] == "Values" && columns_filter.is_none();
	(cols, primitive_mode)
}

fn build_table_rows<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	entries: Vec<(String, v8::Local<'s, v8::Value>)>,
	cols: &[String],
	primitive_mode: bool,
) -> Vec<Vec<String>> {
	let mut seen = Vec::new();
	let mut rows = Vec::with_capacity(entries.len());
	let mut budget = InspectBudget::with_limits(scope, MAX_INSPECT_NODES * 4, MAX_TABLE_TOTAL_BYTES);
	for (idx, row_val) in entries {
		if budget.is_exhausted() || scope.is_execution_terminating() {
			break;
		}
		let mut cells = Vec::with_capacity(cols.len() + 1);
		let capped_idx = truncate_chars(idx, MAX_TABLE_CELL_CHARS);
		budget.charge_chars(capped_idx.len());
		cells.push(capped_idx);
		if primitive_mode {
			seen.clear();
			let cell = truncate_chars(
				inspect_value(scope, row_val, 1, &mut seen, &mut budget),
				MAX_TABLE_CELL_CHARS,
			);
			cells.push(cell);
		} else {
			let row_obj = (row_val.is_object() && !row_val.is_function())
				.then(|| v8::Local::<v8::Object>::try_from(row_val).ok())
				.flatten();
			for col in cols {
				if scope.is_execution_terminating() {
					return rows;
				}
				let cell = format_table_cell(scope, row_obj, col, &mut seen, &mut budget);
				cells.push(cell);
			}
		}
		rows.push(cells);
	}
	rows
}

fn format_table_cell<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	row_obj: Option<v8::Local<'s, v8::Object>>,
	col: &str,
	seen: &mut Vec<v8::Local<'s, v8::Object>>,
	budget: &mut InspectBudget,
) -> String {
	if budget.is_exhausted() || scope.is_execution_terminating() {
		return String::new();
	}
	let Some(obj) = row_obj else {
		return String::new();
	};
	let Some(key) = v8::String::new(scope, col) else {
		return String::new();
	};
	let has_own = try_v8(scope, |tc| obj.has_own_property(tc, key.into())).unwrap_or(false);
	if !has_own {
		return String::new();
	}
	match safe_get(scope, obj, key.into()) {
		Ok(v) => {
			seen.clear();
			truncate_chars(inspect_value(scope, v, 1, seen, budget), MAX_TABLE_CELL_CHARS)
		},
		Err(AccessError::Thrown) => "[Thrown]".to_string(),
		Err(AccessError::Terminated) => String::new(),
	}
}

fn push_unique(list: &mut Vec<String>, item: String) {
	if !list.contains(&item) {
		list.push(item);
	}
}
