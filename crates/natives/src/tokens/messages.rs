//! Token count of one agent message, read straight off its JS object.
//!
//! [`MessageCounter`] is the native half of pi-agent's
//! `Tokenizer.countMessage`. It walks a message the way the request encoders
//! send it — role by role, block by block — and counts each string a request
//! carries as one fragment as soon as it reaches it: read into the JS thread's
//! scratch (the arena of [`crate::js`], or its recycled spill buffer for long
//! text), counted, released before the next read. No fragment list or
//! concatenation is needed. Tool-call arguments count as their `JSON.stringify`
//! text, written by enumerating the object graph natively ([`super::json`])
//! into a recycled buffer.
//!
//! Fragments are counted independently and summed, as `countTokens(string[])`
//! sums them: a fragment boundary never merges tokens. Long fragments' counts
//! are cached by content hash ([`CountCache`]), so the messages the caller's
//! per-message memo cannot hold do not re-tokenize on every pass.
//!
//! Replay policy is the caller's: pi-ai decides what of an assistant turn a
//! reader receives, and `Tokenizer` passes that verdict as a [`ReplayPlan`].
//! Image and frame prices, demoted-thinking rendering, signature checks and
//! JSON values beyond plain data go through the [`MessageCounterOptions`]
//! hooks, so each rule keeps one implementation.

use std::{
	cell::{Cell, RefCell},
	collections::HashMap,
	mem, ptr, slice,
};

use napi::{
	Env, Error, JsValue, Result, Status,
	bindgen_prelude::{This, Unknown},
	check_status, sys,
};
use napi_derive::napi;
use xxhash_rust::xxh64::xxh64;

use super::{
	Encoding,
	json::{self, Json},
	walk::{Hook, Js, Key, Tag, define_element},
};
use crate::{js, utok};

thread_local! {
	/// JSON text of the arguments being counted, recycled across calls.
	static JSON_TEXT: Cell<Vec<u16>> = const { Cell::new(Vec::new()) };
}

/// What a reader receives of one assistant turn's thinking blocks.
#[derive(Clone, Copy)]
#[napi]
pub enum ThinkingReplay {
	/// Replayed natively: the text, its signature when the plan charges
	/// signatures, and a signature marks the turn's reasoning as signed.
	Native,
	/// Only the text, carried by a reasoning item the encoder rebuilds.
	Text,
	/// Nothing.
	Dropped,
	/// The visible text the `demote` hook renders.
	Demoted,
	/// `Native` for blocks whose signature passes `keepsThinking`, `Dropped`
	/// for the rest.
	SignatureGated,
}

/// How one assistant turn reaches the reader, decided by pi-ai's replay rules.
#[napi(object, object_to_js = false)]
pub struct ReplayPlan {
	pub thinking:                   ThinkingReplay,
	/// Charge a natively replayed thinking block's signature.
	pub signatures:                 bool,
	/// Charge `redactedThinking` payloads.
	pub redacted:                   bool,
	/// Charge native server-tool blocks as their JSON.
	pub server_tools:               bool,
	/// Replayed reasoning tokens, added as they are.
	pub reasoning_tokens:           f64,
	/// When the turn carries signed reasoning, its count is at least this.
	pub output_floor:               Option<f64>,
	/// The turn keeps the signatures of tool calls it abandoned (the latest
	/// turn on the Claude API); otherwise they do not make it signed.
	pub keeps_abandoned_signatures: bool,
}

/// Construction options for `MessageCounter`.
#[napi(object, object_to_js = false)]
pub struct MessageCounterOptions<'a> {
	/// Tokenizer family every string is counted in; `o200k_base` when
	/// omitted.
	pub encoding:       Option<Encoding>,
	/// Price each string at `ceil(utf8Bytes / 4)` instead of tokenizing it.
	pub estimate:       Option<bool>,
	/// Tokens for a value a message holds as an image (a content block typed
	/// `image`, a bash run's image, an `@file` image); 0 for one no request
	/// carries.
	#[napi(ts_type = "(image: unknown) => number")]
	pub image:          Hook<'a>,
	/// Tokens for one snapcompact frame, from its base64 data.
	#[napi(ts_type = "(data: string) => number")]
	pub frame:          Hook<'a>,
	/// The visible text a `Demoted` thinking block is sent as; `undefined`
	/// when the request drops it.
	#[napi(ts_type = "(thinking: string) => string | undefined")]
	pub demote:         Hook<'a>,
	/// Whether a `SignatureGated` thinking block replays, by its signature.
	#[napi(ts_type = "(signature: string | undefined) => boolean")]
	pub keeps_thinking: Hook<'a>,
	/// `JSON.stringify` text of a value the native writer leaves to JS (a
	/// `toJSON` method, a class instance, a bigint, a cycle).
	#[napi(ts_type = "(value: unknown) => string")]
	pub json:           Hook<'a>,
}

