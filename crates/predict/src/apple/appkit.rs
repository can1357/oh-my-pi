//! The one thread that talks to `NSSpellChecker`.
//!
//! `AppKit`'s shared spell checker must keep a stable thread identity, so
//! every caller in the process (the `apple` engine here, typo detection and
//! autocorrect in `pi_natives::spelling`) submits work to this lazily spawned,
//! dedicated thread. Ranges are UTF-16 offsets, the unit both `NSString` and
//! JavaScript strings index by.
//!
//! `NSSpellChecker` talks to the spelling service over XPC and needs no
//! `NSApplication`. Never initialize one here (`NSApplicationLoad`,
//! `NSApplication.sharedApplication`): that checks the process in with
//! `LaunchServices`, which attributes it to the host terminal and adds a
//! duplicate Dock tile per session (issue #12491).

use std::{cell::LazyCell, sync::LazyLock};

use anyhow::Context;
use objc2::rc::Retained;
use objc2_app_kit::NSSpellChecker;
use objc2_foundation::{NSArray, NSOrthography, NSRange, NSString, NSTextCheckingType, ns_string};

type Job = Box<dyn FnOnce() + Send + 'static>;

static SPELLING_THREAD: LazyLock<flume::Sender<Job>> = LazyLock::new(|| {
	let (sender, receiver) = flume::unbounded::<Job>();
	std::thread::Builder::new()
		.name("pi-native-spelling".into())
		.spawn(move || {
			while let Ok(job) = receiver.recv() {
				// A spawned thread has no autorelease pool: without one per job,
				// every autoreleased AppKit/XPC object a spelling call
				// creates lives until exit.
				objc2::rc::autoreleasepool(|_| job());
			}
		})
		.expect("failed to spawn the native spelling thread");
	sender
});
const NS_NOT_FOUND: usize = isize::MAX as usize;
const THREAD_STOPPED: &str = "native spelling thread stopped";

/// A misspelled span in UTF-16 code units.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SpellingRange {
	/// Inclusive UTF-16 start offset.
	pub start:  u32,
	/// UTF-16 length of the span.
	pub length: u32,
}

struct RegionalDictionary {
	region: Retained<NSString>,
}

impl RegionalDictionary {
	fn new(checker: &NSSpellChecker, automatic: bool, region: Retained<NSString>) -> Option<Self> {
		// AppKit uses `en` for the base dictionary and `en_AU`, `en_GB`, etc.
		// for regional English. NSLocale.regionCode requires macOS 14.
		if automatic || !region.hasPrefix(ns_string!("en_")) {
			return None;
		}
		let available = checker.availableLanguages();
		if !available.containsObject(ns_string!("en")) || !available.containsObject(&region) {
			return None;
		}
		Some(Self { region })
	}

	fn applies_to(line: &NSOrthography) -> bool {
		let Some(language) = line.dominantLanguageForScript(ns_string!("Latn")) else {
			return false;
		};
		&*language == ns_string!("en")
			|| language.hasPrefix(ns_string!("en-"))
			|| language.hasPrefix(ns_string!("en_"))
			|| &*language == ns_string!("und")
	}

	fn accepts(&self, checker: &NSSpellChecker, text: &NSString, range: NSRange) -> bool {
		// A dictionary can silently skip another script. Only accept a genuine
		// disagreement about a word in this dictionary's own script.
		let word = text.substringWithRange(range);
		known_in(checker, &word, &self.region)
			&& !known_in(checker, &word, ns_string!("en"))
			&& orthography(checker, &word).is_some_and(|o| &*o.dominantScript() == ns_string!("Latn"))
	}
}

thread_local! {
	// Snapshot the shared checker's initial preference before enabling automatic
	// detection, even if the first request is a completion. The checker retains
	// that mode for its lifetime; re-reading it would lose the original choice.
	static CHECKER: (Retained<NSSpellChecker>, Option<RegionalDictionary>) = {
		let checker = NSSpellChecker::sharedSpellChecker();
		let regional = RegionalDictionary::new(
			&checker,
			checker.automaticallyIdentifiesLanguages(),
			checker.language(),
		);
		checker.setAutomaticallyIdentifiesLanguages(true);
		(checker, regional)
	};
}

fn checker() -> Retained<NSSpellChecker> {
	CHECKER.with(|(checker, _)| checker.clone())
}

fn submit<T: Send + 'static>(
	work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<flume::Receiver<anyhow::Result<T>>> {
	let (reply, result) = flume::bounded(1);
	SPELLING_THREAD
		.send(Box::new(move || {
			let _ = reply.send(work());
		}))
		.map_err(|_| anyhow::anyhow!(THREAD_STOPPED))?;
	Ok(result)
}

/// Run `work` on the spelling thread and await its result.
///
/// # Errors
/// Returns `work`'s error, or an error when the spelling thread is gone.
pub async fn run<T: Send + 'static>(
	work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
	submit(work)?
		.recv_async()
		.await
		.map_err(|_| anyhow::anyhow!(THREAD_STOPPED))?
}

