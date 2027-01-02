//! Universal offline tokenizer.
//!
//! Token counting (and, where meaningful, encoding) with vocabularies
//! zstd-compressed and embedded in the binary. No network or external files.
//!
//! | [`Encoding`] | family | mechanism |
//! |---|---|---|
//! | `O200kBase` | GPT-4o / o1 / GPT-5+ | byte-level BPE (tiktoken ranks) |
//! | `Cl100kBase` | GPT-3.5 / GPT-4 | byte-level BPE |
//! | `ClaudeV3` / `ClaudeV47` / `ClaudeV5` / `ClaudeV5Sonnet` | Claude generations | ctok count reconstruction (count-only) |
//! | `Qwen3` | Qwen 3.5 / 3.6 / 3.8 (248k vocab) | byte-level BPE + NFC |
//! | `DeepSeekV3` | `DeepSeek` V3 … V4 | byte-level BPE, 3-stage split chain |
//! | `KimiK2` | Kimi K2 … K3 | byte-level BPE (tiktoken ranks) |
//! | `Glm5` | GLM-5.x (exact), GLM-4.x (near-exact) | byte-level BPE, `ignore_merges` |
//! | `Qwen2` | Qwen 2 / 2.5 / 3.0, Xiaomi `MiMo` (151k vocab) | byte-level BPE + NFC, cl100k split with single digits |
//! | `MiniMax` | `MiniMax` Text-01 / M1 / M2.x / M3.x | byte-level BPE + NFC, o200k split |
//! | `Llama4` | Llama 4, Meta Muse Spark / Wonder / Ember / Glimmer | byte-level BPE, o200k split |
//! | `Gemma3` / `Gemma4` | select Gemini models | Google's local text vocabularies (Gemma 3 / Gemma 4 E4B) |
//! | `Gemini4` | Gemini 4 Argon / Hydrogen / Carbon / Neon | `SentencePiece` reconstructed from billed counts (count-only, approximate) |
//! | `Jev` | `TypeSafe` Jev 1.13 | measured whole-word vocab + restricted o200k BPE (count-only) |
//!
//! Counts plain content without applying a chat template or adding BOS/EOS.
//! Literal special-token spellings follow the selected tokenizer's text rules.
//!
//! Input is any [`xutf::Text`]: `&str` (UTF-8), `&[u16]` (UTF-16, e.g. a JS
//! string over napi) or `&[u32]` (UTF-32). The Gemma engines consume UTF-8;
//! the byte-BPE scanners [`decode`] codepoints straight off the original code
//! units. Valid text yields flavor-invariant ids/counts; lone surrogates
//! decode as U+FFFD (matching a lossy JS crossing).

mod bpe;
mod claude;
mod gemini4;
mod gemma3;
mod gemma4;
pub(crate) mod jev;
mod pretoken;
mod scan;
mod spm;
mod tables;
use std::{borrow::Cow, iter, slice};

use xutf::{Kind, Text, Unit};

pub use self::bpe::RankTable;

/// A tokenizer family. Copy-cheap; all state is in lazily-initialized
/// process-wide tables (loaded on first use).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Encoding {
	/// GPT-4o / o1 / GPT-5 (`OpenAI` default).
	O200kBase,
	/// GPT-3.5 / GPT-4 / older `OpenAI`.
	Cl100kBase,
	/// Claude 3 through Opus 4.6 (and every non-opus Claude < 5).
	ClaudeV3,
	/// Claude Opus 4.7–4.9.
	ClaudeV47,
	/// Claude Opus 5+.
	ClaudeV5,
	/// Claude Sonnet/Fable 5+ (non-opus 5-series frame variant).
	ClaudeV5Sonnet,
	/// Qwen 3.5 / 3.6 / 3.8 (248,044-token vocabulary, NFC input).
	Qwen3,
	/// `DeepSeek` V3 / V3.1 / V3.2 / R1 / V4 (identical base BPE).
	DeepSeekV3,
	/// Kimi K2 / K2.5 / K3 (163,584-token base vocabulary).
	KimiK2,
	/// GLM-5 (154,820-token vocabulary; ID-preserving superset of GLM-4.x).
	Glm5,
	/// Qwen 2 / 2.5 / 3.0 and Xiaomi `MiMo` (151,643-token vocabulary, NFC
	/// input).
	Qwen2,
	/// `MiniMax` Text-01 through M3.x (200,000-token vocabulary, NFC input).
	MiniMax,
	/// Llama 4 and Meta's Muse Spark, Wonder, Ember and Glimmer
	/// (200,000-token vocabulary).
	Llama4,
	/// Gemma 3 `SentencePiece` tokenizer used by Google's local Gemini SDK.
	Gemma3,
	/// Gemma 4 E4B tokenizer used by Google's local Gemini SDK.
	Gemma4,
	/// Gemini 4 Argon / Hydrogen / Carbon / Neon, reconstructed from billed
	/// prompt counts; approximate.
	Gemini4,
	/// `TypeSafe` Jev 1.13 `state` input tokens (measured reconstruction).
	Jev,
}