/// How one string is priced.
#[derive(Clone, Copy)]
enum Metric {
	Tokens(utok::Encoding),
	/// `ceil(utf8Bytes / 4)`, lone surrogates as U+FFFD (`Buffer.byteLength`).
	Bytes,
}

/// Fragments shorter than this are tokenized every time: that costs about
/// what hashing and looking them up would.
const CACHED_MIN_UNITS: usize = 256;

/// Entries in one generation of a [`CountCache`].
const CACHE_GENERATION: usize = 4096;

/// Bound the text retained in each cache generation like a recycled scratch
/// buffer.
const CACHE_GENERATION_UNITS: usize = js::SPILL_RETAIN / size_of::<u16>();

struct CachedCount {
	units:  Box<[u16]>,
	tokens: u32,
}

/// Token counts of long fragments a counter tokenized recently. The hash
/// locates a candidate; only equal UTF-16 code units may reuse its count.
///
/// The caller memoizes settled messages, but a streaming, aborted or errored
/// assistant turn is measured again on every pass, and its completed blocks —
/// thinking signatures above all, kilobytes each — repeat from pass to pass.
/// Two generations approximate an LRU: a full generation retires whole, and a
/// hit in the retired one is promoted.
#[derive(Default)]
struct CountCache {
	recent:       HashMap<u64, CachedCount>,
	retired:      HashMap<u64, CachedCount>,
	recent_units: usize,
}

impl CountCache {
	fn count(&mut self, encoding: utok::Encoding, units: &[u16]) -> u32 {
		// SAFETY: any `u16` slice reads as `size_of_val` initialized bytes, and
		// `u8` has no alignment requirement.
		let bytes = unsafe { slice::from_raw_parts(units.as_ptr().cast::<u8>(), size_of_val(units)) };
		let key = xxh64(bytes, 0);
		if let Some(entry) = self.recent.get(&key)
			&& entry.units.as_ref() == units
		{
			return entry.tokens;
		}
		let entry = self
			.retired
			.remove(&key)
			.filter(|entry| entry.units.as_ref() == units)
			.unwrap_or_else(|| CachedCount { units: units.into(), tokens: encoding.count(units) });
		if self.recent.len() >= CACHE_GENERATION
			|| self.recent_units + units.len() > CACHE_GENERATION_UNITS
		{
			mem::swap(&mut self.recent, &mut self.retired);
			self.recent.clear();
			self.recent_units = 0;
		}
		self.recent_units += units.len();
		let tokens = entry.tokens;
		if let Some(replaced) = self.recent.insert(key, entry) {
			self.recent_units -= replaced.units.len();
		}
		tokens
	}
}

fn utf8_len(units: &[u16]) -> usize {
	let mut len = 0;
	let mut index = 0;
	while let Some(&unit) = units.get(index) {
		len += match unit {
			0..0x80 => 1,
			0x80..0x800 => 2,
			0xd800..0xdc00
				if units
					.get(index + 1)
					.is_some_and(|low| (0xdc00..0xe000).contains(low)) =>
			{
				index += 1;
				4
			},
			_ => 3,
		};
		index += 1;
	}
	len
}

/// A counter's hooks, at these indices of the array that keeps them.
#[derive(Clone, Copy)]
enum HookSlot {
	Image,
	Frame,
	Demote,
	KeepsThinking,
	Json,
}

const HOOK_COUNT: usize = HookSlot::Json as usize + 1;

/// Description of the registered symbol under which a counter's object keeps
/// its hooks. One key for every counter keeps every counter at the same shape;
/// a fresh symbol per counter would give each its own hidden class.
const HOOKS_KEY: &str = "pi-natives.MessageCounter.hooks";

