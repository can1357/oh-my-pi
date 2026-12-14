//! Bounded, cycle-safe JS value pretty-printing (`inspect_value`).

use std::fmt::Write as _;

use super::{InspectBudget, own_enum_string_keys, truncate_chars};
use crate::v8_util::{
	AccessError, read_bounded_v8_string, safe_get, safe_get_key, try_stringify_bounded, try_v8,
};

const MAX_INSPECT_DEPTH: usize = 6;
const MAX_INSPECT_ITEMS: usize = 100;
const MAX_TYPED_ARRAY_PREVIEW: usize = 16;

pub(super) fn inspect_value<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	val: v8::Local<'s, v8::Value>,
	depth: usize,
	seen: &mut Vec<v8::Local<'s, v8::Object>>,
	budget: &mut InspectBudget,
) -> String {
	if scope.is_execution_terminating() {
		return String::new();
	}
	if !budget.take_node() {
		return "[Truncated]".to_string();
	}
	let char_cap = budget.remaining_chars.max(64);
	if let Some(text) = inspect_primitive(scope, val, char_cap) {
		return cap_and_charge(text, char_cap, budget);
	}
	let Ok(obj) = v8::Local::<v8::Object>::try_from(val) else {
		return cap_and_charge(read_bounded_v8_string(scope, val, char_cap), char_cap, budget);
	};
	if seen.iter().any(|prev| prev.same_value(val)) {
		return "[Circular]".to_string();
	}
	if let Some(text) = inspect_special_object(scope, val, obj, char_cap) {
		return cap_and_charge(text, char_cap, budget);
	}
	if scope.is_execution_terminating() {
		return String::new();
	}
	if depth >= MAX_INSPECT_DEPTH {
		return inspect_depth_placeholder(val);
	}

	seen.push(obj);
	let result = inspect_collection(scope, val, depth, seen, budget)
		.unwrap_or_else(|| inspect_plain_object(scope, obj, depth, seen, budget));
	seen.pop();
	result
}

fn cap_and_charge(text: String, char_cap: usize, budget: &mut InspectBudget) -> String {
	let capped = truncate_chars(text, char_cap);
	budget.charge_chars(capped.len());
	capped
}

fn inspect_primitive(
	scope: &v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	max_bytes: usize,
) -> Option<String> {
	if val.is_null() {
		return Some("null".to_string());
	}
	if val.is_undefined() {
		return Some("undefined".to_string());
	}
	if val.is_boolean() {
		return Some(
			if val.boolean_value(scope) {
				"true"
			} else {
				"false"
			}
			.to_string(),
		);
	}
	if val.is_number() {
		if let Some(n) = val.number_value(scope)
			&& n == 0.0
			&& n.is_sign_negative()
		{
			return Some("-0".to_string());
		}
		return Some(read_bounded_v8_string(scope, val, max_bytes));
	}
	if val.is_big_int() {
		return Some(format!("{}n", read_bounded_v8_string(scope, val, max_bytes)));
	}
	if let Ok(sym) = v8::Local::<v8::Symbol>::try_from(val) {
		let desc = sym.description(scope);
		return Some(if desc.is_undefined() {
			"Symbol()".to_string()
		} else {
			format!("Symbol({})", read_bounded_v8_string(scope, desc, max_bytes))
		});
	}
	if val.is_string() {
		let s = read_bounded_v8_string(scope, val, max_bytes);
		return Some(quote_js_string(&s));
	}
	if let Ok(func) = v8::Local::<v8::Function>::try_from(val) {
		let name = read_bounded_v8_string(scope, func.get_name(scope).into(), max_bytes.min(256));
		return Some(if name.is_empty() {
			"[Function (anonymous)]".to_string()
		} else {
			format!("[Function: {name}]")
		});
	}
	None
}

