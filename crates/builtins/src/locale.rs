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

use std::{
	borrow::Cow,
	sync::{Arc, LazyLock},
};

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
/// multibyte character rules GNU utilities switch on after `setlocale`. The
/// value is looked up as GNU looks it up ([`lookup_name`]).
pub(crate) fn ctype_is_utf8(host: &Host) -> bool {
	let Some(name) = shell_locale(host, "LC_CTYPE").and_then(lookup_name) else {
		return false;
	};
	#[cfg(unix)]
	if !locale_loadable(&name, libc::LC_CTYPE_MASK) {
		return false;
	}
	codeset_is_utf8(&name)
}

/// Whether the shell's locale is a UTF-8 one as GNU grep reads it. A GNU
/// utility sets its locale once, with `setlocale(LC_ALL, "")`, which loads
/// every category (`LOCALE_CATEGORIES`) from `LC_ALL`, else the category's
/// own variable, else `LANG`, and changes none where one fails to load: the
/// process stays in the C locale, whatever `LC_CTYPE` names. So `LC_CTYPE`
/// counts here only where every category the shell names loads
/// ([`named_categories_load`]).
pub(crate) fn locale_is_utf8(host: &Host) -> bool {
	shell_locale(host, "LC_CTYPE")
		.and_then(lookup_name)
		.is_some_and(|name| codeset_is_utf8(&name))
		&& named_categories_load(host)
}

/// The name to ask the C library to load for the value of a locale variable,
/// or `None` where the value names no locale.
///
/// GNU utilities look the whole value up as one name, so a value that names
/// several categories (`LC_COLLATE=C;LC_TIME=C`) names no locale. `newlocale(3)`
/// reads any name with a `;` as a composite of `CATEGORY=name` pairs, copies it
/// onto the stack before it reads it, and loads what it names, so a name it is
/// asked about holds no `;`. GNU grep, sed, sort and comm drop a `;` that
/// follows the first `.`: `C.UTF-8;`, `C.UTF-8;;`, `C.UTF;-8` and `C.;UTF-8`
/// load as `C.UTF-8`, and `C.UTF-8@x;` as `C.UTF-8@x`. A `;` before the dot, or
/// in a name with no dot (`;C.UTF-8`, `C;`), loads nothing.
///
/// The rule is taken from GNU's answers on the values measured, not from how
/// the C library normalizes a name. It differs where a locale directory is
/// kept under a spelling other than the one the normalized codeset gives: with
/// a directory named `xx_YY.UTF-8` in `LOCPATH`, GNU grep loads nothing for
/// `xx_YY.UTF-8;` and this lookup names `xx_YY.UTF-8`.
fn lookup_name(value: &str) -> Option<Cow<'_, str>> {
	if !value.contains(';') {
		return Some(value.into());
	}
	let (base, codeset) = value.split_once('.')?;
	if base.contains(';') {
		return None;
	}
	Some(format!("{base}.{}", codeset.replace(';', "")).into())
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

/// How many answers of [`named_categories_load`] are kept. The table is
/// emptied when it holds this many, so a script that names a new locale at
/// each command cannot grow it.
#[cfg(unix)]
const LOAD_ANSWERS_MAX: usize = 64;

/// The answers of [`named_categories_load`], by [`load_key`].
///
/// Asking the C library whether a locale loads opens and maps each category
/// file, which costs tens of microseconds a file, and `grep` asks about all
/// twelve categories at each run. The answer changes only if the system's
/// locales change, and the C library keeps a failed lookup for the life of the
/// process, so a locale installed while the process runs is not seen with or
/// without this table. What the table adds is that a locale removed while the
/// process runs still loads.
#[cfg(unix)]
static LOAD_ANSWERS: LazyLock<Mutex<HashMap<Box<[u8]>, bool>>> = LazyLock::new(Default::default);

/// The environment [`named_categories_load`] answers for, as one key: the
/// shell's `LC_ALL`, the twelve category variables, `LANG` and `LOCPATH`, then
/// the process's `LOCPATH`. Each value follows its length, so no two
/// environments make one key. A variable that is unset and one that is empty
/// are one, as they are to the lookup.
#[cfg(unix)]
fn load_key(host: &Host, process_locpath: Option<&std::ffi::OsStr>) -> smallvec::SmallVec<[u8; 512]> {
	let mut key = smallvec::SmallVec::new();
	let names = ["LC_ALL"]
		.into_iter()
		.chain(LOCALE_CATEGORIES.iter().map(|&(name, _)| name))
		.chain(["LANG", "LOCPATH"]);
	for name in names {
		let value = host.var(name).unwrap_or("").as_bytes();
		key.extend_from_slice(&value.len().to_le_bytes());
		key.extend_from_slice(value);
	}
	let process = process_locpath.map_or(&[][..], std::ffi::OsStr::as_encoded_bytes);
	key.extend_from_slice(&process.len().to_le_bytes());
	key.extend_from_slice(process);
	key
}