/// A weak reference to the array of a counter's hooks; the counter's own
/// object keeps the array, under [`HOOKS_KEY`]. A strong reference made here
/// would be a root: a realm that keeps its counter (a cached tokenizer) and
/// hooks that keep their realm would then never be collected. Kept by the
/// object, the hooks live at least as long as the counter, and the cycle is
/// plain JS, which the collector frees.
struct Hooks {
	env:   sys::napi_env,
	array: sys::napi_ref,
}

impl Hooks {
	/// Keeps `options`' hooks on `counter`, the object under construction.
	fn keep(
		env: sys::napi_env,
		counter: sys::napi_value,
		options: &MessageCounterOptions<'_>,
	) -> Result<Self> {
		let mut array = ptr::null_mut();
		// SAFETY: `env` is the live env of the constructor call.
		let status = unsafe { sys::napi_create_array_with_length(env, HOOK_COUNT, &mut array) };
		check_status!(status, "Failed to keep the message counter hooks")?;
		let hooks = [
			(HookSlot::Image, &options.image),
			(HookSlot::Frame, &options.frame),
			(HookSlot::Demote, &options.demote),
			(HookSlot::KeepsThinking, &options.keeps_thinking),
			(HookSlot::Json, &options.json),
		];
		for (slot, hook) in hooks {
			define_element(env, array, slot as u32, hook.raw())?;
		}
		// SAFETY: `array` is the fresh array of `env` filled above.
		let status = unsafe { sys::napi_object_freeze(env, array) };
		check_status!(status, "Failed to keep the message counter hooks")?;
		let mut key = ptr::null_mut();
		// SAFETY: `env` is the live env of the constructor call; the description
		// is ASCII of the given length.
		let status = unsafe {
			sys::node_api_symbol_for(
				env,
				HOOKS_KEY.as_ptr().cast(),
				HOOKS_KEY.len() as isize,
				&mut key,
			)
		};
		check_status!(status, "Failed to keep the message counter hooks")?;
		// Neither enumerable, writable nor configurable, over a frozen array
		// whose elements are its own: JS can read the hooks but cannot replace or
		// remove them, nor stand in for one through `Array.prototype`.
		let property = sys::napi_property_descriptor {
			utf8name:   ptr::null(),
			name:       key,
			method:     None,
			getter:     None,
			setter:     None,
			value:      array,
			attributes: sys::PropertyAttributes::default,
			data:       ptr::null_mut(),
		};
		// SAFETY: `counter` is the object under construction, and the descriptor
		// holds live handles of `env`.
		let status = unsafe { sys::napi_define_properties(env, counter, 1, &property) };
		check_status!(status, "Failed to keep the message counter hooks")?;
		let mut reference = ptr::null_mut();
		// SAFETY: `array` is a live object of `env`; a count of 0 makes the
		// reference weak.
		let status = unsafe { sys::napi_create_reference(env, array, 0, &mut reference) };
		check_status!(status, "Failed to keep the message counter hooks")?;
		Ok(Self { env, array: reference })
	}

	/// The hooks, in [`HookSlot`] order. Every hook runs inside a synchronous
	/// `count` call on the counter, whose object keeps them alive meanwhile.
	fn load(&self) -> Result<sys::napi_value> {
		let mut array = ptr::null_mut();
		// SAFETY: `self.array` was made on `self.env`, the env of the counter's
		// calls, and only `drop` deletes it.
		let status = unsafe { sys::napi_get_reference_value(self.env, self.array, &mut array) };
		check_status!(status, "Failed to load the message counter hooks")?;
		if array.is_null() {
			return Err(Error::new(
				Status::GenericFailure,
				"MessageCounter: its hooks were collected",
			));
		}
		Ok(array)
	}
}

impl Drop for Hooks {
	fn drop(&mut self) {
		// SAFETY: a counter is dropped by its finalizer, or in its constructor
		// call when wrapping it fails: on its env's thread, with the env alive.
		unsafe { sys::napi_delete_reference(self.env, self.array) };
	}
}

/// Prices agent messages as the requests that carry them, one message per
/// `count` call.
#[napi]
pub struct MessageCounter {
	metric: Metric,
	counts: RefCell<CountCache>,
	hooks:  Hooks,
}

#[napi]
impl MessageCounter {
	#[napi(constructor)]
	pub fn new(env: &Env, this: This<'_>, options: MessageCounterOptions<'_>) -> Result<Self> {
		let hooks = Hooks::keep(env.raw(), this.raw(), &options)?;
		let metric = if options.estimate == Some(true) {
			Metric::Bytes
		} else {
			Metric::Tokens(Encoding::utok(options.encoding))
		};
		Ok(Self { metric, counts: RefCell::default(), hooks })
	}