/// Run `work` on the spelling thread, blocking the calling thread until it
/// finishes. For callers that own a dedicated thread (the `apple` engine).
///
/// # Errors
/// Returns `work`'s error, or an error when the spelling thread is gone.
pub fn run_blocking<T: Send + 'static>(
	work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
	submit(work)?
		.recv()
		.map_err(|_| anyhow::anyhow!(THREAD_STOPPED))?
}

fn ns_range(start: u32, length: u32) -> anyhow::Result<NSRange> {
	Ok(NSRange {
		location: usize::try_from(start).context("spelling range start is too large")?,
		length:   usize::try_from(length).context("spelling range length is too large")?,
	})
}

/// Every misspelled word in `text`. Call on the spelling thread.
///
/// # Errors
/// Returns an error when a range overflows.
pub fn check(text: &str) -> anyhow::Result<Vec<SpellingRange>> {
	CHECKER.with(|(checker, regional)| check_with(checker, text, regional.as_ref()))
}

fn check_with(
	checker: &NSSpellChecker,
	text: &str,
	regional: Option<&RegionalDictionary>,
) -> anyhow::Result<Vec<SpellingRange>> {
	let text = NSString::from_str(text);
	misspellings(checker, &text, regional, None)
		.map(|range| {
			Ok(SpellingRange {
				start:  u32::try_from(range.location).context("spelling range start is too large")?,
				length: u32::try_from(range.length).context("spelling range length is too large")?,
			})
		})
		.collect()
}

/// Check the full line for language identification, but only recheck regional
/// spellings overlapping `target` when autocorrecting a single word.
fn misspellings(
	checker: &NSSpellChecker,
	text: &NSString,
	regional: Option<&RegionalDictionary>,
	target: Option<NSRange>,
) -> impl Iterator<Item = NSRange> {
	let mut line = None;
	let full = NSRange { location: 0, length: text.length() };
	// `checkString:...` honors `automaticallyIdentifiesLanguages`, selecting
	// the dictionary per detected run; the legacy `checkSpellingOfString:`
	// used only the shared checker's single current language (issue #9334).
	// SAFETY: `line` receives the checked text's orthography when needed.
	// Nil options and a null word count are permitted.
	let results = unsafe {
		checker.checkString_range_types_options_inSpellDocumentWithTag_orthography_wordCount(
			text,
			full,
			NSTextCheckingType::Spelling.bits(),
			None,
			0,
			regional.map(|_| &mut line),
			std::ptr::null_mut(),
		)
	};
	// Resolve the line's Latin language once, only if a relevant typo exists.
	let regional = LazyCell::new(move || {
		regional.filter(|_| line.as_deref().is_some_and(RegionalDictionary::applies_to))
	});
	results.into_iter().filter_map(move |result| {
		// With `automaticallyIdentifiesLanguages`, `checkString:` also returns
		// an orthography result spanning the entire string; only spelling
		// results mark misspellings (rendering them as typo ranges doubled
		// editor text).
		if result.resultType() != NSTextCheckingType::Spelling {
			return None;
		}
		let range = result.range();
		if range.length == 0 || range.location.saturating_add(range.length) > full.length {
			return None;
		}
		if let Some(word) = target
			&& (range.location >= word.end() || range.end() <= word.location)
		{
			return None;
		}
		if regional.is_some_and(|dictionary| dictionary.accepts(checker, text, range)) {
			return None;
		}
		Some(range)
	})
}

fn strings(values: Option<Retained<NSArray<NSString>>>) -> Vec<String> {
	values.map_or_default(|values| values.iter().map(|value| value.to_string()).collect())
}

/// Orthography `checkString:` identifies for text under automatic language
/// identification - the per-script language map the spelling pass in `check`
/// uses.
fn orthography(checker: &NSSpellChecker, text: &NSString) -> Option<Retained<NSOrthography>> {
	let full = NSRange { location: 0, length: text.length() };
	// SAFETY: the arguments match the documented nil options, tag, and
	// word-count usage.
	let results = unsafe {
		checker.checkString_range_types_options_inSpellDocumentWithTag_orthography_wordCount(
			text,
			full,
			NSTextCheckingType::Orthography.bits(),
			None,
			0,
			None,
			std::ptr::null_mut(),
		)
	};
	results.iter().find_map(|result| {
		(result.resultType() == NSTextCheckingType::Orthography)
			.then(|| result.orthography())
			.flatten()
	})
}

/// Language identification assigns to the word at `range`, read from the
/// whole text's script-to-language map. `languageForWordRange:` without an
/// orthography does not consult that map, so the word's script is resolved
/// here.
fn detected_word_language(
	checker: &NSSpellChecker,
	text: &NSString,
	range: NSRange,
) -> Option<Retained<NSString>> {
	let end = range.location.checked_add(range.length)?;
	if range.length == 0 || end > text.length() {
		return None;
	}
	// SAFETY: bounds are checked above.
	let word = text.substringWithRange(range);
	let script = orthography(checker, &word)?.dominantScript();
	let language = orthography(checker, text)?.dominantLanguageForScript(&script)?;
	if language.to_string() == "und" {
		return None;
	}
	Some(language)
}

