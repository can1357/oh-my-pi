//! Guest console output formatting, `InspectBudget`, and dispatch to
//! `inspect`, `table`, and `display` submodules.

mod display;
mod inspect;
mod table;

use std::{fmt::Write as _, sync::Arc};

use display::{
	JSON_VIEW_MIN_CHARS, MAX_JSON_VIEW_BYTES, PendingDisplay, is_plain_structure, try_extract_image,
	try_json_text_view, try_v8_json_view,
};
use inspect::inspect_value;
pub use table::emit_table;

use crate::{
	protocol::V8Outbound,
	state::{RunControl, bridge_state, emit_active_outbound, with_formatting_guard},
	v8_util::{read_bounded_v8_string, read_short_v8_utf8},
};

const MAX_TEXT_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_CONSOLE_IMAGES: usize = 8;
const MAX_CONSOLE_IMAGE_ATTEMPTS: usize = 16;
const MAX_CONSOLE_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_CONSOLE_JSON_VIEWS: usize = 8;
const MAX_CONSOLE_JSON_VIEW_BYTES: usize = 512 * 1024;
const MAX_INSPECT_NODES: usize = 10_000;
const MAX_INSPECT_CHARS: usize = 256 * 1024;
struct InspectBudget {
	remaining_nodes: usize,
	remaining_chars: usize,
	control:         Arc<RunControl>,
}

impl InspectBudget {
	fn new(scope: &v8::PinScope<'_, '_>) -> Self {
		Self::with_limits(scope, MAX_INSPECT_NODES, MAX_INSPECT_CHARS)
	}

	fn with_limits(scope: &v8::PinScope<'_, '_>, max_nodes: usize, max_chars: usize) -> Self {
		Self {
			remaining_nodes: max_nodes,
			remaining_chars: max_chars,
			control:         bridge_state(scope).control(),
		}
	}

	fn take_node(&mut self) -> bool {
		if self.remaining_nodes == 0
			|| self.remaining_chars == 0
			|| self.control.is_cancelled()
			|| self.control.is_heap_limit_exceeded()
		{
			return false;
		}
		self.remaining_nodes -= 1;
		true
	}

	const fn charge_chars(&mut self, bytes: usize) {
		self.remaining_chars = self.remaining_chars.saturating_sub(bytes);
	}

