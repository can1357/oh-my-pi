//! The shell's locale, as the utility builtins see it.
//!
//! Locale categories are read per invocation from the *shell's* environment
//! (`LC_ALL`, then the category, then `LANG`): uucore's i18n getters read the
//! host process environment once and cache it, which would ignore
//! `LC_ALL=C sort` at the prompt. Nothing here calls `setlocale`, which would
//! change the C locale of the whole host process.
//!
//! Used by `sort` and `comm` (collation), `sort` (numerics), `uniq`, `date`,
//! `du`, `df`, `env`, `fold`, `column` (tree art), `grep` (bytes or
//! characters, case-insensitive matching and letter classes), and `sed`
//! (case-insensitive matching); and by `env`, `find` and the embedding
//! shell's `timeout` for the quotes around a name in a message
//! ([`quote_name`]).

#![allow(dead_code, reason = "each utility uses a subset")]

use std::sync::{Arc, LazyLock};

use foldhash::HashMap;
use icu_collator::{
	CollatorBorrowed,
	options::{AlternateHandling, CollatorOptions, Strength},
};
use icu_decimal::provider::{Baked, DecimalSymbolsV1};
use icu_locale_core::Locale;
use icu_provider::{DataIdentifierBorrowed, DataLocale, DataProvider, DataRequest};
use parking_lot::Mutex;

use crate::host::Host;

/// Variables a locale is read from: the shell's exported variables
/// ([`Host`]), or the environment the embedding shell runs one of its own
/// tools with (its `timeout`). "The shell's" below means either.
pub trait Environment {
	/// The value of variable `name`; `None` when it is unset.
	fn var(&self, name: &str) -> Option<&str>;
}

impl Environment for Host {
	fn var(&self, name: &str) -> Option<&str> {
		Host::var(self, name)
	}
}

/// The shell's value for locale category `category` (`"LC_CTYPE"`, …):
/// `LC_ALL`, then the category, then `LANG`, with empty values treated as
/// unset (POSIX). `None` means the C locale.
pub(crate) fn shell_locale<'e>(env: &'e impl Environment, category: &str) -> Option<&'e str> {
	["LC_ALL", category, "LANG"]
		.into_iter()
		.find_map(|key| env.var(key).filter(|value| !value.is_empty()))
}

/// Whether a `language_TERRITORY[.codeset][@modifier]` name has a UTF-8
/// codeset (`C.UTF-8` included), or is that codeset alone (`UTF-8`), as some
/// systems name a UTF-8 `LC_CTYPE`.
pub(crate) fn codeset_is_utf8(name: &str) -> bool {
	let name = name.split('@').next().unwrap_or(name);
	let codeset = name.split_once('.').map_or(name, |(_, codeset)| codeset);
	codeset.eq_ignore_ascii_case("utf-8") || codeset.eq_ignore_ascii_case("utf8")
}

/// Whether the shell's `LC_CTYPE` is a UTF-8 locale the system can load: the
/// multibyte character rules GNU utilities switch on after `setlocale`.
pub(crate) fn ctype_is_utf8(env: &impl Environment) -> bool {
	let Some(name) = shell_locale(env, "LC_CTYPE") else {
		return false;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_CTYPE_MASK) {
		return false;
	}
	codeset_is_utf8(name)
}

/// Whether the shell's locale is a UTF-8 one as a GNU utility reads it (GNU
/// grep's matching, and GNU's quotes: [`quote_name`]). GNU sets its locale
/// once with `setlocale(LC_ALL, "")`, which changes nothing when any
/// category the environment names fails to load: the process then stays in
/// the C locale whatever `LC_CTYPE` names.
pub(crate) fn locale_is_utf8(env: &impl Environment) -> bool {
	ctype_is_utf8(env) && named_categories_load(env)
}

