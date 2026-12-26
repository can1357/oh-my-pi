//! Quote removal over a parsed [`Word`]: the bytes a word hands its command
//! once the shell strips the quotes.

use alloc::vec::Vec;

use super::{Part, Seq, Word, WordPart, ansi_decode_all, zsh::tok};
use crate::bash::decode_zsh_dollar_quote;

/// Quote removal only: expansions, translations and unquoted tilde are not
/// literals.
pub(crate) fn literal(word: Word<'_>) -> Option<String> {
	let mut out = Vec::new();
	append_value(word.parts(), false, None, &mut out)?;
	String::from_utf8(out).ok()
}

/// What `word` hands its command once the shell removes the quotes, for a
/// static reader that only has the parsed words (a launcher walk, a spawn). An
/// expansion, known only when the shell runs it, stands as `$`, so the word
/// still reads as an option or a path by its literal text (`--registry=$URL`,
/// `"$HOME/bin/omp"`).
pub(crate) fn command_value(word: Word<'_>) -> Vec<u8> {
	let mut out = Vec::new();
	// Known only when the shell runs it: read each expansion as one.
	let _ = append_value(word.parts(), false, Some(b'$'), &mut out);
	out
}

/// Append the bytes `parts` have after quote removal. `expansion` is the byte
/// standing for an expansion, or `None` when the caller needs a literal.
fn append_value(
	parts: Seq<'_, WordPart<'_>>,
	quoted: bool,
	expansion: Option<u8>,
	out: &mut Vec<u8>,
) -> Option<()> {
	for part in parts {
		match part.get() {
			Part::Lit(bytes) if expansion.is_some() || quoted || !bytes.contains(&b'~') => {
				out.extend_from_slice(bytes);
			},
			Part::Escaped(bytes) | Part::SQuote(bytes) => out.extend_from_slice(bytes),
			// A translation hands `$`'s result; only the shell reads it.
			Part::DQuote(parts) => append_value(parts, true, expansion, out)?,
			Part::Locale(parts) if expansion.is_some() => append_value(parts, true, expansion, out)?,
			// Bash ends `$'…'` at a NUL.
			Part::AnsiC(bytes) if expansion.is_some() || !quoted => {
				let decoded = ansi_decode_all(bytes);
				out.extend_from_slice(decoded.split(|b| *b == 0).next().unwrap_or_default());
			},
			Part::DroppedQuote if expansion.is_some() => {},
			Part::Zsh(bytes) if let Some(exp) = expansion => append_zsh_value(bytes, exp, out),
			_ => out.push(expansion?),
		}
	}
	Some(())
}

/// Quote removal over a zsh-tokenized word (`Part::Zsh`), standing each
/// expansion or substitution token in as `expansion` (same contract as
/// [`command_value`]).
fn append_zsh_value(bytes: &[u8], expansion: u8, out: &mut Vec<u8>) {
	let mut i = 0usize;
	while i < bytes.len() {
		let c = bytes[i];
		if c == tok::META {
			if i + 1 < bytes.len() {
				out.push(bytes[i + 1] ^ 32);
				i += 2;
			} else {
				i += 1;
			}
			continue;
		}
		if c == tok::STRING && bytes.get(i + 1) == Some(&tok::SNULL) {
			let (text, consumed) = decode_zsh_dollar_quote(&bytes[i + 2..]);
			let decoded = tok::unmetafy(&text);
			out.extend_from_slice(decoded.split(|&b| b == 0).next().unwrap_or_default());
			i += 2 + consumed;
			continue;
		}
		match c {
			tok::BNULLKEEP => out.push(b'\\'),
			tok::SNULL | tok::DNULL | tok::BNULL | tok::NULARG => {},
			tok::STRING
			| tok::QSTRING
			| tok::TICK
			| tok::QTICK
			| tok::INPAR
			| tok::OUTPAR
			| tok::INPARMATH
			| tok::OUTPARMATH
			| tok::INANG
			| tok::OUTANG
			| tok::OUTANGPROC
			| tok::MARKER => out.push(expansion),
			tok::EQUALS => {
				if (i == 0 && bytes.len() > 1) || bytes.get(i + 1) == Some(&tok::INPAR) {
					out.push(expansion);
				} else {
					out.push(b'=');
				}
			},
			_ => {
				if let Some(ch) = tok::tok_char(c) {
					out.push(ch);
				} else {
					out.push(c);
				}
			},
		}
		i += 1;
	}
}
