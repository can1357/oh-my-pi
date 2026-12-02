//! `JSON.stringify` text of a JS value, written natively as UTF-16.
//!
//! Tool-call arguments count as the JSON a request sends for them. [`write`]
//! enumerates the value's object graph through N-API and emits exactly what
//! `JSON.stringify` prints for plain data: objects whose prototype is
//! `Object.prototype` or `null`, `Array.prototype` arrays, strings, finite
//! numbers, booleans and `null`, with `undefined`, functions and symbols
//! skipped (or `null` in an array) as it skips them. Anything else — an own
//! enumerable `toJSON` method, a class instance, a boxed primitive, a bigint,
//! a cycle, nesting past [`MAX_DEPTH`] — is [`Json::Unsupported`]: the caller
//! asks JS to stringify that value, so those semantics keep their one
//! implementation. A plain object can only reach a `toJSON` through its own
//! keys, short of a polluted `Object.prototype`, so no other lookup is made.

use napi::{Result, ValueType, sys};
use smallvec::SmallVec;

use super::walk::Js;

/// Deepest object nesting written natively.
const MAX_DEPTH: usize = 64;

/// Outcome of [`write`].
pub enum Json {
	/// The text is in the buffer.
	Written,
	/// The value needs JS's own `JSON.stringify`; the buffer holds garbage.
	Unsupported,
}

/// What one value contributed.
enum Emit {
	Value,
	/// `undefined`, a function or a symbol: dropped from an object, `null` in
	/// an array, no text at top level.
	Skip,
	Unsupported,
}

/// Write the JSON text of `value` to `out`; a value `JSON.stringify` returns
/// `undefined` for writes `null`.
pub fn write(js: &Js<'_>, value: sys::napi_value, out: &mut Vec<u16>) -> Result<Json> {
	let mut writer = Writer { js, out, ancestors: SmallVec::new() };
	Ok(match writer.value(value)? {
		Emit::Value => Json::Written,
		Emit::Skip => {
			push(writer.out, "null");
			Json::Written
		},
		Emit::Unsupported => Json::Unsupported,
	})
}

struct Writer<'a, 'e> {
	js:        &'a Js<'e>,
	out:       &'a mut Vec<u16>,
	/// Objects being written, outermost first, for cycle detection.
	ancestors: SmallVec<[sys::napi_value; 16]>,
}

impl Writer<'_, '_> {
	fn value(&mut self, value: sys::napi_value) -> Result<Emit> {
		self.typed(value, self.js.kind(value)?)
	}

	fn typed(&mut self, value: sys::napi_value, kind: ValueType) -> Result<Emit> {
		match kind {
			ValueType::Null => push(self.out, "null"),
			ValueType::Boolean => push(
				self.out,
				if self.js.boolean(value)? {
					"true"
				} else {
					"false"
				},
			),
			ValueType::Number => self.number(value)?,
			ValueType::String => quote(&self.js.string(value)?, self.out),
			ValueType::Object => return self.object(value),
			ValueType::Undefined | ValueType::Function | ValueType::Symbol => return Ok(Emit::Skip),
			_ => return Ok(Emit::Unsupported),
		}
		Ok(Emit::Value)
	}

	/// `ToString(n)` for finite numbers, `null` otherwise. Safe integers
	/// format natively; other values take JS's shortest round-trip form.
	fn number(&mut self, value: sys::napi_value) -> Result<()> {
		const SAFE: f64 = 9_007_199_254_740_992.0;
		let number = self.js.number(value)?;
		if !number.is_finite() {
			push(self.out, "null");
		} else if number.fract() == 0.0 && number.abs() < SAFE {
			// `-0` formats as `0`, as `ToString(-0)` does.
			push(self.out, (number as i64).format_into(&mut std::fmt::NumBuffer::new()));
		} else {
			self
				.out
				.extend_from_slice(&self.js.string(self.js.to_string(value)?)?);
		}
		Ok(())
	}

