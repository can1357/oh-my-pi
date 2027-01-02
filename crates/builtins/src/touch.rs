//! `touch` builtin: update file access and modification times.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	borrow::Cow,
	ffi::{OsStr, OsString},
	io::{Error, ErrorKind},
	path::{Path, PathBuf},
	time::{Duration, SystemTime, UNIX_EPOCH},
};

use clap::{
	Arg, ArgAction, ArgGroup, ArgMatches, Command,
	builder::{PossibleValue, ValueParser},
};
use jiff::{Timestamp, ToSpan, Zoned, civil::Time, fmt::strtime, tz::TimeZone};
#[cfg(unix)]
use libc::O_NONBLOCK;
use omp_vfs::BlockingFs;
#[cfg(unix)]
use omp_vfs::OpenOptions;
use uucore::{display::Quotable, parser::shortcut_value_parser::ShortcutValueParser};

use thiserror::Error as ThisError;

use crate::{
	host::{Host, INTERRUPTED_EXIT_CODE, Utility, format_usage, matches_parser, strip_errno},
	time_zone::shell_time_zone,
};

#[derive(Debug, ThisError)]
enum TouchError {
	#[error("Unable to parse date: {0}")]
	InvalidDateFormat(String),
	#[error("Source has invalid access or modification time: {}", display_file_time(.0))]
	InvalidFiletime(SystemTime),
	#[error("failed to get attributes of {}: {}", .0.quote(), strip_errno(.1))]
	ReferenceFileInaccessible(PathBuf, std::io::Error),
	#[cfg(windows)]
	#[error("GetFinalPathNameByHandleW failed with code {0}")]
	WindowsStdoutPathError(String),
	#[error("{0}")]
	Message(String),
}

fn io_context(error: std::io::Error, context: impl std::fmt::Display) -> TouchError {
	TouchError::Message(format!("{context}: {}", strip_errno(&error)))
}

/// Options contains all the possible behaviors and flags for touch.
///
/// All options are public so that the options can be programmatically
/// constructed by other crates, such as nushell. That means that this struct is
/// part of our public API. It should therefore not be changed without good
/// reason.
///
/// The fields are documented with the arguments that determine their value.
#[derive(Debug, Clone, Eq, PartialEq)]
struct Options {
	/// Do not create any files. Set by `-c`/`--no-create`.
	no_create: bool,

	/// Affect each symbolic link instead of any referenced file. Set by
	/// `-h`/`--no-dereference`.
	no_deref: bool,

	/// Where to get access and modification times from
	source: Source,

	/// If given, uses time from `source` but on given date
	date: Option<String>,

	/// Whether to change access time only, modification time only, or both
	change_times: ChangeTimes,

	/// When true, error when file doesn't exist and either `--no-dereference`
	/// was passed or the file couldn't be created
	strict: bool,
}

enum InputFile {
	/// A regular file
	Path(PathBuf),
	/// Touch stdout. `--no-dereference` will be ignored in this case.
	Stdout,
}

/// Whether to set access time only, modification time only, or both
#[derive(Debug, Clone, Eq, PartialEq)]
enum ChangeTimes {
	/// Change only access time
	AtimeOnly,
	/// Change only modification time
	MtimeOnly,
	/// Change both access and modification times
	Both,
}

#[derive(Debug, Clone, Eq, PartialEq)]
enum Source {
	/// Use access/modification times of given file
	Reference(PathBuf),
	Timestamp(SystemTime),
	/// Use current time
	Now,
}

mod options {
	// Both SOURCES and sources are needed as we need to be able to refer to the
	// ArgGroup.
	pub static SOURCES: &str = "sources";
	pub mod sources {
		pub static DATE: &str = "date";
		pub static REFERENCE: &str = "reference";
		pub static TIMESTAMP: &str = "timestamp";
	}
	pub static HELP: &str = "help";
	pub static ACCESS: &str = "access";
	pub static MODIFICATION: &str = "modification";
	pub static NO_CREATE: &str = "no-create";
	pub static NO_DEREF: &str = "no-dereference";
	pub static TIME: &str = "time";
	pub static FORCE: &str = "force";
}

static ARG_FILES: &str = "files";

mod format {
	pub(crate) const POSIX_LOCALE: &str = "%a %b %e %H:%M:%S %Y";
	pub(crate) const ISO_8601: &str = "%Y-%m-%d";
	// "%Y%m%d%H%M.%S" 15 chars
	pub(crate) const YYYYMMDDHHMM_DOT_SS: &str = "%Y%m%d%H%M.%S";
	// "%Y-%m-%d %H:%M:%S.%SS" 12 chars
	pub(crate) const YYYYMMDDHHMMSS: &str = "%Y-%m-%d %H:%M:%S.%f";
	// "%Y-%m-%d %H:%M:%S" 12 chars
	pub(crate) const YYYYMMDDHHMMS: &str = "%Y-%m-%d %H:%M:%S";
	// "%Y-%m-%d %H:%M" 12 chars
	// Used for example in tests/touch/no-rights.sh
	pub(crate) const YYYY_MM_DD_HH_MM: &str = "%Y-%m-%d %H:%M";
	// "%Y%m%d%H%M" 12 chars
	pub(crate) const YYYYMMDDHHMM: &str = "%Y%m%d%H%M";
	// "%Y-%m-%d %H:%M +offset"
	// Used for example in tests/touch/relative.sh
	pub(crate) const YYYYMMDDHHMM_OFFSET: &str = "%Y-%m-%d %H:%M %z";
}