	/// Tokens in one fragment; a long one seen before comes from the cache.
	fn fragment(&self, units: &[u16]) -> u64 {
		let encoding = match self.metric {
			Metric::Bytes => return utf8_len(units).div_ceil(4) as u64,
			Metric::Tokens(encoding) => encoding,
		};
		if !(CACHED_MIN_UNITS..=CACHE_GENERATION_UNITS).contains(&units.len()) {
			return u64::from(encoding.count(units));
		}
		u64::from(self.counts.borrow_mut().count(encoding, units))
	}

	/// Tokens a request carrying `message` is charged for it.
	///
	/// - `user`, `developer`, `custom`, `hookMessage`, `toolResult`: string
	///   content, or each non-empty text block plus each image block.
	/// - `assistant`: text, tool-call names and JSON arguments, and thinking,
	///   signatures, redacted payloads and server-tool blocks as `plan` says
	///   they replay. Required for this role.
	/// - `branchSummary`, `compactionSummary`: the summary, plus a compaction's
	///   text blocks and frames (or its legacy images, as frames).
	/// - `bashExecution`, `pythonExecution` (`!`/`$`): command or code, output
	///   and a bash run's images; 0 when excluded from context (`!!`/`$$`). The
	///   rendering's framing is not counted.
	/// - `fileMention` (`@file`): each file's path, content and image.
	/// - any other role, or content of the wrong shape: 0.
	///
	/// Errors: a missing `plan` on an assistant message, or a throwing getter
	/// or hook.
	#[napi(ts_args_type = "message: { readonly role: string }, plan?: ReplayPlan | undefined | null")]
	pub fn count(&self, env: &Env, message: Unknown<'_>, plan: Option<ReplayPlan>) -> Result<f64> {
		let js = Js::new(env)?;
		let hooks = self.hooks.load()?;
		let message = message.raw();
		let mut tally = Tally { js: &js, counter: self, hooks, tokens: 0, extra: 0.0 };
		let role = js.tag(js.get(message, Key::Role)?)?;
		match role.as_bytes() {
			b"user" | b"developer" | b"custom" | b"hookMessage" | b"toolResult" => {
				tally.content(message)?;
			},
			b"assistant" => {
				let plan = plan.ok_or_else(|| {
					Error::new(Status::InvalidArg, "an assistant message needs a ReplayPlan")
				})?;
				return tally.assistant(message, &plan);
			},
			b"branchSummary" => tally.field(message, Key::Summary)?,
			b"compactionSummary" => {
				tally.field(message, Key::Summary)?;
				// User prompts kept beside a snapcompact archive: sent between the
				// summary and its blocks.
				tally.each(js.get(message, Key::RetainedPrompts)?, |tally, block| {
					tally.field(block, Key::Text)
				})?;
				tally.frames(message)?;
			},
			b"bashExecution" | b"pythonExecution" => {
				if js.truthy(js.get(message, Key::ExcludeFromContext)?)? {
					return Ok(0.0);
				}
				tally.field(message, Key::Command)?;
				tally.field(message, Key::Code)?;
				tally.field(message, Key::Output)?;
				if role.as_bytes() == b"bashExecution" {
					tally.each(js.get(message, Key::Images)?, |tally, image| tally.image(image))?;
				}
			},
			b"fileMention" => tally.each(js.get(message, Key::Files)?, |tally, file| {
				// Arrays are no file record.
				if !tally.js.is_object(file)? || tally.js.array_len(file)?.is_some() {
					return Ok(());
				}
				tally.field(file, Key::Path)?;
				tally.field(file, Key::Content)?;
				let image = tally.js.get(file, Key::Image)?;
				if tally.js.is_object(image)? {
					tally.image(image)?;
				}
				Ok(())
			})?,
			_ => {},
		}
		Ok(tally.total())
	}
}

/// One message's running count: fragment tokens plus hook prices.
struct Tally<'a, 'e> {
	js:      &'a Js<'e>,
	counter: &'a MessageCounter,
	/// The counter's hooks, in [`HookSlot`] order.
	hooks:   sys::napi_value,
	tokens:  u64,
	extra:   f64,
}

