//! `printf`/`sprintf` formatting with C semantics, after GoAWK's
//! `interp/functions.go` (which defers to Go's `fmt`; this formats directly).
//!
//! Conversions: `%c %d %i %o %x %X %u %e %E %f %F %g %G %s %%`, with the
//! flags `-+ #0`, a width and a precision (either may be `*`). C length
//! modifiers (`h`, `l`, `L`, …) are accepted and ignored.

use std::{borrow::Cow, fmt::Write as _};

use super::value::{Value, push_number};

/// Flags, width and precision of one conversion.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Flags {
	pub minus: bool,
	pub plus:  bool,
	pub space: bool,
	pub hash:  bool,
	pub zero:  bool,
	pub width: usize,
}

/// How awk reads the characters of a string. On valid UTF-8 nothing changes:
/// each byte that is not a continuation byte starts a character
/// ([`Reading::Text`]). On a string that is not valid UTF-8, awk reads it as
/// GNU awk 5.3.2 does in the current locale. In a UTF-8 `LC_CTYPE`, each byte
/// that is not part of a character is one character, and so is a whole 4- to
/// 6-byte form that [`wide_len`] takes ([`Reading::Chars`]). Outside one,
/// each byte is one character ([`Reading::Bytes`]).
///
/// The whole string decides its reading, and every count of the string or of
/// a part of it follows that one reading: `length`, `index`, `substr`,
/// `match`'s `RSTART` and `RLENGTH`, `split` and `FS = ""`, `printf`'s `%c`,
/// precision and width, and the step of `sub` and `gsub` past an empty match.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Reading {
	Text,
	Chars,
	Bytes,
}

impl Reading {
	/// The reading of the whole string `s`, where `utf8` says whether
	/// `LC_CTYPE` is a UTF-8 locale.
	pub(super) fn of(s: &[u8], utf8: bool) -> Self {
		if std::str::from_utf8(s).is_ok() {
			Self::Text
		} else if utf8 {
			Self::Chars
		} else {
			Self::Bytes
		}
	}

	/// Number of characters in `s`, a string read this way or a part of one.
	pub(super) fn count(self, s: &[u8]) -> usize {
		match self {
			Self::Text => lead_count(s),
			Self::Chars => char_count(s),
			Self::Bytes => s.len(),
		}
	}

	/// Byte length of the first `chars` characters of `s`, a string read this
	/// way or a part of one.
	pub(super) fn prefix(self, s: &[u8], chars: usize) -> usize {
		match self {
			Self::Text => lead_prefix(s, chars),
			Self::Chars => char_prefix(s, chars),
			Self::Bytes => chars.min(s.len()),
		}
	}

	/// Position, from 1, of the character of the whole string `s` that holds
	/// the byte at `at`, or one past the last character when `at` is the end.
	pub(super) fn position(self, s: &[u8], at: usize) -> usize {
		match self {
			Self::Text => lead_count(&s[..at]) + 1,
			Self::Chars => {
				let mut end = 0;
				chars(s).take_while(|c| {
					end += c.len();
					end <= at
				})
				.count() + 1
			},
			Self::Bytes => at + 1,
		}
	}
}

/// Number of characters in `s` read as [`Reading::Chars`] reads a string
/// that is not UTF-8; valid UTF-8 counts as [`Reading::Text`] counts it.
fn char_count(s: &[u8]) -> usize {
	if std::str::from_utf8(s).is_ok() {
		return lead_count(s);
	}
	runs(s).map(|(text, odd)| lead_count(text.as_bytes()) + usize::from(odd > 0)).sum()
}

/// Number of characters in the UTF-8 text `s`: its bytes that are not
/// continuation bytes.
fn lead_count(s: &[u8]) -> usize {
	const CONTINUATIONS: xutf::UnitSet = xutf::UnitSet::from_ranges(&[0x80..=0xbf]);
	if s.len() >= 64 {
		s.len() - CONTINUATIONS.count::<xutf::Utf8>(s)
	} else {
		s.iter().filter(|&&b| b & 0xC0 != 0x80).count()
	}
}