/// `secs` whole seconds from the Unix epoch.
fn unix_time(secs: i64) -> SystemTime {
	if secs < 0 {
		UNIX_EPOCH - Duration::from_secs(secs.unsigned_abs())
	} else {
		UNIX_EPOCH + Duration::from_secs(secs as u64)
	}
}

/// `{seconds}.{nanos:09}s`, seconds floored and counted from the platform's
/// file-time epoch (1601 on Windows, 1970 elsewhere).
fn display_file_time(time: &SystemTime) -> String {
	let (secs, nanos) = match time.duration_since(UNIX_EPOCH) {
		Ok(d) => (d.as_secs() as i64, d.subsec_nanos()),
		Err(e) => {
			let d = e.duration();
			match d.subsec_nanos() {
				0 => (-(d.as_secs() as i64), 0),
				n => (-(d.as_secs() as i64) - 1, 1_000_000_000 - n),
			}
		},
	};
	let secs = secs + if cfg!(windows) { 11_644_473_600 } else { 0 };
	format!("{secs}.{nanos:09}s")
}

fn time_to_zoned(time: SystemTime, time_zone: &TimeZone) -> Option<Zoned> {
	let ts = Timestamp::try_from(time).ok()?;
	Some(Zoned::new(ts, time_zone.clone()))
}

/// Whether all characters in the string are digits.
fn all_digits(s: &str) -> bool {
	s.as_bytes().iter().all(u8::is_ascii_digit)
}

/// Convert a two-digit year string to the corresponding number.
///
/// `s` must be of length two or more. The last two bytes of `s` are
/// assumed to be the two digits of the year.
fn get_year(s: &str) -> u8 {
	let bytes = s.as_bytes();
	let n = bytes.len();
	let y1 = bytes[n - 2] - b'0';
	let y2 = bytes[n - 1] - b'0';
	10 * y1 + y2
}

/// Whether the first filename should be interpreted as a timestamp.
fn is_first_filename_timestamp(
	reference: Option<&OsString>,
	date: Option<&str>,
	timestamp: Option<&str>,
	files: &[&OsString],
	posix2_version: Option<&str>,
) -> bool {
	timestamp.is_none()
		&& reference.is_none()
		&& date.is_none()
		&& files.len() >= 2
		// The environment check is last as the slowest operation.
		&& posix2_version == Some("199209")
		&& files[0].to_str().is_some_and(is_timestamp)
}

// Check if string is a valid POSIX timestamp (8 digits or 10 digits with valid
// year range)
fn is_timestamp(s: &str) -> bool {
	all_digits(s) && (s.len() == 8 || (s.len() == 10 && (69..=99).contains(&get_year(s))))
}

/// Cycle the last two characters to the beginning of the string.
///
/// `s` must have length at least two.
fn shr2(s: &str) -> String {
	let n = s.len();
	let (a, b) = s.split_at(n - 2);
	let mut result = String::with_capacity(n);
	result.push_str(b);
	result.push_str(a);
	result
}

/// Parsed `touch` invocation.
pub(crate) struct Touch {
	matches: ArgMatches,
}

matches_parser!(Touch, uu_app);

impl Utility for Touch {
	const NAME: &'static str = "touch";

	fn run(self, host: &mut Host) -> i32 {
		if let Err(error) = touch_main(&self.matches, host) {
			host.error(error, 1);
		}
		if host.is_cancelled() {
			return INTERRUPTED_EXIT_CODE;
		}
		host.exit_code()
	}
}

fn touch_main(matches: &ArgMatches, host: &mut Host) -> Result<(), TouchError> {
	let mut filenames: Vec<&OsString> = matches
		.get_many::<OsString>(ARG_FILES)
		.ok_or_else(|| TouchError::Message(
			"missing file operand\nTry 'touch --help' for more information.".into(),
		))?
		.collect();

	let no_deref = matches.get_flag(options::NO_DEREF);

	let reference = matches.get_one::<OsString>(options::sources::REFERENCE);
	let date = matches
		.get_one::<String>(options::sources::DATE)
		.map(ToOwned::to_owned);

	let mut timestamp = matches
		.get_one::<String>(options::sources::TIMESTAMP)
		.map(ToOwned::to_owned);

	if is_first_filename_timestamp(
		reference,
		date.as_deref(),
		timestamp.as_deref(),
		&filenames,
		host.var("_POSIX2_VERSION"),
	) {
		let first_file = filenames[0].to_str().unwrap();
		timestamp = if first_file.len() == 10 {
			Some(shr2(first_file))
		} else {
			Some(first_file.to_string())
		};
		filenames = filenames[1..].to_vec();
	}

	let time_zone = shell_time_zone(host);
	let source = if let Some(reference) = reference {
		Source::Reference(PathBuf::from(reference))
	} else if let Some(ts) = timestamp {
		Source::Timestamp(parse_timestamp(&ts, &time_zone)?)
	} else {
		Source::Now
	};

	let files: Vec<InputFile> = filenames
		.into_iter()
		.map(|filename| {
			if filename == "-" {
				InputFile::Stdout
			} else {
				InputFile::Path(PathBuf::from(filename))
			}
		})
		.collect();

	let opts = Options {
		no_create: matches.get_flag(options::NO_CREATE),
		no_deref,
		source,
		date,
		change_times: determine_atime_mtime_change(matches),
		strict: false,
	};

	touch(&files, &opts, host, &time_zone)?;

	Ok(())
}