impl Tally<'_, '_> {
	fn total(&self) -> f64 {
		self.tokens as f64 + self.extra
	}

	/// The counter's hook in `slot`, called with `arg`.
	fn call(&self, slot: HookSlot, arg: sys::napi_value) -> Result<sys::napi_value> {
		self.js.call(self.js.element(self.hooks, slot as u32)?, arg)
	}

	/// Count `value` as one fragment when it is a string.
	fn text(&mut self, value: sys::napi_value) -> Result<()> {
		if let Some(text) = self.js.text(value)? {
			self.tokens += self.counter.fragment(&text);
		}
		Ok(())
	}

	fn field(&mut self, object: sys::napi_value, key: Key) -> Result<()> {
		self.text(self.js.get(object, key)?)
	}

	/// Count the `JSON.stringify` text of `value` as one fragment.
	fn json(&mut self, value: sys::napi_value) -> Result<()> {
		let mut text = JSON_TEXT.take();
		text.clear();
		let written = json::write(self.js, value, &mut text);
		let result = match written {
			Ok(Json::Written) => {
				self.tokens += self.counter.fragment(&text);
				Ok(())
			},
			Ok(Json::Unsupported) => self
				.call(HookSlot::Json, value)
				.and_then(|text| self.text(text)),
			Err(error) => Err(error),
		};
		if text.capacity() * size_of::<u16>() <= js::SPILL_RETAIN {
			JSON_TEXT.set(text);
		}
		result
	}

	fn image(&mut self, value: sys::napi_value) -> Result<()> {
		let tokens = self.call(HookSlot::Image, value)?;
		self.extra += self.js.number(tokens)?;
		Ok(())
	}

	/// Run `f` on each element of `value` when it is an array.
	fn each(
		&mut self,
		value: sys::napi_value,
		mut f: impl FnMut(&mut Self, sys::napi_value) -> Result<()>,
	) -> Result<()> {
		let Some(len) = self.js.array_len(value)? else {
			return Ok(());
		};
		for index in 0..len {
			let element = self.js.element(value, index)?;
			f(self, element)?;
		}
		Ok(())
	}

	/// Each content block a message hands over, as the block's `type` tag.
	fn blocks(
		&mut self,
		content: sys::napi_value,
		mut f: impl FnMut(&mut Self, u32, Tag, sys::napi_value) -> Result<()>,
	) -> Result<()> {
		let Some(len) = self.js.array_len(content)? else {
			return Ok(());
		};
		for index in 0..len {
			let block = self.js.element(content, index)?;
			if self.js.is_object(block)? {
				let kind = self.js.tag(self.js.get(block, Key::Type)?)?;
				f(self, index, kind, block)?;
			}
		}
		Ok(())
	}

	/// `string | (TextContent | ImageContent)[]` content: the string, or each
	/// non-empty text block and each image block.
	fn content(&mut self, message: sys::napi_value) -> Result<()> {
		let content = self.js.get(message, Key::Content)?;
		if self.js.kind(content)? == napi::ValueType::String {
			return self.text(content);
		}
		self.blocks(content, |tally, _, kind, block| match kind.as_bytes() {
			// An empty block is no fragment: Claude v3 and v4.7 price "" at 1.
			b"text" => {
				if let Some(text) = tally.js.text(tally.js.get(block, Key::Text)?)?
					&& !text.is_empty()
				{
					tally.tokens += tally.counter.fragment(&text);
				}
				Ok(())
			},
			b"image" => tally.image(block),
			_ => Ok(()),
		})
	}

	/// A compaction's text blocks and frames; a legacy summary without blocks
	/// prices its images as frames.
	fn frames(&mut self, message: sys::napi_value) -> Result<()> {
		let blocks = self.js.get(message, Key::Blocks)?;
		if self.js.array_len(blocks)?.is_some() {
			return self.blocks(blocks, |tally, _, kind, block| {
				if kind.as_bytes() == b"text" {
					tally.field(block, Key::Text)
				} else {
					tally.frame(block)
				}
			});
		}
		self.each(self.js.get(message, Key::Images)?, |tally, image| {
			if tally.js.is_object(image)? {
				tally.frame(image)
			} else {
				Ok(())
			}
		})
	}

	fn frame(&mut self, frame: sys::napi_value) -> Result<()> {
		let data = self.js.get(frame, Key::Data)?;
		if self.js.kind(data)? == napi::ValueType::String {
			let tokens = self.call(HookSlot::Frame, data)?;
			self.extra += self.js.number(tokens)?;
		}
		Ok(())
	}