/// The categories `setlocale(LC_ALL, "")` loads, with their `newlocale` masks.
#[cfg(unix)]
const LOCALE_CATEGORIES: &[(&str, libc::c_int)] = &[
	("LC_CTYPE", libc::LC_CTYPE_MASK),
	("LC_NUMERIC", libc::LC_NUMERIC_MASK),
	("LC_TIME", libc::LC_TIME_MASK),
	("LC_COLLATE", libc::LC_COLLATE_MASK),
	("LC_MONETARY", libc::LC_MONETARY_MASK),
	("LC_MESSAGES", libc::LC_MESSAGES_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_PAPER", libc::LC_PAPER_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_NAME", libc::LC_NAME_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_ADDRESS", libc::LC_ADDRESS_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_TELEPHONE", libc::LC_TELEPHONE_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_MEASUREMENT", libc::LC_MEASUREMENT_MASK),
	#[cfg(all(target_os = "linux", target_env = "gnu"))]
	("LC_IDENTIFICATION", libc::LC_IDENTIFICATION_MASK),
];

/// Whether every locale the shell names for a category loads. Categories
/// naming one locale share one `newlocale` call. `newlocale` searches the
/// process's `LOCPATH`, not the shell's; where the two differ, only
/// `LC_CTYPE` (already checked by [`ctype_is_utf8`]) is trusted, so a locale
/// only the shell's `LOCPATH` holds is not taken for a missing one.
#[cfg(unix)]
fn named_categories_load(env: &impl Environment) -> bool {
	if !newlocale_searches_shells_locpath(env) {
		return true;
	}
	let mut groups: [(&str, libc::c_int); LOCALE_CATEGORIES.len()] = [("", 0); LOCALE_CATEGORIES.len()];
	let mut used = 0;
	for &(category, mask) in LOCALE_CATEGORIES {
		let Some(name) = shell_locale(env, category) else {
			continue;
		};
		match groups[..used].iter_mut().find(|(group, _)| *group == name) {
			Some((_, masks)) => *masks |= mask,
			None => {
				groups[used] = (name, mask);
				used += 1;
			},
		}
	}
	groups[..used].iter().all(|&(name, mask)| locale_loadable(name, mask))
}

/// Whether the shell's `LOCPATH` is the one `newlocale` searches (the
/// process's). Only glibc reads `LOCPATH`.
#[cfg(unix)]
fn newlocale_searches_shells_locpath(env: &impl Environment) -> bool {
	if !cfg!(all(target_os = "linux", target_env = "gnu")) {
		return true;
	}
	let process = std::env::var_os("LOCPATH").filter(|path| !path.is_empty());
	let shell = env.var("LOCPATH").filter(|path| !path.is_empty());
	shell.map(std::ffi::OsStr::new) == process.as_deref()
}

/// Windows has no system locale to load.
#[cfg(not(unix))]
fn named_categories_load(_: &impl Environment) -> bool {
	true
}

/// Parses a locale name the way uucore parses the process one:
/// `language_TERRITORY[.codeset][@modifier]` becomes a BCP 47 locale plus
/// whether the codeset is UTF-8. `None` means the C locale: C/POSIX, or a name
/// ICU cannot read.
pub(crate) fn parse_locale_name(name: &str) -> Option<(Locale, bool)> {
	let language = name
		.split(['.', '@'])
		.next()
		.filter(|language| !matches!(*language, "C" | "POSIX"))?;
	let locale = Locale::try_from_str(&language.replace('_', "-"))
		.ok()
		.filter(|locale| *locale != Locale::UNKNOWN)?;
	Some((locale, codeset_is_utf8(name)))
}

/// Collators built so far, by locale. Building one resolves the locale's
/// tailoring through ICU's fallback chain, which repeated calls skip. `None`
/// records a locale ICU could not build a collator for.
static COLLATORS: LazyLock<Mutex<HashMap<Locale, Option<Arc<CollatorBorrowed<'static>>>>>> =
	LazyLock::new(Default::default);

/// The collator for the shell's `LC_COLLATE`, or `None` to compare text by
/// bytes: the locale must be UTF-8 (uucore's rule) and loadable by the system
/// (GNU falls back to byte order otherwise). `sort` orders lines with it and
/// `comm` merges with it, so `sort | comm` agree in every locale.
pub(crate) fn shell_collator(host: &Host) -> Option<Arc<CollatorBorrowed<'static>>> {
	let (locale, utf8) = parse_locale_name(shell_locale(host, "LC_COLLATE")?)?;
	if !utf8 || collation_locale_failed(host) {
		return None;
	}
	COLLATORS
		.lock()
		.entry(locale)
		.or_insert_with_key(|locale| {
			// Shift punctuation behind letters, but retain its quaternary
			// distinctions for `-u` and `-c` instead of treating paths as equal.
			let mut options = CollatorOptions::default();
			options.alternate_handling = Some(AlternateHandling::Shifted);
			options.strength = Some(Strength::Quaternary);
			CollatorBorrowed::try_new(locale.into(), options)
				.ok()
				.map(Arc::new)
		})
		.clone()
}

