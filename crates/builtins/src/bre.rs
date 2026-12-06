//! Translate POSIX BREs and EREs for the Rust regex engines used by
//! `grep`, `sed`, and `nl`.

#[cfg(any(feature = "util.grep", feature = "util.sed"))]
use std::borrow::Cow;
use std::{iter::Peekable, str::Chars};

/// Whether the target engine supports back-references.
///
/// `sed` compiles with `fancy-regex`, which does; `grep` compiles with
/// `grep-regex` (the `regex` crate), which does not. When back-references are
/// unsupported the sequence is passed through unchanged, leaving the caller's
/// own compilation failure to decide what happens next.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Backrefs {
	Supported,
	Unsupported,
}

/// Whether a `*` or `\{…\}` may follow another repetition (`a**`, `a\+*`).
///
/// GNU sed refuses it ("Invalid preceding regular expression"); GNU grep and
/// `nl` accept it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum StackedRepeats {
	Allowed,
	Refused,
}

/// How a bracket range reads where case does not matter. glibc checks the
/// range against the upper case of its ends, in the locale's rules, and
/// refuses one whose upper-cased ends run backwards: `[Z-a]`, and in a UTF-8
/// locale `[Z-ı]`, whose `ı` upper-cases to `I`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum RangeCase {
	/// Case matters: a range runs between its ends as written.
	Exact,
	/// glibc's reading in a UTF-8 locale, GNU grep's `-i` and GNU sed's `I`
	/// there: a character is in the range where its upper case runs between
	/// the upper-cased ends, so `[a-Z]` holds `b`, and `[A-z]` and `[Z-~]` hold
	/// no `_` and no `a`.
	Folded,
	/// GNU grep's `-i` in the C locale, and GNU sed's `I` there on an address
	/// with `M`, where GNU's dfa alone reads a range, as written, in a bracket
	/// that holds no equivalence class and no collating symbol: `[A-z]` holds
	/// `_`, and `[a-Z]` holds nothing.
	Written,
	/// GNU sed's `I` in the C locale. A range reads as written, as under
	/// `Written`, unless its list holds one that runs backwards. Such a list
	/// reads whole, by GNU's dfa as written with both cases of each letter,
	/// and by glibc with each range read by its upper-cased ends: a plain
	/// list holds what both readings hold, so `[@-aa-Z]` holds no `_`, and a
	/// negated one leaves out what either holds, so `[^a-Z]` holds no letter.
	/// A list that holds such a range and a member outside ASCII is refused.
	Filtered,
	/// glibc's reading in the C locale: as `Folded`, in ASCII's case rules.
	/// GNU's dfa leaves a bracket that holds an equivalence class or a
	/// collating symbol to glibc, so under `Written` and `Filtered` such a
	/// bracket reads so: `[[=a=]a-Z]` holds `b`, and `[[=a=]A-z]` no `_`.
	FoldedAscii,
}

/// How the locale writes a character outside ASCII: as one character, in a
/// UTF-8 locale, or as the bytes of its UTF-8, each a character, in the C
/// locale, where GNU grep refuses a collating symbol or an equivalence class
/// of such a character (`[[.é.]]`, `[[=é=]]`) as several collating elements.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Encoding<'e> {
	Utf8,
	Bytes,
	/// As `Utf8`, with each of sed's numeric escapes of a byte outside ASCII
	/// that [`ByteEscapes`] names written as the engines' escape of its byte,
	/// `\xHH`, for the readings that take the byte.
	Escaped(&'e ByteEscapes),
}

impl Encoding<'_> {
	/// Whether `c`, just read from the pattern, with `rest` left, is a
	/// numeric escape of a byte.
	fn escapes(self, c: char, rest: &Peekable<Chars<'_>>) -> bool {
		let Self::Escaped(escapes) = self else { return false };
		!c.is_ascii()
			&& escapes
				.outside_ascii
				.checked_sub(rest.clone().filter(|c| !c.is_ascii()).count() + 1)
				.is_some_and(|place| escapes.places.binary_search(&place).is_ok())
	}
}

/// The numeric escapes of bytes outside ASCII (`\xHH`, `\oNNN` and `\dNNN`)
/// in a pattern for sed, which holds each as the character of the byte's
/// code point. Each is known by its place among the pattern's characters
/// outside ASCII, which [`word_anchors_before_repetition`] keeps.
#[derive(PartialEq, Eq, Debug)]
#[cfg_attr(not(feature = "util.sed"), allow(dead_code, reason = "only sed reads numeric escapes"))]
pub(crate) struct ByteEscapes {
	/// How many characters outside ASCII the pattern holds.
	outside_ascii: usize,
	/// The places of the escapes among them, in order.
	places:        Box<[usize]>,
}

impl ByteEscapes {
	/// The escapes of `pattern` that start at its byte offsets `at`, in order.
	#[cfg(feature = "util.sed")]
	pub(crate) fn new(pattern: &str, at: &[usize]) -> Self {
		let outside_ascii = |text: &str| text.chars().filter(|c| !c.is_ascii()).count();
		Self {
			outside_ascii: outside_ascii(pattern),
			places:        at.iter().map(|&at| outside_ascii(&pattern[..at])).collect(),
		}
	}
}

/// What the engine searches, which decides how glibc's start and end of the
/// text, `` \` `` and `\'`, are written for it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[allow(dead_code, reason = "each variant is used by a different utility feature")]
pub(crate) enum Haystack {
	/// One line at a time (`nl`), `grep`'s records, which `grep-regex`
	/// matches one at a time, or `fswatch`'s path: the anchors are `^` and
	/// `$`. A `\{` that opens no interval right after either, at the start of
	/// a branch, is text, as GNU grep and nl read it.
	Lines,
	/// `sed`'s pattern space, where the `M` flag makes `^` and `$` match at
	/// each line: the anchors are `\A` and `\z`. GNU sed refuses a `\{` that
	/// opens no interval right after either.
	Text,
}

impl Haystack {
	/// glibc's start (`` \` ``) or end (`\'`) of the text, for the engine.
	fn text_anchor(self, end: bool) -> &'static str {
		match (self, end) {
			(Self::Lines, false) => "^",
			(Self::Lines, true) => "$",
			(Self::Text, false) => r"\A",
			(Self::Text, true) => r"\z",
		}
	}

	/// How the translators wrote either escape before reading buffer anchors.
	fn earlier_anchor(self, end: bool) -> &'static str {
		match (self, end) {
			(Self::Lines, false) => r"\`",
			(Self::Lines, true) => r"\'",
			(Self::Text, false) => r"\A",
			(Self::Text, true) => r"\z",
		}
	}
}

