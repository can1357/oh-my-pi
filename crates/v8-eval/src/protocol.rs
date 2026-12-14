//! Line-delimited JSON protocol frames exchanged between the `omp` host and
//! the sandboxed `omp-v8-eval` worker over stdio.

use std::{
	fmt,
	io::{self, BufRead, Read, Write},
};

use serde::{Deserialize, Serialize};

pub const MAX_INBOUND_LINE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_OUTBOUND_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_BRIDGE_PAYLOAD_BYTES: usize = 15 * 1024 * 1024;

/// Opaque validated JSON slice/buffer for zero-copy passthrough on the wire,
/// keeping `serde_json::value::RawValue` confined to `protocol`.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(transparent)]
pub struct RawJson(Box<serde_json::value::RawValue>);

impl RawJson {
	pub fn empty_object() -> Self {
		Self(serde_json::value::RawValue::from_string("{}".to_string()).expect("valid empty JSON"))
	}

	#[cfg(test)]
	pub fn parse(text: &str) -> Option<Self> {
		serde_json::from_str::<Box<serde_json::value::RawValue>>(text)
			.ok()
			.map(Self)
	}

	pub fn from_string(raw: String) -> Result<Self, String> {
		serde_json::value::RawValue::from_string(raw)
			.map(Self)
			.map_err(|err| format!("Failed to parse serialized JSON: {err}"))
	}

	pub fn as_str(&self) -> &str {
		self.0.get()
	}
}

#[derive(Debug, Deserialize)]
pub struct ModuleBundlePayload {
	pub entry:   String,
	pub modules: Vec<ModuleBundleEntry>,
}

#[derive(Debug, Deserialize)]
pub struct ModuleBundleEntry {
	pub key:    String,
	pub source: String,
}

pub fn parse_module_bundle(json: &str) -> Option<ModuleBundlePayload> {
	serde_json::from_str(json).ok()
}

#[derive(Debug)]
pub struct RunRequest {
	pub run_id:                String,
	pub code:                  String,
	pub filename:              String,
	pub suppress_final_expr:   bool,
	pub emit_completion_value: bool,
	pub preludes:              Option<RawJson>,
}

#[derive(Debug)]
pub enum V8Inbound {
	Run(RunRequest),
	ToolReply { id: String, ok: bool, value: Option<RawJson>, error: Option<V8ErrorPayload> },
	Cancel { run_id: String },
	Close,
}

// Flat wire frame so serde_json deserializes `RawJson` directly without
// buffering through an internally-tagged enum's intermediate `Content` value.
#[derive(Deserialize)]
struct RawInboundFrame {
	r#type:                String,
	run_id:                Option<String>,
	code:                  Option<String>,
	filename:              Option<String>,
	#[serde(default)]
	suppress_final_expr:   bool,
	#[serde(default)]
	emit_completion_value: bool,
	preludes:              Option<RawJson>,
	id:                    Option<String>,
	ok:                    Option<bool>,
	value:                 Option<RawJson>,
	error:                 Option<V8ErrorPayload>,
}

impl RawInboundFrame {
	fn into_inbound(self) -> Result<V8Inbound, &'static str> {
		match self.r#type.as_str() {
			"Run" => Ok(V8Inbound::Run(RunRequest {
				run_id:                self.run_id.ok_or("missing field `run_id`")?,
				code:                  self.code.ok_or("missing field `code`")?,
				filename:              self.filename.ok_or("missing field `filename`")?,
				suppress_final_expr:   self.suppress_final_expr,
				emit_completion_value: self.emit_completion_value,
				preludes:              self.preludes,
			})),
			"ToolReply" => Ok(V8Inbound::ToolReply {
				id:    self.id.ok_or("missing field `id`")?,
				ok:    self.ok.ok_or("missing field `ok`")?,
				value: self.value,
				error: self.error,
			}),
			"Cancel" => Ok(V8Inbound::Cancel { run_id: self.run_id.ok_or("missing field `run_id`")? }),
			"Close" => Ok(V8Inbound::Close),
			_ => Err("unknown inbound frame `type`"),
		}
	}
}

#[derive(Debug, Clone, Serialize)]
pub struct ReadOptions {
	#[serde(skip_serializing_if = "Option::is_none")]
	pub offset: Option<u64>,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub limit:  Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum WriteEncoding {
	Utf8,
	Base64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "op")]
pub enum BridgeOp {
	Tool {
		name: String,
		args: RawJson,
	},
	Read {
		path:    String,
		#[serde(skip_serializing_if = "Option::is_none")]
		options: Option<ReadOptions>,
	},
	Write {
		path:     String,
		data:     String,
		encoding: WriteEncoding,
	},
	LoadModule {
		specifier: String,
		referrer:  String,
	},
}

