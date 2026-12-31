//! ASCII case-insensitive matching on text and byte strings, without
//! lowering a copy.

/// Whether `s` starts with `prefix`, ignoring ASCII case.
#[inline]
pub fn starts_with_ignore_case(s: impl AsRef<[u8]>, prefix: impl AsRef<[u8]>) -> bool {
	let (s, prefix) = (s.as_ref(), prefix.as_ref());
	s.get(..prefix.len())
		.is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

/// Whether `s` ends with `suffix`, ignoring ASCII case.
#[inline]
pub fn ends_with_ignore_case(s: impl AsRef<[u8]>, suffix: impl AsRef<[u8]>) -> bool {
	let (s, suffix) = (s.as_ref(), suffix.as_ref());
	s.len()
		.checked_sub(suffix.len())
		.is_some_and(|start| s[start..].eq_ignore_ascii_case(suffix))
}

/// Whether `s` contains `needle`, ignoring ASCII case. An empty needle is
/// contained in every string.
#[inline]
pub fn contains_ignore_case(s: impl AsRef<[u8]>, needle: impl AsRef<[u8]>) -> bool {
	let (s, needle) = (s.as_ref(), needle.as_ref());
	needle.is_empty()
		|| s
			.windows(needle.len())
			.any(|window| window.eq_ignore_ascii_case(needle))
}

/// `s` without `prefix`, matched ignoring ASCII case.
#[inline]
pub fn strip_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
	let (head, tail) = s.split_at_checked(prefix.len())?;
	head.eq_ignore_ascii_case(prefix).then_some(tail)
}

/// [`strip_prefix_ignore_case`] for byte strings.
#[inline]
pub fn strip_prefix_ignore_case_bytes<'a>(s: &'a [u8], prefix: &[u8]) -> Option<&'a [u8]> {
	let (head, tail) = s.split_at_checked(prefix.len())?;
	head.eq_ignore_ascii_case(prefix).then_some(tail)
}

/// `s` without `suffix`, matched ignoring ASCII case.
#[inline]
pub fn strip_suffix_ignore_case<'a>(s: &'a str, suffix: &str) -> Option<&'a str> {
	let (head, tail) = s.split_at_checked(s.len().checked_sub(suffix.len())?)?;
	tail.eq_ignore_ascii_case(suffix).then_some(head)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn matches_ignore_ascii_case_only() {
		assert!(starts_with_ignore_case("SIGint", b"sig"));
		assert!(!starts_with_ignore_case("si", "sig"));
		// Non-ASCII letters must match exactly: `İ` does not fold to `i`.
		assert!(!starts_with_ignore_case("İx", "ix"));
		assert!(ends_with_ignore_case("tool.EXE", ".exe"));
		assert!(!ends_with_ignore_case("exe", ".exe"));
		assert!(contains_ignore_case("an Exception here", "EXCEPTION"));
		assert!(contains_ignore_case("", ""));
		assert!(!contains_ignore_case("exc", "exception"));
	}

	#[test]
	fn strips_on_char_boundaries_only() {
		assert_eq!(
			strip_prefix_ignore_case("Submodule.Recurse=no", "submodule.recurse"),
			Some("=no")
		);
		assert_eq!(strip_prefix_ignore_case("é", "a"), None);
		assert_eq!(strip_prefix_ignore_case_bytes(b"RTMIN+3", b"rtmin+"), Some(&b"3"[..]));
		assert_eq!(strip_suffix_ignore_case("git.Exe", ".exe"), Some("git"));
		assert_eq!(strip_suffix_ignore_case("aé", "a"), None);
		assert_eq!(strip_suffix_ignore_case("ex", ".exe"), None);
	}
}
