//! The pattern dialect of `pgrep`, `pkill`, and `pidwait`.
//!
//! BSD `pkill` and procps both hand each pattern to the C library's
//! `regcomp(REG_EXTENDED [| REG_ICASE])`, so that is what compiles it here:
//! a pattern the system tool rejects is rejected too (macOS refuses `a||b`
//! with `empty (sub)expression`), and one it accepts selects the same
//! processes. `-x` takes the match `regexec` reports, leftmost-longest, and
//! requires it to span the whole subject, as BSD `pkill` does. Windows has no
//! system `pgrep` to follow; there the `regex` crate reads the pattern.

/// One compiled pattern operand.
#[cfg(unix)]
pub(crate) struct ProcPattern {
	regex: libc::regex_t,
	exact: bool,
}

#[cfg(unix)]
impl ProcPattern {
	/// Compiles `pattern` (`-i`: `ignore_case`; `-x`: `exact`).
	///
	/// # Errors
	/// The `regerror` text when `regcomp` rejects the pattern.
	pub(crate) fn new(pattern: &str, ignore_case: bool, exact: bool) -> Result<Self, String> {
		let source = c_string(pattern);
		let mut flags = libc::REG_EXTENDED;
		if ignore_case {
			flags |= libc::REG_ICASE;
		}
		// SAFETY: `regex_t` is plain data (integers and pointers); all-zero is a
		// valid value for `regcomp` to overwrite.
		let mut regex: libc::regex_t = unsafe { core::mem::zeroed() };
		// SAFETY: `regex` is writable and `source` NUL-terminated.
		let code = unsafe { libc::regcomp(&raw mut regex, source.as_ptr(), flags) };
		if code != 0 {
			return Err(error_text(code, &regex));
		}
		Ok(Self { regex, exact })
	}

	/// Whether `subject`, a process name or its joined argument list, matches.
	pub(crate) fn is_match(&self, subject: &str) -> bool {
		let text = c_string(subject);
		let mut found = libc::regmatch_t { rm_so: -1, rm_eo: -1 };
		// SAFETY: `regex` is compiled, `text` NUL-terminated, and `found` holds
		// the one entry `nmatch` promises.
		let code = unsafe { libc::regexec(&raw const self.regex, text.as_ptr(), 1, &raw mut found, 0) };
		code == 0 && (!self.exact || (found.rm_so == 0 && usize::try_from(found.rm_eo) == Ok(text.as_bytes().len())))
	}
}

#[cfg(unix)]
impl Drop for ProcPattern {
	fn drop(&mut self) {
		// SAFETY: `regcomp` succeeded on it.
		unsafe { libc::regfree(&raw mut self.regex) };
	}
}

/// `s` as a C function sees it: up to its first NUL byte.
#[cfg(unix)]
fn c_string(s: &str) -> std::ffi::CString {
	let end = s.find('\0').unwrap_or(s.len());
	std::ffi::CString::new(&s[..end]).unwrap_or_default()
}

/// `regerror(code, regex)`.
#[cfg(unix)]
fn error_text(code: libc::c_int, regex: &libc::regex_t) -> String {
	// SAFETY: a null buffer of size 0 asks for the needed size.
	let size = unsafe { libc::regerror(code, regex, core::ptr::null_mut(), 0) };
	let mut buf = vec![0u8; size.max(1)];
	// SAFETY: `buf` holds `buf.len()` writable bytes.
	unsafe { libc::regerror(code, regex, buf.as_mut_ptr().cast(), buf.len()) };
	let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
	String::from_utf8_lossy(&buf[..end]).into_owned()
}

/// One compiled pattern operand.
#[cfg(not(unix))]
pub(crate) struct ProcPattern(regex::Regex);

#[cfg(not(unix))]
impl ProcPattern {
	/// Compiles `pattern` (`-i`: `ignore_case`; `-x`: `exact`).
	///
	/// # Errors
	/// The `regex` crate's text when it rejects the pattern.
	pub(crate) fn new(pattern: &str, ignore_case: bool, exact: bool) -> Result<Self, String> {
		let source = if exact { format!("^(?:{pattern})$") } else { pattern.to_owned() };
		regex::RegexBuilder::new(&source)
			.case_insensitive(ignore_case)
			.build()
			.map(Self)
			.map_err(|err| err.to_string())
	}

	/// Whether `subject`, a process name or its joined argument list, matches.
	pub(crate) fn is_match(&self, subject: &str) -> bool {
		self.0.is_match(subject)
	}
}
