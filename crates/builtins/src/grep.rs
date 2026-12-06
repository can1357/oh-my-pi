//! `grep` builtin implemented on top of the ripgrep libraries.
//!
//! Matching uses `grep-regex`/`grep-searcher`; recursive searches walk
//! through `omp-xfs` and search the files inline, moving to parallel
//! workers once the search runs long, printing files in path order. Also hosts
//! the plumbing `rg` shares with it: exit status, record layout, and the
//! line-length bound.


use std::{
	ffi::{OsStr, OsString},
	fmt,
	io::{self, SeekFrom, Write},
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use clap::{ArgMatches, CommandFactory, FromArgMatches, Parser, ValueEnum, parser::ValueSource};
use globset::{Glob, GlobMatcher};
use grep_matcher::{ByteSet, LineMatchKind, LineTerminator, Matcher, NoCaptures, NoError};
use omp_xfs::grep::pcre::{RegexMatcher as PcreMatcher, RegexMatcherBuilder as PcreMatcherBuilder};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{Searcher, SearcherBuilder, Sink, SinkContext, SinkFinish, SinkMatch};
use omp_xfs::{
	FileType,
	exec,
	fs::FileOpener,
	grep::pcre2_jit_enabled,
	walk,
};
use regex_automata::{
	MatchKind,
	Span,
	meta,
	nfa::thompson::{self, State},
	util::{
		look::{Look, LookMatcher},
		pool::Pool,
		prefilter::Prefilter,
		primitives::StateID,
		syntax,
	},
};
use regex_syntax::{
	hir::{self, Hir, HirKind},
	is_word_character,
};
use crate::bre;
use crate::host::{AsyncUtility, Host, StdoutFile, StreamWriter, strip_errno};
use crate::locale;
use crate::root_guard;
use crate::stdio;

/// `grep`'s spelling of the [`root_guard`] escape hatch; it has no depth cap.
const ROOT_FLAGS: root_guard::Flags = root_guard::Flags { allow: "--allow-root", depth: None };

/// Exit status of a `grep` or `rg` run: 0 when a line was selected, 1 when
/// none was, 2 on any error, except that under `-q` a match outranks errors.
pub(crate) const fn exit_status(quiet: bool, any_match: bool, had_error: bool) -> i32 {
	if quiet && any_match {
		0
	} else if had_error {
		2
	} else if any_match {
		0
	} else {
		1
	}
}

/// How `grep` and `rg` lay out the file name and record ends they print.
#[derive(Clone, Copy)]
pub(crate) struct RecordFormat {
	/// Byte printed in place of each `/` in a path (`rg --path-separator`).
	/// On Windows `\` is rewritten too, so displayed paths stay uniform.
	pub path_separator: Option<u8>,
	/// End a printed path with NUL instead of its separator or terminator
	/// (`grep -Z`, `rg -0`).
	pub null_paths:     bool,
	/// Ends each line record (a matched or context line, an `-o` match): `\n`,
	/// or NUL under `grep -z` and `rg --null-data`.
	pub terminator:     u8,
	/// Ends each file-name or count record (`-c`, `-l`, `-L`, `rg --files`):
	/// `\n`, or NUL in an `rg --null-data` search, as in ripgrep. GNU grep ends
	/// them with `\n` under `-z`, and ripgrep its `--files` paths under
	/// `--null-data`.
	pub summary_term:   u8,
}

impl RecordFormat {
	fn write_path<W: Write + ?Sized>(&self, out: &mut W, path: &[u8]) -> io::Result<()> {
		let Some(separator) = self.path_separator else {
			return out.write_all(path);
		};
		let mut rest = path;
		while let Some(pos) = rest
			.iter()
			.position(|&byte| byte == b'/' || (cfg!(windows) && byte == b'\\'))
		{
			out.write_all(&rest[..pos])?;
			out.write_all(&[separator])?;
			rest = &rest[pos + 1..];
		}
		out.write_all(rest)
	}

	/// Writes the `PATH:LINE:COLUMN:OFFSET:` prefix of a line record, skipping
	/// absent fields; under `null_paths` NUL replaces the separator after the
	/// path. Returns whether any field was written.
	pub fn write_prefix<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
		line_number: Option<u64>,
		column: Option<usize>,
		byte_offset: Option<u64>,
		separator: u8,
	) -> io::Result<bool> {
		if let Some(path) = path {
			self.write_path(out, path)?;
			out.write_all(&[if self.null_paths { b'\0' } else { separator }])?;
		}
		if let Some(number) = line_number {
			out.write_all(number.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		if let Some(column) = column {
			out.write_all(column.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		if let Some(offset) = byte_offset {
			out.write_all(offset.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
			out.write_all(&[separator])?;
		}
		Ok(path.is_some() || line_number.is_some() || column.is_some() || byte_offset.is_some())
	}

	/// Writes a file-name record (`-l`, `-L`, `rg --files`): the path ended
	/// by NUL under `null_paths`, else by `summary_term`. An unnamed input
	/// prints only `summary_term`, and nothing under `null_paths`.
	pub fn write_path_record<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
	) -> io::Result<()> {
		match path {
			Some(path) => {
				self.write_path(out, path)?;
				out.write_all(&[if self.null_paths { b'\0' } else { self.summary_term }])
			},
			None if self.null_paths => Ok(()),
			None => out.write_all(&[self.summary_term]),
		}
	}

	/// Writes a `-c` record: the optional `PATH:` prefix, then `count`, ended
	/// by `summary_term`.
	pub fn write_count_record<W: Write + ?Sized>(
		&self,
		out: &mut W,
		path: Option<&[u8]>,
		count: u64,
	) -> io::Result<()> {
		self.write_prefix(out, path, None, None, None, b':')?;
		out.write_all(count.format_into(&mut fmt::NumBuffer::new()).as_bytes())?;
		out.write_all(&[self.summary_term])
	}
}

/// Calls `visit` with each non-empty match in `line`, left to right as `-o`
/// prints them, plus its absolute byte offset given the line's `line_offset`.
/// The matcher's own iteration lets it read the line once for all matches.
pub(crate) fn for_each_nonempty_match<M: Matcher>(
	matcher: &M,
	line: &[u8],
	line_offset: u64,
	mut visit: impl FnMut(grep_matcher::Match, u64) -> io::Result<()>,
) -> io::Result<()> {
	matcher
		.try_find_iter_at(line, 0, |found| -> io::Result<bool> {
			if found.is_empty() {
				return Ok(true);
			}
			let match_offset = line_offset.saturating_add(
				u64::try_from(found.start()).map_err(|error| io::Error::other(error.to_string()))?,
			);
			visit(found, match_offset)?;
			Ok(true)
		})
		.map_err(|error| io::Error::other(error.to_string()))?
}

#[derive(Parser, Debug)]
#[command(
	name = "grep",
	version = concat!("grep (pi-uu-grep) ", env!("CARGO_PKG_VERSION")),
	about = "Search for PATTERN in each FILE or standard input.",
	disable_help_flag = true,
	disable_version_flag = true,
	args_override_self = true
)]
struct GrepArgs {
	/// Use PATTERN for matching (may be repeated; all patterns are OR-ed).
	#[arg(short = 'e', long = "regexp", value_name = "PATTERN", allow_hyphen_values = true)]
	patterns: Vec<String>,

	/// Read patterns from FILE, one per line.
	#[arg(short = 'f', long = "file", value_name = "FILE")]
	pattern_files: Vec<OsString>,

	/// Interpret PATTERN as a strict extended regular expression.
	#[arg(short = 'E', long = "extended-regexp")]
	extended: bool,

	/// Interpret PATTERN using the default basic-compatible mode.
	#[arg(short = 'G', long = "basic-regexp")]
	basic: bool,

	/// Interpret PATTERN as a fixed string.
	#[arg(short = 'F', long = "fixed-strings")]
	fixed: bool,

	/// Interpret PATTERN as a Perl-compatible regular expression.
	#[arg(short = 'P', long = "perl-regexp")]
	perl: bool,

	/// Ignore case distinctions in patterns and data.
	#[arg(short = 'i', short_alias = 'y', long = "ignore-case")]
	ignore_case: bool,

	/// Restore case-sensitive matching after an earlier -i.
	#[arg(long = "no-ignore-case")]
	no_ignore_case: bool,

	/// Select non-matching lines.
	#[arg(short = 'v', long = "invert-match")]
	invert: bool,

	/// Match only whole words.
	#[arg(short = 'w', long = "word-regexp")]
	word: bool,

	/// Match only whole lines.
	#[arg(short = 'x', long = "line-regexp")]
	line_regexp: bool,

	/// Print only a count of selected lines per FILE.
	#[arg(short = 'c', long = "count")]
	count: bool,

	/// Print only the names of FILEs with at least one selected line.
	#[arg(short = 'l', long = "files-with-matches")]
	files_with_matches: bool,

	/// Print only the names of FILEs with no selected lines.
	#[arg(short = 'L', long = "files-without-match")]
	files_without_match: bool,

	/// Stop after NUM selected lines in each input.
	#[arg(short = 'm', long = "max-count", value_name = "NUM", allow_hyphen_values = true)]
	max_count: Option<i64>,

	/// Print only the matched non-empty parts of selected lines.
	#[arg(short = 'o', long = "only-matching")]
	only_matching: bool,

	/// Quiet; suppress normal output and stop after the first selected line.
	#[arg(short = 'q', long = "quiet", visible_alias = "silent")]
	quiet: bool,

	/// Suppress error messages about nonexistent or unreadable files.
	#[arg(short = 's', long = "no-messages")]
	no_messages: bool,

	/// Prefix output with the zero-based byte offset.
	#[arg(short = 'b', long = "byte-offset")]
	byte_offset: bool,

	/// Always print the file name with output lines.
	#[arg(short = 'H', long = "with-filename")]
	with_filename: bool,

	/// Never print the file name with output lines.
	#[arg(short = 'h', long = "no-filename")]
	no_filename: bool,

	/// Use LABEL as the displayed name for standard input.
	#[arg(long = "label", value_name = "LABEL")]
	label: Option<OsString>,

	/// Prefix each output line with its one-based line number.
	#[arg(short = 'n', long = "line-number")]
	line_number: bool,

	/// Align line content on a tab stop after output prefixes.
	#[arg(short = 'T', long = "initial-tab")]
	initial_tab: bool,

	/// Write NUL instead of the separator following a file name.
	#[arg(short = 'Z', long = "null")]
	null_paths: bool,

	/// Print NUM lines of trailing context after selected lines.
	#[arg(short = 'A', long = "after-context", value_name = "NUM")]
	after_context: Option<usize>,

	/// Print NUM lines of leading context before selected lines.
	#[arg(short = 'B', long = "before-context", value_name = "NUM")]
	before_context: Option<usize>,

	/// Print NUM lines of leading and trailing context.
	#[arg(short = 'C', long = "context", value_name = "NUM")]
	context: Option<usize>,

	/// Print STRING between non-adjacent groups of context lines.
	#[arg(long = "group-separator", value_name = "STRING")]
	group_separator: Option<String>,

	/// Do not print a separator between context groups.
	#[arg(long = "no-group-separator")]
	no_group_separator: bool,

	/// Process binary input as text.
	#[arg(short = 'a', long = "text")]
	text: bool,

	/// Treat binary input as having no selected lines.
	#[arg(short = 'I')]
	binary_without_match: bool,

	/// Choose how binary input is searched.
	#[arg(long = "binary-files", value_name = "TYPE")]
	binary_files: Option<BinaryFiles>,

	/// Choose how device, FIFO, and socket operands are handled.
	#[arg(short = 'D', long = "devices", value_name = "ACTION")]
	devices: Option<DeviceAction>,

	/// Choose how directory operands are handled.
	#[arg(short = 'd', long = "directories", value_name = "ACTION")]
	directories: Option<DirectoryAction>,

	/// Search files matching GLOB.
	#[arg(long = "include", value_name = "GLOB")]
	include: Vec<String>,

	/// Skip files matching GLOB.
	#[arg(long = "exclude", value_name = "GLOB")]
	exclude: Vec<String>,

	/// Read file exclusion globs from FILE.
	#[arg(long = "exclude-from", value_name = "FILE")]
	exclude_from: Vec<OsString>,

	/// Skip directories matching GLOB during recursive searches.
	#[arg(long = "exclude-dir", value_name = "GLOB")]
	exclude_dir: Vec<String>,

	/// Search directories matching GLOB during recursive searches.
	#[arg(long = "include-dir", value_name = "GLOB")]
	include_dir: Vec<String>,

	/// Recursively search each directory operand.
	#[arg(short = 'r', long = "recursive")]
	recursive: bool,

	/// Recursively search and follow every symbolic link.
	#[arg(short = 'R', long = "dereference-recursive")]
	dereference_recursive: bool,

	/// Permit a recursive search of a filesystem root such as /.
	#[arg(long = "allow-root")]
	allow_root: bool,

	/// Follow symbolic links named as command-line operands.
	#[arg(short = 'O')]
	follow_command_line: bool,

	/// Do not follow symbolic links during recursive searches.
	#[arg(short = 'p')]
	no_follow: bool,

	/// Follow every symbolic link during recursive searches.
	#[arg(short = 'S')]
	follow_all: bool,

	/// Flush standard output after each output record.
	#[arg(long = "line-buffered")]
	line_buffered: bool,

	/// Use binary I/O where the platform distinguishes it.
	#[allow(dead_code, reason = "the host always reads raw bytes")]
	#[arg(short = 'U', long = "binary")]
	binary_io: bool,

	/// Treat NUL rather than newline as the input and output record delimiter.
	#[arg(short = 'z', long = "null-data")]
	null_data: bool,

	/// Request memory-mapped input where supported.
	#[allow(dead_code, reason = "accepted BSD grep compatibility option")]
	#[arg(long = "mmap")]
	mmap: bool,

	/// Accepted compatibility option with no effect.
	#[allow(dead_code, reason = "accepted GNU grep compatibility option")]
	#[arg(short = 'u')]
	unix_byte_offsets: bool,

	/// Print a help message.
	#[allow(dead_code, reason = "clap consumes help before options are inspected")]
	#[arg(long = "help", action = clap::ArgAction::Help)]
	help: Option<bool>,

	/// Print version information.
	#[allow(dead_code, reason = "clap consumes version before options are inspected")]
	#[arg(short = 'V', long = "version", action = clap::ArgAction::Version)]
	version: Option<bool>,

	/// Accept color configuration without injecting ANSI into redirected output.
	#[allow(dead_code, reason = "color is intentionally disabled for builtin output")]
	#[arg(
		long = "color",
		alias = "colour",
		value_name = "WHEN",
		num_args = 0..=1,
		require_equals = true,
		default_missing_value = "auto",
	)]
	color: Option<String>,

	/// PATTERN followed by FILEs (PATTERN is omitted with -e or -f).
	#[arg(value_name = "ARGS")]
	args: Vec<OsString>,

	/// Per-invocation compiler budget for testing bounded-primary error propagation.
	#[cfg(test)]
	#[arg(skip)]
	auxiliary_size_limit: Option<usize>,
}

/// Parsed GNU `grep` invocation, including option occurrence order.
pub(crate) struct Grep {
	cli: GrepArgs,
	matches: ArgMatches,
}

impl CommandFactory for Grep {
	fn command() -> clap::Command { GrepArgs::command() }
	fn command_for_update() -> clap::Command { GrepArgs::command_for_update() }
}

impl FromArgMatches for Grep {
	fn from_arg_matches(matches: &ArgMatches) -> Result<Self, clap::Error> {
		Ok(Self { cli: GrepArgs::from_arg_matches(matches)?, matches: matches.clone() })
	}
	fn update_from_arg_matches(&mut self, matches: &ArgMatches) -> Result<(), clap::Error> {
		self.cli.update_from_arg_matches(matches)?;
		self.matches = matches.clone();
		Ok(())
	}
}