/// Language macOS identifies for a word range, honoring automatic language
/// identification. Falls back to the shared checker's current language only
/// when identification is inconclusive (issue #9334).
fn word_language(checker: &NSSpellChecker, text: &NSString, range: NSRange) -> Retained<NSString> {
	detected_word_language(checker, text, range).unwrap_or_else(|| checker.language())
}

/// Dictionary completions for the partial word at `start..start + length`.
/// Call on the spelling thread.
///
/// # Errors
/// Returns an error when a range overflows.
pub fn completions(text: &str, start: u32, length: u32) -> anyhow::Result<Vec<String>> {
	let checker = checker();
	let text = NSString::from_str(text);
	let range = ns_range(start, length)?;
	let language = word_language(&checker, &text, range);
	let values = checker.completionsForPartialWordRange_inString_language_inSpellDocumentWithTag(
		range,
		&text,
		Some(&*language),
		0,
	);
	Ok(strings(values))
}

/// Whether the word at `start..start + length` is spelled correctly in the
/// language macOS identifies for it. Call on the spelling thread.
///
/// # Errors
/// Returns an error when a range overflows.
pub fn is_known_word(text: &str, start: u32, length: u32) -> anyhow::Result<bool> {
	let checker = checker();
	let text = NSString::from_str(text);
	let range = ns_range(start, length)?;
	let language = word_language(&checker, &text, range);
	let word = text.substringWithRange(range);
	Ok(known_in(&checker, &word, &language))
}

fn known_in(checker: &NSSpellChecker, word: &NSString, language: &NSString) -> bool {
	// SAFETY: `word_count` is null, which AppKit documents as valid; the
	// string and language are live retained objects for the whole call.
	let misspelled = unsafe {
		checker.checkSpellingOfString_startingAt_language_wrap_inSpellDocumentWithTag_wordCount(
			word,
			0,
			Some(language),
			false,
			0,
			std::ptr::null_mut(),
		)
	};
	misspelled.length == 0 || misspelled.location >= NS_NOT_FOUND
}

/// Replacement guesses for the misspelled word at `start..start + length`.
/// Call on the spelling thread.
///
/// # Errors
/// Returns an error when a range overflows.
pub fn guesses(text: &str, start: u32, length: u32) -> anyhow::Result<Vec<String>> {
	let checker = checker();
	let text = NSString::from_str(text);
	let range = ns_range(start, length)?;
	let language = word_language(&checker, &text, range);
	let values = checker.guessesForWordRange_inString_language_inSpellDocumentWithTag(
		range,
		&text,
		Some(&*language),
		0,
	);
	Ok(strings(values))
}

/// The autocorrection macOS would apply to the word at `start..start + length`,
/// if it is confident and the spelling pass flags that word. Call on the
/// spelling thread.
///
/// # Errors
/// Returns an error when a range overflows.
pub fn correction(text: &str, start: u32, length: u32) -> anyhow::Result<Option<String>> {
	// Never correct a word the typo pass accepts: the fallback language
	// alone might otherwise change `artifacts` to `artefacts` (#9334).
	let source = NSString::from_str(text);
	let range = ns_range(start, length)?;
	CHECKER.with(|(checker, regional)| {
		if misspellings(checker, &source, regional.as_ref(), Some(range))
			.next()
			.is_none()
		{
			return Ok(None);
		}
		let language = word_language(checker, &source, range);
		let value = checker.correctionForWordRange_inString_language_inSpellDocumentWithTag(
			range, &source, &language, 0,
		);
		Ok(value.map(|value| value.to_string()))
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn regional_spelling_only_removes_local_variants() -> anyhow::Result<()> {
		run_blocking(|| {
			let checker = checker();
			assert!(RegionalDictionary::new(&checker, true, NSString::from_str("en_AU")).is_none());
			for language in ["en", "en_XX", "pt_BR", "pt_PT", "de_CH", "fr_CA", "es_MX"] {
				assert!(
					RegionalDictionary::new(&checker, false, NSString::from_str(language)).is_none()
				);
			}
			let available = checker.availableLanguages();
			for language in ["en_AU", "en_GB"] {
				let region = NSString::from_str(language);
				if !available.containsObject(&region) {
					continue;
				}
				let dictionary = RegionalDictionary::new(&checker, false, region)
					.context("installed regional English dictionary was ignored")?;
				let check = |text| check_with(&checker, text, Some(&dictionary));
				assert!(check("optimised optimized")?.is_empty());
				assert_eq!(check("\u{1f4dd} The code was optimised qzxvplmokn")?, [SpellingRange {
					start:  26,
					length: 10,
				}]);
				// A shared script alone must not override detected French.
				for text in [
					"превет",
					"превет мир",
					"The code has превет inside",
					"Bonjour le monde, je suis recu",
					"Bonjour le monde, je suis optimised",
					"你好世界",
				] {
					assert_eq!(check(text)?, check_with(&checker, text, None)?, "{text}");
				}
			}
			Ok(())
		})
	}
}
