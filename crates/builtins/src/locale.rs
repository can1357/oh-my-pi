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

/// How the shell's `LC_CTYPE` reads text and takes case, from one load of the
/// locale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Ctype {
	/// The C locale, a locale in a codeset other than UTF-8, or one the system
	/// cannot load: each byte is a character.
	Bytes,
	/// A UTF-8 locale the system can load: the multibyte character rules GNU
	/// utilities switch on after `setlocale`.
	Utf8,
	/// A UTF-8 locale with Turkish case rules, whose upper case of `i` is `İ`:
	/// `I` and the dotless `ı` are cases of each other, and `i` and `İ` are,
	/// and no case crosses from one pair to the other.
	Utf8Turkic,
}

impl Ctype {
	pub(crate) const fn is_utf8(self) -> bool {
		!matches!(self, Self::Bytes)
	}

	pub(crate) const fn is_turkic(self) -> bool {
		matches!(self, Self::Utf8Turkic)
	}
}

/// The shell's `LC_CTYPE`, classified by loading it once. Whether it has
/// Turkish case rules is asked of the loaded locale, through `newlocale` and
/// `towupper_l`, since a name does not tell: in glibc, `crh_UA` and `ku_TR`
/// have these rules and `az_IR` has not.
#[cfg(unix)]
pub(crate) fn ctype(host: &Host) -> Ctype {
	unsafe extern "C" {
		// The libc crate binds neither `towupper_l` nor its `wint_t`, a 32-bit
		// integer on these systems.
		fn towupper_l(wc: u32, locale: libc::locale_t) -> u32;
	}
	let Some(name) = shell_locale(host, "LC_CTYPE")
		.filter(|name| codeset_is_utf8(name))
		.and_then(|name| std::ffi::CString::new(name).ok())
	else {
		return Ctype::Bytes;
	};
	// SAFETY: `name` is a valid NUL-terminated string; a non-null result is
	// a fresh locale object owned here, read once and freed.
	unsafe {
		let handle = libc::newlocale(libc::LC_CTYPE_MASK, name.as_ptr(), std::ptr::null_mut());
		if handle.is_null() {
			return Ctype::Bytes;
		}
		let turkic = towupper_l(u32::from('i'), handle) == u32::from('İ');
		libc::freelocale(handle);
		if turkic { Ctype::Utf8Turkic } else { Ctype::Utf8 }
	}
}

/// Windows has no system locale to load, so no Turkish case rules.
#[cfg(not(unix))]
pub(crate) fn ctype(host: &Host) -> Ctype {
	match shell_locale(host, "LC_CTYPE") {
		Some(name) if codeset_is_utf8(name) => Ctype::Utf8,
		_ => Ctype::Bytes,
	}
}

/// Whether the shell's `LC_CTYPE` is a UTF-8 locale the system can load: the
/// multibyte character rules GNU utilities switch on after `setlocale`. It
/// takes no case, so it never asks the loaded locale for its case rules.
pub(crate) fn ctype_is_utf8(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE").filter(|name| codeset_is_utf8(name)) else {
		return false;
	};
	#[cfg(unix)]
	if !locale_loadable(name, libc::LC_CTYPE_MASK) {
		return false;
	}
	#[cfg(not(unix))]
	let _ = name;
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
