//! HTML selection and plain-text/Markdown rendering, plus a sans-I/O web
//! reader.

pub mod decode;
pub mod dom;
pub mod embedded;
pub mod entities;
pub mod facts;
pub mod feed;
pub mod reader;
pub mod remote;
pub mod render;
pub mod select;
pub mod sites;
pub mod sniff;
pub mod strategy;
pub mod wall;
pub mod write;

/// Whether `haystack` contains `needle`, a lowercase ASCII word, ignoring
/// ASCII case: `haystack.to_ascii_lowercase().contains(needle)` without the
/// copy.
pub(crate) fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
	let (haystack, needle) = (haystack.as_bytes(), needle.as_bytes());
	let Some((&first, rest)) = needle.split_first() else {
		return true;
	};
	let mut from = 0;
	while let Some(found) = memchr::memchr2(first, first.to_ascii_uppercase(), &haystack[from..]) {
		let start = from + found + 1;
		match haystack.get(start..start + rest.len()) {
			Some(tail) if tail.eq_ignore_ascii_case(rest) => return true,
			Some(_) => from = start,
			None => return false,
		}
	}
	false
}

/// Policy for retaining content hidden by markup.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Hidden {
	/// Omit hidden content.
	#[default]
	Drop,
	/// Retain hidden content that the reader can reveal, such as a disclosure.
	Reachable,
	/// Keep content regardless of markup visibility.
	All,
}

impl Hidden {
	/// Parse a policy name used by the reader options.
	pub fn parse(name: &str) -> Option<Self> {
		match name {
			"drop" => Some(Self::Drop),
			"reachable" => Some(Self::Reachable),
			"all" => Some(Self::All),
			_ => None,
		}
	}
}