/// Whether glibc reads `\c` as `c` itself, as it reads `\d` as `d` and `\x`
/// as `x`, where the engines read a digit class and a hex escape. GNU's own
/// escapes (`\w`, `\s`, `\b` and their capitals) and back-references (`\1`
/// to `\9`) keep their meaning, and so does a backslash before punctuation,
/// which the engines read as glibc does.
fn is_ordinary_escape(c: char) -> bool {
	!c.is_ascii() || (c.is_ascii_alphanumeric() && !matches!(c, 'w' | 'W' | 's' | 'S' | 'b' | 'B' | '1'..='9'))
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[allow(dead_code, reason = "only grep and sed translate extended patterns")]
pub(crate) enum Syntax {
	Basic,
	Extended,
}

/// What the search adds to its patterns when [`Reading::for_patterns`]
/// chooses. Each field can change which text the engine matches.
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct Search {
	/// grep's `-w`, where `-x` does not take precedence over it.
	pub(crate) word:        bool,
	/// The search ignores case: grep's `-i`, `sed`'s `I` flag, an `fswatch`
	/// filter that is not case sensitive.
	pub(crate) ignore_case: bool,
	/// The records end in NUL: `grep -z`, `sed -z`.
	pub(crate) null_data:   bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Reading {
	Converted,
	Earlier,
}

impl Reading {
	/// Choose once, before translating any of the patterns. The earlier reading
	/// applies to the whole set when it holds a converted piece (a buffer anchor
	/// or an ordinary escape) and also a second pattern, an alternation, a
	/// group, a repetition, one of `\s \S \w \W \< \> \b \B`, or when the
	/// `search` has any of its options. Each can change which match the engine
	/// chooses, or which characters it reads as spaces, word characters or
	/// equal letters.
	pub(crate) fn for_patterns(patterns: &[impl AsRef<str>], syntax: Syntax, search: Search) -> Self {
		let mut converted = false;
		let mut combined = search.word || search.ignore_case || search.null_data || patterns.len() > 1;
		for pattern in patterns {
			let pattern = pattern.as_ref();
			if !pattern.as_bytes().contains(&b'\\') {
				continue;
			}
			let mut chars = pattern.chars().peekable();
			let mut has_atom = false;
			let mut first = true;
			while let Some(c) = chars.next() {
				let at_start = std::mem::replace(&mut first, false);
				let token = if c == '\\' {
					let Some(escaped) = chars.next() else { break };
					if matches!(escaped, '`' | '\'') {
						converted = true;
						if combined {
							return Self::Earlier;
						}
						continue;
					}
					// A non-ASCII escape (`\é`) needs no list check: the earlier reading
					// is an error in grep and the same match in sed, so nothing is lost.
					if escaped.is_ascii() && is_ordinary_escape(escaped) {
						converted = true;
						// Only one ordinary escape and one operator, with no
						// surrounding text, may keep the converted reading.
						if !combined && at_start && syntax.single_repeat(chars.clone()) {
							break;
						}
					}
					combined |= matches!(escaped, 's' | 'S' | 'w' | 'W' | '<' | '>' | 'b' | 'B');
					match (syntax, escaped) {
						(Syntax::Basic, '(' | ')' | '|') => true,
						(Syntax::Basic, '?' | '+') => true,
						(Syntax::Basic, '{') => match read_bre_interval(&mut chars.clone()) {
							Ok(BreInterval::Exact(_)) => true,
							Ok(BreInterval::Range(low, high)) => (has_atom || low.is_some()) && low <= high.or(low),
							Err(_) => false,
						},
						_ => false,
					}
				} else {
					match (syntax, c) {
						(_, '[') => {
							skip_bracket(&mut chars);
							false
						},
						(_, '*') | (Syntax::Extended, '?' | '+') => true,
						(Syntax::Extended, '(' | '|') => true,
						(Syntax::Extended, '{') => matches!(
							classify_brace(&mut chars.clone()),
							Brace::Interval | Brace::Invalid(BreError::IntervalTooBig)
						),
						_ => false,
					}
				};
				combined |= token;
				if converted && combined {
					return Self::Earlier;
				}
				has_atom = true;
			}
		}
		Self::Converted
	}

	fn converts(self, escaped: char) -> bool {
		self == Self::Converted && is_ordinary_escape(escaped)
	}
}

impl Syntax {
	/// Whether `rest`, the text after an ordinary escape, is one repetition
	/// operator and nothing else. A BRE interval is read, and checked, by the
	/// parser the translator uses, so it accepts only what the translator does.
	fn single_repeat(self, mut rest: Peekable<Chars<'_>>) -> bool {
		match (self, rest.next()) {
			(_, Some('*')) | (Self::Extended, Some('?' | '+')) => rest.next().is_none(),
			(Self::Basic, Some('\\')) => match rest.next() {
				Some('?' | '+') => rest.next().is_none(),
				Some('{') => read_bre_interval(&mut rest).and_then(BreInterval::validate).is_ok() && rest.next().is_none(),
				_ => false,
			},
			(Self::Extended, Some('{')) => {
				matches!(classify_brace(&mut rest), Brace::Interval) && rest.next().is_none()
			},
			_ => false,
		}
	}
}

/// Skip a POSIX bracket expression, including a leading literal `]` and
/// any character classes, collating symbols and equivalence classes.
fn skip_bracket(chars: &mut Peekable<Chars<'_>>) {
	chars.next_if_eq(&'^');
	chars.next_if_eq(&']');
	while let Some(c) = chars.next() {
		if c == ']' {
			break;
		}
		if c == '[' && let Some(marker) = chars.next_if(|c| matches!(c, ':' | '.' | '=')) {
			while let Some(c) = chars.next() {
				if c == marker && chars.next_if_eq(&']').is_some() {
					break;
				}
			}
		}
	}
}

/// `pattern`, sed's BRE or ERE, with each repetition operator right after a
/// run of word anchors (`\<`, `\>`, `\b` and `\B`, with `^` and `$`) read as
/// GNU sed 4.9 reads it. Measured: in a BRE `*`, `\+` and `\?` there are the
/// characters `*`, `+` and `?` (`s/a\>*/X/` gives `X` on `a*` and changes
/// nothing on `a`), and an interval there, as every operator there in an ERE,
/// is refused as an operator with nothing to repeat. A run that holds `` \` ``
/// or `\'` keeps the reading [`Reading::for_patterns`] chooses for it.
#[cfg(feature = "util.sed")]
pub(crate) fn word_anchors_before_repetition(pattern: &str, syntax: Syntax) -> Result<Cow<'_, str>, BreError> {
	// The byte offset in `pattern` where `chars` stands.
	let offset = |chars: &Peekable<Chars<'_>>| pattern.len() - chars.clone().map(char::len_utf8).sum::<usize>();
	let mut written = String::new();
	let mut copied = 0;
	// Whether the run of anchors read so far holds `` \` `` or `\'`.
	let mut buffer_anchor = false;
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		let escaped = match c {
			'\\' => chars.next(),
			'^' | '$' => continue,
			'[' => {
				skip_bracket(&mut chars);
				None
			},
			_ => None,
		};
		match escaped {
			Some('`' | '\'') => buffer_anchor = true,
			Some('<' | '>' | 'b' | 'B') if !buffer_anchor => {
				let mut after = chars.clone();
				let character = match (syntax, after.next()) {
					(Syntax::Extended, Some('*' | '+' | '?')) => return Err(BreError::RepetitionOperandMissing),
					(Syntax::Extended, Some('{'))
						if matches!(classify_brace(&mut after.clone()), Brace::Interval | Brace::Invalid(BreError::IntervalTooBig)) =>
					{
						return Err(BreError::RepetitionOperandMissing);
					},
					(Syntax::Basic, Some('*')) => r"\*",
					(Syntax::Basic, Some('\\')) => match after.next() {
						Some('+') => "+",
						Some('?') => "?",
						Some('{')
							if matches!(
								read_bre_interval(&mut after.clone()).and_then(BreInterval::validate),
								Ok(_) | Err(BreError::IntervalTooBig)
							) =>
						{
							return Err(BreError::RepetitionOperandMissing);
						},
						_ => continue,
					},
					_ => continue,
				};
				written.push_str(&pattern[copied..offset(&chars)]);
				written.push_str(character);
				copied = offset(&after);
				chars = after;
			},
			Some('<' | '>' | 'b' | 'B') => {},
			_ => buffer_anchor = false,
		}
	}
	Ok(if copied == 0 {
		pattern.into()
	} else {
		written.push_str(&pattern[copied..]);
		written.into()
	})
}

/// A pattern the BRE dialect cannot express.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(
	not(any(feature = "util.grep", feature = "util.sed")),
	allow(dead_code, reason = "only grep's ERE validation raises some variants")
)]
pub(crate) enum BreError {
	/// A repetition operator with nothing to repeat, where the tools error
	/// rather than treating the character as a literal.
	RepetitionOperandMissing,
	/// A `[` with no closing `]`, or a `[:`, `[.` or `[=` with no closing partner.
	UnmatchedBracket,
	/// A `[` or `[^` that ends an ERE, which glibc rejects as malformed outright.
	BracketAtEnd,
	/// A `[:name:]` naming no POSIX class.
	InvalidClassName,
	/// A `[.x.]` or `[=x=]` that is not a single character.
	InvalidCollation,
	InvalidCharacterRange,
	/// A `(` (ERE) or `\(` (BRE) that is never closed.
	UnmatchedParen,
	/// A `)` (sed's ERE) or `\)` (BRE) that closes no group.
	UnmatchedCloseParen,
	/// A BRE `\{` with no closing `\}`.
	UnmatchedBrace,
	/// An ERE interval `{}` or `{n,m}` with `n > m`.
	InvalidInterval,
	/// An ERE interval bound above glibc's `RE_DUP_MAX` (32767).
	IntervalTooBig,
	/// An ERE ending in an unescaped `\`.
	TrailingBackslash,
	/// An ERE back-reference to a group that is not closed before it.
	InvalidBackReference,
}

impl BreError {
	/// The BSD wording `nl` prints; conditions only the ERE validation raises
	/// have no BSD form and use glibc's.
	#[cfg_attr(not(feature = "util.nl"), allow(dead_code, reason = "only nl prints the BSD wording"))]
	pub(crate) fn message(self) -> &'static str {
		match self {
			Self::RepetitionOperandMissing => "repetition-operator operand invalid",
			Self::UnmatchedBracket | Self::InvalidClassName | Self::InvalidCollation => {
				"invalid character class, equivalence class, or collating element"
			},
			Self::InvalidCharacterRange => "invalid character range",
			_ => self.gnu_message(),
		}
	}

	/// glibc's `regerror` text for this condition, which GNU grep prints.
	pub(crate) fn gnu_message(self) -> &'static str {
		match self {
			Self::RepetitionOperandMissing => "Invalid preceding regular expression",
			Self::UnmatchedBracket => "Unmatched [, [^, [:, [., or [=",
			Self::BracketAtEnd => "Invalid regular expression",
			Self::InvalidClassName => "Invalid character class name",
			Self::InvalidCollation => "Invalid collation character",
			Self::InvalidCharacterRange => "Invalid range end",
			Self::UnmatchedParen => r"Unmatched ( or \(",
			Self::UnmatchedCloseParen => r"Unmatched ) or \)",
			Self::UnmatchedBrace => r"Unmatched \{",
			Self::InvalidInterval => r"Invalid content of \{\}",
			Self::IntervalTooBig => "Regular expression too big",
			Self::TrailingBackslash => "Trailing backslash",
			Self::InvalidBackReference => "Invalid back reference",
		}
	}
}