impl Parser for Grep {}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum BinaryFiles {
	Binary,
	Text,
	WithoutMatch,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum DeviceAction {
	Read,
	Skip,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum DirectoryAction {
	Read,
	Skip,
	Recurse,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MatchMode {
	Default,
	Extended,
	Fixed,
	Perl,
}

/// Resolved, flag-free options shared with the search [`Sink`].
#[derive(Clone)]
struct Options {
	line_number:         bool,
	byte_offset:         bool,
	count:               bool,
	files_with_matches:  bool,
	files_without_match: bool,
	only_matching:       bool,
	max_count:           Option<u64>,
	before:              usize,
	after:               usize,
	no_messages:         bool,
	quiet:               bool,
	prefix_filename:     bool,
	initial_tab:         bool,
	record:              RecordFormat,
	group_separator:     Option<Vec<u8>>,
	/// An explicit `-A0`/`-B0`/`-C0`: GNU still separates non-adjacent
	/// matches, which the searcher only does for nonzero context.
	zero_context_groups: bool,
	/// A context option was given (a count of 0 too, and beside `-o`): as in
	/// GNU grep, the first group of lines of an input follows the group
	/// separator when an earlier input selected a line or started a group of
	/// lines (under `-I`, a file can print lines and then be skipped as binary).
	separate_inputs:     bool,
	line_buffered:       bool,
	binary_files:        BinaryFiles,
	/// Whether an input that is the file stdout lands in is refused; see
	/// [`Grep::run`].
	refuse_output_file:  bool,
}

impl Options {
	/// Writes the group separator and a newline after it, and returns whether
	/// there is a separator (none under `--no-group-separator`). The sink and
	/// [`FileSearch::publish`] both write it through here.
	fn write_group_separator(&self, out: &mut impl Write) -> io::Result<bool> {
		let Some(separator) = &self.group_separator else {
			return Ok(false);
		};
		out.write_all(separator)?;
		// GNU grep ends the separator with a newline under `-z` too, where
		// the records it separates end with NUL.
		out.write_all(b"\n")?;
		Ok(true)
	}
}

#[derive(Clone)]
struct PathRule {
	include: bool,
	matcher: GlobMatcher,
}

struct RuleSpec {
	index:   usize,
	include: bool,
	pattern: String,
}

#[derive(Clone, Default)]
struct PathRules {
	files: Vec<PathRule>,
	dirs:  Vec<PathRule>,
}

impl PathRules {
	fn allows_file(&self, path: &Path) -> bool {
		Self::allows(&self.files, path)
	}

	fn allows_dir(&self, path: &Path) -> bool {
		Self::allows(&self.dirs, path)
	}

	fn allows(rules: &[PathRule], path: &Path) -> bool {
		let mut allowed = rules.first().is_none_or(|first| !first.include);
		for rule in rules {
			if path_suffix_matches(&rule.matcher, path) {
				allowed = rule.include;
			}
		}
		allowed
	}
}

fn path_suffix_matches(matcher: &GlobMatcher, path: &Path) -> bool {
	let mut components = path.components();
	loop {
		let suffix = components.as_path();
		if suffix.is_empty() {
			return false;
		}
		if matcher.is_match(suffix) {
			return true;
		}
		if components.next().is_none() {
			return false;
		}
	}
}

fn last_index(matches: &ArgMatches, id: &str) -> Option<usize> {
	if matches.value_source(id) != Some(ValueSource::CommandLine) {
		return None;
	}
	matches.indices_of(id).and_then(|indices| indices.max())
}

fn choose_latest<T>(selected: &mut (usize, T), index: Option<usize>, value: T) {
	if let Some(index) = index
		&& index >= selected.0
	{
		*selected = (index, value);
	}
}

fn resolve_match_mode(matches: &ArgMatches) -> MatchMode {
	let mut selected = (0, MatchMode::Default);
	choose_latest(&mut selected, last_index(matches, "basic"), MatchMode::Default);
	choose_latest(&mut selected, last_index(matches, "extended"), MatchMode::Extended);
	choose_latest(&mut selected, last_index(matches, "fixed"), MatchMode::Fixed);
	choose_latest(&mut selected, last_index(matches, "perl"), MatchMode::Perl);
	selected.1
}

fn resolve_ignore_case(matches: &ArgMatches) -> bool {
	let mut selected = (0, false);
	choose_latest(&mut selected, last_index(matches, "ignore_case"), true);
	choose_latest(&mut selected, last_index(matches, "no_ignore_case"), false);
	selected.1
}

fn resolve_filename_prefix(matches: &ArgMatches) -> Option<bool> {
	let mut selected = (0, None);
	choose_latest(&mut selected, last_index(matches, "with_filename"), Some(true));
	choose_latest(&mut selected, last_index(matches, "no_filename"), Some(false));
	selected.1
}

fn resolve_file_list_modes(matches: &ArgMatches) -> (bool, bool) {
	let mut selected = (0, None);
	choose_latest(&mut selected, last_index(matches, "files_with_matches"), Some(true));
	choose_latest(&mut selected, last_index(matches, "files_without_match"), Some(false));
	match selected.1 {
		Some(true) => (true, false),
		Some(false) => (false, true),
		None => (false, false),
	}
}

/// The last-given before and after context, or `None` when no context option
/// was given.
fn resolve_context(cli: &GrepArgs, matches: &ArgMatches) -> Option<(usize, usize)> {
	let mut events = Vec::with_capacity(3);
	if let (Some(index), Some(value)) = (last_index(matches, "after_context"), cli.after_context) {
		events.push((index, false, value));
	}
	if let (Some(index), Some(value)) = (last_index(matches, "before_context"), cli.before_context) {
		events.push((index, true, value));
	}
	if let (Some(index), Some(value)) = (last_index(matches, "context"), cli.context) {
		events.push((index, false, value));
		events.push((index, true, value));
	}
	if events.is_empty() {
		return None;
	}
	events.sort_unstable_by_key(|event| event.0);

	let mut before = 0;
	let mut after = 0;
	for (_, is_before, value) in events {
		if is_before {
			before = value;
		} else {
			after = value;
		}
	}
	Some((before, after))
}

fn resolve_group_separator(cli: &GrepArgs, matches: &ArgMatches) -> Option<Vec<u8>> {
	let mut selected = (0, Some(b"--".to_vec()));
	if let Some(separator) = &cli.group_separator {
		choose_latest(
			&mut selected,
			last_index(matches, "group_separator"),
			Some(separator.as_bytes().to_vec()),
		);
	}
	choose_latest(&mut selected, last_index(matches, "no_group_separator"), None);
	selected.1
}

fn resolve_directory_action(cli: &GrepArgs, matches: &ArgMatches) -> DirectoryAction {
	let mut selected = (0, DirectoryAction::Read);
	choose_latest(&mut selected, last_index(matches, "recursive"), DirectoryAction::Recurse);
	choose_latest(
		&mut selected,
		last_index(matches, "dereference_recursive"),
		DirectoryAction::Recurse,
	);
	if let Some(action) = cli.directories {
		choose_latest(&mut selected, last_index(matches, "directories"), action);
	}
	selected.1
}

/// Whether a recursive search follows symbolic links met below its operands
/// (`-R`, `-S`); a directory operand that is itself a link is always followed.
fn resolve_follow_links(cli: &GrepArgs, matches: &ArgMatches) -> bool {
	let mut selected = (0, false);
	choose_latest(&mut selected, last_index(matches, "recursive"), false);
	choose_latest(&mut selected, last_index(matches, "dereference_recursive"), true);
	if cli.directories == Some(DirectoryAction::Recurse) {
		choose_latest(&mut selected, last_index(matches, "directories"), false);
	}
	choose_latest(&mut selected, last_index(matches, "follow_command_line"), false);
	choose_latest(&mut selected, last_index(matches, "no_follow"), false);
	choose_latest(&mut selected, last_index(matches, "follow_all"), true);
	selected.1
}

fn resolve_binary_files(cli: &GrepArgs, matches: &ArgMatches) -> BinaryFiles {
	let mut selected = (0, BinaryFiles::Binary);
	choose_latest(&mut selected, last_index(matches, "text"), BinaryFiles::Text);
	choose_latest(
		&mut selected,
		last_index(matches, "binary_without_match"),
		BinaryFiles::WithoutMatch,
	);
	if let Some(mode) = cli.binary_files {
		choose_latest(&mut selected, last_index(matches, "binary_files"), mode);
	}
	selected.1
}

fn resolve_max_count(cli: &GrepArgs) -> Result<Option<u64>, String> {
	match cli.max_count {
		None | Some(-1) => Ok(None),
		Some(value) if value >= 0 => u64::try_from(value)
			.map(Some)
			.map_err(|_| format!("invalid max count: {value}")),
		Some(value) => Err(format!("invalid max count: {value}")),
	}
}

fn option_takes_next_value(arg: &str) -> bool {
	matches!(arg, "-e" | "-f" | "-m" | "-A" | "-B" | "-C" | "-D" | "-d"
		| "--regexp" | "--file" | "--max-count" | "--after-context" | "--before-context"
		| "--context" | "--label" | "--group-separator" | "--binary-files" | "--devices"
		| "--directories" | "--include" | "--exclude" | "--exclude-from" | "--exclude-dir"
		| "--include-dir")
}

fn normalize_context_args(argv: Vec<OsString>) -> Vec<OsString> {
	let mut normalized = Vec::with_capacity(argv.len());
	let mut literal = false;
	let mut value_pending = false;
	for (index, arg) in argv.into_iter().enumerate() {
		if index == 0 || literal || value_pending {
			value_pending = false;
			normalized.push(arg);
			continue;
		}
		let Some(text) = arg.to_str() else { normalized.push(arg); continue };
		if text == "--" { literal = true; normalized.push(arg); continue }
		if let Some(digits) = text.strip_prefix('-')
			&& !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
		{
			normalized.push(OsString::from(format!("--context={digits}")));
			continue;
		}
		value_pending = option_takes_next_value(text);
		normalized.push(arg);
	}
	normalized
}

/// Build a matcher, falling back to a literal match for a pattern whose
/// back-reference the engine cannot run. Any other refusal is an error: the
/// BRE translation has already rejected malformed patterns.
///
/// `fallbacks` supplies the text to escape when the corresponding entry of
/// `patterns` will not compile. The two differ for a BRE, where `patterns`
/// holds the translated form: a back-reference cannot be compiled by
/// `grep-regex` at all, and escaping the TRANSLATION would make `\(a\)\1`
/// match the text `(a)\1` rather than the bytes the user typed. The literal
/// fallback must reproduce the user's pattern, which is what it did before the
/// translation step existed. `utf8` is the locale's, as for [`for_locale`].
/// Returns the patterns that compiled instead of `patterns` when any fell
/// back.
fn build_default_matcher<P: AsRef<str>, F: AsRef<str>>(
	builder: &RegexMatcherBuilder,
	patterns: &[P],
	fallbacks: &[F],
	utf8: bool,
) -> Result<(RegexMatcher, Option<Vec<String>>), String> {
	debug_assert_eq!(patterns.len(), fallbacks.len());
	let error = match builder.build_many(patterns) {
		Ok(matcher) => return Ok((matcher, None)),
		// Every pattern parsed, so none falls back, and built again they are
		// no smaller.
		Err(error) if exceeds_size_limit(&error) => return Err(engine_error_message(&error)),
		Err(error) => error,
	};
	let sanitized: Vec<String> = patterns
		.iter()
		.zip(fallbacks.iter())
		.map(|(pattern, fallback)| {
			let pattern = pattern.as_ref();
			match builder.build(pattern) {
				Ok(_) => Ok(pattern.to_owned()),
				Err(_) if has_backreference(pattern) => {
					Ok(for_locale(regex::escape(fallback.as_ref()), utf8))
				},
				Err(error) => Err(engine_error_message(&error)),
			}
		})
		.collect::<Result<_, _>>()?;
	builder
		.build_many(&sanitized)
		.map(|matcher| (matcher, Some(sanitized)))
		.map_err(|_| engine_error_message(&error))
}

/// Whether a translated pattern holds a `\1`-`\9` back-reference.
fn has_backreference(pattern: &str) -> bool {
	let mut chars = pattern.chars();
	while let Some(c) = chars.next() {
		if c == '\\' && chars.next().is_some_and(|next| matches!(next, '1'..='9')) {
			return true;
		}
	}
	false
}

/// Whether the engine refused a program bigger than its size limit, which
/// `grep-regex` reports in a line of its own, never with a pattern's text.
fn exceeds_size_limit(error: &grep_regex::Error) -> bool {
	error.to_string().starts_with("compiled regex exceeds size limit")
}

/// The final non-empty line of a regex-engine error, without its `"error: "` prefix.
fn engine_error_line(text: &str) -> &str {
	let line = text.lines().map(str::trim).rfind(|line| !line.is_empty()).unwrap_or_default();
	line.strip_prefix("error: ").unwrap_or(line)
}

/// One line for an error the regex engine raised after translation: GNU's
/// wording where glibc has a counterpart, else the engine's own final line,
/// never its multi-line excerpt of the internal `(?:…)` wrapper.
fn engine_error_message(error: &grep_regex::Error) -> String {
	let text = error.to_string();
	let line = engine_error_line(&text);
	if line.starts_with("invalid character class range") {
		bre::BreError::InvalidCharacterRange.gnu_message().to_owned()
	} else if line.contains("size limit") {
		bre::BreError::IntervalTooBig.gnu_message().to_owned()
	} else {
		line.to_owned()
	}
}

/// `pattern`, written in the regex crate's syntax, for a matcher built with
/// Unicode on where `utf8`, else off. With Unicode off (the C locale, where
/// each byte is a character) each character outside ASCII is written as the
/// `\x` escapes of its UTF-8 bytes, which the regex crate then reads as those
/// bytes: `é*` repeats its last byte and `[é]` holds either byte, as GNU grep
/// reads them. A character after a backslash is left for the regex crate to
/// refuse, as before.
fn for_locale(pattern: String, utf8: bool) -> String {
	use std::fmt::Write as _;

	if utf8 || pattern.is_ascii() {
		return pattern;
	}
	let mut written = String::with_capacity(pattern.len() * 4);
	let mut escaped = false;
	for c in pattern.chars() {
		if c.is_ascii() || escaped {
			written.push(c);
		} else {
			for byte in c.encode_utf8(&mut [0; 4]).bytes() {
				let _ = write!(written, r"\x{byte:02X}");
			}
		}
		escaped = c == '\\' && !escaped;
	}
	written
}

/// The primary matcher's NFA size limit, matching `grep-regex`'s default.
const ENGINE_SIZE_LIMIT: usize = 100 << 20;

/// The primary matcher's AST nesting limit, matching `grep-regex`'s default.
const ENGINE_NEST_LIMIT: u32 = 250;

/// The nesting limit for [`LongestWord`] and [`ByteWords`]: wrapping the
/// primary's `(?:p1)|(?:p2)` alternation in a non-capturing group inside a
/// concatenation adds two AST levels.
const WRAPPED_NEST_LIMIT: u32 = ENGINE_NEST_LIMIT + 2;

/// The most memory, in bytes, that each automaton the engine compiles from
/// the patterns of one search (`-e` and `-f` together) may take while they
/// hold the letter classes of a UTF-8 locale (see
/// [`bre::utf8_letter_classes`]); the engine's own limit is [`ENGINE_SIZE_LIMIT`]. Each
/// such class compiles to tens of KiB, where an ASCII one takes tens of
/// bytes, and every copy a repeat makes counts in full, so a pattern that
/// repeats one built slowly: `[[:alpha:]]\{1,2000\}` took 0.7 s, and
/// `\{1,5000\}` passed the engine's limit after 1.9 s. The bound admits 42
/// copies of `[[:alpha:]]` or `[[:alnum:]]`, 74 of `[[:lower:]]` and 77 of
/// `[[:upper:]]` (42 of each under `-i`), built within 10 ms; a bigger build
/// stops at the bound as soon, and every pattern of the search is built with
/// the engine's ASCII classes, as before.
const UTF8_CLASSES_SIZE_LIMIT: usize = 2 << 20;

/// Joins `patterns` as a single non-capturing alternation, matching `grep-regex`.
fn alternation_pattern<P: AsRef<str>>(patterns: &[P]) -> String {
	patterns.iter().map(|pattern| format!("(?:{})", pattern.as_ref())).collect::<Vec<_>>().join("|")
}

/// `patterns`, translated to the engine's syntax, with the letter classes of
/// a UTF-8 locale, or `None` where that changes none of them.
fn utf8_letter_patterns<P: AsRef<str>>(patterns: &[P], ignore_case: bool) -> Option<Vec<String>> {
	let mut changed = false;
	let written = patterns
		.iter()
		.map(|pattern| {
			let pattern = pattern.as_ref();
			let written = bre::utf8_letter_classes(pattern.into(), ignore_case);
			changed |= written != pattern;
			written.into_owned()
		})
		.collect();
	changed.then_some(written)
}

/// `builder`, refusing a program bigger than [`UTF8_CLASSES_SIZE_LIMIT`].
fn utf8_classes_builder(builder: &RegexMatcherBuilder) -> RegexMatcherBuilder {
	let mut bounded = builder.clone();
	bounded.size_limit(UTF8_CLASSES_SIZE_LIMIT);
	bounded
}

/// The matcher a search runs: the regex crate's, or PCRE2's (`-P`).
enum GrepMatcher {
	Rust(RustMatcher),
	Pcre(PcreMatcher),
}

/// The regex crate's matcher, which reads a line that is not UTF-8 with
/// [`ByteWords`] where the patterns hold a word edge. Under `-o -w` its
/// matches on the other lines are extended by [`LongestWord`].
#[derive(Clone)]
struct RustMatcher {
	regex:   RegexMatcher,
	words:   Option<ByteWords>,
	longest: Option<LongestWord>,
}

impl RustMatcher {
	/// The [`ByteWords`] that read `haystack`, where it is not UTF-8.
	fn words_for(&self, haystack: &[u8]) -> Option<&ByteWords> {
		self.words.as_ref().filter(|_| std::str::from_utf8(haystack).is_err())
	}
}

impl Matcher for RustMatcher {
	type Captures = NoCaptures;
	type Error = NoError;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, NoError> {
		match self.words_for(haystack) {
			Some(words) => words.find_at(haystack, at),
			None => match &self.longest {
				Some(longest) => longest.find_at(haystack, at),
				None => self.regex.find_at(haystack, at),
			},
		}
	}

	fn new_captures(&self) -> Result<NoCaptures, NoError> {
		Ok(NoCaptures::new())
	}

	// Choosing a line needs only where some match ends: the first pass.
	fn shortest_match_at(&self, haystack: &[u8], at: usize) -> Result<Option<usize>, NoError> {
		match self.words_for(haystack) {
			Some(words) => Ok(words.match_end(haystack, at)),
			None => self.regex.shortest_match_at(haystack, at),
		}
	}

	// The line is checked for UTF-8 once, not again for each match.
	fn try_find_iter_at<F, E>(
		&self,
		haystack: &[u8],
		at: usize,
		matched: F,
	) -> Result<Result<(), E>, NoError>
	where
		F: FnMut(grep_matcher::Match) -> Result<bool, E>,
	{
		match self.words_for(haystack) {
			Some(words) => words.try_find_iter_at(haystack, at, matched),
			None => match &self.longest {
				Some(longest) => longest.try_find_iter_at(haystack, at, matched),
				None => self.regex.try_find_iter_at(haystack, at, matched),
			},
		}
	}

	// With `ByteWords` the searcher hands over one line at a time, so that a
	// line that is not UTF-8 is read on its own.
	fn non_matching_bytes(&self) -> Option<&ByteSet> {
		self.words.is_none().then(|| self.regex.non_matching_bytes()).flatten()
	}

	fn line_terminator(&self) -> Option<LineTerminator> {
		self.words.is_none().then(|| self.regex.line_terminator()).flatten()
	}

	fn find_candidate_line(&self, haystack: &[u8]) -> Result<Option<LineMatchKind>, NoError> {
		match self.words {
			Some(_) => Ok(self.shortest_match(haystack)?.map(LineMatchKind::Candidate)),
			None => self.regex.find_candidate_line(haystack),
		}
	}
}

/// Under `-o -w`, the regex crate's matcher with each match extended to the
/// longest word that starts where it does, as GNU grep prints it: the regex
/// crate takes the first pattern, and the first alternative, that matches
/// there (`a\|a-` on `a- b` gives `a`, GNU grep `a-`).
#[derive(Clone)]
struct LongestWord {
	regex:   RegexMatcher,
	/// The patterns between `-w`'s half edges under [`MatchKind::All`], so
	/// that a search anchored at a match's start ends at the last word there.
	longest: meta::Regex,
}

impl LongestWord {
	/// For the `compiled` patterns, read as the primary matcher `regex` reads
	/// them under its effective NFA budget `size_limit`. `Ok(None)` means no
	/// extension is needed; `Err` means the required auxiliary matcher failed
	/// to build within those limits.
	fn new<P: AsRef<str>>(
		regex: &RegexMatcher,
		compiled: &[P],
		ignore_case: bool,
		unicode: bool,
		size_limit: usize,
	) -> Result<Option<Self>, String> {
		if compiled.len() < 2 && !compiled.iter().any(|pattern| pattern.as_ref().contains(['|', '*', '+', '?', '{'])) {
			return Ok(None);
		}
		let alternation = alternation_pattern(compiled);
		// A literal prefilter would find the literals in priority order. The
		// line may not be UTF-8, as `grep-regex` allows.
		let longest = meta::Regex::builder()
			.configure(
				meta::Regex::config()
					.match_kind(MatchKind::All)
					.auto_prefilter(false)
					.utf8_empty(false)
					.nfa_size_limit(Some(size_limit)),
			)
			.syntax(syntax::Config::new().case_insensitive(ignore_case).unicode(unicode).utf8(false).nest_limit(WRAPPED_NEST_LIMIT))
			.build(&format!(r"\b{{start-half}}(?:{alternation})\b{{end-half}}"))
			.map_err(|error| match (error.size_limit(), error.syntax_error()) {
				(Some(limit), _) => format!("longest word matcher exceeds size limit of {limit} bytes"),
				(None, Some(syntax)) => format!("longest word matcher: {}", engine_error_line(&syntax.to_string())),
				(None, None) => format!("longest word matcher: {error}"),
			})?;
		Ok(Some(Self { regex: regex.clone(), longest }))
	}
}

impl Matcher for LongestWord {
	type Captures = NoCaptures;
	type Error = NoError;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, NoError> {
		let Some(found) = self.regex.find_at(haystack, at)? else {
			return Ok(None);
		};
		let input =
			regex_automata::Input::new(haystack).range(found.start()..).anchored(regex_automata::Anchored::Yes);
		Ok(Some(match self.longest.search(&input) {
			Some(last) if last.end() > found.end() => found.with_end(last.end()),
			_ => found,
		}))
	}

	fn new_captures(&self) -> Result<NoCaptures, NoError> {
		Ok(NoCaptures::new())
	}
}

/// GNU grep's word edges on a line that is not UTF-8, in a UTF-8 locale.
///
/// The regex crate takes a byte that is not UTF-8 for no word character, and
/// holds no `\B` beside one. GNU grep's `\<`, `\>`, `\b` and `\B` take such a
/// byte for the character of its value (0xFF is `ÿ`, a word character; 0x80
/// none), and `-w`'s edges take it for no word character. Such a line is
/// searched with the patterns' automaton under those readings, for GNU's
/// leftmost-longest match.
#[derive(Clone)]
struct ByteWords {
	nfa:        thompson::NFA,
	looks:      LookMatcher,
	/// The patterns with every word edge taken to hold: they match wherever
	/// the patterns can, so a line they reject has no match. `None` where
	/// they go past the regex crate's size limit; then no line is rejected.
	candidates: Option<meta::Regex>,
	/// Finds where one of the patterns' prefixes starts, where they have one:
	/// no match starts elsewhere.
	prefilter:  Option<Prefilter>,
	/// The thread lists and stack of a search, kept for the next one.
	scratch:    Arc<Pool<Scratch, ScratchFn>>,
}

/// Makes the [`Scratch`] of a [`ByteWords`] search, sized for its automaton.
type ScratchFn = Box<dyn Fn() -> Scratch + Send + Sync>;

impl ByteWords {
	/// The reading of `patterns`, compiled as the regex crate's matcher
	/// compiles them under `-w` (`word`), `-x` (`line`), `-i`, and its
	/// effective NFA budget `size_limit`. `Ok(None)` means no word edge is
	/// read; `Err` means parsing or NFA construction failed within those
	/// limits.
	fn new<P: AsRef<str>>(patterns: &[P], word: bool, line: bool, ignore_case: bool, size_limit: usize) -> Result<Option<Self>, String> {
		let word = word && !line;
		if patterns.is_empty() || !(word || patterns.iter().any(|pattern| holds_word_assertion(pattern.as_ref()))) {
			return Ok(None);
		}
		let alternation = alternation_pattern(patterns);
		let pattern = if line {
			format!("^(?:{alternation})$")
		} else if word {
			format!(r"\b{{start-half}}(?:{alternation})\b{{end-half}}")
		} else {
			alternation
		};
		let hir = syntax::parse_with(&pattern, &syntax::Config::new().case_insensitive(ignore_case).utf8(false).nest_limit(WRAPPED_NEST_LIMIT))
			.map_err(|error| format!("word matcher: {}", engine_error_line(&error.to_string())))?;
		let nfa = thompson::Compiler::new()
			.configure(thompson::Config::new().utf8(false).which_captures(thompson::WhichCaptures::None).nfa_size_limit(Some(size_limit)))
			.build_from_hir(&hir)
			.map_err(|error| match error.size_limit() {
				Some(limit) => format!("word matcher exceeds size limit of {limit} bytes"),
				None => format!("word matcher: {error}"),
			})?;
		let candidates = meta::Regex::builder()
			.configure(meta::Regex::config().utf8_empty(false).which_captures(thompson::WhichCaptures::Implicit))
			.build_from_hir(&without_word_edges(&hir))
			.ok();
		let prefilter = Prefilter::from_hir_prefix(MatchKind::LeftmostFirst, &hir);
		let states = nfa.states().len();
		let scratch: ScratchFn = Box::new(move || Scratch::new(states));
		Ok(Some(Self { nfa, looks: LookMatcher::new(), candidates, prefilter, scratch: Arc::new(Pool::new(scratch)) }))
	}

	/// The leftmost match at or after `at`, extended to the longest that
	/// starts there, as GNU grep takes it.
	fn leftmost_longest(&self, haystack: &[u8], at: usize) -> Option<grep_matcher::Match> {
		let mut scratch = self.scratch.get();
		let start = self.search(&mut scratch, haystack, at, true)?.start();
		self.search(&mut scratch, haystack, start, false)
	}

	/// The end of a match at or after `at`, not always the longest: enough to
	/// choose a line.
	fn match_end(&self, haystack: &[u8], at: usize) -> Option<usize> {
		self.search(&mut self.scratch.get(), haystack, at, true).map(|found| found.end())
	}

	/// Steps the automaton's threads together over `haystack` from `at`, each
	/// with the position its match started at. `unanchored`, a thread starts
	/// at each position until one matches, and the first match in the regex
	/// crate's priority is kept, once [`ByteWords::candidates`], where there
	/// are some, find that a match can start at or after `at`; anchored, the
	/// threads start at `at` alone and the longest match is kept.
	fn search(
		&self,
		scratch: &mut Scratch,
		haystack: &[u8],
		at: usize,
		unanchored: bool,
	) -> Option<grep_matcher::Match> {
		if unanchored
			&& self.candidates.as_ref().is_some_and(|candidates| {
				!candidates.is_match(regex_automata::Input::new(haystack).span(at..haystack.len()))
			})
		{
			return None;
		}
		let Scratch { current, next, stack } = scratch;
		current.clear();
		next.clear();
		let mut found = None;
		let mut position = at;
		while position <= haystack.len() {
			// With no thread live, the next match starts where a prefix does.
			if unanchored && found.is_none() && current.order.is_empty()
				&& let Some(prefilter) = &self.prefilter
			{
				match prefilter.find(haystack, Span::from(position..haystack.len())) {
					Some(prefix) => {
						// The states a dead thread reached here say nothing of
						// the new position.
						current.clear();
						position = prefix.start;
					},
					None => break,
				}
			}
			if position == at || (unanchored && found.is_none()) {
				if !splits_char(haystack, position) {
					self.follow(current, stack, self.nfa.start_anchored(), haystack, position, position);
				}
			} else if current.order.is_empty() {
				break;
			}
			let byte = haystack.get(position).copied();
			for &state in &current.order {
				let start = current.start[state.as_usize()];
				let target = match (self.nfa.state(state), byte) {
					(State::Match { .. }, _) => {
						found = Some(grep_matcher::Match::new(start, position));
						if unanchored {
							// The threads after this one have a lower priority.
							break;
						}
						None
					},
					(State::ByteRange { trans }, Some(byte)) => trans.matches_byte(byte).then_some(trans.next),
					(State::Sparse(sparse), Some(byte)) => sparse.matches_byte(byte),
					(State::Dense(dense), Some(byte)) => dense.matches_byte(byte),
					_ => None,
				};
				if let Some(target) = target {
					self.follow(next, stack, target, haystack, position + 1, start);
				}
			}
			std::mem::swap(current, next);
			next.clear();
			position += 1;
		}
		found
	}

	/// Adds to `threads` the states that `from` reaches at `at` without
	/// reading a byte, in priority order, for a match that started at `start`.
	/// `stack` is empty before and after.
	fn follow(
		&self,
		threads: &mut Threads,
		stack: &mut Vec<StateID>,
		from: StateID,
		haystack: &[u8],
		at: usize,
		start: usize,
	) {
		stack.push(from);
		while let Some(state) = stack.pop() {
			if !threads.visit(state, start) {
				continue;
			}
			match self.nfa.state(state) {
				State::Look { look, next } => {
					if self.holds(*look, haystack, at) {
						stack.push(*next);
					}
				},
				State::Union { alternates } => stack.extend(alternates.iter().rev()),
				State::BinaryUnion { alt1, alt2 } => stack.extend([*alt2, *alt1]),
				State::Capture { next, .. } => stack.push(*next),
				State::Fail => {},
				State::ByteRange { .. } | State::Sparse(_) | State::Dense(_) | State::Match { .. } => {
					threads.order.push(state);
				},
			}
		}
	}

	/// Whether `look` holds at `at`, its word edges read as GNU grep reads
	/// them.
	fn holds(&self, look: Look, haystack: &[u8], at: usize) -> bool {
		let assertion = |unit: Option<Result<char, u8>>| {
			unit.is_some_and(|unit| gnu_word_character(unit.unwrap_or_else(char::from)))
		};
		let edge = |unit: Option<Result<char, u8>>| unit.is_some_and(|unit| unit.is_ok_and(gnu_word_character));
		// Each side is read only where the look needs it.
		let before = || unit_before(haystack, at);
		let after = || unit_after(haystack, at);
		match look {
			Look::WordUnicode => assertion(before()) != assertion(after()),
			Look::WordUnicodeNegate => assertion(before()) == assertion(after()),
			Look::WordStartUnicode => !assertion(before()) && assertion(after()),
			Look::WordEndUnicode => assertion(before()) && !assertion(after()),
			Look::WordStartHalfUnicode => !edge(before()),
			Look::WordEndHalfUnicode => !edge(after()),
			_ => self.looks.matches(look, haystack, at),
		}
	}
}

impl Matcher for ByteWords {
	type Captures = NoCaptures;
	type Error = NoError;

	fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<grep_matcher::Match>, NoError> {
		Ok(self.leftmost_longest(haystack, at))
	}

	fn new_captures(&self) -> Result<NoCaptures, NoError> {
		Ok(NoCaptures::new())
	}
}

/// What a [`ByteWords`] search works in, kept for the next search so that
/// none allocates: the threads at this position and at the next, and the
/// stack of [`ByteWords::follow`].
struct Scratch {
	current: Threads,
	next:    Threads,
	stack:   Vec<StateID>,
}

impl Scratch {
	fn new(states: usize) -> Self {
		Self { current: Threads::new(states), next: Threads::new(states), stack: Vec::new() }
	}
}

/// The states a [`ByteWords`] search holds at one position.
struct Threads {
	/// The states that read a byte or match, in priority order.
	order:   Vec<StateID>,
	/// The states reached at this position, forgotten for the next.
	visited: Vec<StateID>,
	seen:    Vec<bool>,
	/// Where the match of each reached state started.
	start:   Vec<usize>,
}

impl Threads {
	fn new(states: usize) -> Self {
		Self { order: Vec::new(), visited: Vec::new(), seen: vec![false; states], start: vec![0; states] }
	}

	/// Marks `state` reached by a match that started at `start`; false if it
	/// was already.
	fn visit(&mut self, state: StateID, start: usize) -> bool {
		let index = state.as_usize();
		if self.seen[index] {
			return false;
		}
		self.seen[index] = true;
		self.start[index] = start;
		self.visited.push(state);
		true
	}

	fn clear(&mut self) {
		for state in self.visited.drain(..) {
			self.seen[state.as_usize()] = false;
		}
		self.order.clear();
	}
}

/// The character that ends at `at`, or the byte before `at` where that is not
/// UTF-8 (`Err`).
fn unit_before(haystack: &[u8], at: usize) -> Option<Result<char, u8>> {
	let last = *haystack[..at].last()?;
	Some((1..=at.min(4)).find_map(|len| one_char(&haystack[at - len..at])).ok_or(last))
}

/// The character that starts at `at`, or the byte at `at` where that is not
/// UTF-8 (`Err`).
fn unit_after(haystack: &[u8], at: usize) -> Option<Result<char, u8>> {
	let first = *haystack.get(at)?;
	Some((1..=(haystack.len() - at).min(4)).find_map(|len| one_char(&haystack[at..at + len])).ok_or(first))
}

/// Whether `at` falls inside the UTF-8 encoding of one character: only a
/// continuation byte can be there.
fn splits_char(haystack: &[u8], at: usize) -> bool {
	haystack.get(at).is_some_and(|byte| (0x80..0xc0).contains(byte))
		&& (at.saturating_sub(3)..at).any(|start| {
			(at - start + 1..=4).any(|len| haystack.get(start..start + len).and_then(one_char).is_some())
		})
}

/// The character `bytes` encode, where they are the UTF-8 of one.
fn one_char(bytes: &[u8]) -> Option<char> {
	let mut chars = std::str::from_utf8(bytes).ok()?.chars();
	chars.next().filter(|_| chars.next().is_none())
}

/// `expr` with each word edge taken to hold (an empty match): it matches
/// wherever `expr` can, and maybe elsewhere too.
fn without_word_edges(expr: &Hir) -> Hir {
	match expr.kind() {
		HirKind::Look(
			hir::Look::Start
			| hir::Look::End
			| hir::Look::StartLF
			| hir::Look::EndLF
			| hir::Look::StartCRLF
			| hir::Look::EndCRLF,
		)
		| HirKind::Empty
		| HirKind::Literal(_)
		| HirKind::Class(_) => expr.clone(),
		HirKind::Look(_) => Hir::empty(),
		HirKind::Repetition(repetition) => Hir::repetition(hir::Repetition {
			min:    repetition.min,
			max:    repetition.max,
			greedy: repetition.greedy,
			sub:    Box::new(without_word_edges(&repetition.sub)),
		}),
		HirKind::Capture(capture) => Hir::capture(hir::Capture {
			index: capture.index,
			name:  capture.name.clone(),
			sub:   Box::new(without_word_edges(&capture.sub)),
		}),
		HirKind::Concat(exprs) => Hir::concat(exprs.iter().map(without_word_edges).collect()),
		HirKind::Alternation(exprs) => Hir::alternation(exprs.iter().map(without_word_edges).collect()),
	}
}

/// Whether `pattern`, in the regex crate's syntax, holds a word assertion
/// (`\b`, `\B`, `\<`, `\>`).
fn holds_word_assertion(pattern: &str) -> bool {
	let mut chars = pattern.chars();
	while let Some(c) = chars.next() {
		if c == '\\' && chars.next().is_some_and(|next| matches!(next, 'b' | 'B' | '<' | '>')) {
			return true;
		}
	}
	false
}

/// Whether `c` is a word character as GNU grep reads one in a UTF-8 locale:
/// a letter, a digit or `_`. The regex crate's `\w` also holds the marks and
/// the connectors, such as U+0301 and U+203F `‿`, which GNU grep does not.
fn gnu_word_character(c: char) -> bool {
	is_word_character(c) && (c.is_alphanumeric() || c == '_')
}

/// The regex crate's matcher of the `compiled` patterns, built under the
/// primary matcher's effective NFA limit `size_limit`. In a UTF-8 locale
/// (`locale_utf8`), lines that are not UTF-8 use [`ByteWords`]; under `-o -w`,
/// matches on other lines are extended by [`LongestWord`] (with Unicode where
/// `unicode`). Returns `Err` if a required [`ByteWords`] or [`LongestWord`]
/// matcher fails to build within the configured limits.
fn rust_matcher<P: AsRef<str>>(
	regex: RegexMatcher,
	compiled: &[P],
	locale_utf8: bool,
	unicode: bool,
	cli: &GrepArgs,
	ignore_case: bool,
	size_limit: usize,
) -> Result<GrepMatcher, String> {
	let words = if locale_utf8 { ByteWords::new(compiled, cli.word, cli.line_regexp, ignore_case, size_limit)? } else { None };
	let longest = if cli.only_matching && cli.word && !cli.line_regexp {
		LongestWord::new(&regex, compiled, ignore_case, unicode, size_limit)?
	} else {
		None
	};
	Ok(GrepMatcher::Rust(RustMatcher { regex, words, longest }))
}

/// Compile all patterns using the last-selected matcher mode.
fn build_matcher(
	host: &Host,
	patterns: &[String],
	cli: &GrepArgs,
	mode: MatchMode,
	ignore_case: bool,
) -> Result<GrepMatcher, String> {
	let auxiliary_size_limit = UTF8_CLASSES_SIZE_LIMIT;
	#[cfg(test)]
	let auxiliary_size_limit = cli.auxiliary_size_limit.unwrap_or(auxiliary_size_limit);
	// In the C locale each byte is a character, as GNU grep reads it: `.` and
	// a bracket expression match one byte, and the classes, word edges and
	// case folding are ASCII. grep is in the C locale where any category the
	// shell names cannot load, whatever `LC_CTYPE` names
	// ([`locale::locale_is_utf8`]). A pattern byte that is not UTF-8 reaches
	// grep as U+FFFD (the shell's and `-f`'s lossy reading), which only the
	// Unicode matcher reads as one character, as before.
	let locale_utf8 = locale::locale_is_utf8(host);
	let utf8 = locale_utf8
		|| patterns.iter().any(|pattern| pattern.contains(char::REPLACEMENT_CHARACTER));
	let encoding = if utf8 { bre::Encoding::Utf8 } else { bre::Encoding::Bytes };
	if mode == MatchMode::Perl {
		// GNU grep 3.11 (Debian 13, measured) matches an ASCII digit alone with
		// `\d` under `-P` in every locale. The builtin turns UCP on where it
		// reads the input as UTF-8, and sets `PCRE2_EXTRA_ASCII_BSD` in every
		// locale, save where the linked PCRE2 is older than 10.43 and lacks it.
		let mut builder = PcreMatcherBuilder::new();
		builder
			.caseless(ignore_case)
			.word(cli.word && !cli.line_regexp)
			.whole_line(cli.line_regexp)
			.utf(utf8)
			.ucp(utf8)
			.ascii_bsd(true)
			.jit_if_available(pcre2_jit_enabled(host.var("OMP_PCRE2_JIT")));
		return builder
			.build_many(patterns)
			.map(GrepMatcher::Pcre)
			.map_err(|error| error.to_string());
	}

	// GNU reads `-i` by the locale: glibc's case rules in a UTF-8 one, its
	// dfa's in the C locale ([`bre::RangeCase`]).
	let utf8_fold = ignore_case && locale_utf8;
	let case = if utf8_fold {
		bre::RangeCase::Folded
	} else if ignore_case {
		bre::RangeCase::Written
	} else {
		bre::RangeCase::Exact
	};
	let mut builder = RegexMatcherBuilder::new();
	// Explicit defaults matching `grep-regex`, shared with the word matchers.
	builder
		.size_limit(ENGINE_SIZE_LIMIT)
		.nest_limit(ENGINE_NEST_LIMIT)
		.case_insensitive(ignore_case)
		.unicode(utf8)
		.word(cli.word && !cli.line_regexp)
		.whole_line(cli.line_regexp);
	if cli.null_data {
		builder.line_terminator(Some(b'\0'));
	}
	if mode == MatchMode::Fixed {
		let escaped: Vec<String> = patterns
			.iter()
			.map(|pattern| {
				for_locale(bre::fold_dotless_i(regex::escape(pattern).into(), utf8_fold).into_owned(), utf8)
			})
			.collect();
		return builder
			.build_many(&escaped)
			.map_err(|error| engine_error_message(&error))
			.and_then(|regex| rust_matcher(regex, &escaped, locale_utf8, utf8, cli, ignore_case, ENGINE_SIZE_LIMIT));
	}

	// In a UTF-8 locale the letter classes hold the letters that are not
	// ASCII, where the patterns of the search (`-e` and `-f`) build with them
	// together within `UTF8_CLASSES_SIZE_LIMIT`; elsewhere every pattern is
	// built as before, with the engine's ASCII classes.
	if mode == MatchMode::Default {
		// BRE is a distinct dialect, not ERE with different escaping: `\+` is
		// the operator and a bare `+` is a literal. Translating through the
		// shared BRE module is what makes `grep 'fo+'` mean "fo+" and
		// `grep '^+'` mean a leading plus, as GNU and BSD grep both do.
		//
		// The ORIGINAL patterns are handed to the fallback. `grep-regex`
		// cannot compile a back-reference, so `\(a\)\1` falls back to a
		// literal match, and it has to be the user's own text - escaping the
		// translated `(a)\1` would silently match different bytes than before
		// this translation step existed.
		let translated: Vec<String> = patterns
			.iter()
			.map(|pattern| {
				bre::bre_to_ere(pattern, bre::Backrefs::Unsupported, bre::StackedRepeats::Allowed, case, encoding)
					.map(|ere| for_locale(bre::fold_dotless_i(ere.into(), utf8_fold).into_owned(), utf8))
			})
			.collect::<Result<_, _>>()
			.map_err(|error: bre::BreError| error.gnu_message().to_owned())?;
		if locale_utf8
			&& let Some(letters) = utf8_letter_patterns(&translated, ignore_case)
			&& let Ok((matcher, sanitized)) =
				build_default_matcher(&utf8_classes_builder(&builder), &letters, patterns, utf8)
		{
			return rust_matcher(matcher, sanitized.as_deref().unwrap_or(&letters), locale_utf8, utf8, cli, ignore_case, auxiliary_size_limit);
		}
		let (matcher, sanitized) = build_default_matcher(&builder, &translated, patterns, utf8)?;
		return rust_matcher(matcher, sanitized.as_deref().unwrap_or(&translated), locale_utf8, utf8, cli, ignore_case, ENGINE_SIZE_LIMIT);
	}

	let patterns = patterns
		.iter()
		.map(|pattern| {
			bre::ere_to_rust(pattern, true, case, encoding)
				.map(|ere| {
					if utf8 {
						bre::fold_dotless_i(ere, utf8_fold)
					} else {
						for_locale(ere.into_owned(), false).into()
					}
				})
				.map_err(|error| error.gnu_message().to_owned())
		})
		.collect::<Result<Vec<_>, _>>()?;
	if locale_utf8
		&& let Some(letters) = utf8_letter_patterns(&patterns, ignore_case)
		&& let Ok(matcher) = utf8_classes_builder(&builder).build_many(&letters)
	{
		return rust_matcher(matcher, &letters, locale_utf8, utf8, cli, ignore_case, auxiliary_size_limit);
	}

	builder
		.build_many(&patterns)
		.map_err(|error| engine_error_message(&error))
		.and_then(|regex| rust_matcher(regex, &patterns, locale_utf8, utf8, cli, ignore_case, ENGINE_SIZE_LIMIT))
}

/// The selected records and any binary-match notice for one input.
#[derive(Default)]
struct SearchResult {
	count:        u64,
	last_end:     Option<u64>,
	binary_match: bool,
	/// Whether the input started a group of lines while searched as though no
	/// earlier input had selected a line or started a group (see [`scan`]); its
	/// output then follows the group separator when one had
	/// ([`FileSearch::publish`]).
	opened_group: bool,
}

impl SearchResult {
	fn report_binary(&self, err: &mut impl Write, display: &[u8]) -> io::Result<()> {
		if self.binary_match {
			err.write_all(b"grep: ")?;
			err.write_all(display)?;
			err.write_all(b": binary file matches\n")?;
		}
		Ok(())
	}
}

/// A chunk's output with explicit record boundaries, including `-Z` names.
#[derive(Default)]
struct Records {
	bytes: Vec<u8>,
	ends: Vec<usize>,
}

/// The synchronous sink marks boundaries for the asynchronous output drain.
struct RecordWriter<'a>(&'a parking_lot::Mutex<Records>);

impl Write for RecordWriter<'_> {
	fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
		self.0.lock().bytes.extend_from_slice(bytes);
		Ok(bytes.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		let mut records = self.0.lock();
		let end = records.bytes.len();
		records.ends.push(end);
		Ok(())
	}
}

/// Delivers each complete line to the real destination before the next read.
struct RecordDelivery<'a, W> {
	pending: &'a parking_lot::Mutex<Records>,
	out: &'a mut W,
}