fn uu_app() -> Command {
	Command::new("touch")
		.version("0.8.0")
		.about("Update the access and modification times of each FILE to the current time.")
		.override_usage(format_usage("touch [OPTION]... [FILE]..."))
		.infer_long_args(true)
		.disable_help_flag(true)
		.arg(
			Arg::new(options::HELP)
				.long(options::HELP)
				.help("Print help information.")
				.action(ArgAction::Help),
		)
		.arg(
			Arg::new(options::ACCESS)
				.short('a')
				.help("change only the access time")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::sources::TIMESTAMP)
				.short('t')
				.help("use [[CC]YY]MMDDhhmm[.ss] instead of the current time")
				.value_name("STAMP"),
		)
		.arg(
			Arg::new(options::sources::DATE)
				.short('d')
				.long(options::sources::DATE)
				.allow_hyphen_values(true)
				.help("parse argument and use it instead of current time")
				.value_name("STRING")
				.conflicts_with(options::sources::TIMESTAMP),
		)
		.arg(
			Arg::new(options::FORCE)
				.short('f')
				.help("(ignored)")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::MODIFICATION)
				.short('m')
				.help("change only the modification time")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::NO_CREATE)
				.short('c')
				.long(options::NO_CREATE)
				.help("do not create any files")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::NO_DEREF)
				.short('h')
				.long(options::NO_DEREF)
				.help(
					"affect each symbolic link instead of any referenced file (only for systems that \
					 can change the timestamps of a symlink)",
				)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::sources::REFERENCE)
				.short('r')
				.long(options::sources::REFERENCE)
				.help("use this file's times instead of the current time")
				.value_name("FILE")
				.value_parser(ValueParser::os_string())
				.value_hint(clap::ValueHint::AnyPath)
				.conflicts_with(options::sources::TIMESTAMP),
		)
		.arg(
			Arg::new(options::TIME)
				.long(options::TIME)
				.help(
					"change only the specified time: \"access\", \"atime\", or \"use\" are equivalent \
					 to -a; \"modify\" or \"mtime\" are equivalent to -m",
				)
				.value_name("WORD")
				.value_parser(ShortcutValueParser::new([
					PossibleValue::new("atime").alias("access").alias("use"),
					PossibleValue::new("mtime").alias("modify"),
				])),
		)
		.arg(
			Arg::new(ARG_FILES)
				.action(ArgAction::Append)
				.num_args(1..)
				.value_parser(clap::value_parser!(OsString))
				.value_hint(clap::ValueHint::AnyPath),
		)
		.group(
			ArgGroup::new(options::SOURCES)
				.args([
					options::sources::TIMESTAMP,
					options::sources::DATE,
					options::sources::REFERENCE,
				])
				.multiple(true),
		)
}

/// Execute the touch command.
///
/// # Errors
///
/// Possible causes:
/// - The user doesn't have permission to access the file
/// - One of the directory components of the file path doesn't exist.
/// - Dangling symlink is given and -r/--reference is used.
///
/// It will return an `Err` on the first error. However, for any of the files,
/// if all of the following are true, it will print the error and continue
/// touching the rest of the files.
/// - `opts.strict` is `false`
/// - The file doesn't already exist
/// - `-c`/`--no-create` was passed (`opts.no_create`)
/// - Either `-h`/`--no-dereference` was passed (`opts.no_deref`) or the file
///   couldn't be created
fn touch(
	files: &[InputFile],
	opts: &Options,
	host: &mut Host,
	time_zone: &TimeZone,
) -> Result<(), TouchError> {
	// Only the times being changed are needed; a reference file may lack the
	// other one.
	let wants_atime = opts.change_times != ChangeTimes::MtimeOnly;
	let wants_mtime = opts.change_times != ChangeTimes::AtimeOnly;
	let (atime, mtime) = match &opts.source {
		Source::Reference(reference) => {
			let resolved = host.resolve(reference);
			stat(host.fs(), &resolved, !opts.no_deref, wants_atime, wants_mtime)
				.map_err(|error| TouchError::ReferenceFileInaccessible(reference.to_owned(), error))?
		},
		Source::Now => {
			let now = SystemTime::from(Timestamp::now());
			(Some(now), Some(now))
		},
		&Source::Timestamp(ts) => (Some(ts), Some(ts)),
	};
	let (atime, mtime) = (atime.filter(|_| wants_atime), mtime.filter(|_| wants_mtime));

	let (atime, mtime) = if let Some(date) = &opts.date {
		let adjust = |time: Option<SystemTime>| {
			time.map(|time| {
				parse_date(
					time_to_zoned(time, time_zone).ok_or(TouchError::InvalidFiletime(time))?,
					date,
					time_zone,
				)
			})
			.transpose()
		};
		(adjust(atime)?, adjust(mtime)?)
	} else {
		(atime, mtime)
	};

	// A plain `touch` asks the filesystem for its own current time
	// (`UTIME_NOW`), which also lets a non-owner with write access update it.
	// Times not being changed are left alone (`UTIME_OMIT`).
	let (atime, mtime) = if opts.source == Source::Now && opts.date.is_none() {
		(omp_vfs::FileTime::Now, omp_vfs::FileTime::Now)
	} else {
		let at = |time: Option<SystemTime>| time.map_or(omp_vfs::FileTime::Omit, omp_vfs::FileTime::At);
		(at(atime), at(mtime))
	};

	for file in files {
		if host.is_cancelled() {
			return Ok(());
		}
		let (path, is_stdout) = match file {
			InputFile::Stdout => (Cow::Owned(pathbuf_from_stdout()?), true),
			InputFile::Path(path) => (Cow::Borrowed(path), false),
		};
		touch_file(&path, is_stdout, opts, atime, mtime, host)?;
	}

	Ok(())
}