	fn object(&mut self, value: sys::napi_value) -> Result<Emit> {
		let js = self.js;
		if self.ancestors.len() >= MAX_DEPTH {
			return Ok(Emit::Unsupported);
		}
		for &ancestor in &self.ancestors {
			// `JSON.stringify` throws on a cycle; JS raises that error.
			if js.same(ancestor, value)? {
				return Ok(Emit::Unsupported);
			}
		}
		let prototype = js.prototype(value)?;
		self.ancestors.push(value);
		let emit = if let Some(len) = js.array_len(value)? {
			if js.same(prototype, js.array_prototype()?)? {
				self.array(value, len)?
			} else {
				Emit::Unsupported
			}
		} else if js.same(prototype, js.object_prototype()?)?
			|| js.kind(prototype)? == ValueType::Null
		{
			self.members(value)?
		} else {
			Emit::Unsupported
		};
		self.ancestors.pop();
		Ok(emit)
	}

	fn array(&mut self, array: sys::napi_value, len: u32) -> Result<Emit> {
		self.out.push(u16::from(b'['));
		for index in 0..len {
			if index > 0 {
				self.out.push(u16::from(b','));
			}
			match self.value(self.js.element(array, index)?)? {
				Emit::Value => {},
				Emit::Skip => push(self.out, "null"),
				Emit::Unsupported => return Ok(Emit::Unsupported),
			}
		}
		self.out.push(u16::from(b']'));
		Ok(Emit::Value)
	}

	fn members(&mut self, object: sys::napi_value) -> Result<Emit> {
		let js = self.js;
		let keys = js.own_keys(object)?;
		let count = js.array_len(keys)?.unwrap_or_default();
		self.out.push(u16::from(b'{'));
		let mut first = true;
		for index in 0..count {
			let key = js.element(keys, index)?;
			let item = js.get_value(object, key)?;
			let kind = js.kind(item)?;
			let name = js.string(key)?;
			if kind == ValueType::Function && name.iter().copied().eq("toJSON".encode_utf16()) {
				return Ok(Emit::Unsupported);
			}
			let mark = self.out.len();
			if !first {
				self.out.push(u16::from(b','));
			}
			quote(&name, self.out);
			drop(name);
			self.out.push(u16::from(b':'));
			match self.typed(item, kind)? {
				Emit::Value => first = false,
				Emit::Skip => self.out.truncate(mark),
				Emit::Unsupported => return Ok(Emit::Unsupported),
			}
		}
		self.out.push(u16::from(b'}'));
		Ok(Emit::Value)
	}
}

fn push(out: &mut Vec<u16>, ascii: &str) {
	out.extend(ascii.bytes().map(u16::from));
}

/// `QuoteJSONString`: `"`, `\`, and control characters escaped (the short
/// forms where JSON has them), lone surrogates as `\uXXXX`, lowercase hex.
fn quote(units: &[u16], out: &mut Vec<u16>) {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	out.reserve(units.len() + 2);
	out.push(u16::from(b'"'));
	// Start of the verbatim run not yet copied.
	let mut run = 0;
	let mut index = 0;
	while let Some(&unit) = units.get(index) {
		// The letter of a short escape; `None` escapes as `\uXXXX`.
		let short = match unit {
			0x08 => Some(b'b'),
			0x09 => Some(b't'),
			0x0a => Some(b'n'),
			0x0c => Some(b'f'),
			0x0d => Some(b'r'),
			0x22 => Some(b'"'),
			0x5c => Some(b'\\'),
			0x00..=0x1f => None,
			0xd800..=0xdbff
				if units
					.get(index + 1)
					.is_some_and(|low| (0xdc00..=0xdfff).contains(low)) =>
			{
				index += 2;
				continue;
			},
			0xd800..=0xdfff => None,
			_ => {
				index += 1;
				continue;
			},
		};
		out.extend_from_slice(&units[run..index]);
		out.push(u16::from(b'\\'));
		if let Some(letter) = short {
			out.push(u16::from(letter));
		} else {
			out.push(u16::from(b'u'));
			out.extend([12, 8, 4, 0].map(|shift| u16::from(HEX[usize::from(unit >> shift & 0xf)])));
		}
		index += 1;
		run = index;
	}
	out.extend_from_slice(&units[run..]);
	out.push(u16::from(b'"'));
}
