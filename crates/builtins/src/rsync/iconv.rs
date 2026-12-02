//! `--iconv`: file-name charset conversion between the local charset and the
//! UTF-8 the protocol carries.
//!
//! Spec semantics (upstream setup_iconv): `LOCAL,REMOTE` — the client uses
//! `LOCAL`, a server (including the server half of a local copy) uses
//! `REMOTE`; a single charset is used by whichever side has it; an empty
//! charset or `.` means the locale's charset. Names are converted
//! `local → UTF-8` when they go to the wire ([`Iconv::to_wire_io`]) and
//! `UTF-8 → local` when they come from it ([`Iconv::from_wire`]); invalid or
//! incomplete sequences fail the conversion (no lossy substitution), which
//! callers report per file as `[%s] cannot convert filename: %s (%s)`.
//!
//! Unix uses the C library's `iconv(3)` (libiconv on macOS). Windows has no
//! iconv: the type exists so the engine compiles, but [`Iconv::with_locale`] fails the
//! way a build without ICONV_OPTION does (options already refuse `--iconv`).

use std::io;
use std::sync::Arc;

use crate::rsync::exit::{RERR_UNSUPPORTED, RsyncError};

/// Upstream `UTF8_CHARSET`.
#[cfg(unix)]
const UTF8_CHARSET: &str = "UTF-8";

/// The charset a spec selects for this side (upstream setup_iconv's pick):
/// `""` means "the locale's charset".
pub(crate) fn side_charset(spec: &[u8], am_server: bool) -> &[u8] {
	let part = match spec.iter().position(|&b| b == b',') {
		Some(comma) if am_server => &spec[comma + 1..],
		Some(comma) => &spec[..comma],
		None => spec,
	};
	if part == b"." { b"" } else { part }
}

/// The locale charset from the environment (`LC_ALL`, then `LC_CTYPE`, then
/// `LANG`, an empty value as unset), as upstream's `default_charset()` reads
/// it: `nl_langinfo(CODESET)` after `setlocale(LC_CTYPE, "")`. On Unix libc
/// names the codeset of the locale ([`crate::locale::ctype_codeset`]), and a
/// locale the system cannot load leaves the C locale's ASCII, as it leaves
/// rsync's `setlocale` in C. Elsewhere it is the codeset after `.` (without
/// an `@modifier`), ASCII for the C/POSIX locale, and `""` (iconv's own
/// default) otherwise.
pub(crate) fn locale_charset(env: &dyn Fn(&str) -> Option<String>) -> String {
	let value = ["LC_ALL", "LC_CTYPE", "LANG"]
		.iter()
		.find_map(|key| env(key).filter(|v| !v.is_empty()));
	let Some(value) = value else {
		return ascii_codeset().to_owned();
	};
	#[cfg(unix)]
	return crate::locale::ctype_codeset(&value).unwrap_or_else(|| ascii_codeset().to_owned());
	#[cfg(not(unix))]
	{
		if value == "C" || value == "POSIX" {
			return ascii_codeset().to_owned();
		}
		let value = value.split('@').next().unwrap_or("");
		match value.split_once('.') {
			Some((_, codeset)) if !codeset.is_empty() => codeset.to_owned(),
			_ if value.eq_ignore_ascii_case("UTF-8") => "UTF-8".to_owned(),
			_ => String::new(),
		}
	}
}

/// What `nl_langinfo(CODESET)` returns for the C locale.
fn ascii_codeset() -> &'static str {
	if cfg!(target_os = "linux") { "ANSI_X3.4-1968" } else { "US-ASCII" }
}

/// How the bytes of a message are checked before they are printed, derived
/// from the locale charset: upstream's `ic_chck`, which setup_iconv opens as
/// `iconv_open(defset, defset)` for a client that escapes, and log.c's
/// `rwrite` runs every message through — each byte the charset cannot
/// represent is printed as `\#ddd`, the rest as it is.
#[derive(Clone, Default)]
pub(crate) enum MsgCharset {
	/// The C/POSIX locale, also the one rsync stays in when the locale the
	/// environment names does not load: no byte above 0x7F converts, so every
	/// one of them is escaped. Off Unix, also a locale named without a codeset.
	#[default]
	Ascii,
	/// A UTF-8 locale: valid sequences pass, each byte of an invalid one is escaped.
	Utf8,
	/// Any other charset, checked through iconv like upstream.
	Other(Arc<MsgCheck>),
	/// `iconv_open` refused the charset (upstream `ic_chck == (iconv_t)-1`):
	/// the caller falls back to escaping by printability.
	Bytes,
}