/// Create or update the timestamp for a single file.
///
/// # Arguments
///
/// - `path` - The path to the file to create/update timestamp for
/// - `is_stdout` - Stdout is handled specially, see [`update_times`] for more
///   info
/// - `atime` - Access time to set for the file
/// - `mtime` - Modification time to set for the file
fn touch_file(
	path: &Path,
	is_stdout: bool,
	opts: &Options,
	atime: omp_vfs::FileTime,
	mtime: omp_vfs::FileTime,
	host: &mut Host,
) -> Result<(), TouchError> {
	let filename = if is_stdout { OsStr::new("-") } else { path.as_os_str() };
	let resolved = host.resolve(path);
	let fs = host.fs().clone();

	let metadata_result =
		if opts.no_deref { fs.symlink_metadata(&resolved) } else { fs.metadata(&resolved) };

	if let Err(error) = metadata_result {
		if error.kind() != ErrorKind::NotFound {
			return Err(io_context(error, format!("setting times of {}", filename.quote())));
		}

		if opts.no_create {
			return Ok(());
		}

		if opts.no_deref {
			let error =
				format!("setting times of {}: No such file or directory", filename.quote());
			if opts.strict {
				return Err(TouchError::Message(error));
			}
			host.error(error, 1);
			return Ok(());
		}

		if let Err(error) = fs.create(&resolved).and_then(omp_vfs::File::close) {
			// A trailing separator denotes a directory, but `create` cannot
			// create one.
			let is_directory = path
				.to_string_lossy()
				.chars()
				.next_back()
				.is_some_and(|last| last == std::path::MAIN_SEPARATOR);
			let error = if is_directory {
				io_context(
					Error::other("No such file or directory"),
					format!("cannot touch {}", filename.quote()),
				)
			} else {
				io_context(error, format!("cannot touch {}", path.quote()))
			};
			if opts.strict {
				return Err(error);
			}
			host.error(error, 1);
			return Ok(());
		}

		// Minor optimization: if no reference time, timestamp, or date was specified,
		// we're done.
		if opts.source == Source::Now && opts.date.is_none() {
			return Ok(());
		}
	}

	update_times(&fs, path, &resolved, is_stdout, opts, atime, mtime)
}

/// Returns which of the times (access, modification) are to be changed.
///
/// Note that "-a" and "-m" may be passed together; this is not an xor.
/// - If `-a` is passed but not `-m`, only access time is changed
/// - If `-m` is passed but not `-a`, only modification time is changed
/// - If neither or both are passed, both times are changed
fn determine_atime_mtime_change(matches: &ArgMatches) -> ChangeTimes {
	// If `--time` is given, Some(true) if equivalent to `-a`, Some(false) if
	// equivalent to `-m` If `--time` not given, None
	let time_access_only = if matches.contains_id(options::TIME) {
		matches
			.get_one::<String>(options::TIME)
			.map(|time| time.contains("access") || time.contains("atime") || time.contains("use"))
	} else {
		None
	};

	let atime_only = matches.get_flag(options::ACCESS) || time_access_only.unwrap_or_default();
	let mtime_only = matches.get_flag(options::MODIFICATION) || !time_access_only.unwrap_or(true);

	if atime_only && !mtime_only {
		ChangeTimes::AtimeOnly
	} else if mtime_only && !atime_only {
		ChangeTimes::MtimeOnly
	} else {
		ChangeTimes::Both
	}
}

/// Updating file access and modification times based on user-specified options
///
/// If the file is not stdout (`!is_stdout`) and `-h`/`--no-dereference` was
/// passed, then, if the given file is a symlink, its own times will be updated,
/// rather than the file it points to.
fn update_times(
	fs: &BlockingFs,
	path: &Path,
	resolved: &Path,
	is_stdout: bool,
	opts: &Options,
	atime: omp_vfs::FileTime,
	mtime: omp_vfs::FileTime,
) -> Result<(), TouchError> {
	// When changing "only" atime or mtime, leave the other untouched
	// (`UTIME_OMIT`).
	let (atime, mtime) = match opts.change_times {
		ChangeTimes::AtimeOnly => (atime, omp_vfs::FileTime::Omit),
		ChangeTimes::MtimeOnly => (omp_vfs::FileTime::Omit, mtime),
		ChangeTimes::Both => (atime, mtime),
	};

	let follow = !opts.no_deref || is_stdout;

	let setting_times =
		|error: std::io::Error| io_context(error, format!("setting times of {}", path.quote()));

	#[cfg(unix)]
	{
		// Open write-only and set times on the handle to trigger
		// IN_CLOSE_WRITE on Linux. This is a native-descriptor optimization
		// only; other filesystems take the path-level call below.
		if follow && !is_stdout && fs.is_native_local(resolved) {
			match try_set_times_via_write_handle(fs, resolved, atime, mtime) {
				Some(Ok(())) => return Ok(()),
				Some(Err(error)) => return Err(setting_times(error)),
				None => {},
			}
		}
	}

	fs.set_times(resolved, atime, mtime, follow).map_err(setting_times)
}

