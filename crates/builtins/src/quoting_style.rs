//! GNU quoting-style names (`QUOTING_STYLE`), for the utilities that honor
//! them when printing names: `du` and `env`; and GNU's shell-word quoting of a
//! name in a message, for the embedding shell's `nohup`.
//!
//! `ls` keeps its own table: it renders `locale`/`clocale` with typographic
//! quotes, which uucore's styles cannot express.

use std::{borrow::Cow, marker::PhantomData};

use uucore::{
	i18n::UEncoding,
	quoting_style::{QuotingStyle, Quotes, escape_name},
};

/// GNU's quoting-style names and the nearest uucore style. uucore has no
/// `c-maybe`, `locale`, or `clocale`; they map to its C-style quoting.
const STYLES: [(&str, QuotingStyle); 10] = [
	("literal", QuotingStyle::Literal { show_control: true }),
	("shell", QuotingStyle::Shell { escape: false, always_quote: false, show_control: true }),
	("shell-always", QuotingStyle::Shell { escape: false, always_quote: true, show_control: true }),
	("shell-escape", QuotingStyle::Shell { escape: true, always_quote: false, show_control: true }),
	("shell-escape-always", QuotingStyle::Shell { escape: true, always_quote: true, show_control: true }),
	("c", QuotingStyle::C_DOUBLE),
	("c-maybe", QuotingStyle::C_DOUBLE),
	("escape", QuotingStyle::C_NO_QUOTES),
	("locale", QuotingStyle::C { quotes: Quotes::Single }),
	("clocale", QuotingStyle::C_DOUBLE),
];

/// The style a quoting-style name selects, matched as GNU's `argmatch` does:
/// in full or as an unambiguous prefix. `None` for an unknown or ambiguous
/// name, which GNU utilities report and then ignore.
pub(crate) fn quoting_style_by_name(name: &str) -> Option<QuotingStyle> {
	if let Some(&(_, style)) = STYLES.iter().find(|(known, _)| *known == name) {
		return Some(style);
	}
	let mut matches = STYLES.iter().filter(|(known, _)| known.starts_with(name));
	let (_, first) = *matches.next()?;
	matches.all(|&(_, style)| style == first).then_some(first)
}

/// `name` quoted as GNU's `quoteaf` quotes a name in a message (gnulib
/// quotearg's `shell-escape-always` style), as GNU `nohup` names a command it
/// could not run: a shell word that reads back as `name`, such as `'a b'`,
/// `"it's"`, `'a'$'\n''b'` or `'x'$'\377''y'`. `var` reads the utility's
/// environment. Where its locale is UTF-8 as GNU reads it after
/// `setlocale(LC_ALL, "")` ([`crate::locale::locale_is_utf8`]: `LC_CTYPE`
/// names a UTF-8 locale and every category the environment names loads), a
/// printable character that is not ASCII stays as itself (`'été'`); in any
/// other, each of its bytes is an octal escape (`''$'\303\251''t'$'\303\251'`).
pub fn quote_shell_word<'v>(var: impl Fn(&str) -> Option<&'v str>, name: &[u8]) -> String {
	let utf8 = crate::locale::locale_is_utf8(&Vars(var, PhantomData));
	let encoding = if utf8 { UEncoding::Utf8 } else { UEncoding::Ascii };
	// Lossy only where the platform's strings cannot hold `name` (Windows).
	let name = uucore::os_str_from_bytes(name)
		.unwrap_or_else(|_| Cow::Owned(String::from_utf8_lossy(name).into_owned().into()));
	// The escapes leave only UTF-8: printable characters as themselves, the
	// rest as octal.
	escape_name(&name, QuotingStyle::SHELL_ESCAPE_QUOTE, encoding)
		.into_string()
		.unwrap_or_else(|quoted| quoted.to_string_lossy().into_owned())
}

/// An environment read through `var` ([`quote_shell_word`]); the marker ties
/// the values it returns to the borrow they come from.
struct Vars<'v, F>(F, PhantomData<&'v ()>);

impl<'v, F: Fn(&str) -> Option<&'v str>> crate::locale::Environment for Vars<'v, F> {
	fn var(&self, name: &str) -> Option<&str> {
		(self.0)(name)
	}
}
