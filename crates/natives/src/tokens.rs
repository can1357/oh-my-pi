//! Token counting via the embedded utok universal tokenizer.
//!
//! Encodings:
//!
//!   - `O200kBase` — GPT-4o / o1 / GPT-5 (the modern `OpenAI` default).
//!   - `Cl100kBase` — GPT-3.5 / GPT-4 / older models.
//!   - `ClaudeV3` / `ClaudeV47` / `ClaudeV5` / `ClaudeV5Sonnet` — offline
//!     reconstructions of Anthropic's `count_tokens` (see [`crate::utok`]): v3
//!     serves Claude 3 through Opus 4.6, v4.7 serves Opus 4.7–4.9, v5 the
//!     5-series.
//!   - `Qwen3` — Qwen 3.5 / 3.6 / 3.8 (248k vocabulary, NFC input).
//!   - `DeepSeekV3` — `DeepSeek` V3 through V4 (identical base BPE).
//!   - `KimiK2` — Kimi K2 through K3.
//!   - `Glm5` — GLM-5.x exact; GLM-4.x near-exact (ID-preserving subset).
//!   - `Qwen2` — Qwen 2 / 2.5 / 3.0 and Xiaomi `MiMo` (151k vocabulary).
//!   - `MiniMax` — `MiniMax` Text-01 through M3.x (one tokenizer).
//!   - `Llama4` — Llama 4 and Meta's Muse Spark, Wonder, Ember and Glimmer.
//!   - `Gemma3` / `Gemma4` — Google's local text tokenizers for supported
//!     Gemini models.
//!   - `Gemini4` — Gemini 4 text, reconstructed from billed prompt counts
//!     (approximate); no chat frame.
//!   - `Jev` — `TypeSafe` Jev 1.13 `state` input tokens (measured
//!     reconstruction, request frame excluded).
//!
//! `o200k_base` is the default. All vocabularies are zstd-embedded in the
//! binary and decoded once on first use. Counting consumes the JS string's
//! UTF-16 code units directly at the napi crossing.
//!
//! `MessageCounter` ([`messages`]) prices whole agent messages, reading each
//! string straight off the message object.

use napi::{
	JsString,
	bindgen_prelude::{Array, Either},
};
use napi_derive::napi;
use omp_shell::rayon_global_pool_available;
use rayon::prelude::*;

use crate::{js, utok};

mod json;
mod messages;
mod walk;

/// Tokenizer encoding to use.
#[napi(string_enum)]
pub enum Encoding {
	/// GPT-4o / o1 / GPT-5 (default).
	O200kBase,
	/// GPT-3.5 / GPT-4 / older.
	Cl100kBase,
	/// Claude 3 … Opus 4.6 (ctok v3 reconstruction).
	ClaudeV3,
	/// Claude Opus 4.7–4.9 (ctok v4.7 reconstruction).
	ClaudeV47,
	/// Claude Opus 5+ (ctok v5 reconstruction).
	ClaudeV5,
	/// Claude Sonnet/Fable 5+ (live-measured non-opus v5 frame).
	ClaudeV5Sonnet,
	/// Qwen 3.5 / 3.6 / 3.8 (248k vocabulary).
	Qwen3,
	/// `DeepSeek` V3 … V4 (identical base BPE).
	DeepSeekV3,
	/// Kimi K2 … K3.
	KimiK2,
	/// GLM-5.x exact; GLM-4.x near-exact.
	Glm5,
	/// Qwen 2 / 2.5 / 3.0 and Xiaomi `MiMo` (151k vocabulary).
	Qwen2,
	/// `MiniMax` Text-01 … M3.x.
	MiniMax,
	/// Llama 4 and Meta's Muse Spark, Wonder, Ember and Glimmer.
	Llama4,
	/// Gemma 3 `SentencePiece` (supported Gemini 2.x and 3.0 models).
	Gemma3,
	/// Gemma 4 E4B (supported Gemini 3.1 and 3.5 models, not Gemini 4).
	Gemma4,
	/// Gemini 4 Argon / Hydrogen / Carbon / Neon, approximate: reconstructed
	/// from billed counts, not Google's tokenizer.
	Gemini4,
	/// `TypeSafe` Jev 1.13 judgment `state` (request frame excluded).
	Jev,
}