#[cfg(unix)]
/// Set file times through an open handle (`futimens` for native files).
///
/// This opens the file write-only and sets access and modification times on
/// the open handle (not by path), which also triggers `IN_CLOSE_WRITE` on
/// Linux when the descriptor is closed.
///
/// Returns `None` when the handle could not be opened or could not take the
/// times, so the caller should fall back to setting them by path; otherwise
/// the result of closing the handle, which must not be hidden by a retry.
fn try_set_times_via_write_handle(
	fs: &BlockingFs,
	path: &Path,
	atime: omp_vfs::FileTime,
	mtime: omp_vfs::FileTime,
) -> Option<std::io::Result<()>> {
	let file = fs
		.open_with(
			path,
			OpenOptions::new()
				.write(true)
				// Avoid blocking on special files (e.g. FIFOs) before we can inspect metadata.
				.custom_flags(O_NONBLOCK),
		)
		.ok()?;
	let result = file.set_times(atime, mtime);
	let closed = file.close();
	match result {
		Ok(()) => Some(closed),
		Err(_) => closed.err().map(Err),
	}
}

/// Get metadata of the provided path
/// If `follow` is `true`, the function will try to follow symlinks. Errors if
/// the symlink is dangling, otherwise defaults to symlink metadata. If `follow`
/// is `false`, the function will return metadata of the symlink itself
///
/// Only the requested times are read: a filesystem may not record the other.
fn stat(
	fs: &BlockingFs,
	path: &Path,
	follow: bool,
	want_atime: bool,
	want_mtime: bool,
) -> std::io::Result<(Option<SystemTime>, Option<SystemTime>)> {
	let metadata = if follow {
		match fs.metadata(path) {
			// Successfully followed symlink
			Ok(meta) => meta,
			// Dangling symlink
			Err(e) if e.kind() == ErrorKind::NotFound => return Err(e),
			// Other error (?), try to get the symlink metadata
			Err(_) => fs.symlink_metadata(path)?,
		}
	} else {
		fs.symlink_metadata(path)?
	};

	let atime = want_atime.then(|| metadata.accessed()).transpose()?;
	let mtime = want_mtime.then(|| metadata.modified()).transpose()?;
	Ok((atime, mtime))
}

fn parse_date(ref_zoned: Zoned, s: &str, time_zone: &TimeZone) -> Result<SystemTime, TouchError> {
	// This isn't actually compatible with GNU touch, but there doesn't seem to
	// be any simple specification for what format this parameter allows and I'm
	// not about to implement GNU parse_datetime.
	// http://git.savannah.gnu.org/gitweb/?p=gnulib.git;a=blob_plain;f=lib/parse-datetime.y

	// TODO: match on char count?

	// "The preferred date and time representation for the current locale."
	// "(In the POSIX locale this is equivalent to %a %b %e %H:%M:%S %Y.)"
	// time 0.1.43 parsed this as 'a b e T Y'
	// which is equivalent to the POSIX locale: %a %b %e %H:%M:%S %Y
	// Tue Dec  3 ...
	// ("%c", POSIX_LOCALE_FORMAT),
	//
	if let Ok(parsed) = strtime::parse(format::POSIX_LOCALE, s)
		.and_then(|tm| tm.to_datetime())
		.and_then(|dt| TimeZone::UTC.to_zoned(dt))
	{
		return Ok(SystemTime::from(parsed.timestamp()));
	}

	// Also support other formats found in the GNU tests like
	// in tests/misc/stat-nanoseconds.sh
	// or tests/touch/no-rights.sh
	for fmt in [
		format::YYYYMMDDHHMMS,
		format::YYYYMMDDHHMMSS,
		format::YYYY_MM_DD_HH_MM,
		format::YYYYMMDDHHMM_OFFSET,
	] {
		if let Ok(parsed) = strtime::parse(fmt, s)
			.and_then(|tm| tm.to_datetime())
			.and_then(|dt| TimeZone::UTC.to_zoned(dt))
		{
			return Ok(SystemTime::from(parsed.timestamp()));
		}
	}

	// "Equivalent to %Y-%m-%d (the ISO 8601 date format). (C99)"
	// ("%F", ISO_8601_FORMAT),
	if let Ok(time) = strtime::parse(format::ISO_8601, s)
		.and_then(|tm| tm.to_date())
		.and_then(|date| {
			time_zone
				.to_ambiguous_zoned(date.to_datetime(Time::midnight()))
				.unambiguous()
		})
		.map(|zdt| SystemTime::from(zdt.timestamp()))
	{
		return Ok(time);
	}

	// "@%s" is "The number of seconds since the Epoch, 1970-01-01 00:00:00 +0000
	// (UTC). (TZ) (Calculated from mktime(tm).)"
	if s.bytes().next() == Some(b'@')
		&& let Ok(ts) = &s[1..].parse::<i64>()
	{
		return Ok(unix_time(*ts));
	}

	if let Ok(parsed) = parse_datetime::parse_datetime_at_date(ref_zoned, s)
		&& let Some(zoned) = parsed.into_zoned()
	{
		return Ok(SystemTime::from(zoned.timestamp()));
	}

	Err(TouchError::InvalidDateFormat(s.to_owned()))
}