	const fn is_exhausted(&self) -> bool {
		self.remaining_nodes == 0 || self.remaining_chars == 0
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleLevel {
	Log,
	Warn,
	Error,
}

impl ConsoleLevel {
	pub fn from_v8(scope: &v8::PinScope<'_, '_>, val: v8::Local<'_, v8::Value>) -> Self {
		let mut buf = [0u8; 8];
		match read_short_v8_utf8(scope, val, &mut buf) {
			Some(b"error") => Self::Error,
			Some(b"warn") => Self::Warn,
			_ => Self::Log,
		}
	}

	const fn prefix(self) -> &'static str {
		match self {
			Self::Log => "",
			Self::Warn => "[warn] ",
			Self::Error => "[error] ",
		}
	}
}

pub fn emit_console_args<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	level: ConsoleLevel,
	values: &[v8::Local<'s, v8::Value>],
) {
	let _ = with_formatting_guard(scope, |scope| {
		emit_console_args_inner(scope, level, values);
	});
}

fn emit_console_args_inner<'s>(
	scope: &mut v8::PinScope<'s, '_>,
	level: ConsoleLevel,
	values: &[v8::Local<'s, v8::Value>],
) {
	let mut line = String::from(level.prefix());
	let mut displays = Vec::new();
	let mut seen = Vec::new();
	let mut budget = InspectBudget::new(scope);
	let mut image_count = 0usize;
	let mut image_attempts = 0usize;
	let mut image_bytes = 0usize;
	let mut json_view_count = 0usize;
	let mut json_view_bytes = 0usize;

	for (idx, &arg) in values.iter().enumerate() {
		if scope.is_execution_terminating() {
			return;
		}
		if idx > 0 {
			line.push(' ');
			budget.charge_chars(1);
		}
		if budget.is_exhausted() {
			line.push_str("...[truncated]");
			break;
		}
		if arg.is_string() {
			if !budget.take_node() {
				line.push_str("...[truncated]");
				break;
			}
			let text = read_bounded_v8_string(scope, arg, budget.remaining_chars.max(64));
			budget.charge_chars(text.len());
			if !budget.is_exhausted()
				&& json_view_count < MAX_CONSOLE_JSON_VIEWS
				&& json_view_bytes < MAX_CONSOLE_JSON_VIEW_BYTES
				&& let Some(value) = try_json_text_view(&text)
			{
				let view_bytes = text.len().saturating_add(value.as_str().len());
				if json_view_bytes.saturating_add(view_bytes) <= MAX_CONSOLE_JSON_VIEW_BYTES {
					json_view_count += 1;
					json_view_bytes = json_view_bytes.saturating_add(view_bytes);
					budget.charge_chars(value.as_str().len());
					displays.push(PendingDisplay::JsonView { text: text.clone(), value });
				}
			}
			line.push_str(&text);
			continue;
		}
		if image_count < MAX_CONSOLE_IMAGES
			&& image_attempts < MAX_CONSOLE_IMAGE_ATTEMPTS
			&& image_bytes < MAX_CONSOLE_IMAGE_BYTES
			&& arg.is_object()
			&& !arg.is_array()
			&& !arg.is_function()
		{
			let remaining_image_bytes = MAX_CONSOLE_IMAGE_BYTES.saturating_sub(image_bytes);
			if let Some((mime_type, data)) = try_extract_image(scope, arg, remaining_image_bytes) {
				image_attempts += 1;
				if image_bytes.saturating_add(data.len()) <= MAX_CONSOLE_IMAGE_BYTES {
					image_count += 1;
					image_bytes = image_bytes.saturating_add(data.len());
					let before = line.len();
					let _ = write!(line, "<image {mime_type}>");
					budget.charge_chars(line.len() - before);
					displays.push(PendingDisplay::Image { data, mime_type });
					continue;
				}
			} else if scope.is_execution_terminating() {
				return;
			}
		}
		seen.clear();
		let text = inspect_value(scope, arg, 0, &mut seen, &mut budget);
		if !budget.is_exhausted()
			&& json_view_count < MAX_CONSOLE_JSON_VIEWS
			&& json_view_bytes < MAX_CONSOLE_JSON_VIEW_BYTES
			&& text.len() <= MAX_JSON_VIEW_BYTES
			&& let Ok(obj) = v8::Local::<v8::Object>::try_from(arg)
			&& is_plain_structure(scope, obj)
			&& (text.len() > JSON_VIEW_MIN_CHARS || text.contains('\n'))
			&& let Some(value) = try_v8_json_view(scope, arg)
		{
			let view_bytes = text.len().saturating_add(value.as_str().len());
			if json_view_bytes.saturating_add(view_bytes) <= MAX_CONSOLE_JSON_VIEW_BYTES {
				json_view_count += 1;
				json_view_bytes = json_view_bytes.saturating_add(view_bytes);
				budget.charge_chars(value.as_str().len());
				displays.push(PendingDisplay::JsonView { text: text.clone(), value });
			}
		}
		line.push_str(&text);
	}

	if scope.is_execution_terminating() {
		return;
	}
	if !line.ends_with('\n') {
		line.push('\n');
	}
	emit_text_chunked(scope, line);

	for display in displays {
		match display {
			PendingDisplay::Image { data, mime_type } => {
				emit_active_outbound(scope, |run_id| V8Outbound::Image { run_id, data, mime_type });
			},
			PendingDisplay::JsonView { text, value } => {
				emit_active_outbound(scope, |run_id| V8Outbound::JsonView { run_id, text, value });
			},
		}
	}
}

fn emit_text_chunked(scope: &mut v8::PinScope<'_, '_>, text: String) {
	if text.len() <= MAX_TEXT_CHUNK_BYTES {
		emit_active_outbound(scope, |run_id| V8Outbound::Text { run_id, chunk: text });
		return;
	}
	let mut start = 0;
	while start < text.len() {
		let mut end = (start + MAX_TEXT_CHUNK_BYTES).min(text.len());
		while end > start && !text.is_char_boundary(end) {
			end -= 1;
		}
		if end == start {
			end = text.len();
		}
		let chunk = text[start..end].to_string();
		emit_active_outbound(scope, |run_id| V8Outbound::Text { run_id, chunk });
		start = end;
	}
}

fn own_enum_string_keys<'s>(
	scope: &v8::PinScope<'s, '_>,
	obj: v8::Local<'_, v8::Object>,
) -> Option<v8::Local<'s, v8::Array>> {
	obj.get_own_property_names(scope, v8::GetPropertyNamesArgs {
		key_conversion: v8::KeyConversionMode::ConvertToString,
		..Default::default()
	})
}

fn truncate_chars(mut text: String, max_chars: usize) -> String {
	if text.len() <= max_chars {
		return text;
	}
	if let Some((byte_idx, _)) = text.char_indices().nth(max_chars) {
		text.truncate(byte_idx);
		text.push('…');
	}
	text
}