/// Whether the shell names an `LC_COLLATE` locale the system cannot load:
/// GNU's "failed to set locale", after which text compares by bytes.
#[cfg(unix)]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	shell_locale(host, "LC_COLLATE")
		.is_some_and(|locale| !locale_loadable(locale, libc::LC_COLLATE_MASK))
}

/// Windows has no system locale to load; `LC_ALL=missing` stands in for an
/// unloadable one.
#[cfg(not(unix))]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	host.var("LC_ALL") == Some("missing")
}

/// Whether the system can load `locale` for the categories in `mask`, probed
/// with `newlocale` rather than `setlocale`, which would change the C locale
/// of the whole host process.
#[cfg(unix)]
pub(crate) fn locale_loadable(locale: &str, mask: libc::c_int) -> bool {
	// `newlocale` reads a name with `;` as `CATEGORY=name` pairs, copying it
	// onto the stack first: no single locale is named that way.
	if locale.contains(';') {
		return false;
	}
	let Ok(locale) = std::ffi::CString::new(locale) else {
		return false;
	};
	// SAFETY: `locale` is a valid NUL-terminated string; a non-null result is
	// a fresh locale object owned here and freed immediately.
	unsafe {
		let handle = libc::newlocale(mask, locale.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return false;
		}
		libc::freelocale(handle);
	}
	true
}

/// `name` quoted as GNU's `quote` quotes a name in a message, as GNU `env`,
/// `find` and `timeout` print one, for the locale `env` names: `‘name’` when
/// it is UTF-8 ([`locale_is_utf8`]), `'name'` otherwise ([`gnu_quote`]).
pub fn quote_name(env: &impl Environment, name: &[u8]) -> String {
	gnu_quote(locale_is_utf8(env), name)
}

/// `name` quoted as GNU's `quote` (gnulib quotearg's `locale_quoting_style`);
/// `utf8` is whether the utility's locale is UTF-8 ([`locale_is_utf8`]).
/// `‘name’` in UTF-8, `'name'` in any other locale. A backslash and the
/// closing quote get a backslash (`\\`; `\'` in C, `\’` in UTF-8). A
/// character the locale does not print is a C escape (`\t`, `\n`, …) or the
/// octal escapes of its bytes (`\303\251` for `é` outside UTF-8), and so is
/// each byte that is not UTF-8 (`\377`). In UTF-8 every character but a
/// control prints as itself, also the few others glibc's `iswprint` refuses
/// (U+2028, unassigned code points).
fn gnu_quote(utf8: bool, name: &[u8]) -> String {
	let (open, close) = if utf8 { ('‘', '’') } else { ('\'', '\'') };
	let mut out = String::with_capacity(name.len() + 2);
	out.push(open);
	for chunk in name.utf8_chunks() {
		for c in chunk.valid().chars() {
			if c == '\\' || c == close {
				out.push('\\');
				out.push(c);
			} else if printable(c, utf8) {
				out.push(c);
			} else {
				escape(&mut out, c);
			}
		}
		for &byte in chunk.invalid() {
			octal(&mut out, byte);
		}
	}
	out.push(close);
	out
}