/// Prepends 19 or 20 to the year if it is a 2 digit year
///
/// GNU `touch` behavior:
///
/// - 68 and before is interpreted as 20xx
/// - 69 and after is interpreted as 19xx
fn prepend_century(s: &str) -> Result<String, TouchError> {
	let first_two_digits = s[..2].parse::<u32>().map_err(|_| {
		TouchError::Message(format!("invalid date ts format {}", s.quote()))
	})?;
	Ok(format!("{}{s}", if first_two_digits > 68 { 19 } else { 20 }))
}

/// Parses a timestamp string into a [`SystemTime`].
///
/// This function attempts to parse a string into a [`SystemTime`]
/// As expected by gnu touch -t : `[[cc]yy]mmddhhmm[.ss]`
///
/// Note that  If the year is specified with only two digits,
/// then cc is 20 for years in the range 0 … 68, and 19 for years in 69 … 99.
/// in order to be compatible with GNU `touch`.
fn parse_timestamp(s: &str, time_zone: &TimeZone) -> Result<SystemTime, TouchError> {
	use format::{YYYYMMDDHHMM, YYYYMMDDHHMM_DOT_SS};

	let current_year = || Timestamp::now().to_zoned(time_zone.clone()).year();

	let (format, ts) = match s.chars().count() {
		15 => (YYYYMMDDHHMM_DOT_SS, s.to_owned()),
		12 => (YYYYMMDDHHMM, s.to_owned()),
		// If we don't add "19" or "20", we have insufficient information to parse
		13 => (YYYYMMDDHHMM_DOT_SS, prepend_century(s)?),
		10 => (YYYYMMDDHHMM, prepend_century(s)?),
		11 => (YYYYMMDDHHMM_DOT_SS, format!("{}{s}", current_year())),
		8 => (YYYYMMDDHHMM, format!("{}{s}", current_year())),
		_ => {
			return Err(TouchError::Message(format!("invalid date format {}", s.quote())));
		},
	};

	let mut dt = strtime::parse(format, &ts)
		.and_then(|parsed| parsed.to_datetime())
		.map_err(|_| TouchError::Message(format!("invalid date ts format {}", ts.quote())))?;

	// Jiff caps seconds at 59, but 60 is valid. It might be a leap second
	// or wrap to the next minute. But that doesn't really matter, because we
	// only care about the timestamp anyway.
	// Tested in gnu/tests/touch/60-seconds
	if dt.second() == 59 && ts.ends_with(".60") {
		dt += 1.second();
	}

	// Due to daylight saving time switch, local time can jump from 1:59 AM to
	// 3:00 AM, in which case any time between 2:00 AM and 2:59 AM is not valid.
	// Jiff's `to_ambiguous_zoned(...).unambiguous()` handles this case.
	let local = time_zone
		.to_ambiguous_zoned(dt)
		.unambiguous()
		.map_err(|_| TouchError::Message(format!("invalid date ts format {}", ts.quote())))?;

	Ok(SystemTime::from(local.timestamp()))
}

// TODO: this may be a good candidate to put in fsext.rs
/// Returns a [`PathBuf`] to stdout.
///
/// On Windows, uses `GetFinalPathNameByHandleW` to attempt to get the path
/// from the stdout handle.
#[cfg_attr(not(windows), expect(clippy::unnecessary_wraps))]
fn pathbuf_from_stdout() -> Result<PathBuf, TouchError> {
	#[cfg(all(unix, not(target_os = "android")))]
	{
		Ok(PathBuf::from("/dev/stdout"))
	}
	#[cfg(target_os = "android")]
	{
		Ok(PathBuf::from("/proc/self/fd/1"))
	}
	#[cfg(windows)]
	{
		use std::os::windows::prelude::AsRawHandle;

		use windows_sys::Win32::{
			Foundation::{
				ERROR_INVALID_PARAMETER, ERROR_NOT_ENOUGH_MEMORY, ERROR_PATH_NOT_FOUND, GetLastError,
				HANDLE, MAX_PATH,
			},
			Storage::FileSystem::{FILE_NAME_OPENED, GetFinalPathNameByHandleW},
		};

		let handle = std::io::stdout().lock().as_raw_handle() as HANDLE;
		let mut file_path_buffer: [u16; MAX_PATH as usize] = [0; MAX_PATH as usize];

		// https://docs.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlea#examples
		// SAFETY: We transmute the handle to be able to cast *mut c_void into a
		// HANDLE (i32) so rustc will let us call GetFinalPathNameByHandleW. The
		// reference example code for GetFinalPathNameByHandleW implies that
		// it is safe for us to leave lpszfilepath uninitialized, so long as
		// the buffer size is correct. We know the buffer size (MAX_PATH) at
		// compile time. MAX_PATH is a small number (260) so we can cast it
		// to a u32.
		let ret = unsafe {
			GetFinalPathNameByHandleW(
				handle,
				file_path_buffer.as_mut_ptr(),
				file_path_buffer.len() as u32,
				FILE_NAME_OPENED,
			)
		};

		// The variant's display supplies the error prefix; only the code is
		// stored here.
		let buffer_size = match ret {
			ERROR_PATH_NOT_FOUND | ERROR_NOT_ENOUGH_MEMORY | ERROR_INVALID_PARAMETER => {
				return Err(TouchError::WindowsStdoutPathError(ret.to_string()));
			},
			0 => {
				return Err(TouchError::WindowsStdoutPathError(format!(
					"{}",
					// SAFETY: GetLastError is thread-safe and has no documented memory unsafety.
					unsafe { GetLastError() }
				)));
			},
			e => e as usize,
		};

		// Don't include the null terminator
		Ok(String::from_utf16(&file_path_buffer[0..buffer_size])
			.map_err(|e| TouchError::WindowsStdoutPathError(e.to_string()))?
			.into())
	}
	#[cfg(target_os = "wasi")]
	{
		Ok(PathBuf::from("/dev/stdout"))
	}
}