impl Encoding {
	fn utok(encoding: Option<Self>) -> utok::Encoding {
		match encoding.unwrap_or(Self::O200kBase) {
			Self::O200kBase => utok::Encoding::O200kBase,
			Self::Cl100kBase => utok::Encoding::Cl100kBase,
			Self::ClaudeV3 => utok::Encoding::ClaudeV3,
			Self::ClaudeV47 => utok::Encoding::ClaudeV47,
			Self::ClaudeV5 => utok::Encoding::ClaudeV5,
			Self::ClaudeV5Sonnet => utok::Encoding::ClaudeV5Sonnet,
			Self::Qwen3 => utok::Encoding::Qwen3,
			Self::DeepSeekV3 => utok::Encoding::DeepSeekV3,
			Self::KimiK2 => utok::Encoding::KimiK2,
			Self::Glm5 => utok::Encoding::Glm5,
			Self::Qwen2 => utok::Encoding::Qwen2,
			Self::MiniMax => utok::Encoding::MiniMax,
			Self::Llama4 => utok::Encoding::Llama4,
			Self::Gemma3 => utok::Encoding::Gemma3,
			Self::Gemma4 => utok::Encoding::Gemma4,
			Self::Gemini4 => utok::Encoding::Gemini4,
			Self::Jev => utok::Encoding::Jev,
		}
	}
}

/// Count tokens in `input`.
///
/// `input` may be a single string or an array of strings; an array returns
/// the sum across all elements (counted in parallel when the global rayon pool
/// is available). Always returns a single token total — use this for any
/// aggregate budget question without paying a per-element napi crossing.
///
/// Measures text content without adding a chat template or BOS/EOS.
/// Defaults to `o200k_base`; pass the model's encoding for a family-specific
/// count.
#[napi]
pub fn count_tokens(
	#[napi(ts_arg_type = "string | string[]")] input: Either<JsString, Array>,
	encoding: Option<Encoding>,
) -> napi::Result<u32> {
	let enc = Encoding::utok(encoding);
	match input {
		Either::A(text) => Ok(enc.count(&*js::utf16(text)?)),
		Either::B(array) => {
			// Node-API handles are thread-affine, so every element is read here on
			// the JS thread — into one buffer, so the batch costs one allocation
			// rather than one per string. Only the counting fans out.
			let mut units = Vec::new();
			let mut spans = Vec::with_capacity(array.len() as usize);
			for index in 0..array.len() {
				let text = array
					.get::<JsString>(index)?
					.ok_or_else(|| napi::Error::from_reason("array changed during token counting"))?;
				spans.push(js::utf16_append(text, &mut units)?);
			}
			// Scheduling a Rayon job costs more than tokenizing a small prompt
			// batch. Keep those batches on the N-API thread; large batches still
			// amortize the pool handoff across enough independent strings.
			const PARALLEL_BATCH_MIN: usize = 16;
			Ok(if spans.len() >= PARALLEL_BATCH_MIN && rayon_global_pool_available() {
				spans
					.par_iter()
					.map(|span| enc.count(&units[span.clone()]))
					.sum()
			} else {
				spans
					.iter()
					.map(|span| enc.count(&units[span.clone()]))
					.sum()
			})
		},
	}
}

/// UTF-16 code-unit length of the longest prefix of `input` within
/// `max_tokens` `Jev` tokens (as `countTokens(_, Encoding.Jev)` counts),
/// never ending on half a surrogate pair. `Jev` only.
///
/// Merging stops at the piece that crosses the budget; the rest of the input
/// is still read for the NFC quick-check.
///
/// Slice the original JS string with `input.slice(0, len)` (or keep `input`
/// unchanged when `len === input.length`).
#[napi]
pub fn truncate_to_tokens(input: JsString, max_tokens: u32) -> napi::Result<u32> {
	let units = js::utf16(input)?;
	let len = utok::jev::truncate_u16(&units, max_tokens);
	u32::try_from(len).map_err(|_| napi::Error::from_reason("truncated string length exceeds u32"))
}