/// Whether the system loads the locale the shell names for each category of
/// [`LOCALE_CATEGORIES`] (`LC_ALL`, else the category's own variable, else
/// `LANG`; a category it names none for is the C locale, which always loads).
/// The answer is kept for the environment it was given for ([`LOAD_ANSWERS`]).
#[cfg(unix)]
fn named_categories_load(host: &Host) -> bool {
	let process_locpath = std::env::var_os("LOCPATH").filter(|path| !path.is_empty());
	let key = load_key(host, process_locpath.as_deref());
	if let Some(&loaded) = LOAD_ANSWERS.lock().get(key.as_slice()) {
		return loaded;
	}
	let loaded = categories_load(host, process_locpath.as_deref());
	let mut answers = LOAD_ANSWERS.lock();
	if answers.len() >= LOAD_ANSWERS_MAX {
		answers.clear();
	}
	answers.insert(key.as_slice().into(), loaded);
	loaded
}

/// [`named_categories_load`], asked of the C library.
///
/// `newlocale(3)` searches the `LOCPATH` of the process environment, which the
/// shell's exports do not reach and this must not set: the environment is the
/// process's, shared by every thread. Where the shell's `LOCPATH` is not the
/// process's, a locale that fails to load may be one the shell's directories
/// hold, so only `LC_CTYPE` is probed, as before this rule.
#[cfg(unix)]
fn categories_load(host: &Host, process_locpath: Option<&std::ffi::OsStr>) -> bool {
	let probed = if newlocale_searches_shells_locpath(host, process_locpath) {
		!0
	} else {
		libc::LC_CTYPE_MASK
	};
	// Categories that name the same locale load with one call: at most one
	// group a category, so the groups stay on the stack.
	let mut groups = [("", 0); LOCALE_CATEGORIES.len()];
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
	groups[..used].iter().all(|&(name, masks)| {
		let Some(lookup) = lookup_name(name) else {
			return false;
		};
		let masks = masks & probed;
		masks == 0 || locale_loadable(&lookup, masks)
	})
}

/// Whether the `LOCPATH` that `newlocale(3)` searches, the process's, is the
/// shell's. The C library on Linux reads `LOCPATH`; on any other system the two
/// are taken as one. An empty `LOCPATH` is none.
#[cfg(unix)]
fn newlocale_searches_shells_locpath(host: &Host, process_locpath: Option<&std::ffi::OsStr>) -> bool {
	if !cfg!(all(target_os = "linux", target_env = "gnu")) {
		return true;
	}
	let shell = host
		.var("LOCPATH")
		.filter(|path| !path.is_empty())
		.map(std::ffi::OsStr::new);
	shell == process_locpath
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
	let name = lookup_name(shell_locale(host, "LC_COLLATE")?)?;
	let (locale, utf8) = parse_locale_name(&name)?;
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
	shell_locale(host, "LC_COLLATE").is_some_and(|locale| {
		lookup_name(locale).is_none_or(|name| !locale_loadable(&name, libc::LC_COLLATE_MASK))
	})
}

/// Windows has no system locale to load; `LC_ALL=missing` stands in for an
/// unloadable one.
#[cfg(not(unix))]
pub(crate) fn collation_locale_failed(host: &Host) -> bool {
	host.var("LC_ALL") == Some("missing")
}