#[cfg(test)]
mod tests {
	use std::{
		fs::{self, FileTimes},
		path::{Path, PathBuf},
		time::{SystemTime, UNIX_EPOCH},
	};

	use clap::Parser;

	use super::{ChangeTimes, Touch, Utility, determine_atime_mtime_change, unix_time, uu_app};
	use crate::host::{Host, run_util};

	fn canonical_tempdir() -> (tempfile::TempDir, PathBuf) {
		let dir = tempfile::tempdir().unwrap();
		let canonical = fs::canonicalize(dir.path()).unwrap();
		(dir, canonical)
	}

	fn times_of(path: &Path) -> (SystemTime, SystemTime) {
		let metadata = fs::metadata(path).unwrap();
		(metadata.accessed().unwrap(), metadata.modified().unwrap())
	}

	fn unix_seconds(time: SystemTime) -> u64 {
		time.duration_since(UNIX_EPOCH).unwrap().as_secs()
	}

	fn set_file_times(path: PathBuf, atime: SystemTime, mtime: SystemTime) -> std::io::Result<()> {
		fs::set_times(path, FileTimes::new().set_accessed(atime).set_modified(mtime))
	}

	fn run_with_tz(cwd: &Path, args: &[&str], tz: &str) -> (i32, crate::host::Capture) {
		let (mut host, capture) = Host::for_test("touch", Vec::new(), cwd);
		host.set_test_var("TZ", tz);
		let argv = std::iter::once("touch").chain(args.iter().copied());
		let parsed = Touch::try_parse_from(argv).unwrap();
		let code = parsed.run(&mut host);
		(code, capture)
	}