fn inspect_special_object(
	scope: &mut v8::PinScope<'_, '_>,
	val: v8::Local<'_, v8::Value>,
	obj: v8::Local<'_, v8::Object>,
	max_bytes: usize,
) -> Option<String> {
	if val.is_native_error() {
		if let Ok(stack_val) = safe_get_key(scope, obj, "stack")
			&& stack_val.is_string()
		{
			let stack =
				match try_v8(scope, |tc| Some(read_bounded_v8_string(tc, stack_val, max_bytes))) {
					Ok(s) => s,
					Err(AccessError::Thrown) => "[Thrown]".to_string(),
					Err(AccessError::Terminated) => return None,
				};
			if !stack.is_empty() {
				return Some(stack);
			}
		}
		if scope.is_execution_terminating() {
			return None;
		}
		return match try_v8(scope, |tc| Some(read_bounded_v8_string(tc, val, max_bytes))) {
			Ok(s) => Some(s),
			Err(AccessError::Thrown) => Some("[Thrown]".to_string()),
			Err(AccessError::Terminated) => None,
		};
	}
	if val.is_reg_exp() {
		return match try_v8(scope, |tc| Some(read_bounded_v8_string(tc, val, max_bytes))) {
			Ok(s) => Some(s),
			Err(AccessError::Thrown) => Some("[Thrown]".to_string()),
			Err(AccessError::Terminated) => None,
		};
	}
	if let Ok(date) = v8::Local::<v8::Date>::try_from(val) {
		if date.value_of().is_nan() {
			return Some("Invalid Date".to_string());
		}
		if let Some(iso) = try_stringify_bounded(scope, val, max_bytes) {
			return Some(iso.trim_matches('"').to_string());
		}
		if scope.is_execution_terminating() {
			return None;
		}
		return Some(
			try_v8(scope, |tc| Some(read_bounded_v8_string(tc, val, max_bytes))).unwrap_or_default(),
		);
	}
	if let Ok(ta) = v8::Local::<v8::TypedArray>::try_from(val) {
		let ctor =
			read_bounded_v8_string(scope, obj.get_constructor_name().into(), max_bytes.min(256));
		let len = ta.length();
		let shown = len.min(MAX_TYPED_ARRAY_PREVIEW);
		let mut out = String::with_capacity(ctor.len() + shown * 4 + 16);
		let _ = write!(out, "{ctor}({len}) [ ");
		for i in 0..shown {
			if scope.is_execution_terminating() {
				return None;
			}
			if i > 0 {
				out.push_str(", ");
			}
			match try_v8(scope, |tc| obj.get_index(tc, i as u32)) {
				Ok(v) => match try_v8(scope, |tc| Some(read_bounded_v8_string(tc, v, max_bytes))) {
					Ok(s) => out.push_str(&s),
					Err(AccessError::Thrown) => out.push_str("[Thrown]"),
					Err(AccessError::Terminated) => return None,
				},
				Err(AccessError::Thrown) => out.push_str("[Thrown]"),
				Err(AccessError::Terminated) => return None,
			}
		}
		if len > shown {
			if shown > 0 {
				out.push_str(", ");
			}
			let _ = write!(out, "... {} more", len - shown);
		}
		out.push_str(" ]");
		return Some(out);
	}
	if let Ok(view) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
		let ctor =
			read_bounded_v8_string(scope, obj.get_constructor_name().into(), max_bytes.min(256));
		return Some(format!("{ctor}({})", view.byte_length()));
	}
	if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
		return Some(format!("ArrayBuffer {{ byteLength: {} }}", ab.byte_length()));
	}
	if let Ok(sab) = v8::Local::<v8::SharedArrayBuffer>::try_from(val) {
		return Some(format!("SharedArrayBuffer {{ byteLength: {} }}", sab.byte_length()));
	}
	None
}

fn inspect_depth_placeholder(val: v8::Local<'_, v8::Value>) -> String {
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(val) {
		return format!("[Array({})]", arr.length());
	}
	if let Ok(map) = v8::Local::<v8::Map>::try_from(val) {
		return format!("[Map({})]", map.size());
	}
	if let Ok(set) = v8::Local::<v8::Set>::try_from(val) {
		return format!("[Set({})]", set.size());
	}
	"[Object]".to_string()
}