/// Byte length of the first `chars` characters of `s`, counted as
/// [`char_count`] counts them.
fn char_prefix(s: &[u8], chars: usize) -> usize {
	self::chars(s).take(chars).map(<[u8]>::len).sum()
}

/// Byte length of the first `chars` characters of `s`, counted as
/// [`lead_count`] counts them.
fn lead_prefix(s: &[u8], chars: usize) -> usize {
	let mut seen = 0;
	for (index, &b) in s.iter().enumerate() {
		if b & 0xC0 != 0x80 {
			if seen == chars {
				return index;
			}
			seen += 1;
		}
	}
	s.len()
}

/// The runs of `s`: each a run of UTF-8 text and the byte length of the one
/// character after it that is not UTF-8, 0 after the last run. GNU awk reads
/// such a character in a UTF-8 locale as one byte, or as a whole 4- to 6-byte
/// form that is not overlong and whose value runs from U+110000 to
/// U+7FFFFFFF: `\xf4\x90\x80\x80` is one character, `\xf0\x8f\xbf\xbf` four.
fn runs(s: &[u8]) -> impl Iterator<Item = (&str, usize)> {
	let mut rest = s;
	std::iter::from_fn(move || {
		let text = rest.utf8_chunks().next()?.valid();
		let after = &rest[text.len()..];
		let odd = if after.is_empty() { 0 } else { wide_len(after).unwrap_or(1) };
		rest = &after[odd..];
		Some((text, odd))
	})
}

/// `s` with each byte that is not part of a character written as U+FFFD, the
/// one character `index` takes such a byte for; the borrowed `s` when it is
/// valid UTF-8. A form that [`runs`] reads as one character keeps its
/// bytes. Every character of the result is then a whole UTF-8 sequence, so a
/// search for the bytes of one such string in another can start only at a
/// character, and two characters are the same where their bytes agree.
pub(super) fn strays_replaced(s: &[u8]) -> Cow<'_, [u8]> {
	if std::str::from_utf8(s).is_ok() {
		return Cow::Borrowed(s);
	}
	let mut out = Vec::with_capacity(s.len());
	let mut at = 0;
	for (text, odd) in runs(s) {
		out.extend_from_slice(text.as_bytes());
		at += text.len();
		out.extend_from_slice(if odd == 1 { "\u{fffd}".as_bytes() } else { &s[at..at + odd] });
		at += odd;
	}
	Cow::Owned(out)
}

/// Length of the 4- to 6-byte form at the start of `s` that is not overlong
/// and whose value runs from U+110000 to U+7FFFFFFF; `None` for any other
/// start.
fn wide_len(s: &[u8]) -> Option<usize> {
	let (len, bits, least) = match *s.first()? {
		0xf4..=0xf7 => (4, 0x07, 0x11_0000),
		0xf8..=0xfb => (5, 0x03, 0x20_0000),
		0xfc..=0xfd => (6, 0x01, 0x400_0000),
		_ => return None,
	};
	let tail = s.get(1..len)?;
	if tail.iter().any(|&byte| byte & 0xc0 != 0x80) {
		return None;
	}
	let value = tail.iter().fold(u32::from(s[0] & bits), |value, &byte| value << 6 | u32::from(byte & 0x3f));
	(value >= least).then_some(len)
}

/// The characters of `s`, each as its bytes, split as [`runs`] splits them;
/// each reads at most 4 bytes, or 6 for a long form.
pub(super) fn chars(s: &[u8]) -> impl Iterator<Item = &[u8]> {
	let mut rest = s;
	std::iter::from_fn(move || {
		let len = match *rest.first()? {
			0..=0x7f => 1,
			_ => match rest[..rest.len().min(4)].utf8_chunks().next().and_then(|chunk| chunk.valid().chars().next()) {
				Some(first) => first.len_utf8(),
				None => wide_len(rest).unwrap_or(1),
			},
		};
		let (first, after) = rest.split_at(len);
		rest = after;
		Some(first)
	})
}