impl Encoding {
	/// Content token count of `text` (no added specials or message frame),
	/// in any UTF flavor.
	pub fn count<T: Text + ?Sized>(self, text: &T) -> u32 {
		let units = text.as_units();
		match self {
			Self::ClaudeV3 => claude::content_token_count(units, claude::Family::V3),
			Self::ClaudeV47 => claude::content_token_count(units, claude::Family::V47),
			Self::ClaudeV5 => claude::content_token_count(units, claude::Family::V5),
			Self::ClaudeV5Sonnet => claude::content_token_count(units, claude::Family::V5Sonnet),
			Self::Gemma3 => gemma3::count(&lossy(units)),
			Self::Gemma4 => gemma4::count(&lossy(units)),
			Self::Gemini4 => gemini4::count(&lossy(units)),
			Self::Jev => jev::content_token_count(units),
			_ => tables::bpe_for(self).count(units),
		}
	}

	/// Token ids for `text`, in any UTF flavor.
	///
	/// `None` for count-only reconstructions and estimates.
	pub fn encode<T: Text + ?Sized>(self, text: &T) -> Option<Vec<u32>> {
		let units = text.as_units();
		match self {
			Self::ClaudeV3
			| Self::ClaudeV47
			| Self::ClaudeV5
			| Self::ClaudeV5Sonnet
			| Self::Gemini4
			| Self::Jev => None,
			Self::Gemma3 => Some(gemma3::encode(&lossy(units))),
			Self::Gemma4 => Some(gemma4::encode(&lossy(units))),
			_ => Some(tables::bpe_for(self).encode(units)),
		}
	}
}

/// The codepoint at `units[i]` and its length in units.
///
/// [`xutf::Encoding::decode`], except that a lone surrogate decodes as
/// U+FFFD one unit at a time, as `String::from_utf16_lossy` and a JS
/// string's UTF-8 encoding treat it: xutf's permissive codec pairs a high
/// surrogate with whatever unit follows it. UTF-8 input is taken to be valid,
/// as a `str` is.
#[inline]
pub(crate) fn decode<U: Unit>(units: &[U], i: usize) -> (char, usize) {
	let unit = units[i].to_u32();
	// ASCII is one unit in every flavor; code and English text are mostly it.
	if unit < 0x80 {
		return (char::from(unit as u8), 1);
	}
	if <U::Native as xutf::Encoding>::KIND == Kind::Utf16
		&& (0xd800..0xdc00).contains(&unit)
		&& !units
			.get(i + 1)
			.is_some_and(|low| (0xdc00..0xe000).contains(&low.to_u32()))
	{
		return (char::REPLACEMENT_CHARACTER, 1);
	}
	let mut rest = &units[i..];
	let cp = <U::Native as xutf::Encoding>::decode(&mut rest);
	(char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER), units.len() - i - rest.len())
}

/// The codepoints of `units`, each from [`decode`].
pub(crate) fn chars<U: Unit>(units: &[U]) -> impl Iterator<Item = char> + '_ {
	let mut pos = 0;
	iter::from_fn(move || {
		(pos < units.len()).then(|| {
			let (c, len) = decode(units, pos);
			pos += len;
			c
		})
	})
}

/// `units` as bytes when they are UTF-8 code units.
#[inline]
pub(crate) fn utf8_units<U: Unit>(units: &[U]) -> Option<&[u8]> {
	(<U::Native as xutf::Encoding>::KIND == Kind::Utf8).then(|| {
		// SAFETY: `Unit` is sealed to `u8`/`u16`/`u32` and only `u8` is
		// natively UTF-8, so `U` is `u8`.
		unsafe { slice::from_raw_parts(units.as_ptr().cast::<u8>(), units.len()) }
	})
}

/// `units` as a string: borrowed when they are UTF-8, decoded by [`chars`]
/// otherwise.
pub(crate) fn lossy<U: Unit>(units: &[U]) -> Cow<'_, str> {
	match utf8_units(units) {
		Some(bytes) => String::from_utf8_lossy(bytes),
		None => Cow::Owned(chars(units).collect()),
	}
}

#[cfg(test)]
#[path = "tests"]
mod tests {
	#[path = "claude.rs"]
	mod claude;
	#[path = "deepseek.rs"]
	mod deepseek;
	#[path = "fixture.rs"]
	mod fixture;
	#[path = "gemma4.rs"]
	mod gemma4;
	#[path = "glm.rs"]
	mod glm;
	#[path = "jev.rs"]
	mod jev;
	#[path = "kimi.rs"]
	mod kimi;
	#[path = "llama4.rs"]
	mod llama4;
	#[path = "minimax.rs"]
	mod minimax;
	#[path = "openai.rs"]
	mod openai;
	#[path = "qwen.rs"]
	mod qwen;
	#[path = "qwen2.rs"]
	mod qwen2;
	#[path = "rank_table.rs"]
	mod rank_table;
}