impl<W: Write> RecordDelivery<'_, W> {
	async fn drain(&mut self, host: &Host) -> io::Result<()> {
		let mut records = std::mem::take(&mut *self.pending.lock());
		let mut start = 0;
		for end in records.ends.drain(..) {
			self.out.write_all(&records.bytes[start..end])?;
			self.out.flush()?;
			host.sync_output().await?;
			start = end;
		}
		records.bytes.clear();
		*self.pending.lock() = records;
		Ok(())
	}
}

/// A search sink that renders GNU-compatible records and tracks selection.
struct GrepSink<'a, M: Matcher, W: Write> {
	out:         &'a mut W,
	matcher:     &'a M,
	display:     &'a [u8],
	opts:        &'a Options,
	binary:      &'a AtomicBool,
	result:      SearchResult,
	after_left:  usize,
	/// Until the input's first group of lines starts, whether an earlier
	/// input selected a line or started a group, so that the group follows the
	/// group separator; `None` once it started, and with no context option.
	first_group: Option<bool>,
}

impl<M: Matcher, W: Write> GrepSink<'_, M, W> {
	fn flush_record(&mut self) -> io::Result<()> {
		if self.opts.line_buffered {
			self.out.flush()?;
		}
		Ok(())
	}

	fn write_prefix(
		&mut self,
		line_number: Option<u64>,
		byte_offset: u64,
		separator: u8,
	) -> io::Result<()> {
		let has_prefix = self.opts.record.write_prefix(
			self.out,
			self.opts.prefix_filename.then_some(self.display),
			line_number.filter(|_| self.opts.line_number),
			None,
			self.opts.byte_offset.then_some(byte_offset),
			separator,
		)?;
		if self.opts.initial_tab && has_prefix {
			self.out.write_all(b"\t")?;
		}
		Ok(())
	}

	fn write_record(&mut self, record: &[u8]) -> io::Result<()> {
		self.out.write_all(record)?;
		if record.last().copied() != Some(self.opts.record.terminator) {
			self.out.write_all(&[self.opts.record.terminator])?;
		}
		self.flush_record()
	}

	fn write_path_record(&mut self) -> io::Result<()> {
		self.opts.record.write_path_record(self.out, Some(self.display))?;
		self.flush_record()
	}

	fn print_only_matching(
		&mut self,
		line: &[u8],
		line_number: Option<u64>,
		line_offset: u64,
	) -> io::Result<()> {
		// Match the line without its terminator, as GNU grep does, so `$`
		// anchors at its end.
		let line = line.strip_suffix(&[self.opts.record.terminator]).unwrap_or(line);
		for_each_nonempty_match(self.matcher, line, line_offset, |found, match_offset| {
			self.write_prefix(line_number, match_offset, b':')?;
			self.write_record(&line[found.start()..found.end()])
		})
	}

	fn normal_output_is_suppressed(&self) -> bool {
		self.opts.count
			|| self.opts.files_with_matches
			|| self.opts.files_without_match
			|| self.opts.quiet
	}

	fn binary_summary(&self) -> bool {
		self.opts.binary_files == BinaryFiles::Binary
			&& self.binary.load(Ordering::Relaxed)
			&& !self.normal_output_is_suppressed()
	}

	/// The user-supplied limit counts selected records, not context records.
	fn limit_reached(&self) -> bool {
		self.opts.max_count == Some(self.result.count)
	}

	/// Writes context and stops once the trailing context at the match limit is complete.
	fn print_context(&mut self, bytes: &[u8], line_number: Option<u64>, offset: u64) -> io::Result<bool> {
		// The searcher can hand over one more record after a sink asked it to
		// stop (inverted matches at the limit); it is past the context.
		if self.limit_reached() && self.after_left == 0 {
			return Ok(false);
		}
		if !self.normal_output_is_suppressed() && !self.opts.only_matching && !self.binary_summary() {
			self.start_group()?;
			self.write_prefix(line_number, offset, b'-')?;
			self.write_record(bytes)?;
		}
		if !self.limit_reached() {
			return Ok(true);
		}
		self.after_left -= 1;
		Ok(self.after_left != 0)
	}

	fn write_group_separator(&mut self) -> io::Result<()> {
		if self.opts.write_group_separator(self.out)? {
			self.flush_record()?;
		}
		Ok(())
	}

	/// Starts the input's first group of lines: after the group separator
	/// when an earlier input selected a line or started a group, else marked for
	/// [`FileSearch::publish`].
	fn start_group(&mut self) -> io::Result<()> {
		match self.first_group.take() {
			Some(true) => self.write_group_separator(),
			Some(false) => {
				self.result.opened_group = true;
				Ok(())
			},
			None => Ok(()),
		}
	}
}

impl<M: Matcher, W: Write> Sink for GrepSink<'_, M, W> {
	type Error = io::Error;

	fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
		if self.opts.binary_files == BinaryFiles::WithoutMatch && self.binary.load(Ordering::Relaxed) {
			return Ok(false);
		}
		let start = mat.absolute_byte_offset();
		if self.limit_reached() {
			return self.print_context(mat.bytes(), mat.line_number(), start);
		}
		let previous = self.result.last_end.replace(start + mat.bytes().len() as u64);
		self.result.count += 1;
		if self.binary_summary() {
			self.result.binary_match = true;
			return Ok(false);
		}
		if self.opts.quiet || self.opts.files_with_matches || self.opts.files_without_match {
			return Ok(false);
		}
		if self.opts.count {
			return Ok(!self.limit_reached());
		}
		self.start_group()?;
		if self.opts.zero_context_groups && previous.is_some_and(|end| end != start) {
			self.write_group_separator()?;
		}
		if self.opts.only_matching {
			self.print_only_matching(mat.bytes(), mat.line_number(), start)?;
		} else {
			self.write_prefix(mat.line_number(), start, b':')?;
			self.write_record(mat.bytes())?;
		}
		Ok(!self.limit_reached() || self.after_left != 0)
	}

	fn context(&mut self, _searcher: &Searcher, ctx: &SinkContext<'_>) -> Result<bool, io::Error> {
		self.print_context(ctx.bytes(), ctx.line_number(), ctx.absolute_byte_offset())
	}

	fn context_break(&mut self, _searcher: &Searcher) -> Result<bool, io::Error> {
		if !self.normal_output_is_suppressed()
			&& !self.opts.only_matching
			&& !self.binary_summary()
			&& !self.limit_reached()
		{
			self.write_group_separator()?;
		}
		Ok(true)
	}

	fn finish(&mut self, _searcher: &Searcher, _: &SinkFinish) -> Result<(), io::Error> {
		if self.opts.quiet {
			return Ok(());
		}
		if self.opts.binary_files == BinaryFiles::WithoutMatch && self.binary.load(Ordering::Relaxed) {
			// The lines printed before the binary data was found stay printed,
			// so a group they started still needs its separator.
			self.result = SearchResult { opened_group: self.result.opened_group, ..SearchResult::default() };
		}
		if self.opts.files_with_matches {
			if self.result.count != 0 {
				self.write_path_record()?;
			}
		} else if self.opts.files_without_match {
			if self.result.count == 0 {
				self.write_path_record()?;
			}
		} else if self.opts.count {
			self.opts.record.write_count_record(
				self.out,
				self.opts.prefix_filename.then_some(self.display),
				self.result.count,
			)?;
			self.flush_record()?;
		}
		Ok(())
	}
}

/// Cancellation seen by the search workers: raised when either the whole
/// utility body or the directory search they serve is dropped.
#[derive(Clone)]
struct Halt {
	scope: Arc<AtomicBool>,
	outer: Arc<AtomicBool>,
}

impl Halt {
	fn raised(&self) -> bool {
		self.scope.load(Ordering::Relaxed) || self.outer.load(Ordering::Relaxed)
	}
}

/// Raises its flag on drop, halting every task that observes it.
struct HaltGuard(Arc<AtomicBool>);

impl HaltGuard {
	fn new() -> (Self, Arc<AtomicBool>) {
		let flag = Arc::new(AtomicBool::new(false));
		(Self(Arc::clone(&flag)), flag)
	}
}

impl Drop for HaltGuard {
	fn drop(&mut self) {
		self.0.store(true, Ordering::Relaxed);
	}
}

/// Bytes requested per asynchronous input read.
const READ_CHUNK: usize = 64 * 1024;

/// Bytes GNU grep 3.11 asks for in its first read of an input: `-L -m 0`
/// reads this much of standard input before it lists it.
const FIRST_READ: usize = 96 * 1024;

fn display_path_for_operand(operand: &OsStr, resolved: &Path, path: &Path) -> PathBuf {
	let rel = path.strip_prefix(resolved).unwrap_or(path);
	if rel.is_empty() {
		PathBuf::from(operand)
	} else {
		Path::new(operand).join(rel)
	}
}

/// One searched file's output, handed to the consumer in path order.
struct FileSearch {
	out:          Vec<u8>,
	err:          Vec<u8>,
	had_error:    bool,
	matched:      io::Result<bool>,
	/// See [`SearchResult::opened_group`].
	opened_group: bool,
}

impl FileSearch {
	/// Delivers a completed file's buffered output and tracks its errors.
	/// `grouped` says an earlier input selected a line or started a group of
	/// lines: a file that started a group of lines unaware of it gets the group
	/// separator first. It is set once this file did either.
	fn publish(
		self,
		host: &mut Host,
		out: &mut StreamWriter,
		had_error: &mut bool,
		grouped: &mut bool,
		opts: &Options,
	) -> io::Result<bool> {
		if self.opened_group && *grouped {
			opts.write_group_separator(out)?;
		}
		*grouped |= self.opened_group || matches!(self.matched, Ok(true));
		if !self.out.is_empty() {
			out.write_all(&self.out)?;
		}
		if !self.err.is_empty() {
			let _ = host.stderr.write_all(&self.err);
		}
		*had_error |= self.had_error;
		self.matched
	}
}

/// What one search worker reuses across files: its searcher, read buffer, output buffer, and the opener of a native tree's files.
struct Worker {
	searcher: Searcher,
	buf:      Vec<u8>,
	out:      Vec<u8>,
	opener:   Option<FileOpener>,
	/// Reused for the path of each listed file.
	path:     PathBuf,
	/// Reused for the displayed name of each listed file.
	display:  PathBuf,
}

/// A file being searched.
enum Input {
	/// A regular file a native walk listed, opened relative to its directory.
	Listed(omp_xfs::fs::File),
	Source(stdio::Source),
}

impl Input {
	/// The identity of the file that was opened, read from the handle rather
	/// than from the path it was opened by.
	async fn metadata(&self) -> Option<omp_vfs::Metadata> {
		match self {
			Self::Listed(file) => file.metadata().ok(),
			Self::Source(source) => source.handle_metadata().await,
		}
	}

	/// Reads up to `buf.len()` bytes; 0 at end of input.
	async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match self {
			Self::Listed(file) => {
				// Reads never suspend: spend the coop budget so a long run
				// still yields and its cancellation takes effect.
				tokio::task::coop::consume_budget().await;
				file.read(buf).await
			},
			Self::Source(source) => source.read(buf).await,
		}
	}
}

/// A scan's input, with a host only when output can be delivered immediately.
enum ScanInput<'a> {
	Stdin(&'a mut Host),
	File {
		input: &'a mut Input,
		halt: &'a Halt,
		host: Option<&'a mut Host>,
	},
}

impl ScanInput<'_> {
	async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match self {
			Self::Stdin(host) => host.read_stdin(buf).await,
			Self::File { input, halt, .. } => {
				if halt.raised() {
					return Err(omp_vfs::cancelled());
				}
				input.read(buf).await
			},
		}
	}

	fn host(&self) -> Option<&Host> {
		match self {
			Self::Stdin(host) => Some(host),
			Self::File { host, .. } => host.as_deref(),
		}
	}
}

/// Searches raw reads and drains any live output before awaiting more input.
/// `grouped` says an earlier input selected a line or started a group (see
/// [`Options::separate_inputs`]). Returns what the search selected and
/// printed, also when an error ended it early, with that error.
#[allow(clippy::too_many_arguments)]
async fn scan<M: Matcher, W: Write>(
	input: &mut ScanInput<'_>,
	searcher: &mut Searcher,
	matcher: &M,
	opts: &Options,
	display: &[u8],
	buf: &mut [u8],
	out: &mut W,
	grouped: bool,
) -> (SearchResult, io::Result<()>) {
	let binary = AtomicBool::new(false);
	let first_group = opts.separate_inputs.then_some(grouped);
	if opts.line_buffered {
		let pending = parking_lot::Mutex::new(Records::default());
		let mut writer = RecordWriter(&pending);
		let mut sink = GrepSink {
			out: &mut writer,
			matcher,
			display,
			opts,
			binary: &binary,
			result: SearchResult::default(),
			after_left: opts.after,
			first_group,
		};
		let delivery = Some(RecordDelivery { pending: &pending, out });
		let scanned = scan_into(input, searcher, &mut sink, buf, delivery).await;
		(sink.result, scanned)
	} else {
		let mut sink = GrepSink {
			out,
			matcher,
			display,
			opts,
			binary: &binary,
			result: SearchResult::default(),
			after_left: opts.after,
			first_group,
		};
		let scanned = scan_into::<_, _, W>(input, searcher, &mut sink, buf, None).await;
		(sink.result, scanned)
	}
}

/// Classifies each raw buffer before matching even its first complete line.
async fn scan_into<M: Matcher, W: Write, D: Write>(
	input: &mut ScanInput<'_>,
	searcher: &mut Searcher,
	sink: &mut GrepSink<'_, M, W>,
	buf: &mut [u8],
	mut delivery: Option<RecordDelivery<'_, D>>,
) -> io::Result<()> {
	if sink.opts.max_count == Some(0) {
		// `-L -m 0`, the one search that runs at a zero limit (see
		// `Grep::run`), selects no line: as GNU grep does, it lists the
		// input once its first read returns, and never runs the matcher.
		input.read(buf).await?;
		sink.write_path_record()?;
		return deliver_scan_output(input.host(), delivery.as_mut()).await;
	}
	let terminator = bound_terminator(searcher, sink.matcher);
	let binary = sink.binary;
	let mode = sink.opts.binary_files;
	let detect = mode != BinaryFiles::Text && sink.opts.record.terminator != b'\0';
	let mut search = searcher.search_push(sink.matcher, &mut *sink);
	let mut run = 0;
	loop {
		let read = input.read(buf).await?;
		if read == 0 {
			break;
		}
		let chunk = &mut buf[..read];
		if detect && let Some(first) = memchr::memchr(0, chunk) {
			binary.store(true, Ordering::Relaxed);
			if mode == BinaryFiles::WithoutMatch {
				break;
			}
			// In binary mode GNU searches each NUL-separated piece as a line.
			for byte in &mut chunk[first..] {
				if *byte == 0 {
					*byte = b'\n';
				}
			}
		}
		check_run(terminator, &mut run, chunk)?;
		let more = search.push(chunk)?;
		deliver_scan_output(input.host(), delivery.as_mut()).await?;
		if !more {
			break;
		}
	}
	search.finish()?;
	deliver_scan_output(input.host(), delivery.as_mut()).await
}

/// Drains queued records individually, or delivers a plain stdout batch.
async fn deliver_scan_output<W: Write>(
	host: Option<&Host>,
	delivery: Option<&mut RecordDelivery<'_, W>>,
) -> io::Result<()> {
	let Some(host) = host else {
		return Ok(());
	};
	match delivery {
		Some(delivery) => delivery.drain(host).await,
		None => host.flush_output().await,
	}
}