/// Appends `sign`, `prefix` and `body` padded to the flags' width, counting
/// the characters of `body` as `reading` reads them.
fn pad(out: &mut Vec<u8>, sign: &str, prefix: &str, body: &[u8], reading: Reading, flags: Flags, zero: bool) {
	let fill = if flags.width == 0 { 0 } else { flags.width.saturating_sub(sign.len() + prefix.len() + reading.count(body)) };
	if fill == 0 {
		out.extend_from_slice(sign.as_bytes());
		out.extend_from_slice(prefix.as_bytes());
		out.extend_from_slice(body);
	} else if flags.minus {
		out.extend_from_slice(sign.as_bytes());
		out.extend_from_slice(prefix.as_bytes());
		out.extend_from_slice(body);
		out.resize(out.len() + fill, b' ');
	} else if zero {
		out.extend_from_slice(sign.as_bytes());
		out.extend_from_slice(prefix.as_bytes());
		out.resize(out.len() + fill, b'0');
		out.extend_from_slice(body);
	} else {
		out.resize(out.len() + fill, b' ');
		out.extend_from_slice(sign.as_bytes());
		out.extend_from_slice(prefix.as_bytes());
		out.extend_from_slice(body);
	}
}

const fn sign_of(negative: bool, flags: Flags) -> &'static str {
	if negative {
		"-"
	} else if flags.plus {
		"+"
	} else if flags.space {
		" "
	} else {
		""
	}
}

/// `a` (non-negative, finite) in C's `%.{prec}e` form.
fn exp_form(a: f64, prec: usize, hash: bool) -> String {
	let s = format!("{a:.prec$e}");
	let (mantissa, exp) = s.split_once('e').unwrap_or((&s, "0"));
	let exp: i32 = exp.parse().unwrap_or(0);
	let mut out = String::with_capacity(mantissa.len() + 5);
	out.push_str(mantissa);
	if hash && prec == 0 {
		out.push('.');
	}
	out.push('e');
	out.push(if exp < 0 { '-' } else { '+' });
	let _ = write!(out, "{:02}", exp.unsigned_abs());
	out
}

/// Removes trailing fraction zeros (and a bare `.`) from a `%g` result.
fn strip_zeros(s: &mut String) {
	let exp_at = s.find('e').unwrap_or(s.len());
	let (mantissa, exp) = s.split_at(exp_at);
	if !mantissa.contains('.') {
		return;
	}
	let trimmed = mantissa.trim_end_matches('0').trim_end_matches('.');
	*s = format!("{trimmed}{exp}");
}

/// Appends `n` in a floating-point conversion (`conv` one of `eEfFgG`).
pub(super) fn push_float(out: &mut Vec<u8>, n: f64, conv: u8, prec: usize, flags: Flags) {
	let upper = conv.is_ascii_uppercase();
	let negative = n.is_sign_negative() && !n.is_nan();
	let a = n.abs();
	if !n.is_finite() {
		let body: &[u8] = match (n.is_nan(), upper) {
			(true, false) => b"nan",
			(true, true) => b"NAN",
			(false, false) => b"inf",
			(false, true) => b"INF",
		};
		pad(out, sign_of(negative, flags), "", body, Reading::Text, flags, false);
		return;
	}
	let mut body = match conv.to_ascii_lowercase() {
		b'f' => {
			let mut s = format!("{a:.prec$}");
			if flags.hash && prec == 0 {
				s.push('.');
			}
			s
		},
		b'e' => exp_form(a, prec, flags.hash),
		_ => {
			let p = prec.max(1);
			let probe_digits = p - 1;
			let probe = format!("{a:.probe_digits$e}");
			let x: i64 = if a == 0.0 {
				0
			} else {
				probe.split_once('e').and_then(|(_, e)| e.parse().ok()).unwrap_or(0)
			};
			let mut s = if x < p as i64 && x >= -4 {
				let digits = (p as i64 - 1 - x).max(0) as usize;
				let mut s = format!("{a:.digits$}");
				if flags.hash && !s.contains('.') {
					s.push('.');
				}
				s
			} else {
				exp_form(a, p - 1, flags.hash)
			};
			if !flags.hash {
				strip_zeros(&mut s);
			}
			s
		},
	};
	if upper {
		body.make_ascii_uppercase();
	}
	pad(out, sign_of(negative, flags), "", body.as_bytes(), Reading::Text, flags, flags.zero && !flags.minus);
}

