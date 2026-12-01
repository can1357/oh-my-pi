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
//! (case-insensitive matching).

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

/// The shell's value for locale category `category` (`"LC_CTYPE"`, …):
/// `LC_ALL`, then the category, then `LANG`, with empty values treated as
/// unset (POSIX). `None` means the C locale.
pub(crate) fn shell_locale<'h>(host: &'h Host, category: &str) -> Option<&'h str> {
	["LC_ALL", category, "LANG"]
		.into_iter()
		.find_map(|key| host.var(key).filter(|value| !value.is_empty()))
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
pub(crate) fn ctype_is_utf8(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE") else {
		return false;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_CTYPE_MASK) {
		return false;
	}
	codeset_is_utf8(name)
}

/// Whether the shell's locale is a UTF-8 one as GNU grep reads it. GNU sets
/// its locale once with `setlocale(LC_ALL, "")`, which changes nothing when
/// any category the environment names fails to load: the process then stays
/// in the C locale whatever `LC_CTYPE` names.
pub(crate) fn locale_is_utf8(host: &Host) -> bool {
	ctype_is_utf8(host) && named_categories_load(host)
}

/// Whether grep reads each byte of its input as a character, as GNU grep does
/// where each character is one byte: no `LC_CTYPE` named, C or POSIX, a
/// locale that loads here with `MB_CUR_MAX` 1 (ISO-8859-1), and the C locale
/// GNU grep stays in where any category the shell names cannot load
/// ([`locale_is_utf8`]). UTF-8 and the multibyte locales that are not
/// (EUC-JP, GB18030, EUC-KR, Big5, Shift JIS) are not, and neither is a locale
/// this process cannot ask about (the shell's `LOCPATH` is not its own, or its
/// C library is not glibc): a byte is then not known to be a character.
pub(crate) fn locale_is_single_byte(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE") else {
		return true;
	};
	if matches!(name, "C" | "POSIX") || !named_categories_load(host) {
		return true;
	}
	ctype_has_one_byte_characters(host, name)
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
fn named_categories_load(host: &Host) -> bool {
	if !newlocale_searches_shells_locpath(host) {
		return true;
	}
	let mut groups: [(&str, libc::c_int); LOCALE_CATEGORIES.len()] = [("", 0); LOCALE_CATEGORIES.len()];
	let mut used = 0;
	for &(category, mask) in LOCALE_CATEGORIES {
		let Some(name) = shell_locale(host, category) else {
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
fn newlocale_searches_shells_locpath(host: &Host) -> bool {
	if !cfg!(all(target_os = "linux", target_env = "gnu")) {
		return true;
	}
	let process = std::env::var_os("LOCPATH").filter(|path| !path.is_empty());
	let shell = host.var("LOCPATH").filter(|path| !path.is_empty());
	shell.map(std::ffi::OsStr::new) == process.as_deref()
}

/// Whether `name`, the shell's `LC_CTYPE`, loads here with one byte to a
/// character (`MB_CUR_MAX` 1, as ISO-8859-1 does), asked of libc as the
/// shell's programs would be: only where the shell's `LOCPATH` is this
/// process's, and not for a name with a `;`, which is no one locale's. Where
/// the load fails, nothing is known and the answer is no.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn ctype_has_one_byte_characters(host: &Host, name: &str) -> bool {
	unsafe extern "C" {
		// The libc crate binds neither `MB_CUR_MAX` nor the function behind it.
		fn __ctype_get_mb_cur_max() -> libc::size_t;
	}
	if name.contains(';') || !newlocale_searches_shells_locpath(host) {
		return false;
	}
	let Ok(name) = std::ffi::CString::new(name) else {
		return false;
	};
	// SAFETY: `name` is a valid NUL-terminated string; a non-null result is a
	// fresh locale object, which `uselocale` makes this thread's only while
	// `MB_CUR_MAX` is read, puts the previous one back, and is freed here.
	unsafe {
		let handle = libc::newlocale(libc::LC_CTYPE_MASK, name.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return false;
		}
		let previous = libc::uselocale(handle);
		let one = !previous.is_null() && __ctype_get_mb_cur_max() <= 1;
		if !previous.is_null() {
			libc::uselocale(previous);
		}
		libc::freelocale(handle);
		one
	}
}

/// Without glibc's `MB_CUR_MAX` nothing can be asked.
#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn ctype_has_one_byte_characters(_: &Host, _: &str) -> bool {
	false
}

/// Windows has no system locale to load.
#[cfg(not(unix))]
fn named_categories_load(_: &Host) -> bool {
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
}