	/// An assistant turn as `plan` replays it.
	///
	/// Its signed reasoning — a signature on a thinking block it replays
	/// natively, or a redacted block — lifts the count to `plan.output_floor`.
	/// The replay's signature rule (`transformMessages`): an aborted or errored
	/// turn's final block can hold a partial signature, and a turn whose tool
	/// calls ended without a tool-use stop is abandoned, so all its signatures
	/// are stripped unless `plan.keeps_abandoned_signatures`.
	fn assistant(&mut self, message: sys::napi_value, plan: &ReplayPlan) -> Result<f64> {
		let js = self.js;
		self.extra += plan.reasoning_tokens;
		let stop = match plan.output_floor {
			Some(_) => js.tag(js.get(message, Key::StopReason)?)?,
			None => Tag::EMPTY,
		};
		let invalid_stop = matches!(stop.as_bytes(), b"aborted" | b"error");
		let content = js.get(message, Key::Content)?;
		let untrusted = match js.array_len(content)? {
			Some(len) if invalid_stop => len.checked_sub(1),
			_ => None,
		};
		let mut signed_thinking = false;
		let mut redacted = false;
		let mut tool_call = false;
		self.blocks(content, |tally, index, kind, block| {
			match kind.as_bytes() {
				b"text" => tally.field(block, Key::Text)?,
				b"thinking" => {
					let mut signature = None;
					let mode = match plan.thinking {
						ThinkingReplay::SignatureGated => {
							let value = js.get(block, Key::ThinkingSignature)?;
							if !js.boolean(tally.call(HookSlot::KeepsThinking, value)?)? {
								return Ok(());
							}
							signature = Some(value);
							ThinkingReplay::Native
						},
						mode => mode,
					};
					match mode {
						ThinkingReplay::Dropped => {},
						ThinkingReplay::Text => tally.field(block, Key::Thinking)?,
						ThinkingReplay::Demoted => {
							let thinking = js.get(block, Key::Thinking)?;
							if js.kind(thinking)? == napi::ValueType::String {
								tally.text(tally.call(HookSlot::Demote, thinking)?)?;
							}
						},
						ThinkingReplay::Native | ThinkingReplay::SignatureGated => {
							tally.field(block, Key::Thinking)?;
							let signature = match signature {
								Some(value) => value,
								None => js.get(block, Key::ThinkingSignature)?,
							};
							if let Some(text) = js.text(signature)?
								&& !text.is_empty()
							{
								if plan.signatures {
									tally.tokens += tally.counter.fragment(&text);
								}
								signed_thinking |= untrusted != Some(index);
							}
						},
					}
				},
				b"toolCall" => {
					tool_call = true;
					tally.field(block, Key::Name)?;
					tally.json(js.get(block, Key::Arguments)?)?;
				},
				b"redactedThinking" => {
					redacted = true;
					if plan.redacted {
						tally.field(block, Key::Data)?;
					}
				},
				b"anthropicServerTool" if plan.server_tools => {
					tally.json(js.get(block, Key::Block)?)?;
				},
				_ => {},
			}
			Ok(())
		})?;
		let total = self.total();
		let Some(floor) = plan.output_floor else {
			return Ok(total);
		};
		let abandoned = tool_call
			&& !plan.keeps_abandoned_signatures
			&& !invalid_stop
			&& stop.as_bytes() != b"toolUse";
		let signed = redacted || (signed_thinking && !abandoned);
		Ok(if signed { total.max(floor) } else { total })
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn colliding_fragments_keep_their_own_token_counts() {
		// Same seed-0 xxh64 on little-endian hosts, different BPE token counts.
		let plain = [97; 264];
		let mut mixed = plain;
		mixed[256..].copy_from_slice(&[33, 49, 64, 42, 3796, 9373, 1301, 25784]);
		let encoding = utok::Encoding::O200kBase;
		let mut cache = CountCache::default();
		let a = encoding.count(plain.as_slice());
		let b = encoding.count(mixed.as_slice());
		assert_ne!(a, b);
		assert_eq!(cache.count(encoding, &plain), a);
		assert_eq!(cache.count(encoding, &mixed), b);
		assert_eq!(cache.count(encoding, &plain), a);
	}
}