pub const V8_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum V8Outbound {
	Ready {
		protocol_version: u32,
		sandboxed:        bool,
	},
	Text {
		run_id: String,
		chunk:  String,
	},
	Image {
		run_id:    String,
		data:      String,
		mime_type: String,
	},
	Table {
		run_id: String,
		heads:  Vec<String>,
		rows:   Vec<Vec<String>>,
	},
	JsonView {
		run_id: String,
		text:   String,
		value:  RawJson,
	},
	Status {
		run_id: String,
		op:     String,
		text:   String,
	},
	BridgeCall {
		id:     String,
		run_id: String,
		#[serde(flatten)]
		op:     BridgeOp,
	},
	Result {
		run_id: String,
		ok:     bool,
		#[serde(skip_serializing_if = "Option::is_none")]
		error:  Option<V8ErrorPayload>,
	},
	Closed,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct V8ErrorPayload {
	#[serde(skip_serializing_if = "Option::is_none")]
	pub name:    Option<String>,
	pub message: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub stack:   Option<String>,
}

impl V8ErrorPayload {
	pub fn new(message: impl Into<String>) -> Self {
		Self { message: message.into(), ..Default::default() }
	}

	pub fn named(name: impl Into<String>, message: impl Into<String>) -> Self {
		Self { name: Some(name.into()), message: message.into(), stack: None }
	}

	pub fn abort(message: impl Into<String>) -> Self {
		Self::named("AbortError", message)
	}
}

pub fn read_inbound_frame<R: BufRead>(
	reader: &mut R,
	buf: &mut Vec<u8>,
) -> Result<Option<V8Inbound>, String> {
	loop {
		buf.clear();
		let mut limited = Read::take(&mut *reader, (MAX_INBOUND_LINE_BYTES + 1) as u64);
		let read = limited
			.read_until(b'\n', buf)
			.map_err(|err| format!("stdin read error: {err}"))?;
		if read == 0 {
			return Ok(None);
		}
		if buf.len() > MAX_INBOUND_LINE_BYTES {
			return Err("inbound frame exceeded 16 MiB limit".to_string());
		}
		let trimmed = buf.trim_ascii();
		if trimmed.is_empty() {
			continue;
		}
		let raw = serde_json::from_slice::<RawInboundFrame>(trimmed)
			.map_err(|err| format!("malformed inbound JSON frame: {err}"))?;
		return raw
			.into_inbound()
			.map(Some)
			.map_err(|err| format!("malformed inbound JSON frame: {err}"));
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct LimitExceeded;

impl fmt::Display for LimitExceeded {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("output exceeds limit")
	}
}

impl std::error::Error for LimitExceeded {}

pub(crate) struct BoundedWriter<W> {
	inner:    W,
	count:    usize,
	limit:    usize,
	exceeded: bool,
}

impl<W> BoundedWriter<W> {
	pub(crate) const fn new(inner: W, limit: usize) -> Self {
		Self { inner, count: 0, limit, exceeded: false }
	}

	pub(crate) const fn is_exceeded(&self) -> bool {
		self.exceeded
	}

	pub(crate) fn into_inner(self) -> W {
		self.inner
	}

	pub(crate) fn take_inner(&mut self) -> W
	where
		W: Default,
	{
		self.count = 0;
		self.exceeded = false;
		std::mem::take(&mut self.inner)
	}
}

impl<W: Write> Write for BoundedWriter<W> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		let next = self.count.saturating_add(buf.len());
		if self.exceeded || next > self.limit {
			self.exceeded = true;
			return Err(io::Error::new(io::ErrorKind::InvalidData, LimitExceeded));
		}
		self.inner.write_all(buf)?;
		self.count = next;
		Ok(buf.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		self.inner.flush()
	}
}

/// Verify a serialized outbound frame (+ trailing newline) fits within
/// `max_bytes` without allocating a serialization buffer.
pub fn outbound_frame_within_limit(msg: &V8Outbound, max_bytes: usize) -> bool {
	let mut counter = BoundedWriter::new(io::sink(), max_bytes.saturating_sub(1));
	serde_json::to_writer(&mut counter, msg).is_ok()
}

const MAX_RETAINED_SCRATCH_BYTES: usize = 64 * 1024;

fn write_json_line<W: Write>(writer: &mut W, buf: &mut Vec<u8>) -> io::Result<()> {
	buf.push(b'\n');
	let res = writer.write_all(buf).and_then(|()| writer.flush());
	buf.clear();
	if buf.capacity() > MAX_RETAINED_SCRATCH_BYTES {
		buf.shrink_to(MAX_RETAINED_SCRATCH_BYTES);
	}
	res
}

pub fn write_outbound_frame<W: Write>(
	writer: &mut W,
	scratch: &mut Vec<u8>,
	msg: &V8Outbound,
) -> io::Result<()> {
	scratch.clear();
	let mut bounded = BoundedWriter::new(&mut *scratch, MAX_OUTBOUND_FRAME_BYTES - 1);
	if serde_json::to_writer(&mut bounded, msg).is_ok() {
		return write_json_line(writer, scratch);
	}
	scratch.clear();
	if let V8Outbound::Result { run_id, .. } = msg {
		let fallback = V8Outbound::Result {
			run_id: run_id.clone(),
			ok:     false,
			error:  Some(V8ErrorPayload::named(
				"RangeError",
				"V8 result frame exceeded 16 MiB protocol limit",
			)),
		};
		serde_json::to_writer(&mut *scratch, &fallback).map_err(io::Error::other)?;
		return write_json_line(writer, scratch);
	}
	Ok(())
}