impl Worker {
	/// Hands the file's output to the consumer, leaving an empty buffer in place when nothing was written.
	fn take_out(&mut self) -> Vec<u8> {
		if self.out.is_empty() {
			Vec::new()
		} else {
			std::mem::take(&mut self.out)
		}
	}
}

/// The walked files of a directory operand, searched by index.
struct Listed {
	layer: omp_xfs::Fs,
	files: walk::Collection,
}

/// Everything the concurrent per-file searches of one directory operand share.
struct DirSearch<M> {
	fs:       omp_vfs::Fs,
	/// The directory operand's files; a native tree's open through each
	/// worker's [`FileOpener`]. `None` for a file operand.
	listed:   Option<Listed>,
	halt:     Halt,
	operand:  OsString,
	resolved: PathBuf,
	matcher:  M,
	searcher: SearcherBuilder,
	opts:     Options,
	/// The file stdout lands in, when the refusal in [`DirSearch::refused`]
	/// is on and stdout is a regular file.
	stdout:   Option<StdoutFile>,
}

impl<M: Matcher + Send + Sync + 'static> DirSearch<M> {
	/// A worker whose searcher is built once from the shared builder.
	fn worker(&self) -> Worker {
		Worker {
			searcher: self.searcher.build(),
			buf:      vec![0u8; READ_CHUNK],
			out:      Vec::new(),
			opener:   self
				.listed
				.as_ref()
				.filter(|listed| listed.layer.is_native())
				.map(|listed| FileOpener::new(&listed.layer)),
			path:     PathBuf::new(),
			display:  PathBuf::new(),
		}
	}

	/// Classifies one file's search result; a broken pipe stops the search, any other error is reported per file.
	/// The lines selected and printed before an error count as those of a file searched to its end.
	fn finish(&self, display_path: &Path, searched: (SearchResult, io::Result<()>), out: Vec<u8>) -> FileSearch {
		let (result, searched) = searched;
		let mut err = Vec::new();
		let mut had_error = false;
		let matched = match searched {
			Ok(()) => {
				let _ = result.report_binary(&mut err, display_path.as_os_str().as_encoded_bytes());
				Ok(result.count != 0)
			},
			// Propagate BrokenPipe to stop the search; the host maps its status.
			Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Err(error),
			Err(error) => {
				had_error = true;
				if !self.opts.no_messages {
					let _ = writeln!(err, "grep: {}: {}", display_path.display(), strip_errno(&error));
				}
				Ok(result.count != 0)
			},
		};
		FileSearch { out, err, had_error, matched, opened_group: result.opened_group }
	}

	/// Opens `path`: a listed file of a native tree through the worker's
	/// opener, anything that fails there (a special file, an error) through
	/// `fs`, which reports it as a standalone open would.
	async fn open(&self, worker: &mut Worker, path: &Path) -> io::Result<Input> {
		if let Some(opener) = &mut worker.opener
			&& self.fs.is_native_local(path)
			&& let Ok(file) = opener.open(path).await
		{
			return Ok(Input::Listed(file));
		}
		stdio::Source::open(&self.fs, path).await.map(Input::Source)
	}

	/// Searches the `index`th listed file, its paths built in the worker's
	/// buffers; `grouped` as in [`scan`].
	async fn search_listed(
		&self,
		worker: &mut Worker,
		index: usize,
		stream: Option<(&mut Host, &mut StreamWriter)>,
		grouped: bool,
	) -> FileSearch {
		let listed = self.listed.as_ref().expect("a directory search lists its files");
		let rel = listed.files.get(index).path;
		let (mut path, mut display) = (std::mem::take(&mut worker.path), std::mem::take(&mut worker.display));
		listed.layer.join_into(&mut path, &self.resolved, rel);
		if listed.layer.is_native() {
			listed.layer.join_into(&mut display, Path::new(&self.operand), rel);
		} else {
			display = display_path_for_operand(&self.operand, &self.resolved, &path);
		}
		let found = self.search_at(worker, &path, &display, stream, grouped).await;
		(worker.path, worker.display) = (path, display);
		found
	}

	async fn search(
		&self,
		worker: &mut Worker,
		path: &Path,
		stream: Option<(&mut Host, &mut StreamWriter)>,
		grouped: bool,
	) -> FileSearch {
		let display_path = display_path_for_operand(&self.operand, &self.resolved, path);
		self.search_at(worker, path, &display_path, stream, grouped).await
	}

	/// The search of a file that is also the file stdout lands in, refused
	/// the way GNU grep refuses it: the matches written into the file would
	/// be read back and matched again, so the file grows without bound.
	fn refused(&self, display_path: &Path) -> FileSearch {
		let mut err = Vec::new();
		if !self.opts.no_messages {
			let _ = writeln!(
				err,
				"grep: {}: input file is also the output",
				display_path.display()
			);
		}
		FileSearch { out: Vec::new(), err, had_error: true, matched: Ok(false), opened_group: false }
	}

	/// Whether `input` — already opened — is the file stdout lands in.
	///
	/// The decision is made on the handle that was opened, as GNU grep's
	/// `SAME_INODE (st, out_stat)` is, so a path replaced or a symlink
	/// retargeted between the walk and the open cannot slip past the refusal.
	async fn is_output_file(&self, input: &Input) -> bool {
		let Some(stdout) = &self.stdout else {
			return false;
		};
		match input.metadata().await {
			Some(opened) => stdout.matches(&opened),
			None => false,
		}
	}

	async fn search_at(
		&self,
		worker: &mut Worker,
		path: &Path,
		display_path: &Path,
		stream: Option<(&mut Host, &mut StreamWriter)>,
		grouped: bool,
	) -> FileSearch {
		match self.open(worker, path).await {
			Ok(mut input) => {
				if self.opts.refuse_output_file && self.is_output_file(&input).await {
					return self.refused(display_path);
				}
				let display = display_path.as_os_str().as_encoded_bytes();
				let Worker { searcher, buf, out, .. } = worker;
				let searched = match stream {
					Some((host, output)) => {
						let mut input = ScanInput::File { input: &mut input, halt: &self.halt, host: Some(host) };
						scan(&mut input, searcher, &self.matcher, &self.opts, display, buf, output, grouped).await
					},
					None => {
						let mut input = ScanInput::File { input: &mut input, halt: &self.halt, host: None };
						scan(&mut input, searcher, &self.matcher, &self.opts, display, buf, out, grouped).await
					},
				};
				self.finish(display_path, searched, worker.take_out())
			},
			Err(error) => {
				let mut err = Vec::new();
				if !self.opts.no_messages {
					let _ = writeln!(err, "grep: {}: {}", display_path.display(), strip_errno(&error));
				}
				FileSearch { out: Vec::new(), err, had_error: true, matched: Ok(false), opened_group: false }
			},
		}
	}
}

/// Recursively searches a directory operand ([`exec::adaptive`]: inline, then on parallel workers), pruning
/// excluded directories and writing each file's output in path order. `grouped` says an earlier input selected a
/// line or started a group of lines, and is set as the directory's files do; the parallel searches run as if none
/// had, and each file that starts a group of lines gets its separator as its output is written.
#[allow(clippy::too_many_arguments)]
async fn search_dir<M: Matcher + Clone + Send + Sync + 'static>(
	host: &mut Host,
	operand: &OsStr,
	resolved: &Path,
	matcher: &M,
	searcher: &SearcherBuilder,
	opts: &Options,
	rules: &PathRules,
	follow_links: bool,
	outer: &Arc<AtomicBool>,
	grouped: &mut bool,
	out: &mut StreamWriter,
	had_error: &mut bool,
) -> io::Result<bool> {
	let vfs = host.vfs();
	let (_guard, scope) = HaltGuard::new();
	let layer = omp_xfs::Fs::new(&vfs, resolved);
	let walk_opts = walk::Options { hidden: true, follow_links, ..walk::Options::default() };
	let filter_rules = Arc::new(rules.clone());
	let collected = walk::collect(&layer, resolved, &walk_opts, true, move |_, entry| {
		let rel = entry.rel_path();
		match entry.file_type {
			FileType::Dir if !filter_rules.allows_dir(rel) => walk::Action::SkipDir,
			FileType::File if filter_rules.allows_file(rel) => walk::Action::Continue,
			_ => walk::Action::Skip,
		}
	})
	.await;
	let files = match collected {
		Ok(files) => files,
		Err(walk::WalkError::Root { path, error }) => {
			*had_error = true;
			if !opts.no_messages {
				let display_path = display_path_for_operand(operand, resolved, &path);
				let _ = writeln!(host.stderr, "grep: {}: {}", display_path.display(), strip_errno(&error));
			}
			return Ok(false);
		},
	};
	let mut errors: Vec<_> = files.errors().iter().collect();
	errors.sort_unstable_by(|a, b| a.path.cmp(&b.path));
	for error in errors {
		*had_error = true;
		if !opts.no_messages {
			let display_path = display_path_for_operand(operand, resolved, &error.path);
			let _ = writeln!(host.stderr, "grep: {}: {}", display_path.display(), strip_errno(&error.error));
		}
	}
	let count = files.len();
	let workers = walk_opts.parallelism(&layer);
	let shared = Arc::new(DirSearch {
		fs:       vfs.clone(),
		listed:   Some(Listed { layer, files }),
		halt:     Halt { scope, outer: Arc::clone(outer) },
		operand:  operand.to_owned(),
		resolved: resolved.to_owned(),
		matcher:  matcher.clone(),
		searcher: searcher.clone(),
		opts:     opts.clone(),
		stdout:   host.stdout_file(),
	});
	let mut any = false;
	if opts.line_buffered {
		let mut worker = shared.worker();
		for index in 0..count {
			let found = shared.search_listed(&mut worker, index, Some((host, out)), *grouped).await;
			any |= found.publish(host, out, had_error, grouped, opts)?;
			host.sync_output().await?;
			if opts.quiet && any {
				break;
			}
		}
		return Ok(any);
	}

	let mut failed = None;
	let mut pace = host.output_pace();
	let mut results = exec::adaptive(0..count, workers, exec::INLINE_BUDGET, || shared.worker(), {
		let shared = Arc::clone(&shared);
		move |mut worker: Worker, index: usize| {
			let shared = Arc::clone(&shared);
			async move {
				let found = shared.search_listed(&mut worker, index, None, false).await;
				(worker, found)
			}
		}
	});
	while let Some(found) = results.next().await {
		match found.publish(host, out, had_error, grouped, opts) {
			Ok(matched) => any |= matched,
			Err(error) => {
				failed = Some(error);
				break;
			},
		}
		let delivered = if !results.next_ready() {
			host.flush_output().await
		} else {
			host.pace_output(&mut pace).await
		};
		if let Err(error) = delivered {
			failed = Some(error);
			break;
		}
		if opts.quiet && any {
			break;
		}
	}
	drop(results);
	if let Some(error) = failed {
		return Err(error);
	}
	Ok(any)
}

async fn read_auxiliary_file(host: &mut Host, path: &OsStr) -> Result<Vec<u8>, String> {
	let result = if path == OsStr::new("-") {
		let mut bytes = Vec::new();
		match host.read_stdin_to_end(&mut bytes, MAX_LINE_BYTES).await {
			Ok(_) => Ok(bytes),
			Err(error) if error.kind() == io::ErrorKind::OutOfMemory => Err(io::Error::other(format!(
				"pattern file larger than {} MiB",
				MAX_LINE_BYTES >> 20
			))),
			Err(error) => Err(error),
		}
	} else {
		read_pattern_file(&host.vfs(), &host.resolve(path)).await
	};
	result.map_err(|error| format!("{}: {}", path.display(), strip_errno(&error)))
}

fn pattern_file_lines(bytes: &[u8]) -> Vec<String> {
	if bytes.is_empty() {
		return Vec::new();
	}
	String::from_utf8_lossy(bytes)
		.split_terminator('\n')
		.map(str::to_owned)
		.collect()
}

async fn resolve_patterns(host: &mut Host, cli: &GrepArgs) -> Result<(Vec<String>, Vec<OsString>), String> {
	let has_explicit_patterns = !cli.patterns.is_empty() || !cli.pattern_files.is_empty();
	let mut patterns = Vec::new();
	let mut files = Vec::new();

	if has_explicit_patterns {
		for pattern in &cli.patterns {
			patterns.extend(pattern.split('\n').map(str::to_owned));
		}
		for path in &cli.pattern_files {
			patterns.extend(pattern_file_lines(&read_auxiliary_file(host, path).await?));
		}
		files.clone_from(&cli.args);
		return Ok((patterns, files));
	}

	let mut args = cli.args.iter();
	let Some(pattern) = args.next() else {
		return Err("no pattern given\nUsage: grep [OPTION]... PATTERN [FILE]...".to_owned());
	};
	patterns.extend(pattern.to_string_lossy().split('\n').map(str::to_owned));
	files.extend(args.cloned());
	Ok((patterns, files))
}