fn collect_bounded_items(
	total: usize,
	more_label: &str,
	budget: &mut InspectBudget,
	mut format_item: impl FnMut(usize, &mut InspectBudget) -> Option<String>,
) -> Vec<String> {
	let shown = total.min(MAX_INSPECT_ITEMS);
	let mut items = Vec::with_capacity(shown + usize::from(total > shown));
	for i in 0..shown {
		if budget.is_exhausted() {
			items.push("... [Truncated]".to_string());
			break;
		}
		let Some(item) = format_item(i, budget) else {
			break;
		};
		items.push(item);
	}
	if total > shown {
		items.push(format!("... {} more {more_label}", total - shown));
	}
	items
}

fn inspect_indexed_elements<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	elems: v8::Local<'s, v8::Array>,
	total: usize,
	depth: usize,
	seen: &mut Vec<v8::Local<'s, v8::Object>>,
	budget: &mut InspectBudget,
) -> Vec<String> {
	collect_bounded_items(total, "items", budget, |i, budget| {
		if scope.is_execution_terminating() {
			return None;
		}
		match try_v8(scope, |tc| elems.get_index(tc, i as u32)) {
			Ok(elem) => Some(inspect_value(scope, elem, depth + 1, seen, budget)),
			Err(AccessError::Thrown) => Some("[Thrown]".to_string()),
			Err(AccessError::Terminated) => None,
		}
	})
}

fn inspect_collection<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	val: v8::Local<'s, v8::Value>,
	depth: usize,
	seen: &mut Vec<v8::Local<'s, v8::Object>>,
	budget: &mut InspectBudget,
) -> Option<String> {
	if let Ok(arr) = v8::Local::<v8::Array>::try_from(val) {
		let items = inspect_indexed_elements(scope, arr, arr.length() as usize, depth, seen, budget);
		return Some(format_block("[", "]", &items, depth));
	}
	if let Ok(map) = v8::Local::<v8::Map>::try_from(val) {
		let size = map.size();
		let pairs = map.as_array(scope);
		let items = collect_bounded_items(size, "items", budget, |i, budget| {
			if scope.is_execution_terminating() {
				return None;
			}
			let ks = match try_v8(scope, |tc| pairs.get_index(tc, (i * 2) as u32)) {
				Ok(k) => inspect_value(scope, k, depth + 1, seen, budget),
				Err(AccessError::Thrown) => "[Thrown]".to_string(),
				Err(AccessError::Terminated) => return None,
			};
			if scope.is_execution_terminating() {
				return None;
			}
			let vs = match try_v8(scope, |tc| pairs.get_index(tc, (i * 2 + 1) as u32)) {
				Ok(v) => inspect_value(scope, v, depth + 1, seen, budget),
				Err(AccessError::Thrown) => "[Thrown]".to_string(),
				Err(AccessError::Terminated) => return None,
			};
			Some(format!("{ks} => {vs}"))
		});
		return Some(format_block(&format!("Map({size}) {{"), "}", &items, depth));
	}
	if let Ok(set) = v8::Local::<v8::Set>::try_from(val) {
		let size = set.size();
		let elems = set.as_array(scope);
		let items = inspect_indexed_elements(scope, elems, size, depth, seen, budget);
		return Some(format_block(&format!("Set({size}) {{"), "}", &items, depth));
	}
	None
}