	#[test]
	fn relative_operand_creates_file_under_host_cwd() {
		let (_dir, root) = canonical_tempdir();
		let filename = format!("touch-host-cwd-regression-{}", std::process::id());
		let process_path = std::env::current_dir().unwrap().join(&filename);
		assert!(!process_path.exists());

		let (code, capture) = run_util::<Touch>(&[&filename], "", &root);
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "");
		assert_eq!(capture.err(), "");
		assert!(root.join(filename).is_file());
		assert!(!process_path.exists());
	}

	#[test]
	fn no_create_on_missing_file_is_silent_success() {
		let (_dir, root) = canonical_tempdir();
		let (code, capture) = run_util::<Touch>(&["-c", "missing.txt"], "", &root);
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "");
		assert_eq!(capture.err(), "");
		assert!(!root.join("missing.txt").exists());
	}

	#[test]
	fn reference_copies_times_from_relative_reference() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("ref"), b"x").unwrap();
		let ref_atime = unix_time(1_000_000);
		let ref_mtime = unix_time(2_000_000);
		set_file_times(root.join("ref"), ref_atime, ref_mtime).unwrap();

		let (code, capture) = run_util::<Touch>(&["-r", "ref", "new"], "", &root);
		assert_eq!(code, 0);
		assert_eq!(capture.out(), "");
		assert_eq!(capture.err(), "");
		assert_eq!(times_of(&root.join("new")), (ref_atime, ref_mtime));
	}

	#[test]
	fn date_sets_times_to_fixed_utc_instant() {
		let (_dir, root) = canonical_tempdir();
		let (code, capture) =
			run_util::<Touch>(&["-d", "2001-02-03 04:05:06", "f"], "", &root);
		assert_eq!(code, 0);
		assert_eq!(capture.err(), "");
		let (atime, mtime) = times_of(&root.join("f"));
		assert_eq!(unix_seconds(mtime), 981_173_106);
		assert_eq!(unix_seconds(atime), 981_173_106);
	}

	#[test]
	fn modification_only_preserves_existing_atime() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("f"), b"x").unwrap();
		let old_atime = unix_time(1_111);
		let old_mtime = unix_time(2_222);
		set_file_times(root.join("f"), old_atime, old_mtime).unwrap();

		let (code, capture) =
			run_util::<Touch>(&["-m", "-d", "@981173106", "f"], "", &root);
		assert_eq!(code, 0);
		assert_eq!(capture.err(), "");
		let (atime, mtime) = times_of(&root.join("f"));
		assert_eq!(atime, old_atime, "-m must not change atime");
		assert_eq!(mtime, unix_time(981_173_106));
	}

	#[test]
	fn shell_timezone_controls_date_and_timestamp_parsing() {
		let (_dir, root) = canonical_tempdir();
		let (code, capture) = run_with_tz(&root, &["-d", "2001-02-03", "date"], "Asia/Tokyo");
		assert_eq!(code, 0);
		assert_eq!(capture.err(), "");
		assert_eq!(unix_seconds(times_of(&root.join("date")).1), 981_126_000);

		let (code, capture) =
			run_with_tz(&root, &["-t", "200102030405.06", "stamp"], "Asia/Tokyo");
		assert_eq!(code, 0);
		assert_eq!(capture.err(), "");
		assert_eq!(unix_seconds(times_of(&root.join("stamp")).1), 981_140_706);
	}

	/// `EPERM` prints the OS's text, `Operation not permitted`, as GNU's
	/// `touch` does, not `EACCES`'s `Permission denied`, though Rust's
	/// `ErrorKind` for both is `PermissionDenied`. Explicit times on a file
	/// another user owns need `CAP_FOWNER`, and `utimensat` refuses them with
	/// `EPERM`. As root, the test takes `nobody`'s file system user ID on its
	/// own thread around the run with [`AsNobody`](crate::host::AsNobody),
	/// which also clears `CAP_FOWNER` from that thread's effective set and
	/// gives both back when dropped; `-h` makes `touch` set the times by
	/// path, with `utimensat` on this thread. It returns early where the
	/// thread cannot take another file system user ID: in a process that is
	/// not root, or where `setfsuid` does not take.
	#[cfg(target_os = "linux")]
	#[test]
	fn eperm_from_utimensat_is_operation_not_permitted() {
		use std::os::unix::fs::PermissionsExt as _;

		let (_dir, root) = canonical_tempdir();
		// `nobody` must reach the file for its times to be refused.
		fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
		fs::write(root.join("f"), b"x").unwrap();
		let Some(nobody) = crate::host::AsNobody::new() else { return };
		let (code, capture) = run_util::<Touch>(&["-h", "-d", "@0", "f"], "", &root);
		drop(nobody);
		let err = capture.err();
		assert_eq!((code, err.as_str()), (1, "touch: setting times of 'f': Operation not permitted\n"));
	}

	#[test]
	fn missing_operand_is_usage_error() {
		let (code, capture) = run_util::<Touch>(&[], "", ".");
		assert_eq!(code, 1);
		assert_eq!(capture.out(), "");
		assert!(capture.err().contains("missing file operand"));
		assert!(capture.err().contains("Try 'touch --help'"));
	}

	#[test]
	fn help_renders_to_stdout() {
		let (code, capture) = run_util::<Touch>(&["--help"], "", ".");
		assert_eq!(code, 0);
		assert!(capture.out().contains("Usage:"));
		assert!(capture.out().contains("access and modification times"));
		assert_eq!(capture.err(), "");
	}

	#[test]
	fn time_word_and_flags_select_change_times() {
		assert_eq!(
			ChangeTimes::Both,
			determine_atime_mtime_change(&uu_app().try_get_matches_from(["touch", "f"]).unwrap())
		);
		assert_eq!(
			ChangeTimes::Both,
			determine_atime_mtime_change(
				&uu_app()
					.try_get_matches_from(["touch", "-a", "-m", "--time", "modify", "f"])
					.unwrap()
			)
		);
		assert_eq!(
			ChangeTimes::AtimeOnly,
			determine_atime_mtime_change(
				&uu_app()
					.try_get_matches_from(["touch", "--time", "access", "f"])
					.unwrap()
			)
		);
		assert_eq!(
			ChangeTimes::MtimeOnly,
			determine_atime_mtime_change(
				&uu_app().try_get_matches_from(["touch", "-m", "f"]).unwrap()
			)
		);
	}

	#[test]
	fn cancellation_stops_before_touching_remaining_files() {
		use std::{
			sync::atomic::{AtomicBool, Ordering},
			time::Duration,
		};

		let (_dir, root) = canonical_tempdir();
		let old = UNIX_EPOCH + Duration::from_secs(1_000_000_000);
		let names: Vec<String> = (0..500).map(|i| format!("f{i:03}")).collect();
		for name in &names {
			let file = fs::File::create(root.join(name)).unwrap();
			file.set_modified(old).unwrap();
		}
		let first = root.join(&names[0]);
		let last = root.join(&names[names.len() - 1]);
		let (mut host, _capture) = Host::for_test(Touch::NAME, "", &root);
		let cancel = host.cancel_flag_for_test();
		let done = AtomicBool::new(false);
		let argv: Vec<String> = std::iter::once("touch".to_owned())
			.chain(names.iter().cloned())
			.collect();
		let cmd = <Touch as clap::Parser>::try_parse_from(argv).unwrap();

		let code = std::thread::scope(|scope| {
			scope.spawn(|| {
				while fs::metadata(&first)
					.and_then(|m| m.modified())
					.is_ok_and(|mtime| mtime == old)
					&& !done.load(Ordering::Relaxed)
				{}
				cancel.store(true, Ordering::Relaxed);
			});
			let code = cmd.run(&mut host);
			done.store(true, Ordering::Relaxed);
			code
		});

		assert_eq!(code, crate::host::INTERRUPTED_EXIT_CODE);
		assert_eq!(fs::metadata(&last).unwrap().modified().unwrap(), old);
	}
}