impl MsgCharset {
	/// The check a locale charset ([`locale_charset`]) calls for.
	pub(crate) fn for_locale(charset: &str) -> Self {
		let is = |name: &str| charset.eq_ignore_ascii_case(name);
		if charset.is_empty() || is(ascii_codeset()) || is("US-ASCII") || is("ASCII") {
			return Self::Ascii;
		}
		if is("UTF-8") || is("UTF8") {
			return Self::Utf8;
		}
		MsgCheck::open(charset).map_or(Self::Bytes, |check| Self::Other(Arc::new(check)))
	}
}

/// Upstream's `ic_chck`: a conversion from the locale charset to itself, which
/// converts what the charset accepts and stops at the first byte it does not.
pub(crate) struct MsgCheck {
	#[cfg(unix)]
	conv: sys::Converter,
}

impl MsgCheck {
	/// None when `iconv_open` refuses the charset (or the platform has no iconv).
	fn open(charset: &str) -> Option<Self> {
		#[cfg(unix)]
		return sys::Converter::open(charset, charset).ok().map(|conv| Self { conv });
		#[cfg(not(unix))]
		{
			let _ = charset;
			None
		}
	}

	/// Runs one message through the check, as upstream rwrite's `iconvbufs`
	/// loop does: the conversion is reset once, at the start of the message
	/// (`ICB_INIT` on the first call only), and resumed after each byte the
	/// charset refuses, so a shift state the message set before that byte still
	/// holds after it. `piece` gets each converted run, then the byte that
	/// stopped it, if any.
	pub(crate) fn check(&self, msg: &[u8], piece: impl FnMut(&[u8], Option<u8>)) {
		#[cfg(unix)]
		self.conv.check(msg, piece);
		#[cfg(not(unix))]
		{
			let _ = (msg, piece);
		}
	}
}

/// A pair of open conversions for one side of a transfer.
pub(crate) struct Iconv {
	charset: String,
	#[cfg(unix)]
	send: sys::Converter,
	#[cfg(unix)]
	recv: sys::Converter,
}

impl std::fmt::Debug for Iconv {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Iconv").field("charset", &self.charset).finish()
	}
}

impl Iconv {
	/// Opens the conversions for `spec` (`--iconv` value); `.`/empty select `locale`
	/// (see [`locale_charset`]; None: iconv's own "" default).
	pub(crate) fn with_locale(
		spec: &[u8],
		am_server: bool,
		locale: Option<&str>,
	) -> Result<Self, RsyncError> {
		let chosen = side_charset(spec, am_server);
		let charset = if chosen.is_empty() {
			locale.unwrap_or("").to_owned()
		} else {
			String::from_utf8_lossy(chosen).into_owned()
		};
		Self::open(charset)
	}

	#[cfg(unix)]
	fn open(charset: String) -> Result<Self, RsyncError> {
		let send = sys::Converter::open(UTF8_CHARSET, &charset).map_err(|_| {
			RsyncError::new(
				RERR_UNSUPPORTED,
				format!("iconv_open(\"{UTF8_CHARSET}\", \"{charset}\") failed"),
			)
			.at("rsync.c", 134)
		})?;
		let recv = sys::Converter::open(&charset, UTF8_CHARSET).map_err(|_| {
			RsyncError::new(
				RERR_UNSUPPORTED,
				format!("iconv_open(\"{charset}\", \"{UTF8_CHARSET}\") failed"),
			)
			.at("rsync.c", 140)
		})?;
		Ok(Self { charset, send, recv })
	}

	/// No iconv on this platform: upstream's refusal of an option a build lacks.
	#[cfg(not(unix))]
	fn open(charset: String) -> Result<Self, RsyncError> {
		let _ = charset;
		Err(RsyncError::new(RERR_UNSUPPORTED, "This rsync does not support --iconv".to_owned()))
	}

	/// The `--debug=ICONV1` line: `[%s] charset: %s` (`[LOCALE]` for iconv's default).
	pub(crate) fn debug_line(&self, who: &str) -> String {
		let shown = if self.charset.is_empty() { "[LOCALE]" } else { self.charset.as_str() };
		format!("[{who}] charset: {shown}\n")
	}