fn inspect_plain_object<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	obj: v8::Local<'s, v8::Object>,
	depth: usize,
	seen: &mut Vec<v8::Local<'s, v8::Object>>,
	budget: &mut InspectBudget,
) -> String {
	let open = match try_v8(scope, |tc| obj.get_prototype(tc)) {
		Ok(proto) if !proto.is_null() => {
			let ctor = read_bounded_v8_string(
				scope,
				obj.get_constructor_name().into(),
				budget.remaining_chars.clamp(1, 256),
			);
			if !ctor.is_empty() && ctor != "Object" {
				format!("{ctor} {{")
			} else {
				"{".to_string()
			}
		},
		Ok(_) | Err(AccessError::Thrown) => "{".to_string(),
		Err(AccessError::Terminated) => return String::new(),
	};
	budget.charge_chars(open.len().saturating_add(1));
	let keys = match try_v8(scope, |tc| own_enum_string_keys(tc, obj)) {
		Ok(k) => k,
		Err(AccessError::Thrown) => {
			return format_block(&open, "}", &["[Thrown]".to_string()], depth);
		},
		Err(AccessError::Terminated) => return String::new(),
	};
	let items = collect_bounded_items(keys.length() as usize, "keys", budget, |i, budget| {
		if scope.is_execution_terminating() {
			return None;
		}
		let key = match try_v8(scope, |tc| keys.get_index(tc, i as u32)) {
			Ok(k) => k,
			Err(AccessError::Thrown) => return Some("[Thrown]: [Thrown]".to_string()),
			Err(AccessError::Terminated) => return None,
		};
		let key_str = match try_v8(scope, |tc| {
			Some(read_bounded_v8_string(tc, key, budget.remaining_chars.max(64)))
		}) {
			Ok(s) => s,
			Err(AccessError::Thrown) => "[Thrown]".to_string(),
			Err(AccessError::Terminated) => return None,
		};
		let formatted_key = if is_js_identifier(&key_str) {
			key_str
		} else {
			quote_js_string(&key_str)
		};
		budget.charge_chars(formatted_key.len().saturating_add(2));
		let val_str = match safe_get(scope, obj, key) {
			Ok(v) => inspect_value(scope, v, depth + 1, seen, budget),
			Err(AccessError::Thrown) => "[Thrown]".to_string(),
			Err(AccessError::Terminated) => return None,
		};
		Some(format!("{formatted_key}: {val_str}"))
	});
	format_block(&open, "}", &items, depth)
}

fn quote_js_string(s: &str) -> String {
	use std::fmt::Write as _;
	let mut out = String::with_capacity(s.len() + 2);
	out.push('"');
	for ch in s.chars() {
		match ch {
			'"' => out.push_str("\\\""),
			'\\' => out.push_str("\\\\"),
			'\n' => out.push_str("\\n"),
			'\r' => out.push_str("\\r"),
			'\t' => out.push_str("\\t"),
			'\x08' => out.push_str("\\b"),
			'\x0c' => out.push_str("\\f"),
			c if c.is_ascii_control() => {
				let _ = write!(out, "\\u{:04x}", c as u32);
			},
			c => out.push(c),
		}
	}
	out.push('"');
	out
}

fn format_block(open: &str, close: &str, items: &[String], depth: usize) -> String {
	if items.is_empty() {
		return format!("{open}{close}");
	}
	let single_len: usize = open.len()
		+ close.len()
		+ 2
		+ items.iter().map(String::len).sum::<usize>()
		+ items.len().saturating_sub(1) * 2;
	if single_len <= 120 && items.iter().all(|item| !item.contains('\n')) {
		let mut out = String::with_capacity(single_len);
		out.push_str(open);
		out.push(' ');
		for (idx, item) in items.iter().enumerate() {
			if idx > 0 {
				out.push_str(", ");
			}
			out.push_str(item);
		}
		out.push(' ');
		out.push_str(close);
		return out;
	}
	let item_indent = (depth + 1) * 2;
	let close_indent = depth * 2;
	let approx = single_len + items.len() * (item_indent + 2) + close_indent + 2;
	let mut out = String::with_capacity(approx);
	out.push_str(open);
	out.push('\n');
	for (idx, item) in items.iter().enumerate() {
		if idx > 0 {
			out.push_str(",\n");
		}
		out.extend(std::iter::repeat_n(' ', item_indent));
		out.push_str(item);
	}
	out.push('\n');
	out.extend(std::iter::repeat_n(' ', close_indent));
	out.push_str(close);
	out
}

fn is_js_identifier(s: &str) -> bool {
	let mut chars = s.chars();
	let Some(first) = chars.next() else {
		return false;
	};
	(first.is_ascii_alphabetic() || first == '_' || first == '$')
		&& chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}