/// Convert a primitive BRE pattern to a safe ERE-compatible pattern string.
/// - Replaces `\(`, `\)`, `\?`, `\+`, `\|`, `\{` and `\}` with `(`, `)`, `?`,
///   `+`, `|`, `{` and `}`.
/// - Puts single-digit back-references in non-capturing groups.
/// - Escapes ERE-only metacharacters: `+ ? { } | ( )`.
/// - Translates POSIX bracket expressions.
/// - Reads ordinary escapes and buffer anchors according to `reading`.
///
/// A repetition character with **no preceding atom** is emitted as a literal,
/// per POSIX: "an asterisk that is the first character of an RE ... shall lose
/// its special meaning". The same applies directly after `^`, `\(` or `\|`.
/// This matters because the target engines accept `^+` and compile it as
/// `(?:^)+`, which matches the empty string at every line start - so a pattern
/// meant to find a few lines silently matches all of them.
///
/// Malformed patterns are refused with glibc's error, as GNU grep and sed do:
/// unbalanced `\(`/`\)`, an unclosed or malformed `\{…\}`, a back-reference
/// to a group not yet closed, a trailing `\`, and bad bracket expressions.
/// `case` controls how bracket ranges are read; `encoding` controls how
/// non-ASCII characters are represented.
pub(crate) fn bre_to_ere(
	pattern: &str,
	backrefs: Backrefs,
	stacked: StackedRepeats,
	case: RangeCase,
	encoding: Encoding<'_>,
	haystack: Haystack,
	reading: Reading,
) -> Result<String, BreError> {
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	// Numbers of the groups still open, how many were opened, and a bit per
	// closed group `\1`-`\9` may name.
	let mut open_groups = Vec::new();
	let mut groups = 0u32;
	let mut closed_groups = 0u16;
	// Where each open group starts in `result`, and where the last repeatable
	// piece starts: a quantifier stacked on another wraps that piece.
	let mut group_starts = Vec::new();
	let mut piece_start = 0usize;

	// Whether something repeatable precedes the current position. False at the
	// start of the pattern and directly after `\(` or `\|`, which are exactly
	// the positions where a repetition character is not an operator and where
	// `^` IS an anchor. One piece of state answers both questions.
	let mut has_atom = false;
	// Whether a branch-start `^` has already been consumed as an anchor. Only
	// the FIRST caret of a branch anchors: measured, `grep -c '^^'` counts
	// lines beginning with a literal caret and `sed 's/^^/X/'` rewrites only
	// those, so a second caret is an ordinary character. Keyed off `has_atom`
	// alone, both carets became zero-width anchors and every line matched.
	let mut anchored = false;
	// Whether the previous token was a repetition operator, for `stacked`.
	let mut after_repeat = false;
	// Whether the previous token was `` \` `` or `\'` read as an anchor.
	let mut buffer_anchor = false;
	while let Some(c) = chars.next() {
		let mut token_start = result.len();
		let was_repeat = after_repeat;
		let stacking = was_repeat && stacked == StackedRepeats::Refused;
		after_repeat = false;
		let after_buffer_anchor = std::mem::take(&mut buffer_anchor);
		// Set by tokens that are not atoms of their own: anchors, and a group
		// end, whose piece starts at its `(`.
		let mut not_atom = false;
		if c == '\\' {
			match chars.peek() {
				Some('(') => {
					chars.next();
					group_starts.push(result.len());
					result.push('('); // Group start
					groups += 1;
					open_groups.push(groups);
					has_atom = false;
					anchored = false;
				},
				Some(')') => {
					chars.next();
					let group = open_groups.pop().ok_or(BreError::UnmatchedCloseParen)?;
					if group <= 9 {
						closed_groups |= 1 << group;
					}
					result.push(')'); // Group end
					piece_start = group_starts.pop().unwrap_or(token_start);
					not_atom = true;
					has_atom = true;
				},
				Some('?') => {
					chars.next();
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('?'); // Quantifier 0 or 1
						after_repeat = true;
					} else {
						result.push_str(r"\?"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('+') => {
					chars.next();
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('+'); // Quantifier 1 or more
						after_repeat = true;
					} else {
						result.push_str(r"\+"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				Some('|') => {
					chars.next();
					result.push('|'); // Alternation operator
					has_atom = false;
					anchored = false;
				},
				Some('{') => {
					chars.next();
					// A brace quantifier with nothing to repeat is an ERROR in
					// both tools, not a literal brace: measured,
					// `grep '\{1,4\}'` and `sed 's/\{1,3\}/X/'` each report
					// "repetition-operator operand invalid".
					//
					// It cannot simply be emitted as an operator and left to
					// the engine. `^\{1,4\}` becomes `^{1,4}`, which BOTH
					// engines accept as `(?:^){1,4}` - matching the empty
					// string at every line start, so the pattern silently
					// selects every line with a success exit status. That is
					// the same fail-open this module exists to close, and it
					// has to be refused here because no later layer sees it.
					//
					// Right after `` \` `` or `\'` at the start of a branch, a
					// `\{` that opens no interval is text to grep, nl and fswatch.
					if !has_atom && after_buffer_anchor && haystack == Haystack::Lines {
						result.push_str(r"\{");
						has_atom = true;
					} else if !has_atom || stacking {
						return Err(BreError::RepetitionOperandMissing);
					} else {
						group_stacked(&mut result, piece_start, was_repeat);
						push_bre_interval(&mut result, &mut chars)?;
						after_repeat = true;
					}
				},
				Some('}') => {
					// Closes no interval: an ordinary brace.
					chars.next();
					result.push_str(r"\}");
					has_atom = true;
				},
				Some(v) if matches!(v, '1'..='9') => {
					// Back-reference.  In sed BREs these are single-digit
					// (\1-\9) whereas fancy_regex supports multi-digit
					// back-references. Put them in a non-capturing group
					// to avoid having the number extend beyond the single
					// digit. Example: In sed \11 matches group 1 followed
					// by '1', not group 11.
					let v = *v;
					chars.next();
					if let Some(group @ 1..=9) = v.to_digit(10)
						&& closed_groups & (1 << group) == 0
					{
						return Err(BreError::InvalidBackReference);
					}
					match backrefs {
						Backrefs::Supported => result.push_str(&format!(r"(?:\{v})")),
						Backrefs::Unsupported => {
							result.push('\\');
							result.push(v);
						},
					}
					has_atom = true;
				},
				// A converted buffer anchor leaves a following BRE caret as text.
				Some(&anchor @ ('`' | '\'')) => {
					chars.next();
					if reading == Reading::Earlier {
						result.push_str(haystack.earlier_anchor(anchor == '\''));
						has_atom = true;
					} else {
						result.push_str(haystack.text_anchor(anchor == '\''));
						anchored = true;
						buffer_anchor = true;
						not_atom = true;
					}
				},
				Some(&next) if reading.converts(next) => {
					chars.next();
					token_start = push_literal(&mut result, next, encoding, &chars);
					has_atom = true;
				},
				Some(&next) => {
					// Preserve other escaped characters.
					chars.next();
					result.push('\\');
					result.push(next);
					has_atom = true;
				},
				None => return Err(BreError::TrailingBackslash),
			}
		} else {
			match c {
				'[' => {
					push_bracket_expression(&mut result, &mut chars, case, encoding)?;
					has_atom = true;
				},
				'+' | '?' | '{' | '}' | '|' | '(' | ')' => {
					// Escape unsupported ERE metacharacters.
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				'*' => {
					if stacking {
						return Err(BreError::RepetitionOperandMissing);
					}
					if has_atom {
						group_stacked(&mut result, piece_start, was_repeat);
						result.push('*'); // Quantifier 0 or more
						after_repeat = true;
					} else {
						result.push_str(r"\*"); // Nothing to repeat: literal
						has_atom = true;
					}
				},
				'^' if has_atom || anchored => {
					// In a BRE `^` is an ANCHOR only at the start of a branch -
					// the start of the pattern, or directly after `\(` or `\|` -
					// and only ONCE there. Anywhere else, including a second
					// caret at the same branch start, it is a literal.
					//
					// Measured: `grep '\(^alpha\)'` matches on GNU and BSD grep,
					// so start-of-pattern is the wrong test; and `grep -c '^^'`
					// counts lines beginning with a caret while
					// `sed 's/^^/X/'` rewrites only those, so the second caret
					// is not a second anchor.
					//
					// Escaping the literal uses is valid in an ERE:
					// "the ERE "a^b" is valid, but can never match because
					// the 'a' prevents the expression "^b" from matching
					// starting at the first character."
					// POSIX 9.4.9 ERE Expression Anchoring
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				'$' if !ends_branch(&chars) => {
					// Similarly for `$` appearing not at the end of a branch.
					result.push('\\');
					result.push(c);
					has_atom = true;
				},
				// A branch-start anchor. It is not an atom, so `^*` still sees
				// no operand, but it is consumed: the next caret is a literal.
				'^' => {
					result.push(c);
					anchored = true;
					not_atom = true;
				},
				'$' => {
					result.push(c);
					not_atom = true;
				},
				_ => {
					token_start = push_literal(&mut result, c, encoding, &chars);
					has_atom = true;
				},
			}
		}
		if has_atom && !after_repeat && !not_atom {
			piece_start = token_start;
		}
	}

	if !open_groups.is_empty() {
		return Err(BreError::UnmatchedParen);
	}
	Ok(result)
}

/// Wraps the piece at `start` in a non-capturing group when the quantifier
/// about to follow is `stacked` on another: POSIX reads `a*\?` as `(a*)?`,
/// while the target engines read `a*?` as a lazy star.
fn group_stacked(result: &mut String, start: usize, stacked: bool) {
	if stacked {
		result.insert_str(start, "(?:");
		result.push(')');
	}
}

/// Appends the literal `c`, just read from the pattern with `rest` left, and
/// returns where its piece starts. In `Encoding::Bytes` a character outside
/// ASCII is the `\x` escapes of its UTF-8 bytes, each a character, so a
/// quantifier, stacked or not, repeats only the last byte, as GNU grep reads
/// it in the C locale.
fn push_literal(result: &mut String, c: char, encoding: Encoding<'_>, rest: &Peekable<Chars<'_>>) -> usize {
	if encoding.escapes(c, rest) {
		let start = result.len();
		push_byte_escape(result, c);
		return start;
	}
	if encoding != Encoding::Bytes || c.is_ascii() {
		let start = result.len();
		result.push(c);
		return start;
	}
	let mut start = result.len();
	for byte in c.encode_utf8(&mut [0; 4]).bytes() {
		start = result.len();
		result.push_str(&format!(r"\x{byte:02X}"));
	}
	start
}

/// Appends the engines' escape of the byte whose code point is `c`, a
/// numeric escape of a byte outside ASCII ([`Encoding::Escaped`]).
fn push_byte_escape(result: &mut String, c: char) {
	result.push_str(&format!(r"\x{:02X}", u32::from(c)));
}

/// The bounds of a BRE interval: `\{n\}`, or `\{n,m\}` with either bound left
/// out.
enum BreInterval {
	Exact(u32),
	Range(Option<u32>, Option<u32>),
}

impl BreInterval {
	fn validate(self) -> Result<Self, BreError> {
		let (low, high) = match self {
			Self::Exact(low) => (Some(low), None),
			Self::Range(low, high) => (low, high),
		};
		if low.into_iter().chain(high).any(|n| n > DUP_MAX) {
			Err(BreError::IntervalTooBig)
		} else if matches!((low, high), (Some(low), Some(high)) if low > high) {
			Err(BreError::InvalidInterval)
		} else {
			Ok(self)
		}
	}
}

/// Read the bounds and closing `\}` of a BRE interval. An escaped comma
/// is not a separator. The caller decides whether the bounds may be omitted.
fn read_bre_interval(chars: &mut Peekable<Chars<'_>>) -> Result<BreInterval, BreError> {
	fn bound(chars: &mut Peekable<Chars<'_>>) -> Option<u32> {
		let mut value = None;
		while let Some(digit) = chars.next_if(char::is_ascii_digit) {
			let digit = digit.to_digit(10).expect("an ASCII digit");
			value = Some(value.unwrap_or(0u32).saturating_mul(10).saturating_add(digit));
		}
		value
	}

	let low = bound(chars);
	let comma = chars.next_if_eq(&',').is_some();
	let high = if comma { bound(chars) } else { None };
	if chars.next_if_eq(&'\\').is_none() || chars.next_if_eq(&'}').is_none() {
		return Err(if comma && low.is_some_and(|n| n > DUP_MAX) {
			BreError::IntervalTooBig
		} else {
			BreError::InvalidInterval
		});
	}
	if comma {
		Ok(BreInterval::Range(low, high))
	} else {
		low.map(BreInterval::Exact).ok_or(BreError::InvalidInterval)
	}
}

/// Append a BRE interval as an ERE `{min,max}`; the `\{` is already consumed.
/// glibc reports a missing `\}` as unmatched, and anything but `n`, `n,`, `,m`
/// or `n,m` (with `n <= m`) as invalid.
fn push_bre_interval(result: &mut String, chars: &mut Peekable<Chars<'_>>) -> Result<(), BreError> {
	use std::fmt::Write;

	let mut rest = chars.clone();
	let interval = match read_bre_interval(&mut rest) {
		Ok(interval) => interval.validate()?,
		Err(error) => {
			// A missing closing brace takes precedence over invalid content.
			while let Some(c) = chars.next() {
				if c == '\\' && chars.next_if_eq(&'}').is_some() {
					return Err(error);
				}
			}
			return Err(BreError::UnmatchedBrace);
		},
	};
	*chars = rest;
	match interval {
		BreInterval::Exact(low) => write!(result, "{{{low}}}"),
		BreInterval::Range(low, None) => write!(result, "{{{},}}", low.unwrap_or(0)),
		BreInterval::Range(low, Some(high)) => write!(result, "{{{},{high}}}", low.unwrap_or(0)),
	}
	.expect("writing to a String cannot fail");
	Ok(())
}

/// glibc's largest interval bound, `RE_DUP_MAX`.
const DUP_MAX: u32 = 0x7fff;

/// Whether the rest of the pattern ends the current branch.
///
/// `$` is an anchor at the end of a branch, not only at the end of the whole
/// pattern: `grep 'a$\|b'` selects lines ending in `a` as well as lines
/// containing `b`, and the alternation normalization this module replaced
/// preserved that by leaving `$` untouched. Escaping it here made the first
/// branch unmatchable and silently dropped those lines.
///
/// BSD grep differs - it anchors only at the very end of the pattern - but
/// `\|` is itself a GNU extension, so GNU decides its semantics.
fn ends_branch(chars: &Peekable<Chars<'_>>) -> bool {
	let mut rest = chars.clone();
	match rest.next() {
		None => true,
		Some('\\') => matches!(rest.next(), Some('|' | ')')),
		Some(_) => false,
	}
}

/// Append one POSIX bracket expression, its ranges as `case` reads them. The
/// opening `[` is already consumed. An unterminated bracket is refused with
/// glibc's error, as is a collating symbol or equivalence class with more
/// than one element in `encoding`.
fn push_bracket_expression(
	result: &mut String,
	chars: &mut Peekable<Chars<'_>>,
	case: RangeCase,
	encoding: Encoding<'_>,
) -> Result<(), BreError> {
	let mut probe = chars.clone();
	let start = result.len();
	result.push('[');
	let negated = probe.next_if_eq(&'^').is_some();
	if negated {
		result.push('^');
	}
	// GNU's dfa leaves a bracket that holds an equivalence class or a
	// collating symbol to glibc.
	let case = match case {
		RangeCase::Written | RangeCase::Filtered if holds_collating_element(probe.clone()) => {
			RangeCase::FoldedAscii
		},
		_ => case,
	};
	let mut filtered = (case == RangeCase::Filtered).then(FilteredList::default);
	// Where the members start.
	let members = result.len();
	let leading_close = probe.next_if_eq(&']').is_some();
	if leading_close {
		result.push_str(r"\]");
		if let Some(list) = &mut filtered {
			list.member(']');
		}
	}

	let mut first = !leading_close;
	let mut endpoint = leading_close;
	let mut in_range = false;
	// The last element that can start a range, to reject `[z-a]`, and where
	// it was written.
	let mut range_from = leading_close.then_some(']');
	let mut from_at = members;
	let mut any = leading_close;
	while let Some(c) = probe.next() {
		any = true;
		if c == ']' {
			// Under `Filtered`, a list that holds a range that runs backwards
			// is written whole as its ASCII members, so one that also holds a
			// member outside ASCII is refused.
			if let Some(list) = filtered && list.backward {
				if list.outside_ascii {
					return Err(BreError::InvalidCharacterRange);
				}
				let held = list.held(negated);
				result.truncate(members);
				push_ascii_members(result, |c| held & (1 << c) != 0);
			}
			if result.len() == members {
				// The list holds no character: a list of none, or a negated
				// one of every character.
				result.truncate(start);
				result.push_str(if negated { r"[\s\S]" } else { r"[^\s\S]" });
			} else {
				result.push(c);
			}
			*chars = probe;
			return Ok(());
		}
		if c == '-' && !first && !in_range && probe.peek().is_some_and(|&next| next != ']') {
			if !endpoint {
				return Err(BreError::InvalidCharacterRange);
			}
			result.push('-');
			in_range = true;
			continue;
		}
		let member_at = result.len();
		let range_eligible = if c == '[' && matches!(probe.peek(), Some(':' | '.' | '=')) {
			let marker = probe.next().unwrap();
			let body_start = result.len();
			result.push('[');
			result.push(marker);
			// Whether the body's first character is a numeric escape of a byte.
			let mut escaped = false;
			loop {
				let next = probe.next().ok_or(BreError::UnmatchedBracket)?;
				if next == marker && probe.next_if_eq(&']').is_some() {
					break;
				}
				escaped |= result.len() == body_start + 2 && encoding.escapes(next, &probe);
				result.push(next);
			}
			if marker == ':' {
				// Rust recognizes the POSIX names, but silently falls back
				// to a nested set for unknown names instead of diagnosing them.
				if !matches!(
					&result[body_start + 2..],
					"alnum" | "alpha" | "blank" | "cntrl" | "digit" | "graph" | "lower"
						| "print" | "punct" | "space" | "upper" | "xdigit"
				) {
					return Err(BreError::InvalidClassName);
				}
				if let Some(list) = &mut filtered {
					list.class(&result[body_start + 2..]);
				}
				result.push_str(":]");
				None
			} else {
				// In the default byte-order collation, a single character is
				// its own collating symbol/equivalence class. Do not hand
				// locale-specific multi-character elements to Rust as sets.
				// In the C locale a character outside ASCII is several bytes,
				// so several elements.
				let mut body = result[body_start + 2..].chars();
				let symbol = body.next().ok_or(BreError::InvalidCollation)?;
				if body.next().is_some() || (encoding == Encoding::Bytes && !symbol.is_ascii()) {
					return Err(BreError::InvalidCollation);
				}
				result.truncate(body_start);
				push_member(result, symbol, escaped);
				(marker == '.').then_some(symbol)
			}
		} else {
			push_member(result, c, encoding.escapes(c, &probe));
			Some(c)
		};
		if in_range {
			match (range_from, range_eligible) {
				(Some(from), Some(to)) => {
					case.write_range(result, from_at, from, to)?;
					if let Some(list) = &mut filtered {
						list.range(from, to);
					}
				},
				(_, None) => return Err(BreError::InvalidCharacterRange),
				(None, Some(_)) => {},
			}
		} else if let (Some(list), Some(c)) = (&mut filtered, range_eligible) {
			list.member(c);
		}
		endpoint = range_eligible.is_some() && !in_range;
		range_from = range_eligible;
		from_at = member_at;
		in_range = false;
		first = false;
	}

	result.truncate(start);
	// glibc: a `[` or `[^` that ends the pattern is malformed; any other
	// unclosed bracket is unmatched.
	Err(if any { BreError::UnmatchedBracket } else { BreError::BracketAtEnd })
}

/// Appends the member `c` of a bracket expression, as the engines' escape of
/// its byte where it is a numeric escape of a byte (`escaped`).
fn push_member(result: &mut String, c: char, escaped: bool) {
	if escaped {
		push_byte_escape(result, c);
	} else {
		push_class_literal(result, c);
	}
}

fn push_class_literal(result: &mut String, c: char) {
	// Escape Rust's nested classes and set operators, as well as single
	// backslashes and brackets that POSIX treats as ordinary characters.
	if matches!(c, '[' | ']' | '\\' | '-' | '&' | '~' | '^') {
		result.push('\\');
	}
	result.push(c);
}

impl RangeCase {
	/// Checks the range `from`-`to`, which `result` holds from `at` on, and
	/// writes it as this reading reads it.
	fn write_range(
		self,
		result: &mut String,
		at: usize,
		from: char,
		to: char,
	) -> Result<(), BreError> {
		if self == Self::Exact {
			return if from > to { Err(BreError::InvalidCharacterRange) } else { Ok(()) };
		}
		let (low, high) = (upper(from, self == Self::Folded), upper(to, self == Self::Folded));
		if low > high {
			return Err(BreError::InvalidCharacterRange);
		}
		let folded = |c: u8| (low..=high).contains(&char::from(c.to_ascii_uppercase()));
		match self {
			Self::Folded | Self::FoldedAscii if low.is_ascii() && high.is_ascii() => {
				result.truncate(at);
				push_ascii_members(result, folded);
			},
			// A range with an end outside ASCII is left to the engine as
			// written; one that runs backwards is refused, as the engine
			// would refuse it.
			Self::Folded if from > to => return Err(BreError::InvalidCharacterRange),
			// Any other range in the C locale reads as written, where one that
			// runs backwards holds nothing; under `Filtered` its list is then
			// written whole at its `]`.
			Self::Written | Self::Filtered | Self::FoldedAscii if from > to => result.truncate(at),
			_ => {},
		}
		Ok(())
	}
}

/// `c`'s upper case in the locale's rules: Unicode's, where that is one
/// character, in a UTF-8 locale (`utf8`), else ASCII's.
fn upper(c: char, utf8: bool) -> char {
	if !utf8 {
		return c.to_ascii_uppercase();
	}
	let mut upper = c.to_uppercase();
	match (upper.next(), upper.next()) {
		(Some(upper), None) => upper,
		_ => c,
	}
}

/// Appends, as members of a bracket expression, the ASCII characters that
/// `held` holds.
fn push_ascii_members(result: &mut String, held: impl Fn(u8) -> bool) {
	let mut c = 0u8;
	while c.is_ascii() {
		if held(c) {
			let first = c;
			while (c + 1).is_ascii() && held(c + 1) {
				c += 1;
			}
			push_class_literal(result, char::from(first));
			if c > first {
				result.push('-');
				push_class_literal(result, char::from(c));
			}
		}
		c += 1;
	}
}

/// Whether the bracket expression that `chars` reads, past its `[` and any
/// `^`, holds an equivalence class or a collating symbol.
fn holds_collating_element(mut chars: Peekable<Chars<'_>>) -> bool {
	chars.next_if_eq(&']');
	while let Some(c) = chars.next() {
		match c {
			']' => return false,
			'[' if chars.next_if(|&marker| marker == '.' || marker == '=').is_some() => return true,
			'[' if chars.next_if_eq(&':').is_some() => {
				// Past the class name, which `:]` closes.
				while let Some(c) = chars.next() {
					if c == ':' && chars.next_if_eq(&']').is_some() {
						break;
					}
				}
			},
			_ => {},
		}
	}
	false
}

/// What a list holds of ASCII under `RangeCase::Filtered`, one bit per
/// character, by the two readings GNU sed's `I` joins in the C locale: GNU's
/// dfa reads a range as written, with both cases of each letter in it, and
/// glibc by its upper-cased ends.
#[derive(Clone, Copy, Default)]
struct FilteredList {
	/// The characters and classes, which both readings hold.
	members: u128,
	/// The last character, a member unless a range starts at it.
	last: u128,
	/// The ranges as the dfa reads them, and as glibc does.
	written: u128,
	ends: u128,
	/// Whether a range runs backwards as written.
	backward: bool,
	/// Whether a member is outside ASCII.
	outside_ascii: bool,
}

impl FilteredList {
	fn member(&mut self, c: char) {
		self.members |= self.last;
		self.last = with_both_cases(|x| char::from(x) == c);
		self.outside_ascii |= !c.is_ascii();
	}

	fn class(&mut self, name: &str) {
		self.members |= self.last | with_both_cases(|x| class_holds(name, x));
		self.last = 0;
	}

	fn range(&mut self, from: char, to: char) {
		self.last = 0;
		self.written |= with_both_cases(|x| (from..=to).contains(&char::from(x)));
		let (low, high) = (from.to_ascii_uppercase(), to.to_ascii_uppercase());
		self.ends |= ascii_set(|x| (low..=high).contains(&char::from(x.to_ascii_uppercase())));
		self.backward |= from > to;
		self.outside_ascii |= !from.is_ascii() || !to.is_ascii();
	}

	/// The ASCII characters the list holds: in a plain list what both readings
	/// hold, and in a negated one what either holds.
	fn held(self, negated: bool) -> u128 {
		let members = self.members | self.last;
		if negated {
			members | self.written | self.ends
		} else {
			members | (self.written & self.ends)
		}
	}
}

/// The ASCII characters that `held` holds, one bit each.
fn ascii_set(held: impl Fn(u8) -> bool) -> u128 {
	(0..0x80u8).filter(|&c| held(c)).fold(0, |set, c| set | (1 << c))
}

/// The ASCII characters that `held` holds in either case.
fn with_both_cases(held: impl Fn(u8) -> bool) -> u128 {
	ascii_set(|c| held(c) || (c.is_ascii_alphabetic() && held(c ^ 0x20)))
}

/// Whether the C locale's class `name` holds the ASCII character `c`.
fn class_holds(name: &str, c: u8) -> bool {
	match name {
		"alnum" => c.is_ascii_alphanumeric(),
		"alpha" => c.is_ascii_alphabetic(),
		"blank" => matches!(c, b' ' | b'\t'),
		"cntrl" => c.is_ascii_control(),
		"digit" => c.is_ascii_digit(),
		"graph" => c.is_ascii_graphic(),
		"lower" => c.is_ascii_lowercase(),
		"print" => c == b' ' || c.is_ascii_graphic(),
		"punct" => c.is_ascii_punctuation(),
		"space" => matches!(c, b'\t'..=b'\r' | b' '),
		"upper" => c.is_ascii_uppercase(),
		"xdigit" => c.is_ascii_hexdigit(),
		_ => false,
	}
}

/// Rewrites `pattern`, a translation of this module or an escaped `-F`
/// string, so that case-insensitive matching in a UTF-8 locale, where `fold`
/// says it runs, holds the dotless `ı` as glibc's does. Its upper-case mapping
/// takes `ı` to `I`, so `ı` is a case of `I` and `i`, which Unicode's simple case
/// folding keeps apart: a list that holds one of them, as a member, in a range
/// or in a class, holds all three. A bracket expression opens at the only `[`
/// the translation leaves unescaped, and an unescaped `-` in it joins a range.
/// `ı` is written outside a list that is not negated, `(?:[Ii]|ı)`, so that
/// sed's single-byte engine, which reads a line that is not UTF-8, takes its
/// two bytes together and never one alone.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn fold_dotless_i(pattern: Cow<'_, str>, fold: bool) -> Cow<'_, str> {
	if !fold || !pattern.contains(['[', 'I', 'i', DOTLESS_I]) {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() + 8);
	let mut chars = pattern.chars().peekable();
	while let Some(c) = chars.next() {
		match c {
			'\\' => {
				written.push(c);
				written.extend(chars.next());
			},
			'[' => {
				if !push_bracket_folding_dotless_i(&mut written, &mut chars) {
					return pattern;
				}
			},
			'I' | 'i' | DOTLESS_I => written.push_str(CASES_OF_I_APART),
			_ => written.push(c),
		}
	}
	Cow::Owned(written)
}

/// `ı`, which glibc's upper-case mapping takes to `I`.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const DOTLESS_I: char = '\u{131}';

/// The letters glibc matches with any one of them under case folding.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const CASES_OF_I: &str = "Ii\u{131}";

/// [`CASES_OF_I`] with `ı` outside the list.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
const CASES_OF_I_APART: &str = "(?:[Ii]|\u{131})";

/// Appends the rest of a translated bracket expression whose `[` `chars` has
/// passed, as [`fold_dotless_i`] reads it, and tells whether a `]` closed it.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn push_bracket_folding_dotless_i(written: &mut String, chars: &mut Peekable<Chars<'_>>) -> bool {
	let start = written.len();
	written.push('[');
	let negated = chars.next_if_eq(&'^').is_some();
	if negated {
		written.push('^');
	}
	// Whether the list holds one of `CASES_OF_I`, which then needs them all.
	let mut holds_i = false;
	while let Some(c) = chars.next() {
		let mut escaped = false;
		let low = match c {
			']' => {
				if !holds_i {
					written.push(c);
				} else if negated {
					written.push_str(CASES_OF_I);
					written.push(c);
				} else {
					written.insert_str(start, "(?:");
					written.push_str("Ii]|\u{131})");
				}
				return true;
			},
			'[' => {
				// A class name, `[:alpha:]`.
				let name_start = written.len();
				written.push(c);
				for c in chars.by_ref() {
					written.push(c);
					if c == ']' {
						break;
					}
				}
				holds_i |= matches!(
					&written[name_start..],
					"[:alnum:]" | "[:alpha:]" | "[:graph:]" | "[:lower:]" | "[:print:]" | "[:upper:]"
				);
				continue;
			},
			'\\' => match read_byte_escape(chars) {
				Some(byte) => {
					escaped = true;
					byte
				},
				None => match chars.next() {
					Some(next) => next,
					None => return false,
				},
			},
			_ => c,
		};
		if chars.next_if_eq(&'-').is_none() {
			holds_i |= CASES_OF_I.contains(low);
			// A list that is not negated gets `ı` outside it.
			if negated || low != DOTLESS_I {
				push_member(written, low, escaped);
			}
			continue;
		}
		let (high, high_escaped) = match chars.next() {
			Some('\\') => match read_byte_escape(chars) {
				Some(byte) => (Some(byte), true),
				None => (chars.next(), false),
			},
			high => (high, false),
		};
		let Some(high) = high else {
			return false;
		};
		holds_i |= CASES_OF_I.chars().any(|c| (low..=high).contains(&c));
		push_member(written, low, escaped);
		written.push('-');
		push_member(written, high, high_escaped);
	}
	false
}

/// Passes the engines' escape of a byte outside ASCII, `\xHH`
/// ([`push_byte_escape`]), at the start of `chars`, after its backslash, and
/// answers the character of the byte's code point; `None`, passing nothing,
/// where none starts there.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
fn read_byte_escape(chars: &mut Peekable<Chars<'_>>) -> Option<char> {
	let mut ahead = chars.clone();
	let (Some('x'), Some(high), Some(low)) = (ahead.next(), ahead.next(), ahead.next()) else {
		return None;
	};
	let byte = char::from_u32(16 * high.to_digit(16)? + low.to_digit(16)?).filter(|c| !c.is_ascii())?;
	*chars = ahead;
	Some(byte)
}

/// Translate bracket expressions in an ERE, their ranges as `case` reads them
/// ([`RangeCase`]), rejecting repetition without an operand and the other
/// patterns glibc refuses. Both tools read a non-interval `{` as a literal;
/// grep also reads an unopened `)` as one, where sed rejects it.
#[cfg(any(feature = "util.grep", feature = "util.sed"))]
pub(crate) fn ere_to_rust<'p>(
	pattern: &'p str,
	grep: bool,
	case: RangeCase,
	encoding: Encoding<'_>,
	reading: Reading,
) -> Result<Cow<'p, str>, BreError> {
	let haystack = if grep { Haystack::Lines } else { Haystack::Text };
	let mut result = String::with_capacity(pattern.len());
	let mut chars = pattern.chars().peekable();
	let mut has_atom = false;
	// Numbers of the groups still open, the count opened so far, and a bit
	// per closed group `\1`-`\9` may name.
	let mut open_groups = Vec::new();
	let mut groups = 0u32;
	let mut closed_groups = 0u16;
	// Where each open group starts in `result`, where the last repeatable
	// piece starts, and whether the previous token was a quantifier: glibc
	// reads `a*?` as `(a*)?`, the target engines as a lazy star.
	let mut group_starts = Vec::new();
	let mut piece_start = 0usize;
	let mut after_repeat = false;
	while let Some(c) = chars.next() {
		let token_start = result.len();
		let was_repeat = std::mem::take(&mut after_repeat);
		match c {
			// Read ordinary escapes and buffer anchors as in a BRE.
			'\\' => {
				match chars.next() {
					Some(anchor @ ('`' | '\'')) => {
						if reading == Reading::Converted {
							result.push_str(haystack.text_anchor(anchor == '\''));
							continue;
						}
						result.push_str(haystack.earlier_anchor(anchor == '\''));
					},
					Some(next) if reading.converts(next) => {
						piece_start = push_literal(&mut result, next, encoding, &chars);
						has_atom = true;
						continue;
					},
					Some(next) => {
						if let Some(group @ 1..=9) = next.to_digit(10)
							&& closed_groups & (1 << group) == 0
						{
							return Err(BreError::InvalidBackReference);
						}
						result.push(c);
						result.push(next);
					},
					None => return Err(BreError::TrailingBackslash),
				}
				has_atom = true;
				piece_start = token_start;
				continue;
			},
			'[' => {
				push_bracket_expression(&mut result, &mut chars, case, encoding)?;
				has_atom = true;
				piece_start = token_start;
				continue;
			},
			'(' => {
				groups += 1;
				open_groups.push(groups);
				group_starts.push(token_start);
				has_atom = false;
			},
			')' => {
				match open_groups.pop() {
					Some(group) => {
						if group <= 9 {
							closed_groups |= 1 << group;
						}
						piece_start = group_starts.pop().unwrap_or(token_start);
					},
					// GNU grep reads a `)` that closes no group as a literal.
					None if grep => {
						result.push('\\');
						piece_start = token_start;
					},
					None => return Err(BreError::UnmatchedCloseParen),
				}
				has_atom = true;
			},
			'|' | '^' | '$' => has_atom = false,
			'*' | '+' | '?' if !has_atom => {
				return Err(BreError::RepetitionOperandMissing);
			},
			'*' | '+' | '?' => {
				group_stacked(&mut result, piece_start, was_repeat);
				after_repeat = true;
			},
			'{' => match classify_brace(&mut chars.clone()) {
				Brace::Interval | Brace::Invalid(BreError::IntervalTooBig) if !has_atom => {
					return Err(BreError::RepetitionOperandMissing);
				},
				Brace::Interval => {
					group_stacked(&mut result, piece_start, was_repeat);
					result.push('{');
					// The engine needs the lower bound glibc leaves implicit.
					if chars.peek() == Some(&',') {
						result.push('0');
					}
					for next in chars.by_ref() {
						result.push(next);
						if next == '}' {
							break;
						}
					}
					after_repeat = true;
					continue;
				},
				Brace::Invalid(error) if has_atom => return Err(error),
				// glibc reads a brace with nothing to repeat as a literal.
				Brace::Literal | Brace::Invalid(_) => {
					result.push('\\');
					has_atom = true;
					piece_start = token_start;
				},
			},
			_ => {
				piece_start = push_literal(&mut result, c, encoding, &chars);
				has_atom = true;
				continue;
			},
		}
		result.push(c);
	}
	if !open_groups.is_empty() {
		return Err(BreError::UnmatchedParen);
	}

	Ok(if result == pattern { Cow::Borrowed(pattern) } else { Cow::Owned(result) })
}

/// How GNU grep reads an ERE `{`.
enum Brace {
	/// `{n}`, `{n,}`, `{,m}`, `{n,m}` or `{,}`: a repetition.
	Interval,
	/// Never closed, or not numeric: an ordinary character.
	Literal,
	/// Closed but malformed: `{}`, `n > m`, or a bound above 32767.
	Invalid(BreError),
}

/// Classifies the text just past a `{`, clamping bounds above 32767.
fn classify_brace(chars: &mut Peekable<Chars<'_>>) -> Brace {
	let number = |chars: &mut Peekable<Chars<'_>>| {
		let mut value = None;
		while let Some(digit) = chars.peek().and_then(|c| c.to_digit(10)) {
			chars.next();
			value = Some((value.unwrap_or(0) * 10 + digit).min(DUP_MAX + 1));
		}
		value
	};
	let min = number(chars);
	let max = match chars.next() {
		Some('}') if min.is_some() => min,
		Some('}') => return Brace::Invalid(BreError::InvalidInterval),
		Some(',') => {
			let max = number(chars);
			if chars.next() != Some('}') {
				return Brace::Literal;
			}
			max
		},
		_ => return Brace::Literal,
	};
	let min = min.unwrap_or(0);
	if max.is_some_and(|max| min > max) {
		Brace::Invalid(BreError::InvalidInterval)
	} else if max.unwrap_or(min) > DUP_MAX {
		Brace::Invalid(BreError::IntervalTooBig)
	} else {
		Brace::Interval
	}
}

/// The letter classes of `pattern`, a translated BRE or ERE, written as glibc
/// defines them in a UTF-8 locale, where the `regex` crate reads them as
/// ASCII: `[:alpha:]` holds every letter and every digit that is not ASCII,
/// `[:upper:]` the title-case letters too and `[:lower:]` the four Latin ones
/// (ǅ ǈ ǋ ǲ), and with case ignored `[:lower:]` and `[:upper:]` are
/// `[:alpha:]`. A class name is one only inside a bracket expression, which
/// the translation opens with the only `[` it leaves unescaped.
#[cfg(feature = "util.grep")]
pub(crate) fn utf8_letter_classes(pattern: Cow<'_, str>, ignore_case: bool) -> Cow<'_, str> {
	const ALPHA: &str = r"\p{Alphabetic}[\p{Nd}--0-9]";
	let class = |name: &str| match name {
		"alpha" => Some(ALPHA),
		"upper" | "lower" if ignore_case => Some(ALPHA),
		"alnum" => Some(r"\p{Alphabetic}\p{Nd}"),
		"upper" => Some(r"\p{Uppercase}\p{Changes_When_Lowercased}"),
		"lower" => Some(r"\p{Lowercase}\x{1C5}\x{1C8}\x{1CB}\x{1F2}"),
		_ => None,
	};
	if !pattern.contains("[:") {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() + 64);
	let mut in_bracket = false;
	let mut rest = &*pattern;
	while let Some(c) = rest.chars().next() {
		let mut taken = c.len_utf8();
		if c == '\\' {
			taken += rest[1..].chars().next().map_or(0, char::len_utf8);
		} else if in_bracket
			&& let Some(body) = rest.strip_prefix("[:")
			&& let Some(len) = body.find(":]")
		{
			if let Some(class) = class(&body[..len]) {
				written.push_str(class);
				rest = &rest[len + 4..];
				continue;
			}
			taken = len + 4;
		} else if c == '[' {
			in_bracket = true;
		} else if c == ']' {
			in_bracket = false;
		}
		written.push_str(&rest[..taken]);
		rest = &rest[taken..];
	}
	Cow::Owned(written)
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The BRE with stacked repeats allowed, for one text, as `sed` reads it.
	fn ere(pattern: &str) -> String {
		bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Allowed, RangeCase::Exact, Encoding::Utf8, Haystack::Text, Reading::Converted).expect("translatable")
	}

	fn ere_err(pattern: &str) -> Option<BreError> {
		bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Allowed, RangeCase::Exact, Encoding::Utf8, Haystack::Text, Reading::Converted).err()
	}

	// Relocated from `sed`, which owned this translation before `grep` shared it.

	#[test]
	fn test_bre_group_translation() {
		assert_eq!(ere(r"\(a\?b\+c\|\)"), "(a?b+c|)");
		assert_eq!(ere(r"a\(b\)c"), "a(b)c");
	}

	#[test]
	fn test_bre_brace_quantifier_translation() {
		assert_eq!(ere(r"a\{1,4\}"), "a{1,4}");
		assert_eq!(ere(r"\(a\)\{1,4\}"), "(a){1,4}");
	}

	#[test]
	fn test_ere_metacharacters_escaped() {
		assert_eq!(ere(r"a+b?c{1}|(d)"), r"a\+b\?c\{1\}\|\(d\)");
	}

	#[test]
	fn test_literal_backslashes_preserved() {
		assert_eq!(ere(r"foo\\bar"), r"foo\\bar");
		assert_eq!(ere(r"\."), r"\.");
	}

	#[test]
	fn posix_brackets_match_their_members_in_both_dialects() {
		for (pattern, input, expected) in [
			(r"[][\.^$*+?(){}|\\]", r"a.b[c]\^$*+?(){}|", r".[]\^$*+?(){}|"),
			(r"[.^$*+?()[{|\\]", r"a.b[c]\^$*+?(){|", r".[\^$*+?(){|"),
			("[.[]", "a[b", "["),
			("[]abc]", "a]zb[c", "a]bc"),
			("[^]abc]", "a]zb[c", "z["),
			("[a-z]", "am-0z", "amz"),
			("[^0-9]", "am-0z", "am-z"),
			("[a-]", "a-_b", "a-"),
			("[[:alpha:]-]", "A-z1_", "A-z"),
			(r"[\\]", r"\n.]", r"\"),
			(r"[\]", r"\n.]", r"\"),
			(r"[\n]", r"\n.", r"\n"),
			("[--0]", "-./01", "-./0"),
			("[---]", "-./01", "-"),
			("[&&~~]", "a&~b", "&~"),
			("[[.].][.[.][=x=]]", "[]y.x", "[]x"),
		] {
			let check = |translated: &str| {
				let re = regex::Regex::new(translated).unwrap_or_else(|err| panic!("{pattern}: {err}"));
				let actual: String = re.find_iter(input).map(|m| m.as_str()).collect();
				assert_eq!(actual, expected, "{pattern} → {translated}");
			};
			check(&ere(pattern));
			#[cfg(any(feature = "util.grep", feature = "util.sed"))]
			check(&ere_to_rust(pattern, false, RangeCase::Exact, Encoding::Utf8, Reading::Converted).unwrap());
		}
	}

	#[test]
	fn test_anchors_and_dot_and_star() {
		assert_eq!(ere(r"^a.*b$"), "^a.*b$");
	}

	// Failure: `a*\?` became `a*?`, a lazy star that matches the empty string
	// where POSIX's `(a*)?` takes every `a`.
	#[test]
	fn stacked_quantifiers_group_the_piece_before_them() {
		assert_eq!(ere(r"a*\?"), "(?:a*)?");
		assert_eq!(ere("a**"), "(?:a*)*");
		assert_eq!(ere(r"x\(ab\)*\+"), "x(?:(ab)*)+");
		assert_eq!(ere(r"[ab]\{2\}*\?"), "(?:(?:[ab]{2})*)?");
		assert_eq!(ere(r"^**"), r"^\**");
		let sed = |pattern| bre_to_ere(pattern, Backrefs::Supported, StackedRepeats::Refused, RangeCase::Exact, Encoding::Utf8, Haystack::Text, Reading::Converted);
		assert_eq!(sed(r"a**"), Err(BreError::RepetitionOperandMissing));
		assert_eq!(sed(r"a\?\{2\}"), Err(BreError::RepetitionOperandMissing));
		assert_eq!(sed(r"a*\+").as_deref(), Ok("(?:a*)+"));
	}

	// Failure: the ERE `a*?` reached the engine as a lazy star.
	#[cfg(any(feature = "util.grep", feature = "util.sed"))]
	#[test]
	fn stacked_ere_quantifiers_group_the_piece_before_them() {
		for (pattern, rust) in [("a*?", "(?:a*)?"), ("a+*", "(?:a+)*"), ("(ab)?+", "(?:(ab)?)+"), ("a{2}*", "(?:a{2})*")] {
			assert_eq!(ere_to_rust(pattern, true, RangeCase::Exact, Encoding::Utf8, Reading::Converted).as_deref(), Ok(rust), "{pattern}");
		}
	}

	#[test]
	fn test_trailing_backslash_is_an_error() {
		assert_eq!(ere_err(r"abc\"), Some(BreError::TrailingBackslash));
	}

	#[test]
	fn test_caret_escaped_in_middle() {
		assert_eq!(ere(r"^a^[^x]c"), r"^a\^[^x]c");
	}

	#[test]
	fn test_dollar_escaped_in_middle() {
		assert_eq!(ere(r"a$c$"), r"a\$c$");
	}

	#[test]
	fn test_bre_back_reference() {
		assert_eq!(ere(r"\(.\)\1\(.\)\2"), r"(.)(?:\1)(.)(?:\2)");
	}

	#[test]
	fn back_references_pass_through_when_the_engine_does_not() {
		// THE FALLBACK CONTRACT, stated because `grep` depends on it.
		//
		// `grep-regex` cannot compile a back-reference at all. Rather than
		// inventing a translation, the sequence is emitted unchanged, so the
		// pattern fails to compile and `grep`'s `build_default_matcher`
		// escapes it and matches it LITERALLY - which is exactly what
		// happened before this module existed. The behaviour is unchanged by
		// the refactor; it is not an endorsement of matching `\1` literally.
		assert_eq!(
			bre_to_ere(r"\(a\)\1", Backrefs::Unsupported, StackedRepeats::Allowed, RangeCase::Exact, Encoding::Utf8, Haystack::Lines, Reading::Converted)
				.expect("translatable"),
			r"(a)\1"
		);
		// The grouping exists only for engines that support them, where a
		// bare `\11` would otherwise read as group 11 instead of group 1
		// followed by a literal '1'.
		assert_eq!(ere(r"\(a\)\11"), r"(a)(?:\1)1");
	}

	// ── Repetition operators with no preceding atom ──────────────────────────
	// POSIX BRE: a repetition character with nothing to repeat is a LITERAL.
	// Emitting it as an operator lets the Rust engine compile `^+` as `(?:^)+`,
	// which matches the empty string at every line start - so the pattern
	// silently matches EVERY line instead of the intended few.

	#[test]
	fn escaped_plus_at_pattern_start_is_a_literal() {
		assert_eq!(ere(r"\+"), r"\+");
	}

	#[test]
	fn escaped_plus_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^\+"), r"^\+");
	}

	#[test]
	fn escaped_question_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^\?"), r"^\?");
	}

	#[test]
	fn escaped_brace_quantifier_with_no_operand_is_rejected() {
		// Neither a literal nor an operator: an ERROR, which is what both
		// tools do. Emitting the operator and leaving it to the engine was
		// measurably wrong - `^{2}` and `^{1,4}` COMPILE as `(?:^){2}`, which
		// matches at every line start, so the pattern silently selected the
		// whole file with exit 0.
		assert_eq!(ere_err(r"^\{2\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\{1,4\}"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"\(\{2\}\)"), Some(BreError::RepetitionOperandMissing));
		assert_eq!(ere_err(r"a\|\{2\}"), Some(BreError::RepetitionOperandMissing));
		// With an operand it is an ordinary quantifier.
		assert_eq!(ere_err(r"a\{2\}"), None);
	}

	#[test]
	fn caret_is_an_anchor_after_group_open_and_alternation() {
		// Measured: `grep '\(^alpha\)'` matches on GNU and BSD grep. Keying
		// this off "start of pattern" escaped the anchor and matched nothing.
		assert_eq!(ere(r"\(^a\)"), r"(^a)");
		assert_eq!(ere(r"a\|^b"), r"a|^b");
		assert_eq!(ere(r"\(^a\|^b\)"), r"(^a|^b)");
		// Still a literal where an atom precedes it.
		assert_eq!(ere(r"a^b"), r"a\^b");
		assert_eq!(ere(r"^a^"), r"^a\^");
	}

	#[test]
	fn bare_star_at_pattern_start_is_a_literal() {
		assert_eq!(ere(r"*x"), r"\*x");
	}

	#[test]
	fn bare_star_after_anchor_is_a_literal() {
		assert_eq!(ere(r"^*"), r"^\*");
	}

	#[test]
	fn repetition_after_group_open_is_a_literal() {
		assert_eq!(ere(r"\(\+a\)"), r"(\+a)");
		assert_eq!(ere(r"\(*a\)"), r"(\*a)");
	}

	#[test]
	fn repetition_after_alternation_is_a_literal() {
		assert_eq!(ere(r"a\|\+b"), r"a|\+b");
	}

	// The operator cases these must not break.

	#[test]
	fn repetition_with_an_operand_stays_an_operator() {
		assert_eq!(ere(r"a\+"), r"a+");
		assert_eq!(ere(r"a\?"), r"a?");
		assert_eq!(ere(r"a\{2\}"), r"a{2}");
		assert_eq!(ere(r"a*"), r"a*");
		assert_eq!(ere(r"^a\+"), r"^a+");
		assert_eq!(ere(r"\(a\)\+"), r"(a)+");
		assert_eq!(ere(r"[a-z]\+"), r"[a-z]+");
		assert_eq!(ere(r".\+"), r".+");
	}

	// ── ERE operand validation ───────────────────────────────────────────────

	#[cfg(feature = "util.grep")]
	#[test]
	fn ere_rejects_repetition_with_no_operand() {
		for pattern in ["^+", "^*", "^?", "^{2}", "*x", "+", "(+)", "a|+b", "(|+)"] {
			assert_eq!(
				ere_to_rust(pattern, true, RangeCase::Exact, Encoding::Utf8, Reading::Converted),
				Err(BreError::RepetitionOperandMissing),
				"{pattern}"
			);
		}
	}

	#[cfg(feature = "util.grep")]
	#[test]
	fn ere_accepts_repetition_with_an_operand() {
		for pattern in [
			"a+",
			"^a+",
			"a{2}",
			"[a-z]+",
			".*",
			r"\++",     // an escaped plus is a literal, so it IS an operand
			"[^x]*",    // negated class, not an anchor
			"[]]*",     // `]` first in a class is a literal
			"[^]]*",    // and after a negation too
			"(a)+",
			"a|b+",
			"$",
			r"\\",
			// A `{` that opens no interval is a LITERAL, not an operator.
			// Measured: `grep -E '^{'` and `grep -E '{a}'` match nothing and
			// report no error, while `grep -E '{1}'` IS invalid. Rejecting
			// every `{` refused patterns the real tool accepts.
			"^{",
			"{",
			"{a}",
			"^{}",
			"{1a}",
		] {
			assert!(ere_to_rust(pattern, true, RangeCase::Exact, Encoding::Utf8, Reading::Converted).is_ok(), "should accept {pattern}");
		}
	}

	#[cfg(feature = "util.sed")]
	#[test]
	fn sed_ere_rejects_what_glibc_refuses() {
		// `sed -E 's/a)/x/'` must fail like GNU sed, not match a literal `)`.
		for (pattern, error) in [
			("a)", BreError::UnmatchedCloseParen),
			("(a", BreError::UnmatchedParen),
			("*a", BreError::RepetitionOperandMissing),
			("a|*b", BreError::RepetitionOperandMissing),
			("{1}", BreError::RepetitionOperandMissing),
			(r"(a)\2", BreError::InvalidBackReference),
		] {
			assert_eq!(ere_to_rust(pattern, false, RangeCase::Exact, Encoding::Utf8, Reading::Converted), Err(error), "{pattern}");
		}
		assert!(ere_to_rust("(a)+{1}|b**", false, RangeCase::Exact, Encoding::Utf8, Reading::Converted).is_ok());
	}

	#[cfg(feature = "util.grep")]
	#[test]
	fn ere_rejects_only_intervals_that_really_open() {
		for pattern in ["{1}", "^{2}", "{3,}", "{4,5}", "(|{6})", "{,5}"] {
			assert_eq!(
				ere_to_rust(pattern, true, RangeCase::Exact, Encoding::Utf8, Reading::Converted),
				Err(BreError::RepetitionOperandMissing),
				"{pattern}"
			);
		}
	}

	/// A backslash before a character with no meaning of its own is that
	/// character, and `` \` `` and `\'` are the start and the end of the
	/// text, as glibc reads them for GNU grep, nl and sed. Regressed: `\d`
	/// was a digit, `\x` and `\0` an error, `` \` `` a backtick to grep, and
	/// `\A` and `\z` the start and the end of the pattern space to sed.
	#[cfg(all(feature = "util.grep", feature = "util.nl", feature = "util.sed"))]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_backslash_before_an_ordinary_character_is_that_character() {
		use crate::{
			grep::Grep,
			host::{run_async_util, run_util},
			nl::Nl,
			sed::Sed,
		};

		for (args, stdin, expected) in [
			(&["-o", r"\d"][..], "d1\n", (0, "d\n")),
			(&["-oE", r"\d"], "d1\n", (0, "d\n")),
			(&["-c", r"\x"], "x\n", (0, "1\n")),
			(&["-c", r"\0"], "0\n", (0, "1\n")),
			(&["-c", "\\\u{e9}"], "\u{e9}\n", (0, "1\n")),
			(&["-c", r"\`a"], "ab\n", (0, "1\n")),
			(&["-c", r"b\'"], "ab\n", (0, "1\n")),
			// After `` \` `` a BRE caret is text, as it anchors only at the
			// start of a branch; an ERE caret anchors anywhere.
			(&["-n", r"\`^a"], "a\n^a\n", (0, "2:^a\n")),
			(&["-cE", r"\`^a"], "ab\n^ab\n", (0, "1\n")),
			// The same after `\<`, which was already GNU's answer.
			(&["-n", r"\<^a"], "a\n^a\n", (1, "")),
			// A converted piece combined with another branch, a group, or
			// repetition keeps its earlier reading, even when grep only counts.
			(&["-n", r"\`\`\+"], "`a\n``a\n+a\n", (0, "2:``a\n")), // GNU: `3:+a`
			(&["-c", r"\'\>\+"], "a\n", (1, "0\n")), // GNU: 0
			(&["-c", r"\`\<\+"], "a\n", (1, "0\n")), // GNU: 0
			(&["-cE", r"\`^\'+a"], "'a\n", (1, "0\n")), // GNU: 0
			(&["-cE", r"\`\B\'{2}a"], "''a\n", (1, "0\n")), // GNU: 0
			(&["-cE", r"\'\>{1}"], "a\n", (1, "0\n")), // GNU: 1 in C, 0 in C.UTF-8
			(&["-c", r"$\'\<*"], "a$\n", (1, "0\n")), // GNU: 1 in C, 0 in C.UTF-8
			(&["-o", r"x\|\`^\`*"], "^a\nx\n", (0, "x\n")),
			(&["-c", r"\'\(\B\{,2\}\)"], "a\n", (1, "0\n")),
			(&["-o", r"\`\|x"], "x\n", (0, "x\n")),
			(&["-o", r"\(\`x\)\|xyz"], "xyz\n", (0, "xyz\n")),
			(&["-oE", r"(\`^|x)?"], "x\n", (0, "x\n")),
			(&["-o", "-e", r"\`", "-e", "foo"], "foo bar\n", (0, "foo\n")),
			(&["-o", r"\(\`x\)\?\(xy\)*"], "xy\n", (0, "xy\n")),
			(&["-o", r"\d\|d5"], "d5\n", (0, "d5\n")),
			(&["-o", r"\d\?\(dab\)*"], "dab\n", (0, "dab\n")),
			(&["-o", r"\(a\|a5\)\d*"], "a5\n", (0, "a5\n")),
			(&["-oE", r".?(\d.?)*"], "d1\n", (0, "d1\n")),
			(&["-o", r".\?\(\d.\?\)*"], "d1\n", (0, "d1\n")),
			(&["-oE", r"(.?\d.?)+"], "1dd1\n", (0, "1dd1\n")),
			(&["-c", r"x\`*\d"], "x`d\n", (1, "0\n")),
			(&["-c", r"\`\|zzz"], "foo bar\n", (1, "0\n")), // GNU: 1
			(&["-c", "-e", r"\`a", "-e", "zzz"], "ab\nb\n", (1, "0\n")), // GNU: 1
			(&["-c", r"\`\{,2\}\|x"], "{,2}\n", (0, "1\n")),
			(&["-c", r"\`\d\|x"], "`d\n", (1, "0\n")),
			(&["-c", r"\(\`a\|b\)\'"], "x`a\n", (1, "0\n")),
			(&["-cE", r"\`{2,1}|x"], "{2,1}\nx\n", (2, "")), // GNU: 2 matches
			(&["-n", r"\`\(^*a\)"], "*a\n`*a\n", (1, "")), // GNU: `1:*a`
			(&["-oE", r"x|\`^{a"], "x\n{a\n", (0, "x\n")),
			// A group alone, with no alternation, keeps the earlier reading.
			(&["-nE", r"\`({a)"], "{a\n`{a\n", (0, "2:`{a\n")), // GNU: `1:{a`
			// One ordinary escape with one quantifier is still converted.
			(&["-o", r"\d\+"], "dd1\n", (0, "dd\n")),
			(&["-o", r"\d\{1,2\}"], "dd1\n", (0, "dd\n")),
			// GNU's fast matcher repeats a buffer anchor after an atom. Its
			// regex matcher reads the operator as text. These rows keep the
			// earlier reading. The comments give GNU's count in C.
			(&["-c", r"\`\{1\}"], "{1}\na{1}\n", (1, "0\n")), // GNU: 1
			(&["-c", r"\`*"], "*a\na*\n", (0, "2\n")), // GNU: 1
			(&["-c", r"x\`*"], "xa\nb\n", (0, "1\n")), // GNU: 1
			(&["-c", r"x\`\{0,1\}"], "xa\nb\n", (0, "1\n")), // GNU: 1
			(&["-c", r"x\`\{,2\}y"], "x`y\nxy\n", (0, "2\n")), // GNU: 1
			(&["-cw", r"b\'\+"], "b\n", (1, "0\n")), // GNU: 1, and 0 in a UTF-8 locale
			(&["-cE", r"\`*"], "a\nb\n", (0, "2\n")), // GNU: 2
			(&["-cE", r"\'?"], "a\nb\n", (0, "2\n")), // GNU: 2
			// A brace that opens no interval is no operator, and stays text
			// after either anchor, as GNU reads it.
			(&["-nE", r"\`{a"], "{a\n`{a\n", (0, "1:{a\n")),
			(&["-nE", r"\`{1,2,3}"], "{1,2,3}\n", (0, "1:{1,2,3}\n")),
			(&["-cE", r"x\'{a"], "x'{a\nx\n", (1, "0\n")),
			(&["-n", r"\`\{a"], "{a\n`{a\n", (0, "1:{a\n")),
			// A BRE brace with no least count opens no interval there either;
			// an ERE one does, and repeats the earlier reading.
			(&["-n", r"\`\{,2\}"], "{,2}\n`{,2}\n", (0, "1:{,2}\n")),
			(&["-nE", r"\`{,2}"], "{,2}\n`{,2}\n", (0, "1:{,2}\n2:`{,2}\n")), // GNU: the same
			// An escaped comma is no separator: the brace is text there, and
			// the pattern is not one escape with one interval.
			(&["-n", r"\`\{1\,2\}"], "{1,2}\n`{1,2}\n", (0, "1:{1,2}\n")),
			// A class or word escape, or an option that reads the text
			// differently (-w, -z), keeps the earlier reading. GNU's answer is in
			// each row's comment.
			(&["-o", r"\`\w"], "ab\n", (1, "")), // GNU: `a`
			(&["-ow", r"\`."], "a.\n", (1, "")), // GNU: `a`
			(&["-zc", r".\d"], "x\nd\na1\n", (0, "1\n")),
			// After an atom GNU reads a BRE `\{` as an interval, and refuses
			// this one.
			(&["-c", r"x\`\{a"], "x{a\nx\n", (2, "")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
			assert_eq!((code, capture.out().as_str()), expected, "grep {args:?}: {}", capture.err());
		}
		let (code, capture) = run_async_util::<Grep>(&["-E", r"\`{40000,33000}"], "x\n", "/").await;
		assert_eq!(code, 2);
		assert!(capture.err().contains("Regular expression too big"), "{}", capture.err());

		// nl and sed read the anchors the same way, and keep the earlier
		// reading right before a repetition operator, as grep does.
		for (args, stdin, expected) in [
			(&[r"-bp\`^a"][..], "a\n^a\n", "       a\n     1\t^a\n"),
			// GNU numbers no line.
			(&[r"-bpx\`*"], "xa\nb\n", "     1\txa\n       b\n"),
			(&[r"-bp\`\{a"], "{a\n`{a\n", "     1\t{a\n       `{a\n"),
			(&[r"-bp\`\{,2\}"], "{,2}\n`{,2}\n", "     1\t{,2}\n       `{,2}\n"),
		] {
			let (code, capture) = run_util::<Nl>(args, stdin, "/");
			assert_eq!((code, capture.out().as_str()), (0, expected), "nl {args:?}: {}", capture.err());
		}
		for (args, stdin, expected) in [
			(&[r"s/\A/Y/"][..], "xA\n", (0, "xY\n")),
			(&["-E", r"s/\A/Y/"], "xA\n", (0, "xY\n")),
			(&[r"s/\z/Y/"], "xz\n", (0, "xY\n")),
			// The earlier reading of `\A` and `\z` before an operator. GNU's
			// answer is in each row's comment.
			(&[r"s/\`\{1\}/Y/"], "{1}\n", (0, "Y{1}\n")), // GNU: refused, exit 1
			(&["-n", r"/x\`\{0,1\}/Mp"], "xa\nb\n", (0, "xa\n")), // GNU: refused, exit 1
			(&[r"s/x\`*/Y/"], "xa\nb\n", (0, "Ya\nb\n")), // GNU: `xa\nb\n`
			(&["-n", r"/x\`*/Mp"], "xa\nb\n", (0, "xa\n")), // GNU: `xa\n`
			(&[r"s/a*\`\+b/X/"], "+b\n", (0, "+b\n")), // GNU: `+b\n`
			(&["-n", r"s/x\`*/Y/M2;//p"], "xa\n", (0, "xa\n")), // GNU: `xa\n`
			(&["-n", r"/x\`*\A/p"], "xA\n", (0, "")),
			(&[r"s/\z\|z5/<&>/"], "z5\n", (0, "<z5>\n")),
			(&["-E", r"s/.?(.?\z.?)*/<&>/"], "za\n", (0, "<za>\n")),
			// A class or word escape keeps the earlier reading in every locale,
			// as sed's matcher reads it as Unicode even in the C locale.
			(&[r"s/\A[|]\s/<&>/"], "A|\u{a0}\n", (0, "A|\u{a0}\n")),
			(&["-E", r"s/\A[|]\s/<&>/"], "A|\u{a0}\n", (0, "A|\u{a0}\n")),
			(&["-n", r"s/\z\w/X/p"], "z\u{301}\n", (0, "")),
			// The same with the I flag, on a substitution and on an address, and
			// with NUL-ended records.
			(&["-n", "s/\\z\u{e9}/<&>/Ip"], "z\u{e9}\n", (0, "")),
			(&["-n", "/\\z\u{e9}/Ip"], "z\u{e9}\n", (0, "")),
			(&["-zn", r"s/\zx/X/p"], "zx\n", (0, "")), // GNU: `X`
		] {
			let (code, capture) = run_util::<Sed>(args, stdin, "/");
			assert_eq!((code, capture.out().as_str()), expected, "sed {args:?}: {}", capture.err());
		}
	}

	/// The decision reads the whole pattern set once: a converted piece keeps
	/// the earlier reading beside any item of the list, in every syntax, and
	/// so does a search that is word-matching (`-w`), ignores case or reads
	/// NUL-ended records. Regressed: the list held word escapes only in a
	/// UTF-8 locale and not `\s` or `\S`, and the options were not items.
	#[test]
	fn the_earlier_reading_follows_the_whole_pattern_set() {
		use Reading::{Converted, Earlier};

		let basic = Syntax::Basic;
		let extended = Syntax::Extended;
		let none = Search::default();
		let word = Search { word: true, ..none };
		let fold = Search { ignore_case: true, ..none };
		let nul = Search { null_data: true, ..none };
		for (patterns, syntax, search, expected) in [
			(&[r"\`a"][..], basic, none, Converted),
			(&[r"\da"], basic, none, Converted),
			(&[r"\`\s"], basic, none, Earlier),
			(&[r"\`\S"], basic, none, Earlier),
			(&[r"\`\w"], basic, none, Earlier),
			(&[r"\`\W"], basic, none, Earlier),
			(&[r"\`\<"], basic, none, Earlier),
			(&[r"\`\>"], basic, none, Earlier),
			(&[r"\`\b"], basic, none, Earlier),
			(&[r"\`\B"], basic, none, Earlier),
			(&[r"\`\s"], extended, none, Earlier),
			(&[r"\s\'"], extended, none, Earlier),
			(&[r"\dx\S"], extended, none, Earlier),
			(&[r"[\s]\`"], basic, none, Converted),
			(&[r"\\s\`"], basic, none, Converted),
			(&[r"\s"], basic, none, Converted),
			(&[r"\`a"], basic, word, Earlier),
			(&[r"\da"], extended, word, Earlier),
			(&[r"a"], basic, word, Converted),
			(&[r"\`a"], basic, fold, Earlier),
			(&[r"\da"], extended, fold, Earlier),
			(&[r"\`a"], basic, nul, Earlier),
			(&[r"a"], basic, fold, Converted),
			(&[r"a"], basic, nul, Converted),
			(&[r"\`a", "b"], basic, none, Earlier),
			(&[r"\`a|b"], extended, none, Earlier),
			// One ordinary escape and one operator, and nothing else, may
			// convert. The interval is read as the translator reads it: an
			// escaped comma is no interval and a bound may be left out.
			(&[r"\d\+"], basic, none, Converted),
			(&[r"\d\{1,2\}"], basic, none, Converted),
			(&[r"\d\{,2\}"], basic, none, Converted),
			(&[r"\d{1,2}"], extended, none, Converted),
			(&[r"\d\{1,2\}x"], basic, none, Earlier),
			(&[r"\d\{1\,2\}x"], basic, none, Converted),
			(&[r"\`\{1,2\}"], basic, none, Earlier),
			(&[r"\`\{1\,2\}"], basic, none, Converted),
			(&[r"\`\{,2\}"], basic, none, Converted),
			(&[r"\`{,2}"], extended, none, Earlier),
		] {
			assert_eq!(Reading::for_patterns(patterns, syntax, search), expected, "{patterns:?} {search:?}");
		}
	}
}