/// Whether quotearg prints `c` as itself: printable ASCII, or in a UTF-8
/// locale any other character but a control.
fn printable(c: char, utf8: bool) -> bool {
	if c.is_ascii() {
		(' '..='~').contains(&c)
	} else {
		utf8 && !c.is_control()
	}
}

/// quotearg's backslash escape of the unprintable `c`: a C escape, else the
/// octal escape of each of its bytes.
fn escape(out: &mut String, c: char) {
	let letter = match c {
		'\x07' => 'a',
		'\x08' => 'b',
		'\x0c' => 'f',
		'\n' => 'n',
		'\r' => 'r',
		'\t' => 't',
		'\x0b' => 'v',
		_ => {
			let mut bytes = [0; 4];
			for &byte in c.encode_utf8(&mut bytes).as_bytes() {
				octal(out, byte);
			}
			return;
		},
	};
	out.push('\\');
	out.push(letter);
}

/// quotearg's octal escape of `byte`: a backslash and three digits.
fn octal(out: &mut String, byte: u8) {
	use std::fmt::Write as _;
	let _ = write!(out, "\\{byte:03o}");
}

/// Single-byte decimal point and thousands separator of a numeric locale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NumericSymbols {
	pub decimal_point: u8,
	/// `None` when the locale groups digits with no separator or with a
	/// multibyte one (GNU ignores those too).
	pub thousands_sep: Option<u8>,
}

impl NumericSymbols {
	/// The C locale: `.` and no grouping.
	pub const C: Self = Self { decimal_point: b'.', thousands_sep: None };
}

/// Decimal point and thousands separator for the shell's `LC_NUMERIC`, from
/// ICU's CLDR data for that locale (the data uucore reads for the process
/// locale). C rules apply when it names C, or on Unix a locale the system
/// cannot load (GNU's fallback); Windows has no system locale to probe, so any
/// locale ICU parses uses its CLDR rules.
pub(crate) fn numeric_symbols(host: &Host) -> NumericSymbols {
	let Some(name) = shell_locale(host, "LC_NUMERIC") else {
		return NumericSymbols::C;
	};
	let Some((locale, utf8)) = parse_locale_name(name) else {
		return NumericSymbols::C;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_NUMERIC_MASK) {
		return NumericSymbols::C;
	}
	let data_locale = DataLocale::from(&locale);
	let request = DataRequest {
		id:       DataIdentifierBorrowed::for_locale(&data_locale),
		metadata: Default::default(),
	};
	let Ok(response) = DataProvider::<DecimalSymbolsV1>::load(&Baked, request) else {
		return NumericSymbols::C;
	};
	let symbols = response.payload.get();
	NumericSymbols {
		decimal_point: match symbols.decimal_separator().as_bytes().first() {
			Some(b',') => b',',
			_ => b'.',
		},
		// Upstream GNU coreutils ignore multibyte thousands separators
		// (FIXME in C source). We keep the same single-byte behavior.
		thousands_sep: match symbols.grouping_separator().as_bytes() {
			[b] => Some(*b),
			// ICU returns NBSP as UTF-8 (0xC2 0xA0). In non-UTF8 locales like
			// ISO-8859-1, the input byte is 0xA0, so map it to a single byte.
			[0xc2, 0xa0] if !utf8 => Some(0xa0),
			_ => None,
		},
	}
}

#[cfg(test)]
mod tests {
	use super::codeset_is_utf8;