async fn collect_rule_specs(
	host: &mut Host,
	cli: &GrepArgs,
	matches: &ArgMatches,
) -> Result<(Vec<RuleSpec>, Vec<RuleSpec>), String> {
	let mut files = Vec::new();
	if let Some(indices) = matches.indices_of("include") {
		for (index, pattern) in indices.zip(&cli.include) {
			files.push(RuleSpec { index, include: true, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude") {
		for (index, pattern) in indices.zip(&cli.exclude) {
			files.push(RuleSpec { index, include: false, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_from") {
		for (index, path) in indices.zip(&cli.exclude_from) {
			for pattern in pattern_file_lines(&read_auxiliary_file(host, path).await?) {
				files.push(RuleSpec { index, include: false, pattern });
			}
		}
	}

	let mut dirs = Vec::new();
	if let Some(indices) = matches.indices_of("include_dir") {
		for (index, pattern) in indices.zip(&cli.include_dir) {
			dirs.push(RuleSpec { index, include: true, pattern: pattern.clone() });
		}
	}
	if let Some(indices) = matches.indices_of("exclude_dir") {
		for (index, pattern) in indices.zip(&cli.exclude_dir) {
			dirs.push(RuleSpec { index, include: false, pattern: pattern.clone() });
		}
	}
	Ok((files, dirs))
}

fn compile_rules(mut specs: Vec<RuleSpec>) -> Result<Vec<PathRule>, String> {
	specs.sort_by_key(|spec| spec.index);
	specs
		.into_iter()
		.map(|spec| {
			Glob::new(&spec.pattern)
				.map(|glob| PathRule { include: spec.include, matcher: glob.compile_matcher() })
				.map_err(|error| format!("{}: {error}", spec.pattern))
		})
		.collect()
}

async fn build_path_rules(host: &mut Host, cli: &GrepArgs, matches: &ArgMatches) -> Result<PathRules, String> {
	let (files, dirs) = collect_rule_specs(host, cli, matches).await?;
	Ok(PathRules { files: compile_rules(files)?, dirs: compile_rules(dirs)? })
}

/// Largest line, in bytes, one search may buffer; `grep` and `rg` share it.
/// Both run inside the host process, so their line buffer is the host's
/// memory: without a bound, a file with no line terminator (a sparse file reads
/// as one endless run of NUL bytes) grows it until the kernel kills the host. A
/// longer line is reported as an error for that file and the search goes on.
/// Pattern files (`-f`) are held to the same size.
pub(crate) const MAX_LINE_BYTES: usize = 256 * 1024 * 1024;

/// The searcher's own allocation cap, a backstop behind [`check_run`].
///
/// The bound stops a run one read past [`MAX_LINE_BYTES`], so the buffer needs
/// that much room plus one read's worth of growth before the typed error fires;
/// retained context lines can still push it over, and that rarer failure is
/// reported with the searcher's own message.
pub(crate) const SEARCH_HEAP_LIMIT: usize = MAX_LINE_BYTES + (1 << 20);

/// A search stopped because one record outgrew [`MAX_LINE_BYTES`].
#[derive(Debug)]
pub(crate) struct LineLimitExceeded {
	/// The searcher buffers the whole file (multi-line search), not one line.
	whole_file: bool,
}

impl fmt::Display for LineLimitExceeded {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let what = if self.whole_file { "file larger than" } else { "line longer than" };
		write!(f, "{what} {} MiB, not searched", MAX_LINE_BYTES >> 20)
	}
}

impl std::error::Error for LineLimitExceeded {}

/// The record terminator `searcher` buffers up to, or `None` when it buffers
/// the whole input (multi-line search).
pub(crate) fn bound_terminator<M: Matcher>(searcher: &Searcher, matcher: M) -> Option<u8> {
	(!searcher.multi_line_with_matcher(matcher)).then(|| searcher.line_terminator().as_byte())
}

/// Accounts one more `chunk` of input against [`MAX_LINE_BYTES`], failing with
/// a typed [`LineLimitExceeded`] instead of letting the searcher's buffer grow.
/// In line mode `run` is the unterminated run carried over from the previous
/// chunks; in whole-file mode (no terminator) every byte counts.
pub(crate) fn check_run(terminator: Option<u8>, run: &mut usize, chunk: &[u8]) -> io::Result<()> {
	let n = chunk.len();
	// Lines strictly inside one read are shorter than the read, which the
	// searcher's heap limit already bounds; only the run crossing into
	// this read and the one left open at its end can grow without bound.
	let (crossing, open) = match terminator {
		Some(byte) => match memchr::memchr(byte, chunk) {
			Some(first) => (*run + first, n - memchr::memrchr(byte, chunk).map_or(0, |last| last + 1)),
			None => (*run + n, *run + n),
		},
		None => (*run + n, *run + n),
	};
	if crossing.max(open) > MAX_LINE_BYTES {
		return Err(io::Error::other(LineLimitExceeded { whole_file: terminator.is_none() }));
	}
	*run = open;
	Ok(())
}

/// The message for a failed search: [`LineLimitExceeded`] says which bound it
/// hit, anything else reads as reported. grep itself prints GNU's
/// [`strip_errno`] form instead.
#[cfg_attr(not(feature = "util.rg"), allow(dead_code, reason = "only rg keeps ripgrep's raw error text"))]
pub(crate) fn describe_search_error(error: &io::Error) -> String {
	match error.get_ref().and_then(|inner| inner.downcast_ref::<LineLimitExceeded>()) {
		Some(limit) => limit.to_string(),
		None => error.to_string(),
	}
}

/// Reads a pattern file (`-f`, FIFOs and `<(…)` included) without blocking,
/// refusing one larger than [`MAX_LINE_BYTES`].
pub(crate) async fn read_pattern_file(fs: &omp_vfs::Fs, path: &Path) -> io::Result<Vec<u8>> {
	let mut bytes = Vec::new();
	let mut source = stdio::Source::open(fs, path).await?;
	match source.read_to_end(&mut bytes, MAX_LINE_BYTES).await {
		Ok(_) => Ok(bytes),
		Err(error) if error.kind() == io::ErrorKind::OutOfMemory => {
			Err(io::Error::other(format!("pattern file larger than {} MiB", MAX_LINE_BYTES >> 20)))
		},
		Err(error) => Err(error),
	}
}

fn build_searcher(cli: &GrepArgs, opts: &Options) -> SearcherBuilder {
	let mut builder = SearcherBuilder::new();
	builder
		.line_number(opts.line_number)
		.before_context(opts.before)
		.after_context(opts.after)
		.invert_match(cli.invert)
		.bom_sniffing(false)
		.heap_limit(Some(SEARCH_HEAP_LIMIT));
	if cli.null_data {
		builder.line_terminator(LineTerminator::byte(b'\0'));
	}
	builder
}

/// Searches stdin and restores a seekable offset after a reached match limit;
/// `grouped` and the answer as in [`scan`].
async fn search_stdin<M: Matcher>(
	host: &mut Host,
	matcher: &M,
	builder: &SearcherBuilder,
	display: &[u8],
	opts: &Options,
	grouped: bool,
	out: &mut StreamWriter,
) -> (SearchResult, io::Result<()>) {
	let limit = opts.max_count.filter(|_| !opts.quiet && !opts.files_with_matches && !opts.files_without_match);
	let start = match limit {
		Some(_) => host.stdin.file().seek_async(SeekFrom::Current(0)).await.ok(),
		None => None,
	};
	let mut buf = vec![0u8; if opts.max_count == Some(0) { FIRST_READ } else { READ_CHUNK }];
	let (result, scanned) = scan(
		&mut ScanInput::Stdin(host),
		&mut builder.build(),
		matcher,
		opts,
		display,
		&mut buf,
		out,
		grouped,
	)
	.await;
	if scanned.is_err() {
		return (result, scanned);
	}
	// Trailing context is printed, but belongs to the next reader as well.
	if limit == Some(result.count)
		&& let (Some(start), Some(end)) = (start, result.last_end)
		&& let Err(error) = host.stdin.file().seek_async(SeekFrom::Start(start + end)).await
	{
		return (result, Err(error));
	}
	(result, Ok(()))
}

#[allow(clippy::too_many_arguments)]
async fn execute_search<M: Matcher + Clone + Send + Sync + 'static>(
	host: &mut Host,
	cli: &GrepArgs,
	matcher: &M,
	files: &[OsString],
	directory_action: DirectoryAction,
	follow_links: bool,
	rules: &PathRules,
	opts: &Options,
) -> i32 {
	let builder = build_searcher(cli, opts);
	let fs = host.vfs();
	let (_guard, outer) = HaltGuard::new();
	let mut out = host.stdout_writer();
	let mut any_match = false;
	// Whether an input selected a line or started a group of lines: the next
	// input's first group follows the group separator. Apart from `any_match`
	// because a file `-I` skips as binary after it printed lines selected none.
	let mut grouped = false;
	let mut had_error = false;

	for operand in files {
		if opts.quiet && any_match {
			break;
		}

		if operand == OsStr::new("-") {
			// `--label` names standard input everywhere else, so it names it
			// in the refusal diagnostic too.
			let input_name = cli.label.as_deref().unwrap_or_else(|| OsStr::new("(standard input)"));
			if opts.refuse_output_file && host.stdin_is_stdout() {
				// GNU grep refuses standard input that is the file its output
				// lands in: the matches it writes would be read back and
				// matched again, so the input is never read.
				had_error = true;
				if !opts.no_messages {
					let _ = writeln!(
						host.stderr,
						"grep: {}: input file is also the output",
						input_name.to_string_lossy()
					);
				}
				continue;
			}
			let display = input_name.as_encoded_bytes();
			let (result, searched) = search_stdin(host, matcher, &builder, display, opts, grouped, &mut out).await;
			// The lines selected before an error count too: the next input's
			// first group follows a separator.
			any_match |= result.count != 0;
			grouped |= result.count != 0 || result.opened_group;
			match searched {
				Ok(()) => {
					let _ = result.report_binary(&mut host.stderr, display);
				},
				// Abort remaining work; the host maps the BrokenPipe status.
				Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
					return crate::host::SIGPIPE_EXIT_CODE;
				},
				Err(error) => {
					had_error = true;
					if !opts.no_messages {
						let _ = writeln!(host.stderr, "grep: (standard input): {}", strip_errno(&error));
					}
				},
			}
			continue;
		}

		let resolved = host.resolve(operand);
		match fs.metadata(&resolved).await {
			Ok(metadata) if metadata.is_dir() => match directory_action {
				DirectoryAction::Recurse => {
					if rules.allows_dir(Path::new(operand)) {
						match search_dir(
							host,
							operand.as_os_str(),
							&resolved,
							matcher,
							&builder,
							opts,
							rules,
							follow_links,
							&outer,
							&mut grouped,
							&mut out,
							&mut had_error,
						)
						.await
						{
							Ok(matched) => any_match |= matched,
							Err(_) => return crate::host::SIGPIPE_EXIT_CODE,
						}
					}
				},
				DirectoryAction::Skip => {},
				DirectoryAction::Read => {
					had_error = true;
					if !opts.no_messages {
						let _ = writeln!(host.stderr, "grep: {}: Is a directory", operand.display());
					}
				},
			},
			Ok(metadata) => {
				if cli.devices == Some(DeviceAction::Skip) && !metadata.is_file() {
					continue;
				}
				if !rules.allows_file(Path::new(operand)) {
					continue;
				}
				let shared = DirSearch {
					fs:       fs.clone(),
					listed:   None,
					halt:     Halt { scope: Arc::clone(&outer), outer: Arc::clone(&outer) },
					operand:  operand.clone(),
					resolved: resolved.clone(),
					matcher:  matcher.clone(),
					searcher: builder.clone(),
					opts:     opts.clone(),
					stdout:   host.stdout_file(),
				};
				let found = if opts.line_buffered {
					shared.search(&mut shared.worker(), &resolved, Some((host, &mut out)), grouped).await
				} else {
					// Dropping this body raises the halt flag the search checks between reads.
					match tokio::spawn(async move {
						let mut worker = shared.worker();
						shared.search(&mut worker, &resolved, None, grouped).await
					})
					.await
					{
						Ok(found) => found,
						Err(join) => std::panic::resume_unwind(join.into_panic()),
					}
				};
				match found.publish(host, &mut out, &mut had_error, &mut grouped, opts) {
					Ok(matched) => any_match |= matched,
					Err(_) => return crate::host::SIGPIPE_EXIT_CODE,
				}
				if host.flush_output().await.is_err() {
					return crate::host::SIGPIPE_EXIT_CODE;
				}
			},
			Err(error) => {
				had_error = true;
				if !opts.no_messages {
					let _ = writeln!(host.stderr, "grep: {}: {}", operand.display(), strip_errno(&error));
				}
			},
		}
	}

	if let Err(error) = out.flush() {
		if error.kind() == io::ErrorKind::BrokenPipe {
			return crate::host::SIGPIPE_EXIT_CODE;
		}
	}
	if host.flush_output().await.is_err() {
		return crate::host::SIGPIPE_EXIT_CODE;
	}
	exit_status(opts.quiet, any_match, had_error)
}

impl AsyncUtility for Grep {
	const NAME: &'static str = "grep";
	const USAGE_ERROR: u8 = 2;
	/// grep must not read the file its own output lands in.
	const CHECKS_STDOUT_PATH: bool = true;

	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		Ok(normalize_context_args(argv))
	}

	async fn run(self, host: &mut Host) -> i32 {
		let cli = self.cli;
		let matches = self.matches;

	let (mut patterns, mut files) = match resolve_patterns(host, &cli).await {
		Ok(resolved) => resolved,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	let directory_action = resolve_directory_action(&cli, &matches);
	if files.is_empty() {
		files.push(OsString::from(if directory_action == DirectoryAction::Recurse {
			"."
		} else {
			"-"
		}));
	}
	if directory_action == DirectoryAction::Recurse
		&& !cli.allow_root
		&& let Err(refusal) = root_guard::check(files.iter().map(|file| host.resolve(file)), None, ROOT_FLAGS)
	{
		let _ = writeln!(host.stderr, "grep: {refusal}");
		return 2;
	}

	let max_count = match resolve_max_count(&cli) {
		Ok(max_count) => max_count,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	let rules = match build_path_rules(host, &cli, &matches).await {
		Ok(rules) => rules,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	let (files_with_matches, files_without_match) = resolve_file_list_modes(&matches);
	// `-m 0` selects no line, so GNU grep exits before it compiles a pattern
	// or opens an input, save that `-L` lists each input. `-q` lists nothing,
	// nor does a standard output on the null device, which GNU takes for
	// `-q`.
	if max_count == Some(0) && (!files_without_match || cli.quiet || host.stdout_is_null_device()) {
		return 1;
	}
	let matcher = match build_matcher(
		host,
		&patterns,
		&cli,
		resolve_match_mode(&matches),
		resolve_ignore_case(&matches),
	) {
		Ok(matcher) => matcher,
		Err(error) => {
			let _ = writeln!(host.stderr, "grep: {error}");
			return 2;
		},
	};
	// A search that selects no record never writes to the file it reads, so
	// that file is not its own output and the refusal below must stay off. An
	// empty pattern file leaves nothing to match, and an inverted empty
	// pattern matches every record and so selects none. `-x` and `-w`
	// constrain the empty pattern, so they can still select records.
	let zero_patterns = patterns.is_empty();
	let inverted_empty_pattern = cli.invert
		&& !cli.line_regexp
		&& !cli.word
		&& !zero_patterns
		&& patterns.iter().all(|pattern| pattern.is_empty());
	let selects_no_record = (zero_patterns && !cli.invert) || inverted_empty_pattern;
	patterns.clear();

	let suppress_context =
		cli.count || files_with_matches || files_without_match || cli.quiet || cli.only_matching;
	let context = resolve_context(&cli, &matches);
	let (before, after) = if suppress_context { (0, 0) } else { context.unwrap_or_default() };
	// `-o` zeroes the searcher's context, so only a context the user gave as
	// zero separates its matches.
	let zero_context_groups = context == Some((0, 0));
	let prefix_filename = resolve_filename_prefix(&matches)
		.unwrap_or(directory_action == DirectoryAction::Recurse || files.len() > 1);
	// GNU grep refuses to search the file its own output lands in: the matches
	// it writes would be read back and matched again, so the file grows
	// without bound. It exempts the modes that write at most one line per file
	// (`-q`, `-c`, `-l`, `-L`) and the bounded `-m1`, which stop before their
	// output can feed back into the search, and the searches that select no
	// record at all.
	let refuse_output_file = !cli.quiet
		&& !cli.count
		&& !files_with_matches
		&& !files_without_match
		&& max_count.is_none_or(|count| count > 1)
		&& !selects_no_record;
	let opts = Options {
		line_number: cli.line_number,
		byte_offset: cli.byte_offset,
		count: cli.count,
		files_with_matches,
		files_without_match,
		only_matching: cli.only_matching,
		max_count,
		before,
		after,
		no_messages: cli.no_messages,
		quiet: cli.quiet,
		prefix_filename,
		initial_tab: cli.initial_tab,
		record: RecordFormat {
			path_separator: None,
			null_paths:     cli.null_paths,
			terminator:     if cli.null_data { b'\0' } else { b'\n' },
			summary_term:   b'\n',
		},
		group_separator: resolve_group_separator(&cli, &matches),
		zero_context_groups,
		separate_inputs: context.is_some(),
		line_buffered: cli.line_buffered,
		binary_files: resolve_binary_files(&cli, &matches),
		refuse_output_file,
	};
	let follow_links = resolve_follow_links(&cli, &matches);

	match matcher {
		GrepMatcher::Rust(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
		)
		.await,
		GrepMatcher::Pcre(matcher) => execute_search(
			host,
			&cli,
			&matcher,
			&files,
			directory_action,
			follow_links,
			&rules,
			&opts,
		)
		.await,
	}
}
}

#[cfg(test)]
mod tests {
	use std::{
		io::{self, Read, Write},
		sync::Arc,
	};

	use parking_lot::Mutex;

	use super::*;
	use crate::openfile as openfiles;
	use crate::host::{Host, run_async_util, run_caught_async};
	#[cfg(unix)]
	use crate::host::{Invocation, run_async_utility, tree_with_sparse_file};

	#[tokio::test(flavor = "multi_thread")]
	async fn path_separator_rewrites_the_native_separator_on_windows() {
		// Defends: --path-separator must rewrite the platform's own separator
		// too, or Windows paths keep mixing `\` and the configured separator.
		let mut out = Vec::new();
		RecordFormat {
			path_separator: Some(b'#'),
			null_paths:     false,
			terminator:     b'\n',
			summary_term:   b'\n',
		}
		.write_path(&mut out, b"a\\b/c")
		.unwrap();
		if cfg!(windows) {
			assert_eq!(out, b"a#b#c");
		} else {
			assert_eq!(out, b"a\\b#c");
		}
	}

	struct SnapshottingStdin {
		pos:      usize,
		snapped:  bool,
		stdout:   Arc<Mutex<Option<Arc<Mutex<Vec<u8>>>>>>,
		snapshot: Arc<Mutex<Vec<u8>>>,
	}

	const SNAPSHOT_INPUT: &[u8] = b"hit\nmiss\n";

	impl Read for SnapshottingStdin {
		fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
			if self.pos < SNAPSHOT_INPUT.len() {
				let n = buf.len().min(SNAPSHOT_INPUT.len() - self.pos);
				buf[..n].copy_from_slice(&SNAPSHOT_INPUT[self.pos..self.pos + n]);
				self.pos += n;
				return Ok(n);
			}
			// Input exhausted: grep is back asking for more. Whatever it has
			// already flushed to stdout is what a live consumer would see now.
			if !self.snapped {
				let stdout = self.stdout.lock().clone().expect("stdout buffer is initialized");
				*self.snapshot.lock() = stdout.lock().clone();
				self.snapped = true;
			}
			Ok(0)
		}
	}

	impl Write for SnapshottingStdin {
		fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
			Ok(buf.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}

	impl openfiles::Stream for SnapshottingStdin {}

	async fn run(args: &[&str], stdin: &str) -> (i32, String, String) {
		let (code, capture) = run_async_util::<Grep>(args, stdin, "/").await;
		(code, capture.out(), capture.err())
	}

	/// Failure mode: `grep -r x /` walked the whole disk for hours.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_search_refuses_the_filesystem_root() {
		// `-q` stops a regression at the first match instead of reading the disk.
		let (code, out, err) = run(&["-rq", "e", "/"], "").await;
		assert_eq!((code, out.as_str()), (2, ""));
		assert!(err.starts_with("grep: refusing") && err.contains("--allow-root"), "stderr: {err}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn stdin_matches_are_visible_before_eof() {
		let stdout = Arc::new(Mutex::new(None));
		let snapshot = Arc::new(Mutex::new(Vec::new()));
		let stdin = Box::new(SnapshottingStdin {
			pos: 0,
			snapped: false,
			stdout: Arc::clone(&stdout),
			snapshot: Arc::clone(&snapshot),
		});
		let (mut host, capture) = Host::for_test_with_stdin("grep", stdin, "/");
		*stdout.lock() = Some(capture.stdout_buffer());

		let parsed = Grep::try_parse_from(["grep", "hit", "-"]).unwrap();
		assert_eq!(parsed.run(&mut host).await, 0, "{}", capture.err());

		// A regression re-buffering grep's output makes matches invisible until EOF.
		assert_eq!(snapshot.lock().as_slice(), b"hit\n");
	}

	/// A NUL-bearing buffer emitted raw matches, including lines before its NUL.
	#[tokio::test(flavor = "multi_thread")]
	async fn binary_detection_applies_to_the_whole_read() {
		let input = "x\na\0b\n";
		let notice = "grep: (standard input): binary file matches\n";
		for (args, code, out, err) in [
			(&["a"][..], 0, "", notice),
			(&["-n", "x"], 0, "", notice),
			(&["-o", "a"], 0, "", notice),
			(&["-s", "a"], 0, "", notice),
			(&["z"], 1, "", ""),
			(&["-a", "a"], 0, "a\0b\n", ""),
			(&["--text", "a"], 0, "a\0b\n", ""),
			(&["--binary-files=without-match", "x"], 1, "", ""),
			(&["-I", "a"], 1, "", ""),
			(&["-c", "a"], 0, "1\n", ""),
			(&["-cI", "a"], 1, "0\n", ""),
			(&["-l", "a"], 0, "(standard input)\n", ""),
			(&["-lI", "a"], 1, "", ""),
			(&["-q", "a"], 0, "", ""),
			(&["-qI", "a"], 1, "", ""),
			(&["-oI", "a"], 1, "", ""),
		] {
			let actual = run(args, input).await;
			assert_eq!((actual.0, actual.1.as_str(), actual.2.as_str()), (code, out, err), "{args:?}");
		}
	}

	/// A binary match used to send data to stdout instead of naming the file on stderr.
	#[tokio::test(flavor = "multi_thread")]
	async fn binary_file_reports_its_operand_on_stderr() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("data"), b"x\na\0b\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-n", "x", "data"], "", tree.path()).await;
		assert_eq!(code, 0);
		assert!(capture.out().is_empty());
		assert_eq!(capture.err(), "grep: data: binary file matches\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn max_count_and_no_match_statuses_are_gnu_compatible() {
		let (code, out, err) = run(&["-m1", "hit"], "hit\nmiss\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "hit\n");
		// Other matching lines within trailing context use the context prefix
		// and don't count toward the limit.
		let (code, out, err) = run(&["-n", "-m1", "-A2", "hit"], "hit\nhit\nctx\nhit\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "1:hit\n2-hit\n3-ctx\n", ""));
		let (code, out, _) = run(&["absent"], "hit\n").await;
		assert_eq!(code, 1);
		assert!(out.is_empty());
	}

	/// GNU grep 3.11's `-L -m 0` selects no line, yet lists each input it
	/// opens once its first read returns, and never runs the matcher: a `-P`
	/// pattern that passes PCRE2's match limit on the input cannot fail it.
	/// Every other `-m 0` search exits 1 before it compiles the pattern or
	/// opens an input: without `-L`, under `-q`, and with a standard output
	/// on the null device, which GNU takes for `-q`. Regressed: `-L -m 0`
	/// listed nothing, and `-m 0` refused an invalid pattern it never used.
	#[tokio::test(flavor = "multi_thread")]
	async fn files_without_match_at_a_zero_limit_lists_each_input() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("t"), "x\n").unwrap();
		std::fs::write(tree.path().join("abc"), "a\nb\nc\n").unwrap();
		std::fs::write(tree.path().join("bt"), format!("{}b\n", "a".repeat(40))).unwrap();
		std::fs::create_dir_all(tree.path().join("d/sub")).unwrap();
		std::fs::write(tree.path().join("d/t"), "x\n").unwrap();
		std::fs::write(tree.path().join("d/sub/u"), "a\n").unwrap();
		let tree_listing = "d/sub/u\nd/t\n".replace('/', std::path::MAIN_SEPARATOR_STR);
		for (args, stdin, expected) in [
			(&["-L", "-m0", "x", "t"][..], "", (1, "t\n", "")),
			(&["-L", "-m0", "x", "t", "abc"], "", (1, "t\nabc\n", "")),
			(&["-c", "-L", "-m0", "x", "t", "abc"], "", (1, "t\nabc\n", "")),
			(&["-L", "-m0", "-P", "^(a|aa)+$", "bt"], "", (1, "bt\n", "")),
			(&["-rL", "-m0", "x", "d"], "", (1, tree_listing.as_str(), "")),
			(&["-L", "-m0", "x"], "x\n", (1, "(standard input)\n", "")),
			(&["-q", "-L", "-m0", "x", "nosuch"], "", (1, "", "")),
			(&["-l", "-m0", "x", "t"], "", (1, "", "")),
			(&["-l", "-m0", "-E", "a(", "abc"], "", (1, "", "")),
			(&["-q", "-L", "-m0", "-E", "a(", "abc"], "", (1, "", "")),
			(&["-L", "-l", "-m0", "-E", "a(", "abc"], "", (1, "", "")),
			(&["-L", "-m0", "-E", "a(", "abc"], "", (2, "", "grep: Unmatched ( or \\(\n")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), expected, "grep {args:?}");
		}
		let (code, capture) = run_async_util::<Grep>(&["-L", "-m0", "x", "t", "nosuch"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (2, "t\n"));
		assert!(capture.err().contains("nosuch"), "{}", capture.err());
		// Without the zero limit the matcher passes its match limit on `bt`.
		let (code, capture) = run_async_util::<Grep>(&["-L", "-P", "^(a|aa)+$", "bt"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (2, ""), "{}", capture.err());

		// A standard output on the null device: no pattern is compiled and no
		// input is opened, so neither an invalid pattern nor a missing input
		// draws a message.
		let null = std::path::Path::new(if cfg!(windows) { "NUL" } else { "/dev/null" });
		for args in [
			&["-L", "-m0", "x", "nosuch"][..],
			&["-L", "-m0", "x", "t", "nosuch"],
			&["-L", "-m0", "-E", "a(", "abc"],
		] {
			assert_eq!(run_with_stdout_file(args, tree.path(), null).await, (1, String::new()), "grep {args:?}");
		}

		// GNU's first read of standard input is 96 KiB: of 100,000 bytes it
		// leaves 1,696 to the next reader.
		let big = tree.path().join("big");
		std::fs::write(&big, "a\n".repeat(50_000)).unwrap();
		let stdin = Arc::new(std::fs::File::open(&big).unwrap());
		let (mut host, capture) = Host::for_test_async("grep", "", tree.path());
		host.set_test_stdin(openfiles::OpenFile::File(Arc::clone(&stdin)));
		let code = run_parsed(&["-L", "-m0", "x"], &mut host).await;
		host.sync_output().await.unwrap();
		assert_eq!((code, capture.out().as_str()), (1, "(standard input)\n"), "{}", capture.err());
		assert_eq!(std::io::Seek::stream_position(&mut &*stdin).unwrap(), 98_304);

		// One read of an input that never ends, then the listing.
		#[cfg(unix)]
		{
			let listed = run_async_util::<Grep>(&["-L", "-m0", "x", "/dev/zero"], "", tree.path());
			let (code, capture) = tokio::time::timeout(std::time::Duration::from_secs(10), listed)
				.await
				.expect("grep -L -m0 read /dev/zero past its first read");
			assert_eq!((code, capture.out().as_str()), (1, "/dev/zero\n"), "{}", capture.err());
		}
	}

	/// `-e` exists so a pattern may start with `-` (GNU grep); clap used to
	/// read `-e --canary` as an unknown `--canary` flag and exit 2.
	#[tokio::test(flavor = "multi_thread")]
	async fn regexp_operand_may_start_with_a_dash() {
		let input = "x --canary\n-> y\nz\n";
		let (code, out, err) = run(&["-e", "--canary"], input).await;
		assert_eq!((code, out.as_str()), (0, "x --canary\n"), "{err}");
		let (code, out, err) = run(&["-ne", "->", "--regexp", "-z"], input).await;
		assert_eq!((code, out.as_str()), (0, "2:-> y\n"), "{err}");
	}

	/// `$` in `-o` / `-z` patterns anchors at the end of the line, as in GNU grep.
	#[tokio::test(flavor = "multi_thread")]
	async fn only_matching_anchors_at_end_of_terminated_lines() {
		let input = "v1.2.3\nx=42\n";
		for (args, stdin, expected) in [
			(&["-o", "c$"][..], "abc\n", "c\n"),
			(&["-o", "c$"], "abc", "c\n"),
			(&["-oE", "[0-9]+$"], input, "3\n42\n"),
			(&["-nboE", "[0-9]+$"], input, "1:5:3\n2:9:42\n"),
			(&["-zoE", "[0-9]+$"], "v1.2.3\0x=42\0", "3\x0042\0"),
			(&["-zE", "[0-9]+$"], "v1.2.3\0x=42\0", "v1.2.3\0x=42\0"),
			(&["-ox", "abc"], "abc\nab\n", "abc\n"),
			(&["-o", "^.*$"], "a\nb\n", "a\nb\n"),
		] {
			let (code, out, err) = run(args, stdin).await;
			assert_eq!((code, out.as_str()), (0, expected), "grep {args:?}: {err}");
		}
		let (code, out, err) = run(&["-coE", "[0-9]+$"], input).await;
		assert_eq!((code, out.as_str()), (0, "2\n"), "{err}");
		// `$` ends the NUL-terminated record, not a line inside it.
		let (code, out, err) = run(&["-zo", "b$"], "ab\ncd\0").await;
		assert_eq!((code, out.as_str()), (1, ""), "{err}");
	}

	/// Under `-z`, `-c` ends each count line with `\n`, not NUL, while `-Z`
	/// still puts NUL after a prefixed file name. Expectations are GNU grep
	/// 3.8's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_count_ends_with_newline() {
		let (code, out, err) = run(&["-zc", "[0-9]$"], "a1\0b2\0").await;
		assert_eq!((code, out.as_str()), (0, "2\n"), "stdin: {err}");

		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0b2\0").unwrap();
		std::fs::write(tree.path().join("g"), "xx\0").unwrap();
		let (code, capture) =
			run_async_util::<Grep>(&["-zc", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "f:2\ng:0\n"), "files: {}", capture.err());
		let (code, capture) =
			run_async_util::<Grep>(&["-zZc", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!(
			(code, capture.out().as_str()),
			(0, concat!("f\0", "2\n", "g\0", "0\n")),
			"-zZc: {}",
			capture.err()
		);
	}

	/// Under `-z`, `-l` ends each matching path with `\n`, not NUL, unless `-Z`
	/// asks for NUL-terminated paths. Expectations are GNU grep 3.8's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_files_with_matches_ends_with_newline() {
		let (code, out, err) = run(&["-zl", "[0-9]$"], "a1\0b2\0").await;
		assert_eq!((code, out.as_str()), (0, "(standard input)\n"), "stdin: {err}");

		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0b2\0").unwrap();
		std::fs::write(tree.path().join("g"), "xx\0").unwrap();
		let (code, capture) =
			run_async_util::<Grep>(&["-zl", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "f\n"), "files: {}", capture.err());
		let (code, capture) =
			run_async_util::<Grep>(&["-zZl", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "f\0"), "-zZl: {}", capture.err());
	}

	/// Under `-z`, `-L` ends each non-matching path with `\n`, not NUL, unless
	/// `-Z` asks for NUL-terminated paths. Expectations are GNU grep 3.8's
	/// bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_files_without_match_ends_with_newline() {
		let (code, out, err) = run(&["-zL", "[0-9]$"], "xx\0").await;
		assert_eq!((code, out.as_str()), (1, "(standard input)\n"), "stdin: {err}");

		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0b2\0").unwrap();
		std::fs::write(tree.path().join("g"), "xx\0").unwrap();
		let (code, capture) =
			run_async_util::<Grep>(&["-zL", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "g\n"), "files: {}", capture.err());
		let (code, capture) =
			run_async_util::<Grep>(&["-zZL", "[0-9]$", "f", "g"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "g\0"), "-zZL: {}", capture.err());
	}

	/// Under `-z`, context lines keep NUL while the separator between context
	/// groups, `--` or the one `--group-separator` gives, ends with `\n`.
	/// Expectations are GNU grep 3.8's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_group_separator_ends_with_newline() {
		let input = "a1\0bb\0cc\0dd\0e2\0";
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), input).unwrap();
		for (args, want) in [
			(&["-zA", "1", "[0-9]$"][..], concat!("a1\0", "bb\0", "--\n", "e2\0")),
			(
				&["-zn", "-C", "1", "[0-9]$"][..],
				concat!("1:a1\0", "2-bb\0", "--\n", "4-dd\0", "5:e2\0"),
			),
			(
				&["-zA", "1", "--group-separator=XX", "[0-9]$"][..],
				concat!("a1\0", "bb\0", "XX\n", "e2\0"),
			),
			// An explicit zero context separates non-adjacent records too.
			(&["-zA0", "[0-9]$"][..], concat!("a1\0", "--\n", "e2\0")),
		] {
			let (code, out, err) = run(args, input).await;
			assert_eq!((code, out.as_str()), (0, want), "stdin {args:?}: {err}");
			let mut file_args = args.to_vec();
			file_args.push("f");
			let (code, capture) = run_async_util::<Grep>(&file_args, "", tree.path()).await;
			let out = capture.out();
			assert_eq!((code, out.as_str()), (0, want), "file {args:?}: {}", capture.err());
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pattern_file_is_resolved_against_shell_cwd() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("patterns"), "alpha\nbeta\n").unwrap();
		std::fs::write(tree.path().join("haystack"), "alpha\ngamma\nbeta\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-f", "patterns", "haystack"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "alpha\nbeta\n");
	}

	/// A file with no line terminator used to make grep buffer it whole: on a
	/// sparse file that is an endless line of NUL bytes, and the host process
	/// grew until the kernel killed it. Now that file is a per-file error and
	/// the walk still reports matches in the other files.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn line_longer_than_the_limit_is_a_file_error_not_unbounded_memory() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Grep>(&["-arl", "needle", "."], "", tree.path()).await;

		assert_eq!(code, 2, "an unreadable file makes the status 2, as in GNU grep");
		assert_eq!(capture.out(), "./small\n");
		let err = capture.err();
		assert!(err.contains("grep: ./big: line longer than 256 MiB, not searched"), "{err}");
	}

	/// `-f` used to read the whole pattern file into memory, so pointing it at
	/// a sparse file (or an endless stdin) killed the host. Now an over-size
	/// pattern file is refused before anything is searched.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn pattern_file_larger_than_the_limit_is_refused() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Grep>(&["-f", "big", "small"], "", tree.path()).await;

		assert_eq!(code, 2);
		assert_eq!(capture.out(), "");
		let err = capture.err();
		assert!(err.contains("grep: big: pattern file larger than 256 MiB"), "{err}");
	}

	/// Drains `input` through the line bound, as the searcher would, and
	/// returns the typed limit error if one stopped it.
	fn drain_bounded(input: impl Read, terminator: Option<u8>) -> Option<String> {
		let mut input = input;
		let mut run = 0;
		let mut buf = vec![0u8; 64 * 1024];
		loop {
			let read = input.read(&mut buf).unwrap();
			if read == 0 {
				return None;
			}
			match check_run(terminator, &mut run, &buf[..read]) {
				Ok(()) => {},
				Err(error) => {
					assert!(
						error.get_ref().is_some_and(|inner| inner.is::<LineLimitExceeded>()),
						"untyped error: {error}"
					);
					return Some(describe_search_error(&error));
				},
			}
		}
	}

	/// The bound counts the unterminated run, including one that a terminator
	/// later in the same read closes: a line one byte over fails with the typed
	/// error whether or not it is ever terminated, and a terminator resets it.
	#[test]
	fn line_bound_fails_one_byte_past_the_limit_with_a_typed_error() {
		let limit = MAX_LINE_BYTES as u64;
		let line = || io::repeat(b'x').take(limit);

		assert_eq!(drain_bounded(line().chain(&b"\n"[..]).chain(line()), Some(b'\n')), None);
		let over = Some("line longer than 256 MiB, not searched".to_owned());
		assert_eq!(drain_bounded(line().chain(&b"x"[..]), Some(b'\n')), over);
		assert_eq!(drain_bounded(line().chain(&b"x\nshort\n"[..]), Some(b'\n')), over);
		assert_eq!(
			drain_bounded(line().chain(&b"\n"[..]).chain(line()).chain(&b"\n"[..]), None),
			Some("file larger than 256 MiB, not searched".to_owned())
		);
	}

	/// Runs `grep` with `args` in `cwd` and stdout redirected (`>>`) into
	/// `stdout_path`, the way the shell sets it up, returning its exit status
	/// together with the captured stderr.
	async fn run_with_stdout_file(
		args: &[&str],
		cwd: &std::path::Path,
		stdout_path: &std::path::Path,
	) -> (i32, String) {
		let stdout = std::fs::OpenOptions::new()
			.append(true)
			.open(stdout_path)
			.expect("stdout file");
		let (mut host, capture) = Host::for_test_async("grep", "", cwd);
		host.set_test_stdout(openfiles::OpenFile::File(Arc::new(stdout)));
		let code = run_parsed(args, &mut host).await;
		(code, capture.err())
	}

	/// Runs `grep` with `args` and standard input and stdout both on `path`,
	/// the way `… < out >> out` sets them up, returning its exit status
	/// together with the captured stderr.
	async fn run_with_stdin_and_stdout_file(
		args: &[&str],
		cwd: &std::path::Path,
		path: &std::path::Path,
	) -> (i32, String) {
		let stdout = std::fs::OpenOptions::new()
			.append(true)
			.open(path)
			.expect("stdout file");
		let stdin = std::fs::OpenOptions::new()
			.read(true)
			.open(path)
			.expect("stdin file");
		let (mut host, capture) = Host::for_test_async("grep", "", cwd);
		host.set_test_stdin(openfiles::OpenFile::File(Arc::new(stdin)));
		host.set_test_stdout(openfiles::OpenFile::File(Arc::new(stdout)));
		let code = run_parsed(args, &mut host).await;
		(code, capture.err())
	}

	/// Parses `args` as the adapter does, runs `grep` on `host`, and drains
	/// the output the body buffered.
	async fn run_parsed(args: &[&str], host: &mut Host) -> i32 {
		let argv = std::iter::once(OsString::from("grep"))
			.chain(args.iter().copied().map(OsString::from))
			.collect::<Vec<_>>();
		let argv = Grep::rewrite_argv(argv).expect("rewrite argv");
		let parsed = Grep::try_parse_from(argv).expect("parse");
		run_caught_async::<Grep>(parsed, host).await
	}

	/// Contract: grep refuses to search the file its own output lands in.
	///
	/// GNU grep rejects that input with exit status 2 and "input file is also
	/// the output", because the matches it writes would be read back and
	/// matched again. A consumer that redirects grep's output into a file it
	/// also searches must see that diagnostic rather than a growing file.
	#[tokio::test(flavor = "multi_thread")]
	async fn searching_the_output_file_itself_is_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-m2", "needle", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("input file is also the output"), "{err}");
		// The refused input is left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: grep refuses standard input that is the file its output lands
	/// in.
	///
	/// GNU grep reports `(standard input): input file is also the output` and
	/// exits 2, because the matches it writes would be read back and matched
	/// again; the input is never read at all.
	#[tokio::test(flavor = "multi_thread")]
	async fn reading_standard_input_that_is_the_output_file_is_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdin_and_stdout_file(&["needle", "-"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(
			err.contains("(standard input): input file is also the output"),
			"{err}"
		);
		// The refused input is left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: `--label` names standard input in the refusal diagnostic.
	///
	/// GNU grep reports the label it was given, not the generic
	/// `(standard input)`, when it refuses an input that is also its output.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_label_names_standard_input_in_the_refusal_diagnostic() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdin_and_stdout_file(&["--label=foo", "needle", "-"], tree.path(), &path)
				.await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("grep: foo: input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: `--no-messages` silences the refusal but keeps its status.
	///
	/// GNU grep still exits 2 for an input that is also its output when `-s`
	/// is given; only the diagnostic is suppressed.
	#[tokio::test(flavor = "multi_thread")]
	async fn no_messages_suppresses_the_refusal_message_but_not_its_status() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-s", "needle", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2);
		assert_eq!(err, "");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// GNU grep 3.11's `-s` silences "Is a directory" as it silences any input
	/// it cannot read; the status stays 2. Without `-s` the message stays.
	/// Failure mode: `grep -s` prints `grep: DIR: Is a directory`, or `grep`
	/// without `-s` drops it.
	#[tokio::test(flavor = "multi_thread")]
	async fn no_messages_silences_a_directory_operand() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f1"), "zz\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-s", "zz", ".", "f1"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (2, "f1:zz\n", ""));
		let (code, capture) = run_async_util::<Grep>(&["zz", ".", "f1"], "", tree.path()).await;
		assert_eq!(
			(code, capture.out().as_str(), capture.err().as_str()),
			(2, "f1:zz\n", "grep: .: Is a directory\n")
		);
	}

	/// Contract: a recursive search refuses the output file it walks into.
	///
	/// GNU grep names the offending file by its path under the searched
	/// directory and exits 2.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_recursive_search_refuses_the_output_file_it_walks_into() {
		let tree = tempfile::tempdir().unwrap();
		let dir = tree.path().join("tree");
		std::fs::create_dir(&dir).unwrap();
		let path = dir.join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		let (code, err) = run_with_stdout_file(&["-r", "needle", "tree"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		// The name is built with `Path::join`, as the implementation builds
		// it, so the separator is the native one.
		let named = Path::new("tree").join("out.txt");
		assert!(
			err.contains(&format!("{}: input file is also the output", named.display())),
			"{err}"
		);
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: the modes whose output cannot feed back into the search still
	/// read the file they write to.
	///
	/// GNU grep exempts them from the same-file rejection: `-q`, `-c` and the
	/// list modes write at most one line per file, and `-m1` stops after the
	/// first match. Each row below checks the record the mode leaves in the
	/// file it read, and the exit status it reports.
	#[tokio::test(flavor = "multi_thread")]
	async fn modes_that_cannot_feed_their_output_back_still_read_the_output_file() {
		for (args, expected_code, expected_file) in [
			(&["-q", "needle", "out.txt"][..], 0, &b"needle\n"[..]),
			(&["-c", "needle", "out.txt"][..], 0, &b"needle\n1\n"[..]),
			(&["-l", "needle", "out.txt"][..], 0, &b"needle\nout.txt\n"[..]),
			// A file without a match is the one `-L` lists, so it prints its
			// name and reports that no line matched.
			(&["-L", "absent", "out.txt"][..], 1, &b"needle\nout.txt\n"[..]),
			(&["-m1", "needle", "out.txt"][..], 0, &b"needle\nneedle\n"[..]),
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\n").unwrap();
			let (code, err) = run_with_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, expected_code, "{args:?}: {err}");
			assert_eq!(std::fs::read(&path).unwrap(), *expected_file, "{args:?}: {err}");
		}
	}

	/// Contract: the modes whose output cannot feed back into the search still
	/// read standard input that is also the output file.
	///
	/// The exemption holds for standard input as well as for a named file.
	#[tokio::test(flavor = "multi_thread")]
	async fn modes_that_cannot_feed_their_output_back_still_read_standard_input() {
		for (args, expected_code, expected_file) in [
			(&["-q", "needle"][..], 0, &b"needle\n"[..]),
			(&["-c", "needle"][..], 0, &b"needle\n1\n"[..]),
			(&["-l", "needle"][..], 0, &b"needle\n(standard input)\n"[..]),
			(&["-L", "absent"][..], 1, &b"needle\n(standard input)\n"[..]),
			(&["-m1", "needle"][..], 0, &b"needle\nneedle\n"[..]),
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\n").unwrap();
			let (code, err) =
				run_with_stdin_and_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, expected_code, "{args:?}: {err}");
			assert_eq!(std::fs::read(&path).unwrap(), *expected_file, "{args:?}: {err}");
		}
	}

	/// Contract: a search with no pattern at all is not reading its own
	/// output.
	///
	/// GNU grep reads a file whose pattern file is empty, reports that no line
	/// matched, and leaves the file alone: the search selects no record, so it
	/// writes nothing that could be read back.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_search_with_no_patterns_is_not_refused_as_the_output_file() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		std::fs::write(tree.path().join("patterns"), "").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-f", "patterns", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 1, "{err}");
		assert!(!err.contains("input file is also the output"), "{err}");
		// The file is read, and left exactly as it was.
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: an inverted search with no pattern at all is still refused.
	///
	/// The boundary of the exemption above: with no pattern the matcher
	/// matches nothing, and an inverted search of it selects every record.
	/// GNU grep therefore still rejects the file it writes into.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_inverted_search_with_no_patterns_is_still_refused() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\n").unwrap();
		std::fs::write(tree.path().join("patterns"), "").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-v", "-f", "patterns", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 2, "{err}");
		assert!(err.contains("input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\n");
	}

	/// Contract: an inverted empty pattern is not reading its own output.
	///
	/// GNU grep searches a file with `grep -v ''` and writes nothing: the empty
	/// pattern matches every record, so the inverted search selects none of
	/// them and the file it reads is not its own output.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_inverted_empty_pattern_is_not_refused_as_the_output_file() {
		let tree = tempfile::tempdir().unwrap();
		let path = tree.path().join("out.txt");
		std::fs::write(&path, "needle\nother\n").unwrap();
		let (code, err) =
			run_with_stdout_file(&["-v", "-e", "", "out.txt"], tree.path(), &path).await;
		assert_eq!(code, 1, "{err}");
		assert!(!err.contains("input file is also the output"), "{err}");
		assert_eq!(std::fs::read(&path).unwrap(), b"needle\nother\n");
	}

	/// Contract: an empty pattern constrained by `-x` or `-w` is still refused.
	///
	/// The boundary of the exemption above: `-x` limits the empty pattern to
	/// empty lines and `-w` leaves it matching nothing, so an inverted search
	/// of either still selects records and can write into the file it reads.
	/// GNU grep rejects that file.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_constrained_inverted_empty_pattern_is_still_refused() {
		for args in [
			&["-v", "-x", "-e", "", "out.txt"][..],
			&["-v", "-w", "-e", "", "out.txt"][..],
		] {
			let tree = tempfile::tempdir().unwrap();
			let path = tree.path().join("out.txt");
			std::fs::write(&path, "needle\nother\n").unwrap();
			let (code, err) = run_with_stdout_file(args, tree.path(), &path).await;
			assert_eq!(code, 2, "{args:?}: {err}");
			assert!(err.contains("input file is also the output"), "{args:?}: {err}");
			assert_eq!(
				std::fs::read(&path).unwrap(),
				b"needle\nother\n",
				"{args:?}: {err}"
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn perl_mode_supports_lookbehind() {
		let (code, out, err) = run(&["-P", "(?<=foo)bar"], "foobar\nbar\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foobar\n");
	}

	/// GNU grep 3.11 (Debian 13, measured) matches an ASCII digit alone with
	/// `\d` under `-P` in every locale. `٣` (an Arabic-Indic digit) is
	/// no `\d` and is a `\D`, also where the pattern's own `)` closes the group
	/// grep wraps it in. Failure mode: PCRE2's Unicode properties, which grep
	/// turns on in a UTF-8 locale, made `\d` match `٣`. Each count and exit
	/// status is GNU grep 3.11's, in C.UTF-8 and in C.
	#[tokio::test(flavor = "multi_thread")]
	async fn perl_mode_matches_only_ascii_digits_with_d() {
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		if !crate::locale::ctype_is_utf8(&probe) {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		for locale in ["C.UTF-8", "C"] {
			for (args, stdin, expected) in [
				(&["-Pc", r"\d"][..], "\u{663}\n", (1, "0\n")),
				(&["-Pc", r"\D"], "\u{663}\n", (0, "1\n")),
				(&["-Pc", r"[\d]"], "\u{663}\n", (1, "0\n")),
				(&["-Pc", r"[^\d]"], "\u{663}\n", (0, "1\n")),
				(&["-Po", r"\d+"], "1\u{663}2\n", (0, "1\n2\n")),
				(&["-Pc", r"\d"], "7\n", (0, "1\n")),
				(&["-Pcw", r"x)|(\d"], "\u{663}\n", (1, "0\n")),
			] {
				let (code, out, err) = run_in_locale(args, stdin.as_bytes(), locale).await;
				let out = String::from_utf8_lossy(&out);
				assert_eq!((code, &*out), expected, "LC_ALL={locale} grep {args:?}: {err}");
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn compact_numeric_context_is_rewritten_before_clap() {
		let input = "a\nhit\nb\ngap\nc\nhit\nd\n";
		let (code, out, err) = run(&["-1", "--group-separator=@", "hit"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "a\nhit\nb\n@\nc\nhit\nd\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_rules_filter_walk_and_preserve_relative_names() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("keep.rs"), "hit\n").unwrap();
		std::fs::write(tree.path().join("drop.txt"), "hit\n").unwrap();
		std::fs::create_dir(tree.path().join("vendor")).unwrap();
		std::fs::write(tree.path().join("vendor/hidden.rs"), "hit\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-r", "--include=*.rs", "--exclude-dir=vendor", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert!(capture.out().contains("keep.rs:hit"));
		assert!(!capture.out().contains("drop.txt"));
		assert!(!capture.out().contains("hidden.rs"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_search_prints_files_in_path_order() {
		let tree = tempfile::tempdir().unwrap();
		let files = ["t/z.txt", "t/b/1.txt", "t/a/c/2.txt", "t/a/b/3.txt", "t/a/0.txt", "t/m.txt"];
		for file in files {
			let path = tree.path().join(file);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, "hit\n").unwrap();
		}
		let (code, capture) = run_async_util::<Grep>(&["-rl", "hit", "t"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		let expected: String = ["t/a/0.txt", "t/a/b/3.txt", "t/a/c/2.txt", "t/b/1.txt", "t/m.txt", "t/z.txt"]
			.iter()
			.map(|path| format!("{}\n", path.replace('/', std::path::MAIN_SEPARATOR_STR)))
			.collect();
		assert_eq!(capture.out(), expected);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn quiet_match_wins_over_later_error() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("hit"), "needle\n").unwrap();
		let (code, capture) = run_async_util::<Grep>(&["-q", "needle", "hit", "missing"], "", tree.path()).await;
		assert_eq!(code, 0);
		assert!(capture.out().is_empty());
		assert!(capture.err().is_empty());
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn byte_offsets_labels_and_nul_separators_are_rendered() {
		let (code, out, err) = run(&["-bn", "hit"], "no\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2:3:hit\n");
		let (code, out, err) = run(&["--label=pipe", "-HZ", "hit"], "hit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out.as_bytes(), b"pipe\0hit\n");
	}

	/// GNU grep 3.11 reads the letter classes as glibc defines them in a
	/// UTF-8 locale: `[[:alpha:]]` holds `ß`, the numeral `Ⅻ` and a digit that
	/// is not ASCII (`٣`), `[[:lower:]]` the ordinal `ª`, both cases the
	/// title-case `ǅ`, and with case ignored `[[:lower:]]` is `[[:alpha:]]`,
	/// which holds `中`, also beside a pattern the engine cannot run and on a
	/// line that is not UTF-8. Regressed: the classes held ASCII letters
	/// alone.
	#[tokio::test(flavor = "multi_thread")]
	async fn utf8_letter_classes_answer_as_gnu() {
		for (args, stdin, expected) in [
			(&["-w", "[[:alpha:]]"][..], "ÀB\nß\n".as_bytes(), "ß\n"),
			(&["-x", "[[:alpha:]]"], "٣\n3\n".as_bytes(), "٣\n"),
			(&["-x", "[[:alnum:]]"], "٣\n3\n".as_bytes(), "٣\n3\n"),
			(&["-x", "[[:lower:]]"], "ª\nǅ\nA\n".as_bytes(), "ª\nǅ\n"),
			(&["-x", "[[:upper:]]"], "ǅ\nÀ\na\n".as_bytes(), "ǅ\nÀ\n"),
			(&["-ix", "[[:lower:]]"], "中\n3\nx\n".as_bytes(), "中\nx\n"),
			(&["-x", "-e", "[[:alpha:]]", "-e", r"\(y\)\1"], "Ⅻ\n".as_bytes(), "Ⅻ\n"),
			(&["-c", "-e", "^[[:alpha:]]", "-e", r"\(x\)\1"], &b"\xc3\xa9\xff\n"[..], "1\n"),
			// The shell hands grep the byte `\351` of `$'\351x'` as U+FFFD.
			(&["-c", "-e", "^[[:alpha:]]", "-e", "\u{fffd}x"], &b"\xc3\xa9\xff\n"[..], "1\n"),
		] {
			let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
			host.set_test_var("LC_ALL", "C.UTF-8");
			if !crate::locale::ctype_is_utf8(&host) {
				eprintln!("skipping: the C.UTF-8 locale is not installed");
				return;
			}
			let code = run_parsed(args, &mut host).await;
			assert_eq!((code, capture.out().as_str()), (0, expected), "grep {args:?}: {}", capture.err());
		}
	}

	/// A letter class of a UTF-8 locale holds thousands of characters, and the
	/// engine compiles each copy a repeat makes in full, so the patterns of a
	/// search get those classes only while they fit in
	/// `UTF8_CLASSES_SIZE_LIMIT` together, and past it the engine's ASCII
	/// classes, as on `main`. The bound admits 42 copies of `[[:alpha:]]`, and
	/// 42 of `[[:upper:]]` under `-i`, where it is `[[:alpha:]]`: on the line
	/// `é` GNU grep 3.11 counts 1 with 42 copies and with 43, and this grep
	/// counts 1 with 42 and 0 with 43, as `main` does. A search past the
	/// engine's own limit matches `a`, as in GNU grep. Regressed: it exited 2,
	/// "Regular expression too big".
	#[tokio::test(flavor = "multi_thread")]
	async fn repeated_letter_classes_past_the_size_bound_are_ascii() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("classes"), "[[:alpha:]]\\{1,40\\}\n".repeat(100)).unwrap();
		let mut failed = Vec::new();
		for (args, stdin, expected) in [
			// Just inside the bound, and just past it.
			(&["-c", r"[[:alpha:]]\{1,42\}"][..], "é\n", (0, "1\n")),
			(&["-c", r"[[:alpha:]]\{1,43\}"], "é\n", (1, "0\n")),
			(&["-ci", r"[[:upper:]]\{1,42\}"], "é\n", (0, "1\n")),
			(&["-ci", r"[[:upper:]]\{1,43\}"], "é\n", (1, "0\n")),
			// Past the engine's limit, a BRE: the bounded build refuses the
			// whole list at once.
			(&["-c", r"[[:alpha:]]\{1,5000\}"], "a\n", (0, "1\n")),
			// An ERE, built without the literal fallback.
			(&["-cE", "[[:alpha:]]{1,5000}"], "a\n", (0, "1\n")),
			// Beside a back-reference the list does not parse, and the
			// bounded build refuses the class in its own pattern.
			(&["-c", "-e", r"[[:alpha:]]\{1,5000\}", "-e", r"\(b\)\1"], "a\n", (0, "1\n")),
			// 100 patterns that each fit in the bound, counted together.
			(&["-c", "-f", "classes"], "a\n", (0, "1\n")),
		] {
			let (mut host, capture) = Host::for_test_async("grep", stdin, tree.path());
			host.set_test_var("LC_ALL", "C.UTF-8");
			if !crate::locale::ctype_is_utf8(&host) {
				eprintln!("skipping: the C.UTF-8 locale is not installed");
				return;
			}
			let code = run_parsed(args, &mut host).await;
			let (out, err) = (capture.out(), capture.err());
			if (code, out.as_str()) != expected {
				failed.push(format!("grep {args:?} on {stdin:?}: {code}, {out:?}: {err}"));
			}
		}
		assert!(failed.is_empty(), "{failed:#?}");
	}

	/// GNU grep's `setlocale(LC_ALL, "")` keeps the C locale when any
	/// category the shell names cannot load, whatever `LC_CTYPE` names: each
	/// matcher that reads characters (classes, `.`, `-i`, `-F -i`) then sees
	/// `é` as two bytes. Failure mode: grep matched `é` as one letter where GNU
	/// grep 3.11 does not.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn an_unloadable_category_leaves_grep_in_the_c_locale() {
		const MISSING: &str = "xx_YY.UTF-8";
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		if !crate::locale::ctype_is_utf8(&probe) || crate::locale::locale_loadable(MISSING, libc::LC_COLLATE_MASK) {
			eprintln!("skipping: needs C.UTF-8 and a C library that refuses {MISSING}");
			return;
		}
		for args in [&["-c", "[[:alpha:]]"][..], &["-c", "^.$"], &["-ci", "É"], &["-Fic", "É"]] {
			for (collate, expected) in [(None, (0, "1\n")), (Some(MISSING), (1, "0\n"))] {
				let (mut host, capture) = Host::for_test_async("grep", "é\n", "/");
				host.set_test_var("LC_CTYPE", "C.UTF-8");
				if let Some(collate) = collate {
					host.set_test_var("LC_COLLATE", collate);
				}
				let code = run_parsed(args, &mut host).await;
				assert_eq!((code, capture.out().as_str()), expected, "LC_COLLATE={collate:?} grep {args:?}");
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn basic_mode_is_posix_bre_and_extended_mode_is_strict() {
		let (code, out, err) = run(&["-A", "1", "fail)"], "ok\n(1 fail)\nnext\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "(1 fail)\nnext\n");
		// GNU grep 3.11 reads an ERE `)` that closes no group as a literal;
		// this was a parse error.
		let (code, out, err) = run(&["-E", "fail)"], "fail)\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "fail)\n", ""));
		// In a BRE a bare `+` is a LITERAL, so `fo+` does not match `foooo`.
		// This assertion previously expected `foooo`, which is ERE
		// behaviour; `/usr/bin/grep -e 'fo+' -e 'bar)' -h` on this input
		// prints `bar)` alone on both GNU and BSD grep. Use `fo\+` for the
		// quantifier.
		let (code, out, err) =
			run(&["-e", "fo+", "-e", "bar)", "-h"], "foooo\nbar)\nbaz\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "bar)\n");
		let (code, out, err) = run(&["-e", r"fo\+", "-h"], "foooo\nbar)\nbaz\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foooo\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn gnu_basic_alternation_and_color_aliases_are_supported() {
		let input = "\"tools.commands\": {}\n\"tools.toolbox\": {}\n\"tools.other\": {}\n";
		let (code, out, err) = run(&["-c", r"tools.commands\|tools.toolbox"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");
		for color in ["--color=auto", "--color=always", "--color=never", "--color"] {
			let (code, out, err) = run(&[color, "foo"], "foo\nbar\n").await;
			assert_eq!(code, 0, "{err}");
			assert_eq!(out, "foo\n");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn version_is_reported_on_stdout() {
		let (code, out, err) = run(&["--version"], "").await;
		assert_eq!(code, 0);
		assert!(err.is_empty());
		assert!(out.contains("grep") && out.contains("pi-uu-grep"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn repetition_with_no_operand_is_literal_in_bre_and_invalid_in_ere() {
		// Measured against GNU/BSD grep 2.6.0 on the same fixture. Before
		// this, every BRE row below returned 5 - the whole file - because
		// `^+` reached the engine as an operator and compiled to `(?:^)+`,
		// matching the empty string at every line start.
		let input = "alpha\n+added\n-removed\n context\n+another\n";
		for (pattern, want) in
			[("^+", "2\n"), ("^*", "0\n"), ("^?", "0\n"), ("*x", "0\n"), ("^\\+", "2\n")]
		{
			let (code, out, err) = run(&["-c", pattern], input).await;
			assert!(code == 0 || code == 1, "{pattern}: {err}");
			assert_eq!(out, want, "pattern {pattern}");
		}

		// The forms that already agreed must not regress.
		for (pattern, want) in [("+added", "1\n"), ("[+]", "2\n"), ("a\\+", "3\n")] {
			let (code, out, err) = run(&["-c", pattern], input).await;
			assert_eq!(code, 0, "{pattern}: {err}");
			assert_eq!(out, want, "pattern {pattern}");
		}

		// ERE rejects it outright, as the real grep does, rather than
		// silently accepting a repeated anchor. The anchor breaks adjacency
		// to an earlier atom too: `a^+` repeats `^`, not `a`.
		for pattern in ["^+", "a^+", "a$*"] {
			let (code, _, err) = run(&["-Ec", pattern], input).await;
			assert_eq!(code, 2, "-E {pattern:?} must be rejected");
			assert!(err.contains("grep:"), "{pattern}: {err}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn no_operand_brace_interval_is_rejected_through_grep() {
		// Covered here rather than only in the translator, because the failure
		// mode was invisible at that level: `^\{2\}` translated to `^{2}`,
		// which `grep-regex` ACCEPTS as `(?:^){2}` and matches at every line
		// start, so the whole file came back with exit 0.
		let input = "alpha\n+added\n-removed\n context\n+another\n";
		for pattern in [r"^\{2\}", r"^\{1,4\}", r"\{1,4\}", r"\(\{2\}\)", r"a\|\{2\}"] {
			let (code, out, err) = run(&["-c", pattern], input).await;
			assert_eq!(code, 2, "{pattern} must be rejected, got {out:?}");
			assert_eq!(err, "grep: Invalid preceding regular expression\n", "{pattern}");
		}
		// With an operand it is an ordinary quantifier and still works.
		let (code, out, err) = run(&["-c", r"a\{1,2\}"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "3\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn literal_brace_is_not_rejected_by_the_operand_check() {
		// `grep -E '^{"'` is a real pattern - the common JSON-line filter -
		// and GNU grep accepts it, because a `{` that opens no interval is a
		// literal. An earlier revision of this guard exited 2 on it.
		let input = "{\"a\":1}\n{foo\nplain\n";
		for args in
			[vec!["-c", "^{"], vec!["-Ec", "^\\{"], vec!["-Ec", "^\\{\""], vec!["-c", "{foo"]]
		{
			let (code, _, err) = run(&args, input).await;
			assert!(code == 0 || code == 1, "{args:?} must not error: {err}");
			assert!(!err.contains("operand invalid"), "{args:?}: {err}");
		}
		let (code, out, err) = run(&["-c", "^{"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");

		// NOT asserted here, and a known divergence: `-E '{a}'` and `-E 'a{'`
		// are literals to GNU grep but `regex` rejects them in its own parser,
		// which it did before this operand check existed. Making those literal
		// means rewriting ERE patterns rather than validating them.
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn unsupported_backreference_falls_back_to_the_users_own_text() {
		// `grep-regex` cannot compile a back-reference, so the pattern is
		// matched literally. That literal must be what the user typed: after
		// translation the pattern reads `(a)\1`, and escaping THAT made
		// `\(a\)\1` match the text `(a)\1` instead of `\(a\)\1`.
		let (code, out, err) = run(&["-c", r"\(a\)\1"], "x\\(a\\)\\1y\nnope\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "1\n", "fallback must match the original pattern text");
		let (code, out, _) = run(&["-c", r"\(a\)\1"], "x(a)\\1y\nnope\n").await;
		assert_eq!(code, 1, "translated text must not be what is matched");
		assert_eq!(out, "0\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn only_the_first_caret_of_a_branch_anchors() {
		// Measured: `grep -c '^^'` counts lines beginning with a literal
		// caret, and `sed 's/^^/X/'` rewrites only those. Treating the second
		// caret as another anchor matched every line.
		let input = "^a\naaa\n^^b\n";
		let (code, out, err) = run(&["-c", "^^"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");
		let (code, out, err) = run(&["-c", r"^\^"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n", "the escaped form must agree with the bare one");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn a_dollar_before_a_branch_boundary_still_anchors() {
		// `$` anchors at the end of a BRE BRANCH, not only at the end of the
		// whole pattern. Escaping it made the first branch unmatchable, so
		// lines ending in `a` were silently dropped from the result.
		let input = "a\nb\nca\nxb\nz\nax\n";
		let (code, out, err) = run(&["-c", r"a$\|b"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "4\n", "a, b, ca and xb all match");

		// The same alternation written the other way round must agree.
		let (_, out, err) = run(&["-c", r"b\|a$"], input).await;
		assert_eq!(out, "4\n", "{err}");

		// And inside a group, where `\)` ends the branch instead of `\|`.
		let (_, out, err) = run(&["-c", r"\(a$\)"], input).await;
		assert_eq!(out, "2\n", "{err}");

		// A `$` that ends neither is still a literal dollar sign.
		let (_, out, err) = run(&["-c", "a$b"], "a$b\nab\n").await;
		assert_eq!(out, "1\n", "{err}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn posix_brackets_match_literal_square_brackets() {
		for (mode, pattern, stdin, expected) in [
			("-oE", r"[][\.^$*+?(){}|\\]", "a.b[c]\n", ".\n[\n]\n"),
			("-o", "[.[]", "a[b\n", "[\n"),
		] {
			let (code, out, err) = run(&[mode, pattern], stdin).await;
			assert_eq!((code, out.as_str(), err.as_str()), (0, expected, ""), "{mode} {pattern}");
		}
	}

	/// GNU grep 3.11's answers, measured in C.UTF-8 and in C. Under `-i` glibc
	/// checks a range against the upper case of its ends, in the locale's
	/// rules: `[Z-a]` runs backwards and is refused, `[a-Z]` is taken, and
	/// `[Z-ı]` is refused only where `ı` is a letter whose upper case is `I`.
	/// In a UTF-8 locale a character is in the range where its upper case is,
	/// so `[a-Z]` holds `b`, and `[A-z]` and `[Z-~]` hold no `_` and no `a`; in
	/// the C locale GNU's dfa reads the range as written, where `[a-Z]` holds
	/// nothing, but leaves a bracket that holds an equivalence class or a
	/// collating symbol to glibc, which reads each range in it by its
	/// upper-cased ends, so `[[.a.]-Z]` holds `b`. In a UTF-8 locale `ı` is a
	/// case of `I`, also in a list or a class that holds `I`; in the C locale
	/// `-i` folds ASCII letters only. Regressed: `[a-Z]` was refused, `[Z-a]`
	/// was taken, `[A-z]` held `_` in every locale, and `I` did not match `ı`.
	#[tokio::test(flavor = "multi_thread")]
	async fn case_insensitive_ranges_and_the_dotless_i_answer_as_gnu() {
		let (mut probe, _) = Host::for_test_async("grep", "", "/");
		probe.set_test_var("LC_ALL", "C.UTF-8");
		if !crate::locale::ctype_is_utf8(&probe) {
			eprintln!("skipping: the C.UTF-8 locale is not installed");
			return;
		}
		for (locale, args, stdin, expected) in [
			("C.UTF-8", &["-ic", "I"][..], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[^I]"], "\u{131}\n", (1, "0\n")),
			("C.UTF-8", &["-iFc", "I"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "\u{131}"], "I\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[[:upper:]]"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[^[:upper:]]"], "\u{131}\n", (1, "0\n")),
			("C", &["-ic", "I"], "\u{131}\n", (1, "0\n")),
			("C", &["-ic", "\u{131}"], "I\n", (1, "0\n")),
			("C", &["-ic", "[^[:upper:]]"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[a-Z]"], "b\n", (0, "1\n")),
			("C.UTF-8", &["-iEc", "[a-Z]"], "b\n", (0, "1\n")),
			("C.UTF-8", &["-ic", "[^a-Z]"], "a\n\n", (1, "0\n")),
			("C.UTF-8", &["-ic", "[A-z]"], "_\n", (1, "0\n")),
			("C.UTF-8", &["-ic", "[Z-~]"], "a\n", (1, "0\n")),
			("C", &["-ic", "[a-Z]"], "a\nB\n", (1, "0\n")),
			("C", &["-iEc", "[a-Z]"], "a\nB\n", (1, "0\n")),
			("C", &["-ic", "[^a-Z]"], "a\n\n", (0, "1\n")),
			("C", &["-ic", "[A-z]"], "_\n", (0, "1\n")),
			("C", &["-ic", "[Z-~]"], "a\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "[Z-a]"], "x\n", (2, "")),
			("C", &["-ci", "[Z-a]"], "x\n", (2, "")),
			("C", &["-ic", "[[.a.]-Z]"], "b\n", (0, "1\n")),
			("C", &["-ic", "[[=a=]A-z]"], "_\n", (1, "0\n")),
			("C.UTF-8", &["-c", "[Z-a]"], "Z\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "[Z-\u{131}]"], "Z\n", (2, "")),
			("C", &["-ci", "[Z-\u{131}]"], "Z\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "-e", "^[[:lower:]]$", "-e", r"\(y\)\1"], "A\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "-e", "^I$", "-e", r"\(y\)\1"], "\u{131}\n", (0, "1\n")),
			("C.UTF-8", &["-ci", "-e", "[A-z]", "-e", r"\(y\)\1"], "_\n", (1, "0\n")),
		] {
			let (mut host, capture) = Host::for_test_async("grep", stdin, "/");
			host.set_test_var("LC_ALL", locale);
			let code = run_parsed(args, &mut host).await;
			assert_eq!(
				(code, capture.out().as_str()),
				expected,
				"LC_ALL={locale} grep {args:?}: {}",
				capture.err()
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn bracket_expressions_are_not_translated_as_bre() {
		// Inside `[...]` the BRE operators are ordinary characters. The
		// translator used to read `\(` as a group opener, producing a pattern
		// the engine refused, which then fell back to a literal match.
		let input = "has ( paren\nhas \\ slash\nplain\n";
		let (code, out, err) = run(&["-c", r"[\(]"], input).await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n", "a backslash OR a parenthesis, as measured");

		// `]` first is a literal, `^` still negates, and a character class
		for (pattern, want) in
			[(r"[]x]", "1\n"), (r"[^abc]", "3\n"), (r"[[:digit:]]", "1\n"), (r"[*+]", "1\n")]
		{
			let (code, out, err) = run(&["-c", pattern], "]\nq7\n*\nabc\n").await;
			assert_eq!(code, 0, "{pattern}: {err}");
			assert_eq!(out, want, "{pattern}");
		}

		// An unterminated bracket expression is an error, as in GNU grep, not
		// a literal match of the typed text.
		let (code, out, err) = run(&["-c", "a[d"], "a[d\nplain\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (2, "", "grep: Unmatched [, [^, [:, [., or [=\n"));
	}

	/// Failure: malformed BREs such as `\(` or `[` exited 1 silently, so a
	/// `grep -q` caller read the error as "no match". Messages are GNU 3.11's.
	#[tokio::test(flavor = "multi_thread")]
	async fn malformed_bre_is_a_gnu_error() {
		for (pattern, want) in [
			(r"\(", r"Unmatched ( or \("),
			(r"a\)", r"Unmatched ) or \)"),
			("[", "Invalid regular expression"),
			("[^", "Invalid regular expression"),
			("[a", "Unmatched [, [^, [:, [., or [="),
			(r"a\{1", r"Unmatched \{"),
			(r"a\{1,x\}", r"Invalid content of \{\}"),
			(r"a\{2,1\}", r"Invalid content of \{\}"),
			(r"a\", "Trailing backslash"),
			(r"\(a\)\2", "Invalid back reference"),
			(r"\(a\1\)", "Invalid back reference"),
			("[z-a]", "Invalid range end"),
		] {
			let (code, out, err) = run(&["-q", pattern], "aa(a)\n").await;
			assert_eq!((code, out.as_str()), (2, ""), "{pattern}");
			assert_eq!(err, format!("grep: {want}\n"), "{pattern}");
		}
		// Valid intervals still match.
		let (code, out, err) = run(&["-c", r"a\{,2\}"], "aa(a)\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "1\n", ""));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn a_brace_that_opens_no_interval_is_literal_in_an_ere() {
		// Every expectation below is a measurement from /usr/bin/grep against
		// this same input, not a reading of the spec.
		let input = "{a}\na{\n{foo\na{1}b\nplain\n}\n[{]\n";
		for (pattern, want) in [
			("{a}", "1\n"),
			("a{", "2\n"),
			("{foo", "1\n"),
			("}", "3\n"),
			("[{]", "5\n"),
			(r"\{a\}", "1\n"),
			// Still a real interval, and still applied.
			("a{1}", "4\n"),
			("a{1,2}", "4\n"),
		] {
			let (code, out, err) = run(&["-Ec", pattern], input).await;
			assert_eq!(code, 0, "-E {pattern}: {err}");
			assert_eq!(out, want, "-E {pattern}");
		}

		// A real interval with no operand stays refused rather than repeating
		// the empty string at every position.
		let (code, out, _) = run(&["-Ec", "{1}"], input).await;
		assert_eq!(code, 2, "-E {{1}} must stay an error, got {out:?}");
	}

	/// Failure: `grep -E 'a{1'` exited 2 where GNU grep 3.11 reads a `{` whose
	/// interval never closes as a literal, so the search found nothing.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_unterminated_ere_interval_is_literal() {
		let input = "a{1\na{1,\na{,2\na{1,2\nab\naa\n";
		for (pattern, want) in [
			("a{1", "a{1\na{1,\na{1,2\n"),
			("a{1,", "a{1,\na{1,2\n"),
			("a{,2", "a{,2\n"),
			("a{1,2", "a{1,2\n"),
			// `{,m}` is a real interval: zero to m.
			("a{,2}", input),
		] {
			let (code, out, err) = run(&["-E", pattern], input).await;
			assert_eq!((code, out.as_str(), err.as_str()), (0, want, ""), "-E {pattern}");
		}
	}

	/// Failure: an invalid ERE printed ripgrep's multi-line parse report,
	/// quoting the internal `(?:…)` wrapper, instead of GNU grep 3.11's line.
	#[tokio::test(flavor = "multi_thread")]
	async fn invalid_regex_is_one_gnu_diagnostic_line() {
		for (args, want) in [
			(&["-E", "a("][..], r"Unmatched ( or \("),
			(&["-E", "a["], "Invalid regular expression"),
			(&["-E", "[a"], "Unmatched [, [^, [:, [., or [="),
			(&["[[:alpha:"], "Unmatched [, [^, [:, [., or [="),
			(&["-E", "[[:foo:]]"], "Invalid character class name"),
			(&["-E", "[[.ab.]]"], "Invalid collation character"),
			(&["-E", "[z-a]"], "Invalid range end"),
			(&["[a-[:alpha:]]"], "Invalid range end"),
			(&["-E", "a{}"], r"Invalid content of \{\}"),
			(&["-E", "a{2,1}"], r"Invalid content of \{\}"),
			(&["-E", "a{99999}"], "Regular expression too big"),
			(&["-E", r"a\"], "Trailing backslash"),
			(&["-E", r"(a\1)"], "Invalid back reference"),
		] {
			let (code, out, err) = run(args, "a\n").await;
			assert_eq!((code, out.as_str(), err), (2, "", format!("grep: {want}\n")), "{args:?}");
		}

		// A valid back-reference has no glibc error; the engine's refusal
		// still comes out as one line without the wrapper.
		let (code, _, err) = run(&["-E", r"(a)\1"], "a\n").await;
		assert_eq!(code, 2);
		assert!(err.starts_with("grep: ") && err.lines().count() == 1 && !err.contains("(?:"), "{err}");
	}

	/// Failure: `seq 20 | grep -A0 -e 5 -e 15` printed no `--` between the two
	/// groups, which GNU grep prints for an explicit zero context.
	#[tokio::test(flavor = "multi_thread")]
	async fn explicit_zero_context_separates_non_adjacent_matches() {
		let input: String = (1..=20).map(|n| format!("{n}\n")).collect();
		for (args, want) in [
			(&["-A0", "-e", "5", "-e", "15"][..], "5\n--\n15\n"),
			(&["-A0", "-e", "5", "-e", "6", "-e", "15"], "5\n6\n--\n15\n16\n"),
			(&["-C0", "--group-separator=XX", "-e", "5", "-e", "15"], "5\nXX\n15\n"),
			(&["-B0", "--no-group-separator", "-e", "5", "-e", "15"], "5\n15\n"),
			(&["-e", "5", "-e", "15"], "5\n15\n"),
			(&["-o", "-A0", "-e", "5", "-e", "15"], "5\n--\n15\n"),
		] {
			let (code, out, err) = run(args, &input).await;
			assert_eq!((code, out.as_str(), err.as_str()), (0, want, ""), "{args:?}");
		}
	}

	/// Failure: `grep -A1 b abc abc` printed the groups of the two files with
	/// no `--` between them. Under a context option GNU grep puts the group
	/// separator before the first group of lines of an input whenever an
	/// earlier input selected a line, even one that printed nothing (`-o`, a
	/// binary file) and even where the two groups' lines would be adjacent;
	/// an input that selects nothing adds none, and `-c`, `-l` and `-L` print
	/// none. Under `-z` the separator ends with a newline, though the records
	/// end with NUL. Each answer is GNU grep 3.11's, measured in the C and
	/// C.UTF-8 locales. Under `-r` the files of a directory are in path order.
	#[tokio::test(flavor = "multi_thread")]
	async fn context_groups_of_different_inputs_are_separated() {
		let tree = tempfile::tempdir().unwrap();
		for (name, text) in [
			("abc", &b"a\nb\nc\n"[..]),
			("t", b"x\n"),
			("endb", b"x\nb\n"),
			("startb", b"b\nx\n"),
			("twog", b"b\nx\ny\nz\nb\n"),
			("bin", b"a\nb\0\nc\n"),
			("dsep/1", b"a\nb\nc\n"),
			("dsep/2", b"a\nb\nc\n"),
			("dsep2/f", b"b\n"),
			("zabc", b"a\0b\0c\0"),
			("ztwog", b"b\0x\0y\0z\0b\0"),
			("dz/1", b"a\0b\0c\0"),
			("dz/2", b"a\0b\0c\0"),
		] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let two = "abc:b\nabc-c\n--\nabc:b\nabc-c\n";
		let one = "abc:b\nabc-c\n";
		let stdin = "(standard input):b\n(standard input)-c\n";
		let sep = std::path::MAIN_SEPARATOR_STR;
		let dirs = &"dsep/1:b\ndsep/1-c\n--\ndsep/2:b\ndsep/2-c\n".replace('/', sep);
		let zdirs = &"dz/1:b\0dz/1-c\0--\ndz/2:b\0dz/2-c\0".replace('/', sep);
		// Standard input holds the lines of `abc`. Each row exits 0 and writes
		// nothing to stderr.
		for (args, want) in [
			(&["-A1", "b", "abc", "abc"][..], two),
			(&["-B1", "b", "abc", "abc"], "abc-a\nabc:b\n--\nabc-a\nabc:b\n"),
			(&["-C1", "b", "abc", "abc"], "abc-a\nabc:b\nabc-c\n--\nabc-a\nabc:b\nabc-c\n"),
			(&["-A0", "b", "abc", "abc"], "abc:b\n--\nabc:b\n"),
			(&["-c", "-A1", "b", "abc", "abc"], "abc:1\nabc:1\n"),
			(&["-l", "-A1", "b", "abc", "abc"], "abc\nabc\n"),
			(&["-L", "-A1", "b", "abc", "t"], "t\n"),
			(&["-A1", "b", "abc"], "b\nc\n"),
			(&["-h", "-A1", "b", "abc", "abc"], "b\nc\n--\nb\nc\n"),
			(&["-n", "-A1", "b", "abc", "abc"], "abc:2:b\nabc-3-c\n--\nabc:2:b\nabc-3-c\n"),
			(&["-A1", "b", "abc", "t"], one),
			(&["-A1", "b", "t", "abc"], one),
			(&["-A1", "b", "abc", "t", "abc"], two),
			(&["-A1", "b", "-", "abc"], &format!("{stdin}--\n{one}")),
			(&["-A1", "b", "abc", "-", "abc"], &format!("{one}--\n{stdin}--\n{one}")),
			(&["-A1", "b", "endb", "startb"], "endb:b\n--\nstartb:b\nstartb-x\n"),
			(&["-B1", "b", "endb", "startb"], "endb-x\nendb:b\n--\nstartb:b\n"),
			(&["-A1", "b", "twog"], "b\nx\n--\nb\n"),
			(&["-A1", "b", "twog", "abc"], &format!("twog:b\ntwog-x\n--\ntwog:b\n--\n{one}")),
			(&["-m1", "-A1", "b", "twog", "abc"], &format!("twog:b\ntwog-x\n--\n{one}")),
			(&["-v", "-A1", "b", "abc", "abc"], "abc:a\nabc-b\nabc:c\n--\nabc:a\nabc-b\nabc:c\n"),
			(&["-A1", "--group-separator=XX", "b", "abc", "abc"], "abc:b\nabc-c\nXX\nabc:b\nabc-c\n"),
			(&["-A1", "--group-separator=", "b", "abc", "abc"], "abc:b\nabc-c\n\nabc:b\nabc-c\n"),
			(&["-A1", "--no-group-separator", "b", "abc", "abc"], "abc:b\nabc-c\nabc:b\nabc-c\n"),
			(&["-z", "-A1", "b", "zabc", "zabc"], "zabc:b\0zabc-c\0--\nzabc:b\0zabc-c\0"),
			(&["-z", "-A1", "b", "ztwog"], "b\0x\0--\nb\0"),
			(&["-z", "-r", "-A1", "b", "dz"], zdirs),
			(&["b", "abc", "abc"], "abc:b\nabc:b\n"),
			(&["-o", "b", "abc", "abc"], "abc:b\nabc:b\n"),
			(&["-o", "-A1", "b", "abc", "abc"], "abc:b\n--\nabc:b\n"),
			(&["-o", "-A1", "-e", "b", "-e", "q*", "t", "abc"], "--\nabc:b\n"),
			(&["-o", "-A1", "-e", "b", "-e", "q*", "abc", "t", "abc"], "abc:b\n--\n--\nabc:b\n"),
			(&["-I", "-A1", "b", "abc", "bin", "abc"], two),
			(&["-r", "-A1", "b", "dsep"], dirs),
			(&["-r", "-A1", "b", "dsep", "abc"], &format!("{dirs}--\n{one}")),
			(&["-r", "-A1", "b", "dsep2", "dsep"], &format!("dsep2{sep}f:b\n--\n{dirs}")),
			(&["--line-buffered", "-A1", "b", "abc", "abc"], two),
			(&["--line-buffered", "-r", "-A1", "b", "dsep"], dirs),
			(&["--line-buffered", "-A1", "b", "abc", "-"], &format!("{one}--\n{stdin}")),
		] {
			let (code, capture) = run_async_util::<Grep>(args, "a\nb\nc\n", tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, want, ""), "{args:?}");
		}
		// A binary file that matches selects a line and prints none of it.
		let binary = "grep: bin: binary file matches\n";
		for (args, code, want, want_err) in [
			(&["-A1", "b", "abc", "bin", "abc"][..], 0, two, binary),
			(&["-A1", "b", "bin", "abc"], 0, &format!("--\n{one}"), binary),
			(&["-A1", "b", "abc", "bin"], 0, one, binary),
			(&["-A1", "b", "abc", "dsep", "abc"], 2, two, "grep: dsep: Is a directory\n"),
		] {
			let (got, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!(
				(got, capture.out().as_str(), capture.err().as_str()),
				(code, want, want_err),
				"{args:?}"
			);
		}
	}

	/// Failure: under `-I`, a file whose NUL comes after its first read printed
	/// the lines before the NUL, then was skipped as binary, which dropped both
	/// its lines' place among the groups and its selected lines: under `-r`
	/// those lines had no `--` in front though an earlier file had selected a
	/// line, and the lines of the inputs after it had no `--` in front either.
	/// Each answer is GNU grep 3.11's, measured in the C and C.UTF-8 locales;
	/// under `-r` the files of a directory are in path order.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_file_skipped_as_binary_after_printing_keeps_its_group_separator() {
		let tree = tempfile::tempdir().unwrap();
		let late_nul = [&b"b\n"[..], &b"x\n".repeat(600_000)[..], b"\0\nb\n"].concat();
		for (name, text) in [
			("ipqr/p", &b"a\nb\nc\n"[..]),
			("ipqr/q", &late_nul[..]),
			("ipqr/r", b"a\nb\nc\n"),
			("iq/1", &late_nul[..]),
			("iq/2", b"a\nb\nc\n"),
		] {
			let path = tree.path().join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let sep = std::path::MAIN_SEPARATOR_STR;
		let ipqr = "ipqr/p:b\nipqr/p-c\n--\nipqr/q:b\nipqr/q-x\n--\nipqr/r:b\nipqr/r-c\n";
		let ipqr = ipqr.replace('/', sep);
		let iq = "iq/1:b\n--\niq/2:b\n".replace('/', sep);
		// Standard input holds the lines of `ipqr/q`. Each row exits 0 and
		// writes nothing to stderr.
		let stdin = std::str::from_utf8(&late_nul).unwrap();
		for (args, want) in [
			(&["-r", "-I", "-A1", "b", "ipqr"][..], ipqr.as_str()),
			(&["-I", "-A0", "b", "ipqr/q", "ipqr/p"], "ipqr/q:b\n--\nipqr/p:b\n"),
			(&["-I", "-A0", "b", "-", "ipqr/p"], "(standard input):b\n--\nipqr/p:b\n"),
			(&["-r", "-I", "-A0", "b", "iq"], iq.as_str()),
			(&["--line-buffered", "-r", "-I", "-A0", "b", "iq"], iq.as_str()),
		] {
			let (code, capture) = run_async_util::<Grep>(args, stdin, tree.path()).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, want, ""), "{args:?}");
		}
	}

	/// Reads as `b\n`, then fails with `Input/output error`, as a terminal does
	/// once its other side is gone.
	#[cfg(unix)]
	#[derive(Debug, Default)]
	struct FailsAfterALine(Mutex<bool>);

	#[cfg(unix)]
	#[async_trait::async_trait]
	impl omp_vfs::FileHandle for FailsAfterALine {
		async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
			if std::mem::replace(&mut *self.0.lock(), true) {
				return Err(io::Error::from_raw_os_error(libc::EIO));
			}
			buf[..2].copy_from_slice(b"b\n");
			Ok(2)
		}

		async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
			Err(io::ErrorKind::PermissionDenied.into())
		}

		async fn seek(&self, _pos: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		async fn metadata(&self) -> io::Result<omp_vfs::Metadata> {
			let kind = omp_vfs::FileType::from_kind(omp_vfs::FileKind::File);
			Ok(omp_vfs::Metadata::new(kind, 2, omp_vfs::Permissions::from_mode(0o644)))
		}
	}

	/// The whole text written to `file`.
	#[cfg(unix)]
	fn written(file: &mut std::fs::File) -> String {
		use std::io::Seek as _;

		file.rewind().unwrap();
		let mut text = String::new();
		file.read_to_string(&mut text).unwrap();
		text
	}

	/// Failure: a file whose search failed after it printed a line lost its
	/// place among the groups: under `-r` its lines had no `--` in front, and
	/// no input after it was separated from it. Each failing input here reads
	/// as `b` and then fails with `Input/output error`. The answers are those
	/// GNU grep 3.11 gives where the failing input is a terminal that sends
	/// `b` and then closes its other side, measured in the C and C.UTF-8
	/// locales as an operand and as standard input (`grep -A0 b abc tty abc`
	/// prints `abc:b`, `--`, `tty:b`, `--`, `abc:b`, reports `grep: tty:
	/// Input/output error` and exits 2). GNU was not measured with a terminal
	/// in a directory: the `-r` rows follow the same rule, with the files in
	/// path order.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn a_search_that_fails_after_printing_keeps_its_group_separators() {
		let tree = tempfile::tempdir().unwrap();
		let root = tree.path().canonicalize().unwrap();
		// The failing inputs exist, so that `-r` lists them; each row mounts
		// the failing file on the one it names, and reads standard input from
		// a failing file too.
		for (name, text) in [
			("abc", "a\nb\nc\n"),
			("bad", ""),
			("d/1", "a\nb\nc\n"),
			("d/2", ""),
			("d/3", "a\nb\nc\n"),
			("e/1", ""),
			("e/2", "b\n"),
		] {
			let path = root.join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, text).unwrap();
		}
		let failing = || omp_vfs::File::from_handle(FailsAfterALine::default());
		for (args, want, failed) in [
			(&["-A0", "b", "bad", "abc"][..], "bad:b\n--\nabc:b\n", "bad"),
			(&["--line-buffered", "-A0", "b", "bad", "abc"], "bad:b\n--\nabc:b\n", "bad"),
			(&["-r", "-A0", "b", "d"], "d/1:b\n--\nd/2:b\n--\nd/3:b\n", "d/2"),
			(&["-r", "-A0", "b", "e"], "e/1:b\n--\ne/2:b\n", "e/1"),
			(&["--line-buffered", "-r", "-A0", "b", "e"], "e/1:b\n--\ne/2:b\n", "e/1"),
			(&["-A0", "b", "-", "abc"], "(standard input):b\n--\nabc:b\n", "(standard input)"),
		] {
			let fs = omp_vfs::Fs::native().mount_file(root.join(failed), failing());
			let argv = std::iter::once("grep").chain(args.iter().copied()).map(OsString::from);
			let mut invocation = Invocation::new(argv.collect(), root.clone(), fs);
			let (mut out, mut err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
			invocation.stdio = [
				openfiles::Fd::Vfs(failing()),
				openfiles::Fd::File(out.try_clone().unwrap()),
				openfiles::Fd::File(err.try_clone().unwrap()),
			];
			let code = run_async_utility::<Grep>(invocation).await;
			let want_err = format!("grep: {failed}: Input/output error\n");
			assert_eq!(
				(code, written(&mut out), written(&mut err)),
				(2, want.to_owned(), want_err),
				"{args:?}"
			);
		}
	}

	/// Failure: a missing operand or `-f` file printed Rust's ` (os error 2)`
	/// after GNU's `strerror` text.
	#[tokio::test(flavor = "multi_thread")]
	async fn missing_files_report_plain_strerror() {
		let tree = tempfile::tempdir().unwrap();
		for args in [&["x", "missing"][..], &["-f", "missing", "x"]] {
			let (code, capture) = run_async_util::<Grep>(args, "", tree.path()).await;
			assert_eq!(
				(code, capture.err().as_str()),
				(2, "grep: missing: No such file or directory\n"),
				"{args:?}"
			);
		}
	}

	/// Runs `grep` with `args` on `stdin` in the shell locale `locale`
	/// (`LC_ALL`), returning its exit status, the bytes of its stdout and its
	/// stderr.
	async fn run_in_locale(args: &[&str], stdin: &[u8], locale: &str) -> (i32, Vec<u8>, String) {
		let (mut host, capture) = Host::for_test_async("grep", stdin.to_vec(), "/");
		host.set_test_var("LC_ALL", locale);
		let code = run_parsed(args, &mut host).await;
		host.sync_output().await.expect("output is delivered");
		(code, capture.stdout(), capture.err())
	}

	/// In the C locale each byte is a character, so on a line that is not
	/// UTF-8 `.`, a bracket expression, `-w`'s word edges and `-P` read the
	/// bytes 0xE9 and 0xC3 one character each, a quantifier after a character
	/// outside ASCII repeats its last byte, also stacked on another (`é*\+`),
	/// and a collating symbol or an equivalence class of such a character
	/// (`[[=é=]]`) is several collating elements, which GNU grep refuses. A
	/// pattern byte that is not UTF-8 reaches grep as U+FFFD (the shell's and
	/// `-f`'s lossy reading), and stays one character there. Failure mode:
	/// such a line was read as UTF-8, where neither byte is a character, so
	/// `f.o` skipped `f\xe9o`, `-w caf` found `caf` inside a word, `-P` matched
	/// nothing there, and `[[=é=]]` was searched as `é`. Each expectation is
	/// GNU grep 3.11's under `LC_ALL=C`, for a pattern byte with the byte
	/// itself.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_c_locale_reads_a_line_that_is_not_utf8_a_byte_to_a_character() {
		let input = b"caf\xe9 foo\nx\xc3(y foo\nplain foo bar\ncafe\nf\xe9o\n";
		for (args, expected) in [
			(&["-o", "f.o"][..], &b"foo\nfoo\nfoo\nf\xe9o\n"[..]),
			(&["caf."], b"caf\xe9 foo\ncafe\n"),
			(&["-n", "x.("], b"2:x\xc3(y foo\n"),
			(&["-i", "X.(Y"], b"x\xc3(y foo\n"),
			(&["-iE", "^[A-z][é]"], b"x\xc3(y foo\n"),
			(&["-v", "[^a-z ]"], b"plain foo bar\ncafe\n"),
			(&["-c", r"^.\{8\}$"], b"2\n"),
			(&["-oE", "caf|x."], b"caf\nx\xc3\ncaf\n"),
			(&["-w", "caf"], b"caf\xe9 foo\n"),
			(&["-ow", "f.o"], b"foo\nfoo\nfoo\nf\xe9o\n"),
			(&["-P", "caf."], b"caf\xe9 foo\ncafe\n"),
			(&["-cP", r"x.\("], b"1\n"),
		] {
			let (code, out, err) = run_in_locale(args, input, "C").await;
			assert_eq!((code, out), (0, expected.to_vec()), "grep {args:?}: {err}");
		}
		let input = b"e\n\xc3\n\xc3\xa9\n";
		for args in [
			&["-c", "[[=\u{e9}=]]"][..],
			&["-c", "[[.\u{e9}.]]"],
			&["-cE", "[[=\u{e9}=]]"],
			&["-cE", "[[.\u{e9}.]]"],
		] {
			let refused = (2, Vec::new(), "grep: Invalid collation character\n".to_owned());
			assert_eq!(run_in_locale(args, input, "C").await, refused, "grep {args:?}");
		}
		assert_eq!(run_in_locale(&["-c", "[[=e=]]"], input, "C").await, (0, b"1\n".to_vec(), String::new()));
		// `$'ab\377*c'` and `$'[\351]'`, as the shell and `-f` hand them over.
		let dir = tempfile::tempdir().unwrap();
		let file = |name: &str, bytes: &[u8]| {
			let path = dir.path().join(name);
			std::fs::write(&path, bytes).unwrap();
			path.to_str().unwrap().to_owned()
		};
		let (optional, bracket) = (file("optional", b"ab\xff?c\n"), file("bracket", b"[\xe9]\n"));
		for (args, stdin, expected) in [
			(&["-c", "ab\u{fffd}*c"][..], &b"abc\n"[..], (0, &b"1\n"[..])),
			(&["-cE", "ab\u{fffd}?c"], b"abc\n", (0, b"1\n")),
			(&["-cP", "ab\u{fffd}?c"], b"abc\n", (0, b"1\n")),
			(&["-cEf", optional.as_str()], b"abc\n", (0, b"1\n")),
			(&["-c", "[\u{fffd}]"], b"a\xbd\n", (1, b"0\n")),
			(&["-cf", bracket.as_str()], b"a\xbd\n", (1, b"0\n")),
			(&["-c", "[a-\u{fffd}]"], b"\xee\n", (1, b"0\n")),
		] {
			let (code, out, err) = run_in_locale(args, stdin, "C").await;
			assert_eq!((code, out), (expected.0, expected.1.to_vec()), "grep {args:?}: {err}");
		}
		for (args, stdin, expected) in [
			(&["-c", "x\u{e9}*\\+y"][..], &b"x\xc3\xc3y\n"[..], (1, &b"0\n"[..])),
			(&["-cE", "x\u{e9}*+y"], b"x\xc3\xc3y\n", (1, b"0\n")),
			(&["-cx", "\u{e9}*\\+"], b"\xc3\xc3\n", (1, b"0\n")),
			(&["-o", "\u{e9}*\\+"], b"\xc3\xc3\n", (0, b"\xc3\n\xc3\n")),
		] {
			let (code, out, err) = run_in_locale(args, stdin, "C").await;
			assert_eq!((code, out), (expected.0, expected.1.to_vec()), "grep {args:?}: {err}");
		}
	}

	/// On a line that is not UTF-8, in a UTF-8 locale, GNU grep's `\<`, `\>`,
	/// `\b` and `\B` take a byte that is not UTF-8 for the character of its
	/// value: a word character where that is a letter (0xFF is `ÿ`, 0xAA `ª`),
	/// else not (0x80, 0xB2 `²`). `-w`'s edges take it for no word character,
	/// and `-o` prints the longest match at a start. No match starts inside a
	/// character, and the C locale's word characters stay ASCII, also where a
	/// pattern holds a byte that is not UTF-8 (read as U+FFFD). `-o` reads a
	/// long line's matches in one pass, and a line that is not UTF-8 is
	/// skipped where the word's bytes do not occur, or where the patterns
	/// cannot match even with every word edge holding. Failure mode: the regex
	/// crate took every such byte for no word character and held no `\B`
	/// beside one, and its `-w` matched nothing beside one, so `grep -w a`
	/// skipped `a\xff`; a search that read such a line a byte at a time held
	/// `\B` inside `€` and `-w ''` inside `é`, took `\xfe` for `þ` in the C
	/// locale, stepped through every byte of such a line for a word it does
	/// not hold, and after a skip kept the states a dead thread had reached,
	/// so `(the )?\bcat` missed `cat`; and `-ow` checked the whole line for
	/// UTF-8 again at each match, so its time grew with the square of the
	/// line's length. Each expectation is GNU grep 3.11's.
	#[tokio::test(flavor = "multi_thread")]
	async fn word_edges_beside_a_byte_that_is_not_utf8_are_read_as_gnu() {
		for (args, stdin, (code, out)) in [
			(&["-cw", "a"][..], &b"a\xff\n"[..], (0, &b"1\n"[..])),
			(&["-Ecw", "a"], b"a\xff\n", (0, b"1\n")),
			(&["-ow", "a"], b"a\xff a\n", (0, b"a\na\n")),
			(&["-bow", "ab"], b"x\xffab\n", (0, b"2:ab\n")),
			(&["-ow", "a.*"], b"ab\xffcd\n", (0, b"ab\n")),
			(&["-ow", r"a\|a b"], b"a b\xff\n", (0, b"a b\n")),
			(&["-aow", r"\<a\|a b\|a b c"], b"\x80a b cd\n", (0, b"a b\n")),
			(&["-c", r"b\>"], b"ab\xff\n", (1, b"0\n")),
			(&["-c", r"b\B"], b"ab\xff\n", (0, b"1\n")),
			(&["-ic", r"a\>"], b"A\xff\n", (1, b"0\n")),
			(&["-c", r"a\>"], b"a\xaa b\n", (1, b"0\n")),
			(&["-c", r"a\>"], b"a\xb2 b\n", (0, b"1\n")),
			(&["-c", r" \B"], b" \x80\n", (0, b"1\n")),
			(&["-c", r"\B$"], b"a\x80\n", (0, b"1\n")),
			(&["-ao", r"\<[a-z]\>"], b"a\x80b c\n", (0, b"a\nb\nc\n")),
			(&["-cw", r"a\>"], b"a\xff b\n", (1, b"0\n")),
			(&["-c", r"\B"], b"a\xe2\x82\xac\xff\n", (1, b"0\n")),
			(&["-cw", ""], b"a\xc3\xa9\xffb\n", (1, b"0\n")),
			(&["-ciE", r"(the )?\bcat"], b"the  cat\xff\n", (0, b"1\n")),
			(&["-cE", r"(\<x )*\<end"], b"x , end\xff\n", (0, b"1\n")),
		] {
			let line = stdin.escape_ascii().to_string();
			let (found, output, err) = run_in_locale(args, stdin, "C.UTF-8").await;
			assert_eq!((found, output), (code, out.to_vec()), "grep {args:?} on {line}: {err}");
		}
		assert_eq!(
			run_in_locale(&["-c", "-e", r"b\>", "-e", "\u{FFFD}"], b"ab\xfe\n", "C").await,
			(0, b"1\n".to_vec(), String::new())
		);
		// 524,288 matches on one line of 2 MiB: well within the bound in one
		// pass, far past it when the line is read again for each match.
		let line = [b"foo ".repeat(1 << 19), b"\n".to_vec()].concat();
		let started = std::time::Instant::now();
		let (code, out, err) = run_in_locale(&["-ow", "foo"], &line, "C.UTF-8").await;
		let elapsed = started.elapsed();
		assert_eq!((code, out == b"foo\n".repeat(1 << 19), err), (0, true, String::new()), "grep -ow foo");
		assert!(elapsed < std::time::Duration::from_secs(5), "grep -ow foo on a line of 2 MiB took {elapsed:?}");
		// 131,072 lines (7.25 MiB) that are not UTF-8 and lack the word: within
		// the bound when skipped to where the word's bytes occur, or rejected
		// with the word edges taken to hold, far past it when stepped through
		// a byte at a time.
		let lines = b"abcd\xffefgh ijklmn opq rstuv wxyz abcdefg hijklmn opqrstuvw\n".repeat(1 << 17);
		for pattern in ["zzzzzzzzq", "[a-z]*Error"] {
			let started = std::time::Instant::now();
			let found = run_in_locale(&["-cw", pattern], &lines, "C.UTF-8").await;
			let elapsed = started.elapsed();
			assert_eq!(found, (1, b"0\n".to_vec(), String::new()), "grep -cw {pattern}");
			assert!(elapsed < std::time::Duration::from_secs(1), "grep -cw {pattern} on 7.25 MiB took {elapsed:?}");
		}
	}

	/// `-o -w` prints the longest word that starts where a match does, as GNU
	/// grep does in both locales: `a\|a-` on `a- b` prints `a-`, including
	/// large Unicode repetitions (`a|a \w{1000}`) and patterns up to 247 nested
	/// groups. On a line that is not UTF-8, in a UTF-8 locale, a mark or a
	/// connector such as U+203F `‿` or U+0301 is no word character, as GNU grep
	/// 3.11 reads them, so `\<` does not hold before one; and `-w` still reads
	/// word edges beside an invalid byte up to 247 nested groups and for large
	/// repetitions. Each expectation here is GNU grep 3.11's measured answer;
	/// every row that differs is reported.
	#[tokio::test(flavor = "multi_thread")]
	async fn longest_words_and_marks_beside_words_are_read_as_gnu() {
		let mut wrong = Vec::new();
		for (locale, args, stdin, (code, out)) in [
			("C", &["-ow", r"a\|a-"][..], &b"a- b\n"[..], (0, &b"a-\n"[..])),
			("C.UTF-8", &["-ow", r"a\|a-"], b"a- b\n", (0, b"a-\n")),
			("C", &["-ow", r"ab\|ab-"], b"ab- c\n", (0, b"ab-\n")),
			("C.UTF-8", &["-ow", r"ab\|ab-"], b"ab- c\n", (0, b"ab-\n")),
			("C.UTF-8", &["-cw", "\\<\u{203F}"], b"\x80\xe2\x80\xbf\n", (1, b"0\n")),
			("C.UTF-8", &["-c", "\\<\u{203F}"], b"\x80\xe2\x80\xbf\n", (1, b"0\n")),
			("C.UTF-8", &["-cw", "\\<\u{301}"], b"\x80\xcc\x81\n", (1, b"0\n")),
			("C.UTF-8", &["-c", "\\<\u{301}"], b"\x80\xcc\x81\n", (1, b"0\n")),
		] {
			let (found, output, err) = run_in_locale(args, stdin, locale).await;
			if (found, output.as_slice()) != (code, out) || !err.is_empty() {
				wrong.push(format!(
					"grep {args:?} on {} in {locale}: got ({found}, {:?}), want ({code}, {:?}); stderr={err:?}",
					stdin.escape_ascii(),
					output.escape_ascii().to_string(),
					out.escape_ascii().to_string()
				));
			}
		}
		struct GnuLimitCase {
			label:   String,
			pattern: String,
			stdin:   String,
			word:    String,
		}
		let long_line = format!("a {}\n", "a".repeat(1000));
		let cases = std::iter::once(GnuLimitCase {
			label:   "size1000".to_owned(),
			pattern: r"a|a \w{1000}".to_owned(),
			stdin:   long_line.clone(),
			word:    long_line,
		})
		.chain((245..=247).map(|depth| GnuLimitCase {
			label:   format!("depth{depth}"),
			pattern: format!("a|{}a-{}", "(".repeat(depth), ")".repeat(depth)),
			stdin:   "a- b\n".to_owned(),
			word:    "a-\n".to_owned(),
		}));
		for case in cases {
			for locale in ["C", "C.UTF-8"] {
				for flags in ["-Eow", "-Ew", "-E"] {
					let wanted = if flags == "-Eow" { case.word.as_bytes() } else { case.stdin.as_bytes() };
					let args = [flags, &case.pattern];
					let (found, output, err) = run_in_locale(&args, case.stdin.as_bytes(), locale).await;
					if (found, output.as_slice()) != (0, wanted) || !err.is_empty() {
						wrong.push(format!(
							"{} {flags} in {locale}: got ({found}, {:?}), want (0, {:?}); stderr={err:?}",
							case.label,
							output.escape_ascii().to_string(),
							wanted.escape_ascii().to_string()
						));
					}
				}
			}
		}
		// Non-UTF-8 lines in C.UTF-8 must keep using ByteWords at depths
		// accepted by the primary matcher (245-247) and for large repetitions.
		for depth in 245..=247 {
			let pattern = format!("a|{}a-{}", "(".repeat(depth), ")".repeat(depth));
			for (flags, wanted) in [("-cwE", &b"1\n"[..]), ("-aEow", &b"a\n"[..])] {
				let (found, output, err) = run_in_locale(&[flags, &pattern], b"a\xff\n", "C.UTF-8").await;
				if (found, output.as_slice()) != (0, wanted) || !err.is_empty() {
					wrong.push(format!(
						"depth{depth} invalid-byte {flags} in C.UTF-8: got ({found}, {:?}), want (0, {:?}); stderr={err:?}",
						output.escape_ascii().to_string(),
						wanted.escape_ascii().to_string()
					));
				}
			}
		}
		let adj_inv = [b"a\xff".as_slice(), "a".repeat(1000).as_bytes(), b"\n"].concat();
		let (found, output, err) = run_in_locale(&["-cwE", r"a|a \w{1000}"], &adj_inv, "C.UTF-8").await;
		if (found, output.as_slice()) != (0, b"1\n") || !err.is_empty() {
			wrong.push(format!(
				"size1000 invalid-byte -cwE in C.UTF-8: got ({found}, {:?}), want (0, \"1\\n\"); stderr={err:?}",
				output.escape_ascii().to_string()
			));
		}
		assert!(wrong.is_empty(), "{}", wrong.join("\n"));
	}

	/// Controls that deliberately pin the primary matcher's unchanged non-GNU
	/// answers: `-Eo` without `-w` keeps the first-alternative match (GNU
	/// prints the longest match), and 248 nested groups keep the primary
	/// matcher's exit-2 nesting refusal at 250 AST levels (GNU accepts it).
	#[tokio::test(flavor = "multi_thread")]
	async fn compiler_limit_controls_keep_primary_answers() {
		let mut wrong = Vec::new();
		let long_line = format!("a {}\n", "a".repeat(1000));
		let plain_long = "a\n".repeat(1001);
		for (label, pattern, stdin, wanted) in std::iter::once((
			"size1000".to_owned(),
			r"a|a \w{1000}".to_owned(),
			long_line.as_bytes().to_vec(),
			plain_long.as_bytes().to_vec(),
		))
		.chain((245..=247).map(|depth| {
			(
				format!("depth{depth}"),
				format!("a|{}a-{}", "(".repeat(depth), ")".repeat(depth)),
				b"a- b\n".to_vec(),
				b"a\n".to_vec(),
			)
		})) {
			for locale in ["C", "C.UTF-8"] {
				let (found, output, err) = run_in_locale(&["-Eo", &pattern], &stdin, locale).await;
				if (found, output.as_slice()) != (0, wanted.as_slice()) || !err.is_empty() {
					wrong.push(format!(
						"{label} -Eo in {locale}: got ({found}, {:?}), want (0, {:?}); stderr={err:?}",
						output.escape_ascii().to_string(),
						wanted.escape_ascii().to_string()
					));
				}
			}
		}
		let depth248 = format!("a|{}a-{}", "(".repeat(248), ")".repeat(248));
		for locale in ["C", "C.UTF-8"] {
			for flags in ["-Eow", "-Ew", "-Eo", "-E"] {
				let (found, output, err) = run_in_locale(&[flags, &depth248], b"a- b\n", locale).await;
				if found != 2
					|| !output.is_empty()
					|| !err.contains("exceed the maximum number of nested parentheses/brackets (250)")
				{
					wrong.push(format!(
						"depth248 {flags} in {locale}: got ({found}, {:?}), want exit 2; stderr={err:?}",
						output.escape_ascii().to_string()
					));
				}
			}
		}
		let (found, output, err) = run_in_locale(&["-cwE", &depth248], b"a\xff\n", "C.UTF-8").await;
		if found != 2
			|| !output.is_empty()
			|| !err.contains("exceed the maximum number of nested parentheses/brackets (250)")
		{
			wrong.push(format!(
				"depth248 invalid-byte -cwE in C.UTF-8: got ({found}, {:?}), want exit 2; stderr={err:?}",
				output.escape_ascii().to_string()
			));
		}
		assert!(wrong.is_empty(), "{}", wrong.join("\n"));
	}

	/// Directly exercises the refusal errors of [`LongestWord::new`] and
	/// [`ByteWords::new`] when a pattern exceeds the configured NFA size limit
	/// or wrapped AST nesting limit, and confirms that patterns needing no
	/// auxiliary matcher still return `Ok(None)`.
	#[test]
	fn word_matchers_refuse_past_limits_instead_of_dropping_checks() {
		let regex = RegexMatcherBuilder::new().build("a").unwrap();
		assert!(LongestWord::new(&regex, &["abc"], false, true, ENGINE_SIZE_LIMIT).unwrap().is_none());
		let size_err = LongestWord::new(&regex, &[r"a|a \w{1000}"], false, true, 1 << 10).err().unwrap();
		assert_eq!(size_err, "longest word matcher exceeds size limit of 1024 bytes");
		let deep = format!("a|{}a-{}", "(".repeat(250), ")".repeat(250));
		let nest_err = LongestWord::new(&regex, &[deep.as_str()], false, true, ENGINE_SIZE_LIMIT).err().unwrap();
		assert_eq!(
			nest_err,
			format!("longest word matcher: exceed the maximum number of nested parentheses/brackets ({WRAPPED_NEST_LIMIT})")
		);

		assert!(ByteWords::new(&["abc"], false, false, false, ENGINE_SIZE_LIMIT).unwrap().is_none());
		let bw_size_err = ByteWords::new(&[r"a|a \w{1000}"], true, false, false, 1 << 10).err().unwrap();
		assert_eq!(bw_size_err, "word matcher exceeds size limit of 1024 bytes");
		let bw_nest_err = ByteWords::new(&[deep.as_str()], true, false, false, ENGINE_SIZE_LIMIT).err().unwrap();
		assert_eq!(
			bw_nest_err,
			format!("word matcher: exceed the maximum number of nested parentheses/brackets ({WRAPPED_NEST_LIMIT})")
		);
		let deep_x = format!(r"\<a|{}a-{}", "(".repeat(250), ")".repeat(250));
		let bw_x_err = ByteWords::new(&[deep_x.as_str()], false, true, false, ENGINE_SIZE_LIMIT).err().unwrap();
		assert_eq!(
			bw_x_err,
			format!("word matcher: exceed the maximum number of nested parentheses/brackets ({WRAPPED_NEST_LIMIT})")
		);
	}

	async fn run_with_auxiliary_size_limit(args: &[&str], stdin: &[u8], limit: usize) -> (i32, Vec<u8>, String) {
		let argv = std::iter::once(OsString::from("grep"))
			.chain(args.iter().copied().map(OsString::from))
			.collect::<Vec<_>>();
		let argv = Grep::rewrite_argv(argv).expect("rewrite argv");
		let mut parsed = Grep::try_parse_from(argv).expect("parse");
		parsed.cli.auxiliary_size_limit = Some(limit);
		let (mut host, capture) = Host::for_test_async("grep", stdin.to_vec(), "/");
		host.set_test_var("LC_ALL", "C.UTF-8");
		let code = run_caught_async::<Grep>(parsed, &mut host).await;
		host.sync_output().await.expect("output is delivered");
		(code, capture.stdout(), capture.err())
	}

	async fn assert_bounded_unicode_primary_refuses_auxiliary_error(flags: &str, small: &str, large: &str) {
		let normal = run_in_locale(&[flags, small], "é\n".as_bytes(), "C.UTF-8").await;
		eprintln!("{flags} Unicode primary with normal auxiliary budget: {normal:?}");
		assert_eq!(normal, (0, b"1\n".to_vec(), String::new()));

		let primary_fallback = run_with_auxiliary_size_limit(&[flags, large], b"a\n", 1 << 10).await;
		eprintln!("{flags} primary refusal with small auxiliary budget: {primary_fallback:?}");
		assert_eq!(primary_fallback, (0, b"1\n".to_vec(), String::new()));

		let auxiliary_refusal = run_with_auxiliary_size_limit(&[flags, small], "é\n".as_bytes(), 1 << 10).await;
		eprintln!("{flags} successful Unicode primary, required auxiliary failure: {auxiliary_refusal:?}");
		assert_eq!(
			auxiliary_refusal,
			(2, Vec::new(), "grep: word matcher exceeds size limit of 1024 bytes\n".to_owned())
		);
	}

	/// A successful bounded Unicode primary must not change to ASCII classes
	/// when its required word matcher cannot build. The real word compiler
	/// has a smaller, invocation-local budget; the primary keeps its 2 MiB.
	#[tokio::test(flavor = "multi_thread")]
	async fn bounded_unicode_primary_propagates_required_failure_bre() {
		assert_bounded_unicode_primary_refuses_auxiliary_error(
			"-cw",
			r"[[:alpha:]]\{1,2\}",
			r"[[:alpha:]]\{1,43\}",
		)
		.await;
	}

	/// Exercises the ERE caller with the same primary-success and
	/// primary-failure controls as the BRE caller.
	#[tokio::test(flavor = "multi_thread")]
	async fn bounded_unicode_primary_propagates_required_failure_ere() {
		assert_bounded_unicode_primary_refuses_auxiliary_error(
			"-Ecw",
			"[[:alpha:]]{1,2}",
			"[[:alpha:]]{1,43}",
		)
		.await;
	}
}

