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

/// Whether the shell's locale is a UTF-8 one as GNU grep reads it. A GNU
/// utility sets its locale once, with `setlocale(LC_ALL, "")`, which loads
/// every category (`LOCALE_CATEGORIES`) from `LC_ALL`, else the category's
/// own variable, else `LANG`, and changes none where one fails to load: the
/// process stays in the C locale, whatever `LC_CTYPE` names. So `LC_CTYPE`
/// counts here only where every category the shell names loads.
pub(crate) fn locale_is_utf8(host: &Host) -> bool {
	shell_locale(host, "LC_CTYPE").is_some_and(codeset_is_utf8) && named_categories_load(host)
}

/// The categories `setlocale(LC_ALL, "")` loads, each with the `newlocale`
/// mask that loads it: the six POSIX defines, and the six more of glibc.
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

/// Whether the system loads the locale the shell names for each category of
/// [`LOCALE_CATEGORIES`] (`LC_ALL`, else the category's own variable, else
/// `LANG`; a category it names none for is the C locale, which always loads).
#[cfg(unix)]
fn named_categories_load(host: &Host) -> bool {
	// Categories that name the same locale load with one call.
	let mut groups: Vec<(&str, libc::c_int)> = Vec::new();
	for &(category, mask) in LOCALE_CATEGORIES {
		let Some(name) = shell_locale(host, category) else {
			continue;
		};
		match groups.iter_mut().find(|(group, _)| *group == name) {
			Some((_, masks)) => *masks |= mask,
			None => groups.push((name, mask)),
		}
	}
	groups.into_iter().all(|(name, masks)| locale_loadable(name, masks))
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
}
