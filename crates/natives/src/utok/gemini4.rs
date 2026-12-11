//! Gemini 4 (Argon, Hydrogen, Carbon, Neon) text tokens, reconstructed from
//! billed `usage.prompt_tokens` alone. Vertex `countTokens`/`computeTokens`
//! report Gemma 3's tokenization for these models, not what is billed.
//!
//! `data/gemini4.bin.zst` is a `SentencePiece` model derived from Gemma 3's
//! (see `data/README.md`): measured-absent pieces and characters removed,
//! measured-new characters and pieces added. Counts are approximate (see the
//! README for held-out error). The text rules below were each measured
//! against billing
//! (`fixtures/gemini4-hydrogen-boundaries.json`):
//!
//! - trailing whitespace is trimmed with ECMAScript `trimEnd`'s set; leading
//!   whitespace is kept, except up to 30 LFs, which join the chat template's
//!   final LF;
//! - CRLF runs are their own tokens, up to 31 pairs each;
//! - a literal U+2581 costs its 3 UTF-8 bytes instead of reading as a space;
//! - no token crosses a lowercase→uppercase letter boundary.
//!
//! Counts are content only: the chat frame (31 tokens on Argon, Hydrogen and
//! Carbon; 34 on Neon) is excluded. Prompts that trip the provider's own
//! injected instructions (some identity and safety words) bill more than this.

use std::sync::LazyLock;

use xutf::{GeneralCategory, Ucd};

use super::spm::Spm;

static MODEL: LazyLock<Spm> =
	LazyLock::new(|| Spm::load(include_bytes!("../../data/gemini4.bin.zst")));

/// ECMAScript `String.prototype.trimEnd`: `WhiteSpace` + `LineTerminator`.
const TRIM: &[char] = &[
	'\t', '\n', '\u{b}', '\u{c}', '\r', ' ', '\u{a0}', '\u{1680}', '\u{2000}', '\u{2001}',
	'\u{2002}', '\u{2003}', '\u{2004}', '\u{2005}', '\u{2006}', '\u{2007}', '\u{2008}', '\u{2009}',
	'\u{200a}', '\u{2028}', '\u{2029}', '\u{202f}', '\u{205f}', '\u{3000}', '\u{feff}',
];
/// Leading LFs that merge into the template's final LF (its runs cap at 31).
const TEMPLATE_LF: usize = 30;
/// Repeats per whitespace-run piece; CRLF runs follow the same cap.
const RUN: usize = 31;
const MARKER: char = '\u{2581}';

/// Billed content tokens of `text` sent as one user message.
pub(super) fn count(text: &str) -> u32 {
	let text = text.trim_end_matches(TRIM);
	let leading = text.len() - text.trim_start_matches('\n').len();
	let text = &text[leading.min(TEMPLATE_LF)..];
	let mut n = 0;
	let mut start = 0;
	let mut chars = text.char_indices().peekable();
	while let Some((i, ch)) = chars.next() {
		if ch == MARKER {
			n += segment(&text[start..i]) + 3;
			start = i + MARKER.len_utf8();
		} else if ch == '\r' && text[i..].starts_with("\r\n") {
			let pairs = text.as_bytes()[i..]
				.as_chunks::<2>()
				.0
				.iter()
				.take_while(|p| **p == *b"\r\n")
				.count();
			n += segment(&text[start..i]) + u32::try_from(pairs.div_ceil(RUN)).unwrap_or(u32::MAX);
			start = i + 2 * pairs;
			while chars.next_if(|&(j, _)| j < start).is_some() {}
		}
	}
	n + segment(&text[start..])
}

/// Tokens of a run without markers or CRLF, split at lowercase→uppercase.
fn segment(text: &str) -> u32 {
	let mut n = 0;
	let mut start = 0;
	let mut lower = false;
	for (i, ch) in text.char_indices() {
		let category = ch.general_category();
		if lower && category == GeneralCategory::UppercaseLetter {
			n += spm_count(&text[start..i]);
			start = i;
		}
		lower = category == GeneralCategory::LowercaseLetter;
	}
	n + spm_count(&text[start..])
}

fn spm_count(text: &str) -> u32 {
	let mut n = 0;
	if !text.is_empty() {
		MODEL.for_each_id(text, |_| n += 1);
	}
	n
}

#[cfg(test)]
mod tests {
	use super::count;

	/// Each rule was measured against billing; losing one shifts ordinary
	/// counts.
	#[test]
	fn applies_measured_billing_rules() {
		assert_eq!(count(" \n\t\u{3000}"), 0);
		let base = count("Hello world");
		assert_eq!(count("Hello world \t\n\u{3000}\u{feff}"), base);
		assert_eq!(count(&format!("{}Hello world", "\n".repeat(30))), base);
		assert_eq!(count(&format!("{}Hello world", "\n".repeat(31))), base + 1);

		let (ab, cd) = (count("ab"), count("cd"));
		assert_eq!(count(&format!("ab{}cd", "\r\n".repeat(31))), ab + 1 + cd);
		assert_eq!(count(&format!("ab{}cd", "\r\n".repeat(32))), ab + 2 + cd);
		assert_eq!(count("ab\u{2581}cd"), ab + 3 + cd);
		assert_eq!(
			count("getElementById"),
			["get", "Element", "By", "Id"]
				.map(count)
				.iter()
				.sum::<u32>()
		);
	}

	/// `TokenSave`'s 41-language prompts, billed on Argon and never used to fit
	/// the asset.
	#[test]
	fn beats_gemma3_on_independent_billed_prompts() {
		#[derive(serde::Deserialize)]
		struct Fixture {
			rows: Vec<Row>,
		}
		#[derive(serde::Deserialize)]
		struct Row {
			text:   String,
			tokens: u32,
		}
		let fixture: Fixture =
			serde_json::from_str(include_str!("../../fixtures/gemini4-language-tax.json")).unwrap();
		let error = |f: fn(&str) -> u32| -> u32 {
			fixture
				.rows
				.iter()
				.map(|r| f(&r.text).abs_diff(r.tokens))
				.sum()
		};
		let (ours, gemma3) = (error(count), error(super::super::gemma3::count));
		assert!(ours * 5 < gemma3 * 3, "absolute error {ours}, Gemma 3 {gemma3}");
	}
}