	/// A locale name is UTF-8 by its codeset (`C.UTF-8`, `en_US.utf8@euro`),
	/// or by being that codeset alone (`LC_CTYPE=UTF-8`).
	/// Failure mode: a codeset-only name read as no UTF-8, so `grep` would
	/// read bytes in a UTF-8 locale.
	#[test]
	fn a_codeset_only_name_of_utf8_is_utf8() {
		for name in ["C.UTF-8", "en_US.utf8@euro", "UTF-8", "utf8"] {
			assert!(codeset_is_utf8(name), "{name}");
		}
		for name in ["en_US", "en_US.ISO-8859-1", "de_DE@euro"] {
			assert!(!codeset_is_utf8(name), "{name}");
		}
	}

	/// `grep` stays in the C locale when any category the shell names cannot
	/// load, as GNU's `setlocale(LC_ALL, "")` does; `LC_ALL` overrides every
	/// category, and an empty variable is unset. Failure mode: `é` counted as
	/// a letter where GNU grep counts it as two bytes.
	#[cfg(unix)]
	#[test]
	fn an_unloadable_category_leaves_the_c_locale() {
		use super::{locale_is_utf8, locale_loadable};
		use crate::host::Host;

		const MISSING: &str = "xx_YY.UTF-8";
		let ask = |env: &[(&str, &str)]| {
			let (mut host, _) = Host::for_test("probe", "", "/");
			for (key, value) in env {
				host.set_test_var(key, value);
			}
			locale_is_utf8(&host)
		};
		if !ask(&[("LC_ALL", "C.UTF-8")]) || locale_loadable(MISSING, libc::LC_COLLATE_MASK) {
			eprintln!("skipping: needs C.UTF-8 and a C library that refuses {MISSING}");
			return;
		}
		for (env, expected) in [
			(&[("LC_CTYPE", "C.UTF-8")][..], true),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING)], false),
			(&[("LC_CTYPE", "C.UTF-8"), ("LANG", MISSING)], false),
			(&[("LC_ALL", "C.UTF-8"), ("LC_COLLATE", MISSING)], true),
			(&[("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", "")], true),
		] {
			assert_eq!(ask(env), expected, "{env:?}");
		}
	}

	/// Names quoted as GNU coreutils 9.7 quotes them, measured as the
	/// interval of `/usr/bin/timeout NAME true` (`invalid time interval
	/// NAME`) in the C and the C.UTF-8 locale: for each name, the C quote and
	/// the UTF-8 one. Failure mode: `‘…’` printed in the C locale, where GNU
	/// prints `'…'`.
	#[test]
	fn names_are_quoted_as_coreutils_quotes_them() {
		use super::gnu_quote;

		let cases = [
			("plain", "'plain'", "‘plain’"),
			("it's", "'it\\'s'", "‘it's’"),
			("it's\"q", "'it\\'s\"q'", "‘it's\"q’"),
			("a b", "'a b'", "‘a b’"),
			("d$x", "'d$x'", "‘d$x’"),
			("b\\s", "'b\\\\s'", "‘b\\\\s’"),
			("t\tab", "'t\\tab'", "‘t\\tab’"),
			("n\nl", "'n\\nl'", "‘n\\nl’"),
			("x\u{1}y", "'x\\001y'", "‘x\\001y’"),
			("del\u{7f}", "'del\\177'", "‘del\\177’"),
			("é", "'\\303\\251'", "‘é’"),
			("z\u{85}z", "'z\\302\\205z'", "‘z\\302\\205z’"),
			("a’b‘c", "'a\\342\\200\\231b\\342\\200\\230c'", "‘a\\’b‘c’"),
		];
		for (name, c, utf8) in cases {
			let got = (gnu_quote(false, name.as_bytes()), gnu_quote(true, name.as_bytes()));
			assert_eq!(got, (c.to_owned(), utf8.to_owned()), "{name:?}");
		}
		let got = (gnu_quote(false, b"a\xffb"), gnu_quote(true, b"a\xffb"));
		assert_eq!(got, ("'a\\377b'".to_owned(), "‘a\\377b’".to_owned()), "a byte that is not UTF-8");
	}
}