/// Whether the system can load `locale` for the categories in `mask`, probed
/// with `newlocale` rather than `setlocale`, which would change the C locale
/// of the whole host process. A `locale` with a `;` is read as a composite of
/// `CATEGORY=name` pairs: callers pass the name [`lookup_name`] gives.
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
	let Some(name) = shell_locale(host, "LC_NUMERIC").and_then(lookup_name) else {
		return NumericSymbols::C;
	};
	let Some((locale, utf8)) = parse_locale_name(&name) else {
		return NumericSymbols::C;
	};
	#[cfg(unix)]
	if !locale_loadable(&name, libc::LC_NUMERIC_MASK) {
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

/// Whether the system loads a locale it does not have (`xx_YY.UTF-8`), as
/// musl does: the rows of a test that carry GNU's answers for a name that
/// loads nothing need a system that refuses one.
#[cfg(all(test, unix))]
pub(crate) fn loads_a_locale_it_lacks() -> bool {
	locale_loadable("xx_YY.UTF-8", libc::LC_COLLATE_MASK)
}

/// A directory for a test's `LOCPATH` that holds an `LC_COLLATE` for the
/// locale `name`: a copy of the system's `C.UTF-8` one, in a directory named
/// `name`. The system has no such locale otherwise. `None` where it has no
/// `C.UTF-8` file to copy.
#[cfg(all(test, target_os = "linux", target_env = "gnu"))]
pub(crate) fn locpath_with_collate(name: &str) -> Option<tempfile::TempDir> {
	let source = ["/usr/lib/locale/C.utf8", "/usr/lib/locale/C.UTF-8", "/usr/lib64/locale/C.utf8"]
		.iter()
		.map(|dir| std::path::Path::new(dir).join("LC_COLLATE"))
		.find(|path| path.is_file())?;
	let tree = tempfile::tempdir().ok()?;
	let locale = tree.path().join(name);
	std::fs::create_dir(&locale).ok()?;
	std::fs::copy(source, locale.join("LC_COLLATE")).ok()?;
	Some(tree)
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

	/// What `locale_is_utf8` answers for each environment, asked in turn and
	/// asked twice, so that an answer given for one is not given for another
	/// that differs in one variable: `LC_ALL`, one of the `LC_*`, `LANG`, or
	/// the shell's `LOCPATH` (an empty one is none). With `LC_CTYPE=C.UTF-8`,
	/// a category the system cannot load (`xx_YY.UTF-8`) puts grep in the C
	/// locale, `LC_ALL=C.UTF-8` ends the search, and a locale that only the
	/// shell's `LOCPATH` holds is asked about as little as `main` asked about
	/// `LC_CTYPE`, so it loads. Failure mode: an answer kept for an
	/// environment was given for the next, so `é` was a letter in one grep
	/// and not in another.
	#[cfg(unix)]
	#[test]
	fn the_probe_answers_each_environment_it_is_asked_about_in_turn() {
		use super::locale_is_utf8;
		use crate::host::Host;

		const MISSING: &str = "xx_YY.UTF-8";
		let ask = |env: &[(&str, &str)]| {
			let (mut host, _) = Host::for_test("probe", "", "/");
			for (key, value) in env {
				host.set_test_var(key, value);
			}
			locale_is_utf8(&host)
		};
		if !ask(&[("LC_ALL", "C.UTF-8")]) {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		if super::locale_loadable(MISSING, libc::LC_COLLATE_MASK) {
			eprintln!("skipping: the system loads {MISSING}, a locale it should lack");
			return;
		}
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		let locpath = if std::env::var_os("LOCPATH").is_none() {
			super::locpath_with_collate("xx_YY.utf8")
		} else {
			None
		};
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		let locpath = locpath.as_ref().map(|tree| tree.path().to_str().unwrap().to_owned());
		#[allow(unused_mut, reason = "only the C library on Linux adds the LOCPATH rows")]
		let mut rows: Vec<(Vec<(&str, &str)>, bool)> = vec![
			(vec![("LC_CTYPE", "C.UTF-8")], true),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING)], false),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LC_NUMERIC", MISSING)], false),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LC_MESSAGES", MISSING)], false),
			(vec![("LC_ALL", "C.UTF-8"), ("LC_COLLATE", MISSING)], true),
			(vec![("LC_ALL", MISSING), ("LC_CTYPE", "C.UTF-8")], false),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LANG", MISSING)], false),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LANG", "C.UTF-8")], true),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LANG", "C")], true),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", "")], true),
			(vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING), ("LOCPATH", "")], false),
		];
		#[cfg(all(target_os = "linux", target_env = "gnu"))]
		if let Some(dir) = &locpath {
			rows.push((vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING), ("LOCPATH", dir)], true));
			rows.push((vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING)], false));
			// Another `LOCPATH` is the shell's, not the process's, whatever it holds.
			rows.push((vec![("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", MISSING), ("LOCPATH", "/nonexistent")], true));
		}
		let mut failed = Vec::new();
		for pass in 1..=2 {
			for (env, expected) in &rows {
				let answer = ask(env);
				if answer != *expected {
					failed.push(format!("pass {pass} {env:?}: {answer}, expected {expected}"));
				}
			}
		}
		assert!(failed.is_empty(), "{failed:#?}");
	}

	/// What `locale_is_utf8` answers when it has been asked about more
	/// different environments than it can keep an answer for: 200 `LC_ALL`
	/// values that name no locale, each asked between two about `C.UTF-8`.
	/// Failure mode: a table that grows with each environment a script names,
	/// or one that gives up its answers wrongly when it is full.
	#[cfg(unix)]
	#[test]
	fn the_probe_answers_after_more_environments_than_it_keeps() {
		use super::locale_is_utf8;
		use crate::host::Host;

		let ask = |locale: &str| {
			let (mut host, _) = Host::for_test("probe", "", "/");
			host.set_test_var("LC_ALL", locale);
			locale_is_utf8(&host)
		};
		if !ask("C.UTF-8") {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		for i in 0..200 {
			let missing = format!("xx_YY{i}.UTF-8");
			if super::locale_loadable(&missing, libc::LC_COLLATE_MASK) {
				eprintln!("skipping: the system loads {missing}, a locale it should lack");
				return;
			}
			assert!(!ask(&missing), "{missing}");
			assert!(ask("C.UTF-8"), "C.UTF-8 after {missing}");
		}
	}

	/// The key the answers of `named_categories_load` are kept under changes
	/// with each variable it is made of: `LC_ALL`, each of the twelve
	/// `LC_*`, `LANG`, the shell's `LOCPATH` and the process's. A value that
	/// moves from one variable to the next, or is split between two, is
	/// another key, and an empty variable is an unset one. Failure mode: an
	/// answer given for one environment was given for another, so `é` was a
	/// letter in one grep and not in the next.
	#[cfg(unix)]
	#[test]
	fn the_key_of_the_kept_answers_changes_with_each_variable_it_is_made_of() {
		use std::ffi::OsStr;

		use super::{LOCALE_CATEGORIES, load_key};
		use crate::host::Host;

		let key = |env: &[(&str, &str)], process_locpath: Option<&str>| {
			let (mut host, _) = Host::for_test("probe", "", "/");
			for (name, value) in env {
				host.set_test_var(name, value);
			}
			load_key(&host, process_locpath.map(OsStr::new)).to_vec()
		};
		let base = key(&[("LC_CTYPE", "C.UTF-8")], None);
		assert_eq!(base, key(&[("LC_CTYPE", "C.UTF-8")], None));
		assert_eq!(base, key(&[("LC_CTYPE", "C.UTF-8"), ("LC_COLLATE", "")], None));
		let mut others = vec![
			key(&[("LC_CTYPE", "C.UTF-8")], Some("/x")),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LC_ALL", "x")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LANG", "x")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LOCPATH", "x")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LOCPATH", "x")], Some("x")),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LC_ALL", "a"), ("LANG", "b")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LC_ALL", "b"), ("LANG", "a")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LC_ALL", "ab")], None),
			key(&[("LC_CTYPE", "b"), ("LC_ALL", "a")], None),
			key(&[("LC_CTYPE", "C.UTF-8"), ("LC_ALL", "a"), ("LC_NUMERIC", "b")], None),
		];
		for &(category, _) in LOCALE_CATEGORIES {
			others.push(key(&[("LC_CTYPE", "C.UTF-8"), (category, "x")], None));
		}
		for (i, one) in others.iter().enumerate() {
			assert_ne!(*one, base, "{i}");
			for (j, other) in others.iter().enumerate().skip(i + 1) {
				assert_ne!(one, other, "{i} and {j}");
			}
		}
	}

	/// The answers kept for `named_categories_load` stay within their bound
	/// however many different environments are asked about: 200 `LC_ALL` values
	/// that each name a different locale. Failure mode: a table that grows with
	/// each locale a script names.
	#[cfg(unix)]
	#[test]
	fn the_kept_answers_stay_within_their_bound() {
		use super::{LOAD_ANSWERS, LOAD_ANSWERS_MAX, locale_is_utf8};
		use crate::host::Host;

		for i in 0..200 {
			let (mut host, _) = Host::for_test("probe", "", "/");
			host.set_test_var("LC_ALL", &format!("xx_YY{i}.UTF-8"));
			locale_is_utf8(&host);
			assert!(LOAD_ANSWERS.lock().len() <= LOAD_ANSWERS_MAX, "after {i}");
		}
	}
}