	/// Local charset → UTF-8 (`ic_send`); the error carries the errno (EILSEQ,
	/// EINVAL for a truncated sequence).
	pub(crate) fn to_wire_io(&self, name: &[u8]) -> io::Result<Vec<u8>> {
		#[cfg(unix)]
		return self.send.convert(name);
		#[cfg(not(unix))]
		{
			let _ = name;
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	/// UTF-8 → local charset (`ic_recv`).
	pub(crate) fn from_wire_io(&self, name: &[u8]) -> io::Result<Vec<u8>> {
		#[cfg(unix)]
		return self.recv.convert(name);
		#[cfg(not(unix))]
		{
			let _ = name;
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	/// [`Iconv::from_wire_io`] as an `RsyncError` whose message is
	/// `cannot convert filename: NAME (STRERROR)` (callers add the `[role] ` prefix).
	pub(crate) fn from_wire(&self, name: &[u8]) -> Result<Vec<u8>, RsyncError> {
		self.from_wire_io(name).map_err(|e| convert_error(name, &e))
	}
}

fn convert_error(name: &[u8], err: &io::Error) -> RsyncError {
	RsyncError::new(
		crate::rsync::exit::RERR_PARTIAL,
		format!(
			"cannot convert filename: {} ({})",
			String::from_utf8_lossy(name),
			crate::rsync::log::strerror(err)
		),
	)
}

#[cfg(unix)]
mod sys {
	use std::ffi::{CString, c_char, c_void};
	use std::io;
	use std::ptr;
	use std::sync::Mutex;

	use crate::rsync::flists::lock;

	#[allow(non_camel_case_types)]
	type iconv_t = *mut c_void;

	#[cfg_attr(target_vendor = "apple", link(name = "iconv"))]
	unsafe extern "C" {
		fn iconv_open(tocode: *const c_char, fromcode: *const c_char) -> iconv_t;
		fn iconv(
			cd: iconv_t,
			inbuf: *mut *mut c_char,
			inbytesleft: *mut usize,
			outbuf: *mut *mut c_char,
			outbytesleft: *mut usize,
		) -> usize;
		fn iconv_close(cd: iconv_t) -> i32;
	}

	/// One open conversion descriptor. iconv state is per descriptor and not
	/// thread-safe, so every conversion holds the lock.
	pub(super) struct Converter {
		cd: Mutex<Handle>,
	}

	struct Handle(iconv_t);

	// SAFETY: the descriptor is only used while holding the Mutex, so it is never
	// accessed by two threads at once; iconv descriptors are not tied to a thread.
	unsafe impl Send for Handle {}

	impl Drop for Handle {
		fn drop(&mut self) {
			// SAFETY: the descriptor came from a successful iconv_open and is closed once.
			unsafe {
				iconv_close(self.0);
			}
		}
	}

	impl Converter {
		pub(super) fn open(to: &str, from: &str) -> io::Result<Self> {
			let to = CString::new(to).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
			let from = CString::new(from).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
			// SAFETY: both arguments are valid NUL-terminated strings.
			let cd = unsafe { iconv_open(to.as_ptr(), from.as_ptr()) };
			if cd as isize == -1 {
				return Err(io::Error::last_os_error());
			}
			Ok(Self { cd: Mutex::new(Handle(cd)) })
		}

		/// Converts all of `input` (state reset first, like ICB_INIT); an invalid or
		/// truncated sequence fails with its errno.
		pub(super) fn convert(&self, input: &[u8]) -> io::Result<Vec<u8>> {
			let cd = lock(&self.cd);
			cd.reset();
			let mut out = Vec::new();
			if let (_, Some(err)) = cd.feed(input, &mut out) {
				return Err(err);
			}
			cd.flush(&mut out);
			Ok(out)
		}

		/// [`MsgCheck::check`](super::MsgCheck::check): one reset for the whole
		/// message, one conversion resumed after each refused byte, and one
		/// output buffer for every run.
		pub(super) fn check(&self, msg: &[u8], mut piece: impl FnMut(&[u8], Option<u8>)) {
			let cd = lock(&self.cd);
			cd.reset();
			let mut out = Vec::new();
			let mut rest = msg;
			while !rest.is_empty() {
				out.clear();
				let (used, failed) = cd.feed(rest, &mut out);
				let refused = failed.and(rest.get(used).copied());
				piece(&out, refused);
				rest = &rest[used + usize::from(refused.is_some())..];
			}
		}
	}

	impl Handle {
		/// Resets the conversion state (upstream ICB_INIT).
		fn reset(&self) {
			// SAFETY: null buffers reset the state of the open descriptor.
			unsafe {
				iconv(self.0, ptr::null_mut(), ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
			}
		}

		/// Converts `input` from the state the conversion is in, appending to
		/// `out`, until `input` is exhausted or a sequence the charset refuses is
		/// reached: the input bytes consumed, and the error that stopped it.
		fn feed(&self, input: &[u8], out: &mut Vec<u8>) -> (usize, Option<io::Error>) {
			let mut in_ptr = input.as_ptr() as *mut c_char;
			let mut in_left = input.len();
			out.reserve(input.len() + 16);
			while in_left > 0 {
				// in_ptr/in_left describe the unread rest of `input`, which iconv only
				// reads through despite the mut cast.
				let Some(err) = self.call(&mut in_ptr, &mut in_left, out) else { continue };
				match err.raw_os_error() {
					Some(libc::E2BIG) => out.reserve(out.capacity().max(64)),
					Some(libc::EINTR) => {},
					_ => return (input.len() - in_left, Some(err)),
				}
			}
			(input.len(), None)
		}

		/// Writes out any shift state, ending the conversion.
		fn flush(&self, out: &mut Vec<u8>) {
			out.reserve(16);
			while let Some(err) = self.call(ptr::null_mut(), ptr::null_mut(), out) {
				if err.raw_os_error() != Some(libc::E2BIG) {
					break;
				}
				out.reserve(out.capacity().max(64));
			}
		}

		/// One `iconv` call from `in_buf`/`in_left` (null for a flush) into the
		/// spare capacity of `out`, which keeps what it wrote; its errno when it
		/// failed.
		fn call(&self, in_buf: *mut *mut c_char, in_left: *mut usize, out: &mut Vec<u8>) -> Option<io::Error> {
			let spare = out.spare_capacity_mut();
			let room = spare.len();
			let mut out_ptr = spare.as_mut_ptr() as *mut c_char;
			let mut out_left = room;
			// SAFETY: the descriptor is open while `self` lives; the input is null or
			// the caller's unread rest; out_ptr/out_left describe the spare capacity
			// of `out`, which outlives the call.
			let rc = unsafe { iconv(self.0, in_buf, in_left, &mut out_ptr, &mut out_left) };
			let err = (rc == usize::MAX).then(io::Error::last_os_error);
			// SAFETY: iconv initialised the first `room - out_left` bytes of the spare
			// capacity, right after the old length.
			unsafe { out.set_len(out.len() + room - out_left) };
			err
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn side_charset_picks_like_setup_iconv() {
		assert_eq!(side_charset(b"ISO-8859-1,UTF-8", false), b"ISO-8859-1");
		assert_eq!(side_charset(b"ISO-8859-1,UTF-8", true), b"UTF-8");
		assert_eq!(side_charset(b"latin1", true), b"latin1");
		assert_eq!(side_charset(b".", false), b"");
		assert_eq!(side_charset(b"., latin1", false), b"");
		assert_eq!(side_charset(b"", false), b"");
	}

	/// Off Unix the charset is read from the locale's name.
	#[cfg(not(unix))]
	#[test]
	fn locale_charset_from_env() {
		let env = |pairs: &'static [(&'static str, &'static str)]| {
			move |k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| (*v).to_owned())
		};
		assert_eq!(locale_charset(&env(&[("LANG", "en_US.UTF-8")])), "UTF-8");
		assert_eq!(locale_charset(&env(&[("LC_ALL", "de_DE.ISO8859-1@euro"), ("LANG", "x.UTF-8")])), "ISO8859-1");
		assert_eq!(locale_charset(&env(&[("LC_CTYPE", "UTF-8")])), "UTF-8");
		assert_eq!(locale_charset(&env(&[("LANG", "C")])), ascii_codeset());
		assert_eq!(locale_charset(&env(&[])), ascii_codeset());
	}

	/// On Unix the charset is the codeset libc loads for the locale, as rsync
	/// 3.5.1 gets it (`setlocale(LC_CTYPE, "")`, then `nl_langinfo(CODESET)`):
	/// a locale that is not installed (`xx_YY.UTF-8`) leaves the C locale, so
	/// every byte above 0x7F is escaped, as rsync escapes it there. `LC_ALL`
	/// wins over `LC_CTYPE`, which wins over `LANG`, and an empty value is
	/// unset. glibc's `en_US`, named without a codeset, is ISO-8859-1 where it
	/// is installed. Failure mode: the codeset read from the name, so names
	/// print unescaped under a UTF-8 locale rsync cannot load.
	#[cfg(unix)]
	#[test]
	fn locale_charset_is_the_codeset_libc_loads() {
		use crate::locale::locale_loadable;
		const MISSING: &str = "xx_YY.UTF-8";
		let charset = |pairs: &[(&str, &str)]| {
			locale_charset(&|k: &str| pairs.iter().find(|(n, _)| *n == k).map(|(_, v)| (*v).to_owned()))
		};
		let check = |pairs: &[(&str, &str)]| match MsgCharset::for_locale(&charset(pairs)) {
			MsgCharset::Ascii => "ascii",
			MsgCharset::Utf8 => "utf8",
			MsgCharset::Other(_) => "other",
			MsgCharset::Bytes => "bytes",
		};
		assert_eq!(check(&[]), "ascii");
		assert_eq!(check(&[("LANG", "C")]), "ascii");
		assert_eq!(check(&[("LC_ALL", "POSIX"), ("LANG", "C")]), "ascii");
		if locale_loadable(MISSING, libc::LC_CTYPE_MASK) {
			eprintln!("skipping the {MISSING} rows: this C library loads it");
		} else {
			assert_eq!(check(&[("LANG", MISSING)]), "ascii");
			assert_eq!(check(&[("LC_CTYPE", MISSING), ("LANG", "C")]), "ascii");
		}
		let utf8 = if cfg!(target_os = "macos") { "UTF-8" } else { "C.UTF-8" };
		if locale_loadable(utf8, libc::LC_CTYPE_MASK) {
			assert_eq!(charset(&[("LANG", utf8)]), "UTF-8");
			assert_eq!(check(&[("LC_ALL", ""), ("LC_CTYPE", utf8), ("LANG", "C")]), "utf8");
			assert_eq!(check(&[("LC_ALL", "C"), ("LC_CTYPE", utf8)]), "ascii");
		} else {
			eprintln!("skipping the {utf8} rows: the locale is not installed");
		}
		if cfg!(all(target_os = "linux", target_env = "gnu")) && locale_loadable("en_US", libc::LC_CTYPE_MASK) {
			assert_eq!(charset(&[("LANG", "en_US")]), "ISO-8859-1");
		}
	}

	#[cfg(unix)]
	#[test]
	fn utf8_latin1_round_trip() {
		let ic = Iconv::with_locale(b"ISO-8859-1", false, None).unwrap();
		let local = b"caf\xe9-\xfc.txt";
		let wire = ic.to_wire_io(local).unwrap();
		assert_eq!(wire, "café-ü.txt".as_bytes());
		assert_eq!(ic.from_wire(&wire).unwrap(), local);
		assert_eq!(ic.debug_line("sender"), "[sender] charset: ISO-8859-1\n");
	}

	#[cfg(unix)]
	#[test]
	fn server_uses_remote_half_of_spec() {
		let ic = Iconv::with_locale(b"UTF-8,ISO-8859-1", true, None).unwrap();
		assert_eq!(ic.debug_line("receiver"), "[receiver] charset: ISO-8859-1\n");
		assert_eq!(ic.from_wire("é".as_bytes()).unwrap(), b"\xe9");
	}

	#[cfg(unix)]
	#[test]
	fn invalid_sequence_is_reported() {
		let ic = Iconv::with_locale(b"ISO-8859-1", false, None).unwrap();
		// Not representable in Latin-1.
		let err = ic.from_wire("snow\u{2603}".as_bytes()).unwrap_err();
		let msg = err.message.unwrap();
		assert!(msg.starts_with("cannot convert filename: snow"), "{msg}");
		// Truncated UTF-8 input.
		assert!(ic.from_wire(b"ab\xc3").is_err());
	}

	#[cfg(unix)]
	#[test]
	fn unknown_charset_fails_like_upstream() {
		let err = Iconv::with_locale(b"NO-SUCH-CHARSET-XYZ", false, Some("UTF-8")).unwrap_err();
		assert_eq!(err.code, RERR_UNSUPPORTED);
		assert_eq!(
			err.message.as_deref(),
			Some("iconv_open(\"UTF-8\", \"NO-SUCH-CHARSET-XYZ\") failed")
		);
	}
}