/// Appends `n` in an integer conversion (`conv` one of `diouxX`).
fn push_int(out: &mut Vec<u8>, n: f64, conv: u8, prec: Option<usize>, flags: Flags) {
	if !n.is_finite() {
		push_float(out, n, b'f', 0, flags);
		return;
	}
	let signed = matches!(conv, b'd' | b'i');
	let (negative, magnitude) = if signed {
		let v = n as i64;
		(v < 0, v.unsigned_abs())
	} else if n < 0.0 {
		(false, (n as i64) as u64)
	} else {
		(false, n as u64)
	};
	let mut digits = match conv {
		b'o' => format!("{magnitude:o}"),
		b'x' => format!("{magnitude:x}"),
		b'X' => format!("{magnitude:X}"),
		_ => magnitude.to_string(),
	};
	if let Some(prec) = prec {
		if prec == 0 && magnitude == 0 {
			digits.clear();
		}
		while digits.len() < prec {
			digits.insert(0, '0');
		}
	}
	let mut prefix = "";
	if flags.hash {
		match conv {
			b'o' if !digits.starts_with('0') => digits.insert(0, '0'),
			b'x' if magnitude != 0 => prefix = "0x",
			b'X' if magnitude != 0 => prefix = "0X",
			_ => {},
		}
	}
	let sign = if signed { sign_of(negative, flags) } else { "" };
	pad(out, sign, prefix, digits.as_bytes(), Reading::Text, flags, flags.zero && !flags.minus && prec.is_none());
}

/// Appends a value's string form for `%s`: numbers go through `convfmt`.
fn push_str_value(out: &mut Vec<u8>, value: &Value, convfmt: &[u8]) {
	match value {
		Value::Null => {},
		Value::Num(n) => push_number(out, *n, convfmt),
		Value::Str(s) | Value::StrNum(s) => out.extend_from_slice(s),
	}
}

/// Formats `format` with `args` into `out`, as AWK's `sprintf`; `utf8` says
/// whether `LC_CTYPE` is a UTF-8 locale, for the [`Reading`] of a string.
///
/// # Errors
///
/// A malformed conversion or too few arguments.
pub(super) fn sprintf(out: &mut Vec<u8>, format: &[u8], args: &[Value], convfmt: &[u8], utf8: bool) -> Result<(), String> {
	let mut args = args.iter();
	let missing = || format!("format error: not enough args for format {:?}", String::from_utf8_lossy(format));
	let mut i = 0;
	let mut scratch = Vec::new();
	while i < format.len() {
		let c = format[i];
		if c != b'%' {
			let next = format[i..].iter().position(|&b| b == b'%').map_or(format.len(), |p| i + p);
			out.extend_from_slice(&format[i..next]);
			i = next;
			continue;
		}
		i += 1;
		if i >= format.len() {
			return Err("format error: expected type specifier after %".to_owned());
		}
		if format[i] == b'%' {
			out.push(b'%');
			i += 1;
			continue;
		}
		let mut flags = Flags::default();
		while i < format.len() {
			match format[i] {
				b'-' => flags.minus = true,
				b'+' => flags.plus = true,
				b' ' => flags.space = true,
				b'#' => flags.hash = true,
				b'0' => flags.zero = true,
				_ => break,
			}
			i += 1;
		}
		if format.get(i) == Some(&b'*') {
			let width = args.next().ok_or_else(missing)?.num();
			let width = if width.is_finite() { width as i64 } else { 0 };
			if width < 0 {
				flags.minus = true;
			}
			flags.width = width.unsigned_abs().min(1 << 20) as usize;
			i += 1;
		} else {
			while let Some(d) = format.get(i).filter(|d| d.is_ascii_digit()) {
				flags.width = (flags.width * 10 + usize::from(d - b'0')).min(1 << 20);
				i += 1;
			}
		}
		let mut prec = None;
		if format.get(i) == Some(&b'.') {
			i += 1;
			if format.get(i) == Some(&b'*') {
				let p = args.next().ok_or_else(missing)?.num();
				prec = (p >= 0.0).then(|| p.min(f64::from(1 << 20)) as usize);
				i += 1;
			} else {
				let mut p = 0usize;
				while let Some(d) = format.get(i).filter(|d| d.is_ascii_digit()) {
					p = (p * 10 + usize::from(d - b'0')).min(1 << 20);
					i += 1;
				}
				prec = Some(p);
			}
		}
		while matches!(format.get(i), Some(b'h' | b'l' | b'L' | b'q' | b'j' | b'z' | b't')) {
			i += 1;
		}
		let Some(&conv) = format.get(i) else {
			return Err("format error: expected type specifier after %".to_owned());
		};
		i += 1;
		match conv {
			b'd' | b'i' | b'o' | b'x' | b'X' | b'u' => {
				let n = args.next().ok_or_else(missing)?.num();
				push_int(out, n, conv, prec, flags);
			},
			b'e' | b'E' | b'f' | b'F' | b'g' | b'G' => {
				let n = args.next().ok_or_else(missing)?.num();
				push_float(out, n, conv, prec.unwrap_or(6), flags);
			},
			b'c' => {
				let value = args.next().ok_or_else(missing)?;
				scratch.clear();
				let reading = match value.numeric().filter(|_| !matches!(value, Value::Null)) {
					Some(n) if !matches!(value, Value::Str(_)) => {
						let code = if n.is_finite() && n >= 0.0 { n as u32 } else { 0 };
						let c = char::from_u32(code).unwrap_or('\u{FFFD}');
						let mut buf = [0; 4];
						scratch.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
						Reading::Text
					},
					_ => {
						let mut text = Vec::new();
						push_str_value(&mut text, value, convfmt);
						let reading = Reading::of(&text, utf8);
						let len = reading.prefix(&text, 1);
						scratch.extend_from_slice(&text[..len]);
						reading
					},
				};
				pad(out, "", "", &scratch, reading, flags, flags.zero && !flags.minus);
			},
			b's' => {
				let value = args.next().ok_or_else(missing)?;
				scratch.clear();
				push_str_value(&mut scratch, value, convfmt);
				// Only a precision or a width counts characters.
				let reading = if prec.is_some() || flags.width > 0 { Reading::of(&scratch, utf8) } else { Reading::Text };
				if let Some(prec) = prec {
					let len = reading.prefix(&scratch, prec);
					scratch.truncate(len);
				}
				pad(out, "", "", &scratch, reading, flags, flags.zero && !flags.minus);
			},
			other => {
				return Err(format!("format error: invalid format type {:?}", char::from(other)));
			},
		}
	}
	Ok(())
}

/// Formats `n` with a `CONVFMT`/`OFMT` value that is not the default; a
/// format that cannot take one number is used literally, as gawk does.
pub(super) fn format_number(out: &mut Vec<u8>, n: f64, fmt: &[u8]) {
	let mut formatted = Vec::new();
	match sprintf(&mut formatted, fmt, &[Value::Num(n)], b"%.6g", true) {
		Ok(()) => out.extend_from_slice(&formatted),
		Err(_) => out.extend_from_slice(fmt),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn f(format: &str, args: &[Value]) -> String {
		let mut out = Vec::new();
		sprintf(&mut out, format.as_bytes(), args, b"%.6g", true).unwrap();
		String::from_utf8(out).unwrap()
	}

	/// Each byte that is not part of a UTF-8 character is one character. GNU
	/// awk 5.3.2 in C.UTF-8 measures the same strings so: `length` is 134,
	/// `substr(s, 1, 130)` is 130 bytes, and `substr("\200a\200b", 1, 1)`
	/// is `\200`. Valid text of 64 bytes or more still takes the vectorized
	/// count, continuation bytes included.
	#[test]
	fn character_helpers_preserve_raw_byte_semantics() {
		let mut bytes = vec![b'a'; 130];
		bytes.extend_from_slice(&[0x80, 0xbf, 0xc0, 0xff]);
		assert_eq!(char_count(&bytes), 134);
		assert_eq!(char_prefix(&bytes, 130), 130);
		assert_eq!(char_prefix(&[0x80, b'a', 0x80, b'b'], 1), 1);
		assert_eq!(char_count("é".repeat(40).as_bytes()), 40);
	}

	/// A 4- to 6-byte form with a value from U+110000 to U+7FFFFFFF that is
	/// not overlong is one character, as GNU awk 5.3.2 counts it in C.UTF-8:
	/// `printf '\364\220\200\200x'` has `length` 2, and its `substr(s, 2)`
	/// is `x`.
	#[test]
	fn a_form_beyond_unicode_is_one_character() {
		let forms: [(&[u8], usize); 3] =
			[(b"\xf4\x90\x80\x80x", 4), (b"\xf8\x88\x80\x80\x80x", 5), (b"\xfc\x84\x80\x80\x80\x80x", 6)];
		for (bytes, first) in forms {
			assert_eq!((char_count(bytes), char_prefix(bytes, 1)), (2, first), "{bytes:x?}");
		}
	}

	/// Failure mode: the overlong 5-byte form `\370\200\200\200\200`, then
	/// `x`, counted as 2 characters. GNU awk 5.3.2 in C.UTF-8 reads an overlong
	/// form a byte to a character: 6.
	#[test]
	fn an_overlong_form_is_a_character_a_byte() {
		assert_eq!(char_count(b"\xf8\x80\x80\x80\x80x"), 6);
	}

	#[test]
	fn integers() {
		assert_eq!(f("%d|%5d|%-5d|%05d", &[Value::Num(-3.9), Value::Num(42.0), Value::Num(42.0), Value::Num(-42.0)]), "-3|   42|42   |-0042");
		assert_eq!(f("%x %X %#x %o %#o", &[Value::Num(255.0), Value::Num(255.0), Value::Num(255.0), Value::Num(8.0), Value::Num(8.0)]), "ff FF 0xff 10 010");
		assert_eq!(f("%.3d|%+d|% d", &[Value::Num(7.0), Value::Num(7.0), Value::Num(7.0)]), "007|+7| 7");
		assert_eq!(f("%u", &[Value::Num(-1.0)]), "18446744073709551615");
		assert_eq!(f("%i", &[Value::str(b"12abc")]), "12");
	}

	#[test]
	fn floats() {
		assert_eq!(f("%f %.2f %8.3f %-8.1f|", &[Value::Num(3.14159), Value::Num(2.005), Value::Num(3.14159), Value::Num(2.5)]), "3.141590 2.00    3.142 2.5     |");
		assert_eq!(f("%e %E %.0e", &[Value::Num(1234.5), Value::Num(0.00012), Value::Num(5.0)]), "1.234500e+03 1.200000E-04 5e+00");
		assert_eq!(f("%g %g %g %G %#g", &[Value::Num(100000.0), Value::Num(1000000.0), Value::Num(0.0001), Value::Num(1e-5), Value::Num(1.5)]), "100000 1e+06 0.0001 1E-05 1.50000");
		assert_eq!(f("%.3g %g", &[Value::Num(3.14159), Value::Num(0.0)]), "3.14 0");
	}

	#[test]
	fn strings_and_chars() {
		assert_eq!(f("%s|%5s|%-5s|%.2s", &[Value::str(b"abc"), Value::str(b"abc"), Value::str(b"abc"), Value::str(b"abc")]), "abc|  abc|abc  |ab");
		assert_eq!(f("%c%c%c", &[Value::Num(65.0), Value::str(b"hello"), Value::strnum(b"66")]), "AhB");
		assert_eq!(f("%*d|%-*d|%.*f", &[Value::Num(4.0), Value::Num(1.0), Value::Num(3.0), Value::Num(2.0), Value::Num(1.0), Value::Num(2.26)]), "   1|2  |2.3");
		assert_eq!(f("100%%", &[]), "100%");
		assert_eq!(f("%5s|", &[Value::str("é".as_bytes())]), "    é|");
	}

	#[test]
	fn missing_args_and_bad_conversions_fail() {
		let mut out = Vec::new();
		assert!(sprintf(&mut out, b"%s %s", &[Value::str(b"a")], b"%.6g", true).is_err());
		assert!(sprintf(&mut out, b"%z", &[Value::Num(1.0)], b"%.6g", true).is_err());
	}
}
