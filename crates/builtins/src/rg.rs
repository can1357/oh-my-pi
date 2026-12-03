//! `rg` builtin: ripgrep-compatible search, with ripgrep defaults — recursive
//! directory search, ignore/hidden filtering, and binary-file suppression.
//!
//! Shares its matcher, exit status, record layout, and PCRE2 JIT toggle with
//! the `grep` builtin (`crate::grep`); the two commands otherwise have separate
//! argument models and output formats, which is why they are separate modules
//! rather than one with a mode flag.

//! `rg` implemented as an in-process shell builtin on top of the ripgrep
//! libraries, with ripgrep defaults: recursive directory search, ignore/hidden
//! filtering, and binary-file suppression.

use std::{
	ffi::{OsStr, OsString},
	io::{self, Write},
	path::{Path, PathBuf},
	process::Stdio,
	sync::{
		Arc, Mutex, PoisonError,
		atomic::{AtomicBool, Ordering},
	},
};

use clap::{ArgAction, CommandFactory, Parser, ValueEnum};
use grep_cli::DecompressionMatcher;
use grep_matcher::{Captures, LineTerminator, Matcher};
use omp_xfs::grep::pcre::{RegexMatcher as PcreMatcher, RegexMatcherBuilder as PcreMatcherBuilder};
use grep_printer::{JSONBuilder, Stats};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{
	BinaryDetection, Encoding, Searcher, SearcherBuilder, Sink, SinkContext, SinkFinish, SinkMatch,
};
use tokio::{
	io::{AsyncReadExt, AsyncWriteExt},
	process::{Child, ChildStdout},
	task::JoinHandle,
};

use crate::grep::{
	MAX_LINE_BYTES, RecordFormat, SEARCH_HEAP_LIMIT, bound_terminator, check_run,
	describe_search_error, exit_status, for_each_nonempty_match,
};
use crate::host::{AsyncUtility, Host, StdoutFile, StreamWriter, forward_slash_display};
use crate::root_guard;
use crate::stdio;

use ignore::{
	Match,
	overrides::{Override, OverrideBuilder},
	types::{Types, TypesBuilder},
};
use omp_xfs::{
	Detail, FileType,
	exec,
	grep::{Engine, pcre2_jit_enabled},
	ignore::{Match as RuleMatch, Rules},
	walk,
};

/// `rg`'s spelling of the [`root_guard`] escape hatches.
const ROOT_FLAGS: root_guard::Flags = root_guard::Flags { allow: "--allow-root", depth: Some("--max-depth") };

#[derive(Parser, Debug)]
#[command(
	name = "rg",
	version = "15.1.0",
	author = "Andrew Gallant <jamslam@gmail.com>",
	about = "ripgrep recursively searches the current directory for lines matching a regex pattern.",
	args_override_self = true
)]
pub(crate) struct Rg {
	/// A pattern to search for. May be repeated.
	#[arg(short = 'e', long = "regexp", value_name = "PATTERN", allow_hyphen_values = true)]
	patterns: Vec<String>,

	/// Read patterns from a file, one pattern per line.
	#[arg(short = 'f', long = "file", value_name = "PATTERNFILE")]
	pattern_files: Vec<OsString>,

	/// Search supported compressed files through external decompressors.
	#[arg(short = 'z', long = "search-zip", overrides_with = "no_search_zip")]
	search_zip: bool,

	/// Disable compressed-file searching.
	#[arg(long = "no-search-zip", overrides_with = "search_zip")]
	no_search_zip: bool,

	/// Select the regular expression engine.
	#[arg(
		long = "engine",
		value_name = "ENGINE",
		overrides_with_all = ["pcre2", "no_pcre2"]
	)]
	engine: Option<RegexEngine>,

	/// Use the PCRE2 regular expression engine.
	#[arg(
		short = 'P',
		long = "pcre2",
		overrides_with_all = ["engine", "no_pcre2"]
	)]
	pcre2: bool,

	/// Restore the default regular expression engine.
	#[arg(long = "no-pcre2", overrides_with_all = ["engine", "pcre2"])]
	no_pcre2: bool,

	/// Decode input using ENCODING before searching.
	#[arg(short = 'E', long = "encoding", value_name = "ENCODING", overrides_with = "no_encoding")]
	encoding: Option<String>,

	/// Restore automatic BOM-based encoding detection.
	#[arg(long = "no-encoding", overrides_with = "encoding")]
	no_encoding: bool,

	/// Treat CRLF as a single line terminator.
	#[arg(long = "crlf", overrides_with = "no_crlf")]
	crlf: bool,

	/// Restore LF line terminators.
	#[arg(long = "no-crlf", overrides_with = "crlf")]
	no_crlf: bool,

	/// Disable Unicode regex mode.
	#[arg(long = "no-unicode", overrides_with = "unicode")]
	no_unicode: bool,

	/// Enable Unicode regex mode.
	#[arg(long = "unicode", overrides_with = "no_unicode", hide = true)]
	unicode: bool,

	/// Treat patterns as literals instead of regular expressions.
	#[arg(short = 'F', long = "fixed-strings")]
	fixed_strings: bool,

	/// Re-enable regex parsing after --fixed-strings.
	#[arg(long = "no-fixed-strings")]
	no_fixed_strings: bool,

	/// Search case-insensitively.
	#[arg(short = 'i', long = "ignore-case", overrides_with_all = ["case_sensitive", "smart_case"])]
	ignore_case: bool,

	/// Search case-sensitively.
	#[arg(short = 's', long = "case-sensitive", overrides_with_all = ["ignore_case", "smart_case"])]
	case_sensitive: bool,

	/// Search case-insensitively when the pattern is all lowercase.
	#[arg(short = 'S', long = "smart-case", overrides_with_all = ["ignore_case", "case_sensitive"])]
	smart_case: bool,

	/// Invert matching.
	#[arg(short = 'v', long = "invert-match")]
	invert_match: bool,

	/// Match only whole words.
	#[arg(short = 'w', long = "word-regexp")]
	word_regexp: bool,

	/// Match only whole lines.
	#[arg(short = 'x', long = "line-regexp")]
	line_regexp: bool,

	/// Limit matching lines per searched file.
	#[arg(short = 'm', long = "max-count", value_name = "NUM")]
	max_count: Option<u64>,

	/// Enable multiline search.
	#[arg(short = 'U', long = "multiline")]
	multiline: bool,

	/// Make . match line terminators in multiline mode.
	#[arg(long = "multiline-dotall")]
	multiline_dotall: bool,

	/// Search binary files as text.
	#[arg(short = 'a', long = "text")]
	text: bool,

	/// Search binary files.
	#[arg(long = "binary")]
	binary: bool,

	/// Reduce smart filtering. Repeating includes hidden and binary files.
	#[arg(short = 'u', long = "unrestricted", action = ArgAction::Count)]
	unrestricted: u8,

	/// Follow symbolic links.
	#[arg(short = 'L', long = "follow", overrides_with = "no_follow")]
	follow: bool,

	/// Do not follow symbolic links.
	#[arg(long = "no-follow", overrides_with = "follow")]
	no_follow: bool,

	/// Apply -g/--glob patterns case insensitively.
	#[arg(long = "glob-case-insensitive", overrides_with = "no_glob_case_insensitive")]
	glob_case_insensitive: bool,

	/// Restore case-sensitive -g/--glob matching.
	#[arg(long = "no-glob-case-insensitive", overrides_with = "glob_case_insensitive", hide = true)]
	no_glob_case_insensitive: bool,

	/// Include or exclude paths with a gitignore-style glob.
	#[arg(short = 'g', long = "glob", value_name = "GLOB")]
	globs: Vec<String>,

	/// Case-insensitive include/exclude glob.
	#[arg(long = "iglob", value_name = "GLOB")]
	iglobs: Vec<String>,

	/// Search hidden files and directories.
	#[arg(short = '.', long = "hidden")]
	hidden: bool,

	/// Do not search hidden files and directories.
	#[arg(long = "no-hidden")]
	no_hidden: bool,

	/// Ignore .gitignore, .ignore and .rgignore files.
	#[arg(long = "no-ignore")]
	no_ignore: bool,

	/// Respect ignore files.
	#[arg(long = "ignore")]
	ignore: bool,

	/// Apply additional gitignore-formatted rules from PATH.
	#[arg(long = "ignore-file", value_name = "PATH")]
	ignore_files: Vec<OsString>,

	/// Ignore .ignore and .rgignore files.
	#[arg(long = "no-ignore-dot")]
	no_ignore_dot: bool,

	/// Respect .ignore and .rgignore files.
	#[arg(long = "ignore-dot")]
	ignore_dot: bool,

	/// Ignore repository exclude files.
	#[arg(long = "no-ignore-exclude")]
	no_ignore_exclude: bool,

	/// Respect repository exclude files.
	#[arg(long = "ignore-exclude")]
	ignore_exclude: bool,

	/// Ignore global gitignore files.
	#[arg(long = "no-ignore-global")]
	no_ignore_global: bool,

	/// Respect global gitignore files.
	#[arg(long = "ignore-global")]
	ignore_global: bool,

	/// Ignore parent ignore files.
	#[arg(long = "no-ignore-parent")]
	no_ignore_parent: bool,

	/// Respect parent ignore files.
	#[arg(long = "ignore-parent")]
	ignore_parent: bool,

	/// Ignore VCS ignore files.
	#[arg(long = "no-ignore-vcs")]
	no_ignore_vcs: bool,

	/// Respect VCS ignore files.
	#[arg(long = "ignore-vcs")]
	ignore_vcs: bool,

	/// Respect VCS ignores even outside a repository.
	#[arg(long = "no-require-git")]
	no_require_git: bool,

	/// Require a repository for VCS ignore files.
	#[arg(long = "require-git")]
	require_git: bool,

	/// Do not cross filesystem boundaries while traversing a root.
	#[arg(long = "one-file-system", overrides_with = "no_one_file_system")]
	one_file_system: bool,

	/// Permit traversal across filesystem boundaries.
	#[arg(long = "no-one-file-system", overrides_with = "one_file_system", hide = true)]
	no_one_file_system: bool,

	/// Limit directory traversal depth.
	#[arg(short = 'd', long = "max-depth", alias = "maxdepth", value_name = "NUM")]
	max_depth: Option<usize>,

	/// Permit searching a filesystem root such as / deeper than --max-depth 2.
	#[arg(long = "allow-root")]
	allow_root: bool,

	/// Ignore files larger than this size.
	#[arg(long = "max-filesize", value_name = "NUM")]
	max_filesize: Option<String>,

	/// Search only files matching a type.
	#[arg(short = 't', long = "type", value_name = "TYPE")]
	types: Vec<String>,

	/// Do not search files matching a type.
	#[arg(short = 'T', long = "type-not", value_name = "TYPE")]
	type_nots: Vec<String>,

	/// Add a file type glob.
	#[arg(long = "type-add", value_name = "TYPESPEC")]
	type_adds: Vec<String>,

	/// Clear a file type definition.
	#[arg(long = "type-clear", value_name = "TYPE")]
	type_clears: Vec<String>,

	/// Show NUM lines after each match.
	#[arg(short = 'A', long = "after-context", value_name = "NUM")]
	after_context: Option<usize>,

	/// Show NUM lines before each match.
	#[arg(short = 'B', long = "before-context", value_name = "NUM")]
	before_context: Option<usize>,

	/// Show NUM lines before and after each match.
	#[arg(short = 'C', long = "context", value_name = "NUM")]
	context: Option<usize>,

	/// Show line numbers.
	#[arg(short = 'n', long = "line-number", overrides_with = "no_line_number")]
	line_number: bool,

	/// Suppress line numbers.
	#[arg(short = 'N', long = "no-line-number", overrides_with = "line_number")]
	no_line_number: bool,

	/// Show column numbers.
	#[arg(long = "column", overrides_with = "no_column")]
	column: bool,

	/// Do not show column numbers.
	#[arg(long = "no-column", overrides_with = "column")]
	no_column: bool,

	/// Show the zero-based byte offset for each result.
	#[arg(short = 'b', long = "byte-offset", overrides_with = "no_byte_offset")]
	byte_offset: bool,

	/// Suppress byte offsets.
	#[arg(long = "no-byte-offset", overrides_with = "byte_offset", hide = true)]
	no_byte_offset: bool,

	/// Print file paths with matches.
	#[arg(short = 'H', long = "with-filename")]
	with_filename: bool,

	/// Suppress file paths with matches.
	#[arg(short = 'I', long = "no-filename")]
	no_filename: bool,

	/// Print only files containing matches.
	#[arg(short = 'l', long = "files-with-matches")]
	files_with_matches: bool,

	/// Print only files containing no matches.
	#[arg(long = "files-without-match")]
	files_without_match: bool,

	/// Print matching-line counts per file.
	#[arg(short = 'c', long = "count")]
	count: bool,

	/// Print individual match counts per file.
	#[arg(long = "count-matches")]
	count_matches: bool,

	/// With -c/--count-matches, also print files with zero matches.
	#[arg(long = "include-zero", overrides_with = "no_include_zero")]
	include_zero: bool,

	/// Print counts only for files with matches.
	#[arg(long = "no-include-zero", overrides_with = "include_zero", hide = true)]
	no_include_zero: bool,

	/// Print only matching spans.
	#[arg(short = 'o', long = "only-matching")]
	only_matching: bool,

	/// Replace each printed match with REPLACEMENT.
	#[arg(short = 'r', long = "replace", value_name = "REPLACEMENT")]
	replacement: Option<OsString>,

	/// Emit ripgrep-compatible JSON Lines messages.
	#[arg(long = "json", overrides_with = "no_json")]
	json: bool,

	/// Disable JSON Lines output.
	#[arg(long = "no-json", overrides_with = "json", hide = true)]
	no_json: bool,

	/// Suppress normal output and exit on the first match.
	#[arg(short = 'q', long = "quiet")]
	quiet: bool,

	/// Print every match in vimgrep format.
	#[arg(long = "vimgrep")]
	vimgrep: bool,

	/// Print path names followed by NUL.
	#[arg(short = '0', long = "null")]
	null: bool,

	/// Use NUL as a line terminator.
	#[arg(long = "null-data")]
	null_data: bool,

	/// Flush output after every result record.
	#[arg(long = "line-buffered", overrides_with = "no_line_buffered")]
	line_buffered: bool,

	/// Restore block-buffered output.
	#[arg(long = "no-line-buffered", overrides_with = "line_buffered", hide = true)]
	no_line_buffered: bool,

	/// Print files that would be searched.
	#[arg(long = "files")]
	files: bool,

	/// Print all supported file types.
	#[arg(long = "type-list")]
	type_list: bool,

	/// Suppress file-open/read diagnostics.
	#[arg(long = "no-messages")]
	no_messages: bool,

	/// Re-enable diagnostics.
	#[arg(long = "messages")]
	messages: bool,

	/// Sort paths before searching.
	#[arg(long = "sort", value_name = "SORTBY")]
	sort: Option<String>,

	/// Sort paths descending before searching.
	#[arg(long = "sortr", value_name = "SORTBY")]
	sortr: Option<String>,

	/// Deprecated alias for --sort=path.
	#[arg(long = "sort-files")]
	sort_files: bool,

	/// Disable --sort-files.
	#[arg(long = "no-sort-files")]
	no_sort_files: bool,

	/// Print both matching and non-matching lines.
	#[arg(long = "passthru", alias = "passthrough")]
	passthru: bool,

	/// Trim leading ASCII whitespace from printed lines.
	#[arg(long = "trim")]
	trim: bool,

	/// Disable --trim.
	#[arg(long = "no-trim")]
	no_trim: bool,

	/// Omit matching lines longer than this many bytes.
	#[arg(short = 'M', long = "max-columns", value_name = "NUM")]
	max_columns: Option<usize>,

	/// Preview lines omitted by --max-columns.
	#[arg(long = "max-columns-preview")]
	max_columns_preview: bool,

	/// Disable --max-columns-preview.
	#[arg(long = "no-max-columns-preview")]
	no_max_columns_preview: bool,

	/// Disable colors (accepted for CLI compatibility; output is plain text).
	#[arg(long = "color", value_name = "WHEN")]
	_color: Option<String>,

	/// Color style (accepted for CLI compatibility; output is plain text).
	#[arg(long = "colors", value_name = "COLOR_SPEC")]
	_colors: Vec<String>,

	/// Heading mode (accepted; non-TTY builtin output remains grep-like).
	#[arg(long = "heading")]
	_heading: bool,

	/// Disable heading mode.
	#[arg(long = "no-heading")]
	_no_heading: bool,

	/// Pretty output alias (accepted; colors/headings are not emitted).
	#[arg(short = 'p', long = "pretty")]
	_pretty: bool,

	/// Output aggregate stats (accepted; not emitted by this builtin).
	#[arg(long = "stats")]
	_stats: bool,

	/// Disable aggregate stats.
	#[arg(long = "no-stats")]
	_no_stats: bool,

	/// Never read configuration files (accepted; this builtin never reads any).
	#[arg(long = "no-config")]
	_no_config: bool,

	/// Number of walk and search threads (0 or absent: the default).
	#[arg(short = 'j', long = "threads", value_name = "NUM")]
	threads: Option<usize>,

	/// Print SEPARATOR instead of '/' in printed file paths.
	#[arg(long = "path-separator", value_name = "SEPARATOR")]
	path_separator: Option<String>,

	/// Arguments: PATTERN followed by PATHs unless -e/-f/--files is used.
	#[arg(value_name = "ARGS")]
	args: Vec<OsString>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum RegexEngine {
	Default,
	Pcre2,
	Auto,
}

#[derive(Clone)]
struct SearchOptions {
	line_number:         bool,
	column:              bool,
	byte_offset:         bool,
	count:               bool,
	count_matches:       bool,
	include_zero:        bool,
	files_with_matches:  bool,
	files_without_match: bool,
	only_matching:       bool,
	quiet:               bool,
	vimgrep:             bool,
	before:              usize,
	after:               usize,
	passthru:            bool,
	trim:                bool,
	max_columns:         Option<usize>,
	max_columns_preview: bool,
	record:              RecordFormat,
	no_messages:         bool,
	replacement:         Option<Vec<u8>>,
	json:                bool,
}

struct SearchOutcome {
	any_match: bool,
	had_error: bool,
}

struct RgSink<'a, M: Matcher, W: Write> {
	out:         &'a mut W,
	matcher:     &'a M,
	display:     Option<&'a [u8]>,
	opts:        &'a SearchOptions,
	captures:    M::Captures,
	scratch:     Vec<u8>,
	line_count:  u64,
	match_count: u64,
	any_match:   bool,
}

impl<M: Matcher, W: Write> RgSink<'_, M, W> {
	fn write_prefix(
		&mut self,
		line_number: Option<u64>,
		column: Option<usize>,
		byte_offset: u64,
		separator: u8,
	) -> io::Result<()> {
		self.opts
			.record
			.write_prefix(
				self.out,
				self.display,
				line_number.filter(|_| self.opts.line_number),
				self.opts.column.then(|| column.unwrap_or(1)),
				self.opts.byte_offset.then_some(byte_offset),
				separator,
			)
			.map(drop)
	}

	/// Writes `line`, ended by the record terminator unless it ends with one.
	fn write_line(&mut self, line: &[u8]) -> io::Result<()> {
		let terminator = self.opts.record.terminator;
		let mut bytes = line;
		if self.opts.trim {
			bytes = trim_ascii_start(bytes);
		}
		if let Some(limit) = self.opts.max_columns
			&& limit > 0
			&& bytes.len() > limit
		{
			if self.opts.max_columns_preview {
				self.out.write_all(&bytes[..limit.min(bytes.len())])?;
			} else {
				self.out.write_all(b"[Omitted long matching line]")?;
			}
			return self.out.write_all(&[terminator]);
		}
		self.out.write_all(bytes)?;
		if bytes.last().copied() != Some(terminator) {
			self.out.write_all(&[terminator])?;
		}
		Ok(())
	}

	/// Writes `line`; under `--replace`, with each match in `text`, the line
	/// without its terminator (`line_text`), replaced.
	fn write_replaced_line(&mut self, line: &[u8], text: &[u8]) -> io::Result<()> {
		let Some(replacement) = self.opts.replacement.as_deref() else {
			return self.write_line(line);
		};
		self.scratch.clear();
		let matcher = self.matcher;
		matcher
			.replace_with_captures(text, &mut self.captures, &mut self.scratch, |captures, output| {
				captures.interpolate(|name| matcher.capture_index(name), text, replacement, output);
				true
			})
			.map_err(|error| io::Error::other(error.to_string()))?;
		// `text` is `line` up to its terminator, which ends the replaced line.
		self.scratch.extend_from_slice(&line[text.len()..]);
		let mut output = std::mem::take(&mut self.scratch);
		let result = self.write_line(&output);
		output.clear();
		self.scratch = output;
		result
	}

	fn print_only_matching(
		&mut self,
		line: &[u8],
		line_number: Option<u64>,
		line_offset: u64,
	) -> io::Result<()> {
		let matcher = self.matcher;
		for_each_nonempty_match(matcher, line, line_offset, |found, match_offset| {
			self.write_prefix(line_number, Some(found.start() + 1), match_offset, b':')?;
			if let Some(replacement) = self.opts.replacement.as_deref() {
				let matched = matcher
					.captures_at(line, found.start(), &mut self.captures)
					.map_err(|error| io::Error::other(error.to_string()))?;
				if matched {
					self.scratch.clear();
					self.captures.interpolate(
						|name| matcher.capture_index(name),
						line,
						replacement,
						&mut self.scratch,
					);
					self.out.write_all(&self.scratch)?;
				}
			} else {
				self.out.write_all(&line[found.start()..found.end()])?;
			}
			self.out.write_all(&[self.opts.record.terminator])
		})
	}

	/// Prints `line` once for each match in `text`, the line without its
	/// terminator (`line_text`), or once at column 1 if `text` has none.
	fn print_vimgrep(
		&mut self,
		line: &[u8],
		text: &[u8],
		line_number: Option<u64>,
		line_offset: u64,
	) -> io::Result<()> {
		let mut at = 0usize;
		let mut printed = false;
		while at <= text.len() {
			let Some(found) = self
				.matcher
				.find_at(text, at)
				.map_err(|error| io::Error::other(error.to_string()))?
			else {
				break;
			};
			let next = if found.end() > at {
				found.end()
			} else {
				at + 1
			};
			let match_offset = line_offset.saturating_add(
				u64::try_from(found.start()).map_err(|error| io::Error::other(error.to_string()))?,
			);
			self.write_prefix(line_number, Some(found.start() + 1), match_offset, b':')?;
			self.write_replaced_line(line, text)?;
			printed = true;
			at = next;
		}
		if !printed {
			self.write_prefix(line_number, Some(1), line_offset, b':')?;
			self.write_replaced_line(line, text)?;
		}
		Ok(())
	}
}

impl<M: Matcher, W: Write> Sink for RgSink<'_, M, W> {
	type Error = io::Error;

	fn matched(&mut self, searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
		self.any_match = true;
		self.line_count += 1;
		let line = mat.bytes();
		let text = line_text(searcher, self.matcher, line);
		let matches_on_line = count_matches(self.matcher, text)?;
		self.match_count += if self.opts.count_matches || self.opts.only_matching {
			matches_on_line.max(1)
		} else {
			1
		};

		if self.opts.quiet || self.opts.files_with_matches {
			return Ok(false);
		}
		if self.opts.files_without_match || self.opts.count || self.opts.count_matches {
			return Ok(true);
		}
		if self.opts.vimgrep {
			self.print_vimgrep(line, text, mat.line_number(), mat.absolute_byte_offset())?;
		} else if self.opts.only_matching {
			self.print_only_matching(text, mat.line_number(), mat.absolute_byte_offset())?;
		} else {
			let column = if self.opts.column {
				first_column(self.matcher, text)?
			} else {
				None
			};
			self.write_prefix(mat.line_number(), column, mat.absolute_byte_offset(), b':')?;
			self.write_replaced_line(line, text)?;
		}
		Ok(true)
	}

	fn context(&mut self, _searcher: &Searcher, ctx: &SinkContext<'_>) -> Result<bool, io::Error> {
		if self.opts.count
			|| self.opts.count_matches
			|| self.opts.files_with_matches
			|| self.opts.files_without_match
			|| self.opts.only_matching
			|| self.opts.vimgrep
		{
			return Ok(true);
		}
		self.write_prefix(ctx.line_number(), None, ctx.absolute_byte_offset(), b'-')?;
		self.write_line(ctx.bytes())?;
		Ok(true)
	}

	fn context_break(&mut self, _searcher: &Searcher) -> Result<bool, io::Error> {
		if !(self.opts.count
			|| self.opts.count_matches
			|| self.opts.files_with_matches
			|| self.opts.files_without_match
			|| self.opts.only_matching
			|| self.opts.vimgrep
			|| self.opts.passthru)
		{
			self.out.write_all(b"--")?;
			self.out.write_all(&[self.opts.record.terminator])?;
		}
		Ok(true)
	}

	fn finish(&mut self, _searcher: &Searcher, _: &SinkFinish) -> Result<(), io::Error> {
		if self.opts.quiet {
			return Ok(());
		}
		if self.opts.files_with_matches {
			if self.any_match {
				self.opts.record.write_path_record(self.out, self.display)?;
			}
		} else if self.opts.files_without_match {
			if !self.any_match {
				self.opts.record.write_path_record(self.out, self.display)?;
			}
		} else if self.opts.count || self.opts.count_matches {
			let count = if self.opts.count_matches {
				self.match_count
			} else {
				self.line_count
			};
			if count > 0 || self.opts.include_zero {
				self.opts.record.write_count_record(self.out, self.display, count)?;
			}
		}
		Ok(())
	}
}

fn trim_ascii_start(bytes: &[u8]) -> &[u8] {
	let start = bytes
		.iter()
		.position(|b| !b.is_ascii_whitespace() || *b == b'\n' || *b == b'\r')
		.unwrap_or(bytes.len());
	&bytes[start..]
}

/// The part of a matched `line` that `-o`, `--count-matches`, `--column`,
/// `--vimgrep` and `--replace` search: the line without the terminator
/// `searcher` ended it with, as ripgrep's printer searches it, so that `$`
/// matches at the end of a NUL-terminated record and an empty match is not
/// found after the terminator. A multi-line search keeps the whole span,
/// since a match in it may end with a line terminator.
fn line_text<'a, M: Matcher>(searcher: &Searcher, matcher: &M, line: &'a [u8]) -> &'a [u8] {
	let terminator = searcher.line_terminator();
	if searcher.multi_line_with_matcher(matcher) || !terminator.is_suffix(line) {
		return line;
	}
	let mut end = line.len() - 1;
	if terminator.is_crlf() && end > 0 && line[end - 1] == b'\r' {
		end -= 1;
	}
	&line[..end]
}

fn parse_path_separator(spec: Option<&str>) -> Result<Option<u8>, String> {
	match spec {
		None | Some("") => Ok(None),
		Some(separator) if separator.len() == 1 => Ok(Some(separator.as_bytes()[0])),
		Some(separator) => Err(format!(
			"error parsing flag --path-separator: a path separator must be exactly one byte, but the given separator is {} bytes",
			separator.len()
		)),
	}
}

/// Line numbers follow real ripgrep's piped behavior: off unless requested
/// (`-n`), or implied by `--column`/`--vimgrep`. Real rg enables them by
/// default only on a tty; the builtin's output is always consumed piped.
fn effective_line_number(cli: &Rg) -> bool {
	if cli.no_line_number {
		return false;
	}
	cli.line_number || cli.column || cli.vimgrep
}

fn first_column<M: Matcher>(matcher: &M, line: &[u8]) -> io::Result<Option<usize>> {
	Ok(matcher
		.find(line)
		.map_err(|error| io::Error::other(error.to_string()))?
		.filter(|matched| !matched.is_empty())
		.map(|matched| matched.start() + 1))
}

fn count_matches<M: Matcher>(matcher: &M, line: &[u8]) -> io::Result<u64> {
	let mut at = 0usize;
	let mut count = 0u64;
	while at <= line.len() {
		let Some(matched) = matcher
			.find_at(line, at)
			.map_err(|error| io::Error::other(error.to_string()))?
		else {
			break;
		};
		if matched.is_empty() {
			at += 1;
			continue;
		}
		count += 1;
		at = matched.end();
	}
	Ok(count)
}

fn build_rust_matcher(patterns: &[String], cli: &Rg) -> Result<RegexMatcher, grep_regex::Error> {
	let crlf = cli.crlf && !cli.no_crlf && !cli.null_data;
	let mut builder = RegexMatcherBuilder::new();
	builder
		.case_insensitive(cli.ignore_case)
		.case_smart(cli.smart_case)
		.word(cli.word_regexp && !cli.line_regexp)
		.whole_line(cli.line_regexp)
		.fixed_strings(cli.fixed_strings && !cli.no_fixed_strings)
		.multi_line(true)
		.dot_matches_new_line(cli.multiline && cli.multiline_dotall)
		.unicode(!cli.no_unicode)
		.crlf(crlf);
	if cli.null_data {
		builder.line_terminator(Some(b'\0'));
	} else if !cli.multiline && !crlf {
		builder.line_terminator(Some(b'\n'));
	}
	builder.build_many(patterns)
}

fn build_pcre_matcher(host: &Host, patterns: &[String], cli: &Rg) -> Result<PcreMatcher, String> {
	let unicode = !cli.no_unicode;
	let mut builder = PcreMatcherBuilder::new();
	builder
		.caseless(cli.ignore_case)
		.case_smart(cli.smart_case)
		.word(cli.word_regexp && !cli.line_regexp)
		.whole_line(cli.line_regexp)
		.fixed_strings(cli.fixed_strings && !cli.no_fixed_strings)
		.multi_line(true)
		.dotall(cli.multiline && cli.multiline_dotall)
		.crlf(cli.crlf && !cli.no_crlf && !cli.null_data)
		.utf(unicode)
		.ucp(unicode)
		.jit_if_available(pcre2_jit_enabled(host.var("OMP_PCRE2_JIT")));
	builder
		.build_many(patterns)
		.map_err(|error| error.to_string())
}

fn build_matcher(host: &Host, patterns: &[String], cli: &Rg) -> Result<Engine, String> {
	let engine = cli.engine.unwrap_or(if cli.pcre2 {
		RegexEngine::Pcre2
	} else {
		RegexEngine::Default
	});
	match engine {
		RegexEngine::Default => build_rust_matcher(patterns, cli)
			.map(Engine::Rust)
			.map_err(|error| error.to_string()),
		RegexEngine::Pcre2 => build_pcre_matcher(host, patterns, cli).map(Engine::Pcre),
		RegexEngine::Auto => match build_rust_matcher(patterns, cli) {
			Ok(matcher) => Ok(Engine::Rust(matcher)),
			Err(_) => build_pcre_matcher(host, patterns, cli).map(Engine::Pcre),
		},
	}
}

#[derive(Clone, Copy)]
enum BinaryMode {
	Automatic,
	Explicit,
}

fn binary_detection(cli: &Rg, mode: BinaryMode) -> BinaryDetection {
	if cli.text || cli.null_data {
		return BinaryDetection::none();
	}
	if cli.binary || cli.unrestricted >= 3 || matches!(mode, BinaryMode::Explicit) {
		BinaryDetection::convert(b'\0')
	} else {
		BinaryDetection::quit(b'\0')
	}
}

fn build_searcher(
	cli: &Rg,
	opts: &SearchOptions,
	mode: BinaryMode,
) -> Result<SearcherBuilder, String> {
	let (encoding, bom_sniffing) = match cli.encoding.as_deref() {
		None | Some("auto") => (None, true),
		Some("none") => (None, false),
		Some(label) => (Some(Encoding::new(label).map_err(|error| format!("rg: {error}"))?), true),
	};
	let mut builder = SearcherBuilder::new();
	builder
		.line_number(opts.line_number || opts.column || opts.vimgrep || opts.json)
		.before_context(opts.before)
		.after_context(opts.after)
		.passthru(opts.passthru)
		.invert_match(cli.invert_match)
		.multi_line(cli.multiline)
		.binary_detection(binary_detection(cli, mode))
		.max_matches(cli.max_count)
		.encoding(encoding)
		.bom_sniffing(bom_sniffing)
		.heap_limit(Some(SEARCH_HEAP_LIMIT));
	if cli.null_data {
		builder.line_terminator(LineTerminator::byte(b'\0'));
	} else if cli.crlf && !cli.no_crlf {
		builder.line_terminator(LineTerminator::crlf());
	}
	Ok(builder)
}

async fn pattern_file_lines(host: &mut Host, path: &OsStr) -> Result<Vec<String>, String> {
	let bytes = if path == OsStr::new("-") {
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
		crate::grep::read_pattern_file(&host.vfs(), &host.resolve(path)).await
	};
	let text = bytes
		.and_then(|bytes| {
			String::from_utf8(bytes).map_err(|_| {
				io::Error::new(io::ErrorKind::InvalidData, "stream did not contain valid UTF-8")
			})
		})
		.map_err(|err| format!("rg: {}: {err}", path.display()))?;
	Ok(text
		.lines()
		.map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
		.collect())
}

async fn resolve_patterns(host: &mut Host, cli: &Rg) -> Result<(Vec<String>, Vec<OsString>), String> {
	let mut patterns = cli.patterns.clone();
	for pattern_file in &cli.pattern_files {
		patterns.extend(pattern_file_lines(host, pattern_file.as_os_str()).await?);
	}
	let mut paths = Vec::new();
	if cli.files || cli.type_list || !cli.patterns.is_empty() || !cli.pattern_files.is_empty() {
		paths = cli.args.clone();
	} else {
		let mut rest = cli.args.iter();
		let Some(pattern) = rest.next() else {
			return Err("rg: required pattern missing".to_string());
		};
		patterns.push(pattern.to_string_lossy().into_owned());
		paths.extend(rest.cloned());
	}
	Ok((patterns, paths))
}

fn search_options(cli: &Rg) -> SearchOptions {
	let context = cli.context.unwrap_or(0);
	let count_matches = cli.count_matches || (cli.count && cli.only_matching);
	let line_number = (cli.line_number || cli.column || cli.vimgrep) && !cli.no_line_number;
	// ripgrep ends each record of a search with NUL under --null-data.
	let terminator = if cli.null_data { b'\0' } else { b'\n' };
	SearchOptions {
		line_number,
		column: cli.column || cli.vimgrep,
		byte_offset: cli.byte_offset,
		count: cli.count && !count_matches,
		count_matches,
		include_zero: cli.include_zero,
		files_with_matches: cli.files_with_matches && !cli.files_without_match,
		files_without_match: cli.files_without_match,
		only_matching: cli.only_matching,
		quiet: cli.quiet,
		vimgrep: cli.vimgrep,
		before: cli.before_context.unwrap_or(context),
		after: cli.after_context.unwrap_or(context),
		passthru: cli.passthru,
		trim: cli.trim && !cli.no_trim,
		max_columns: cli.max_columns,
		max_columns_preview: cli.max_columns_preview && !cli.no_max_columns_preview,
		// The validated --path-separator and the line-number default are
		// applied in run() once paths are known.
		record: RecordFormat {
			path_separator: None,
			null_paths:     cli.null,
			terminator,
			summary_term:   terminator,
		},
		no_messages: cli.no_messages && !cli.messages,
		replacement: cli
			.replacement
			.as_ref()
			.map(|replacement| replacement.as_encoded_bytes().to_vec()),
		json: cli.json,
	}
}

fn parse_size(input: &str) -> Result<u64, String> {
	let trimmed = input.trim();
	let Some(last) = trimmed.chars().last() else {
		return Err("empty size".to_string());
	};
	let (digits, multiplier) = match last {
		'K' | 'k' => (&trimmed[..trimmed.len() - 1], 1024),
		'M' | 'm' => (&trimmed[..trimmed.len() - 1], 1024 * 1024),
		'G' | 'g' => (&trimmed[..trimmed.len() - 1], 1024 * 1024 * 1024),
		_ => (trimmed, 1),
	};
	let value = digits
		.parse::<u64>()
		.map_err(|err| format!("invalid size {input:?}: {err}"))?;
	Ok(value.saturating_mul(multiplier))
}

fn type_builder(cli: &Rg) -> Result<TypesBuilder, String> {
	let mut builder = TypesBuilder::new();
	builder.add_defaults();
	for name in &cli.type_clears {
		builder.clear(name);
	}
	for def in &cli.type_adds {
		builder
			.add_def(def)
			.map_err(|err| format!("rg: --type-add {def:?}: {err}"))?;
	}
	for name in &cli.types {
		builder.select(name);
	}
	for name in &cli.type_nots {
		builder.negate(name);
	}
	Ok(builder)
}

fn print_type_list<W: Write>(cli: &Rg, out: &mut W) -> Result<(), String> {
	let builder = type_builder(cli)?;
	for def in builder.definitions() {
		write!(out, "{}: ", def.name()).map_err(|err| err.to_string())?;
		for (idx, glob) in def.globs().iter().enumerate() {
			if idx > 0 {
				out.write_all(b", ").map_err(|err| err.to_string())?;
			}
			out.write_all(glob.as_bytes())
				.map_err(|err| err.to_string())?;
		}
		out.write_all(b"\n").map_err(|err| err.to_string())?;
	}
	Ok(())
}

struct PathFilters {
	overrides:    Option<Override>,
	/// `--ignore-file` rules in command-line order, matched relative to `cwd`.
	explicit:     Vec<Rules>,
	cwd:          PathBuf,
	types:        Option<Types>,
	max_filesize: Option<u64>,
}

impl PathFilters {
	fn includes(&self, path: &Path, file_type: FileType, size: Option<u64>) -> bool {
		let is_dir = file_type == FileType::Dir;
		let override_match = self
			.overrides
			.as_ref()
			.map(|overrides| {
				// Strip components so `cwd/./...` still matches cwd-anchored globs.
				let relative = path.strip_prefix(&self.cwd).unwrap_or(path);
				overrides.matched(relative, is_dir)
			});
		if override_match
			.as_ref()
			.is_some_and(|matched| matches!(matched, Match::Ignore(_)))
		{
			return false;
		}
		let explicitly_included = override_match
			.as_ref()
			.is_some_and(|matched| matches!(matched, Match::Whitelist(_)));
		if !explicitly_included && self.explicitly_ignored(path, is_dir) {
			return false;
		}
		if file_type != FileType::File {
			return true;
		}
		if !explicitly_included
			&& self
				.types
				.as_ref()
				.is_some_and(|types| matches!(types.matched(path, false), Match::Ignore(_)))
		{
			return false;
		}
		if let Some(limit) = self.max_filesize
			&& size.is_some_and(|size| size > limit)
		{
			return false;
		}
		true
	}

	/// Whether the last `--ignore-file` rule matching `path` ignores it.
	fn explicitly_ignored(&self, path: &Path, is_dir: bool) -> bool {
		if self.explicit.is_empty() {
			return false;
		}
		self.explicit
			.iter()
			.rev()
			.map(|rules| rules.matched_below(&self.cwd, path, is_dir))
			.find(|matched| *matched != RuleMatch::None)
			== Some(RuleMatch::Ignore)
	}
}

async fn build_path_filters(host: &mut Host, cli: &Rg) -> Result<Arc<PathFilters>, String> {
	let cwd = host.cwd().to_path_buf();
	let max_filesize = cli
		.max_filesize
		.as_ref()
		.map(|size| parse_size(size).map_err(|error| format!("rg: {error}")))
		.transpose()?;
	let overrides = if cli.globs.is_empty() && cli.iglobs.is_empty() {
		None
	} else {
		let mut overrides = OverrideBuilder::new(&cwd);
		if cli.glob_case_insensitive {
			overrides
				.case_insensitive(true)
				.map_err(|error| format!("rg: --glob-case-insensitive: {error}"))?;
		}
		for glob in &cli.globs {
			overrides
				.add(glob)
				.map_err(|error| format!("rg: --glob {glob:?}: {error}"))?;
		}
		if !cli.iglobs.is_empty() && !cli.glob_case_insensitive {
			overrides
				.case_insensitive(true)
				.map_err(|error| format!("rg: --iglob: {error}"))?;
		}
		for glob in &cli.iglobs {
			overrides
				.add(glob)
				.map_err(|error| format!("rg: --iglob {glob:?}: {error}"))?;
		}
		Some(overrides.build().map_err(|error| format!("rg: {error}"))?)
	};
	let fs = host.vfs();
	let mut explicit = Vec::with_capacity(cli.ignore_files.len());
	for path in &cli.ignore_files {
		let rules = Rules::read(&fs, &host.resolve(path))
			.await
			.map_err(|error| format!("rg: {}: {error}", path.display()))?;
		explicit.push(rules);
	}
	let types = if cli.types.is_empty() && cli.type_nots.is_empty() {
		None
	} else {
		Some(
			type_builder(cli)?
				.build()
				.map_err(|error| format!("rg: {error}"))?,
		)
	};
	Ok(Arc::new(PathFilters { overrides, explicit, cwd, types, max_filesize }))
}

fn walk_options(cli: &Rg, filters: &PathFilters) -> walk::Options {
	let no_ignore = (cli.no_ignore || cli.unrestricted >= 1) && !cli.ignore;
	walk::Options {
		hidden: (cli.hidden || cli.unrestricted >= 2) && !cli.no_hidden,
		gitignore: !no_ignore,
		skip_git: !no_ignore,
		// The walk root is always resolved through symlinks, as ripgrep follows
		// a path operand that is itself a symlink (even with `--no-follow`);
		// `-L` extends that to links found during the walk.
		follow_links: cli.follow && !cli.no_follow,
		detail: if filters.max_filesize.is_some() {
			Detail::Full
		} else {
			Detail::Minimal
		},
		max_depth: cli.max_depth,
		same_file_system: cli.one_file_system && !cli.no_one_file_system,
		workers: cli.threads,
		..walk::Options::default()
	}
}

/// The files a directory walk found, in report order, and how many may be
/// searched concurrently.
struct CollectedFiles {
	paths:       Vec<PathBuf>,
	parallelism: usize,
}

/// The files below `root` that rg searches or lists, in report order (path
/// order, or its reverse under `--sortr path`). Unreadable directories are
/// reported and set `had_error`; `None` when the walk failed (reported).
async fn collect_files(
	host: &mut Host,
	cli: &Rg,
	filters: &Arc<PathFilters>,
	root: &Path,
	no_messages: bool,
	had_error: &mut bool,
) -> Option<CollectedFiles> {
	let layer = omp_xfs::Fs::new(&host.vfs(), root);
	let options = walk_options(cli, filters);
	let filter = Arc::clone(filters);
	let collected = walk::collect(&layer, root, &options, true, move |worker, entry| {
		if !filter.includes(worker.abs(entry), entry.file_type, entry.size) {
			return if entry.file_type == FileType::Dir {
				walk::Action::SkipDir
			} else {
				walk::Action::Skip
			};
		}
		if entry.file_type == FileType::File {
			walk::Action::Continue
		} else {
			walk::Action::Skip
		}
	})
	.await;
	match collected {
		Ok(files) => {
			for error in files.errors() {
				*had_error = true;
				if !no_messages {
					let _ = writeln!(host.stderr, "rg: {}: {}", error.path.display(), error.error);
				}
			}
			let mut paths: Vec<PathBuf> =
				(0..files.len()).map(|index| layer.join(root, files.get(index).path)).collect();
			if cli.sortr.as_deref() == Some("path") {
				paths.reverse();
			}
			Some(CollectedFiles { paths, parallelism: options.parallelism(&layer) })
		},
		Err(error) => {
			*had_error = true;
			if !no_messages {
				let _ = writeln!(host.stderr, "rg: {error}");
			}
			None
		},
	}
}

/// Display spelling of a walked `path` under the operand spelled `operand`
/// (resolved to `root`; see [`Operands::spelling`]), with `/` separators on
/// Windows like the shell's other path-printing utilities.
fn display_path(operand: &OsStr, root: &Path, path: &Path) -> PathBuf {
	let rel = path.strip_prefix(root).unwrap_or(path);
	let display = if rel.is_empty() {
		PathBuf::from(operand)
	} else {
		Path::new(operand).join(rel)
	};
	forward_slash_display(&display).unwrap_or(display)
}

/// Bytes read per search step.
const READ_CHUNK: usize = 64 * 1024;

/// Output a streaming search has produced but the host has not been handed yet.
#[derive(Clone, Default)]
struct Pending(Arc<Mutex<Vec<u8>>>);

impl Pending {
	fn take(&self) -> Vec<u8> {
		std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner))
	}
}

impl Write for Pending {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		self.0.lock().unwrap_or_else(PoisonError::into_inner).extend_from_slice(buf);
		Ok(buf.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A task cancelled when dropped.
struct Aborting<T>(Option<JoinHandle<T>>);

impl<T: Send + 'static> Aborting<T> {
	fn spawn(future: impl Future<Output = T> + Send + 'static) -> Self {
		Self(Some(tokio::spawn(future)))
	}

	async fn join(mut self) -> io::Result<T> {
		match self.0.take() {
			Some(handle) => handle.await.map_err(io::Error::other),
			None => Err(io::Error::other("task already joined")),
		}
	}
}

impl<T> Drop for Aborting<T> {
	fn drop(&mut self) {
		if let Some(handle) = self.0.take() {
			handle.abort();
		}
	}
}

/// Copies `source` into a decompressor's stdin, then closes it.
async fn feed_decompressor(mut source: stdio::Source, mut stdin: tokio::process::ChildStdin) -> io::Result<()> {
	let mut buf = vec![0; READ_CHUNK];
	loop {
		let read = source.read(&mut buf).await?;
		if read == 0 {
			return Ok(());
		}
		match stdin.write_all(&buf[..read]).await {
			Ok(()) => {},
			// The decompressor stopped reading (search ended early or it failed);
			// its own exit status/stderr is reported when it is closed.
			Err(error) if error.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
			Err(error) => return Err(error),
		}
	}
}

/// The error for a decompressor that exited unsuccessfully, worded as
/// `grep_cli::CommandReader` words it.
fn decompressor_failure(stderr: &[u8]) -> io::Error {
	let message = String::from_utf8_lossy(stderr);
	let message = message.trim();
	if message.is_empty() {
		return io::Error::other("<stderr is empty>");
	}
	let rule = "-".repeat(79);
	io::Error::other(format!("\n{rule}\n{message}\n{rule}"))
}

/// A decompressor child process read through its stdout.
struct Decompressor {
	child:  Child,
	stdout: Option<ChildStdout>,
	stderr: Option<Aborting<io::Result<Vec<u8>>>>,
	feeder: Option<Aborting<io::Result<()>>>,
}

impl Decompressor {
	/// Spawns `command` with piped output and, when `piped_stdin`, a piped stdin to feed.
	/// On Linux the decompressor gets the OOM adjustment of tool processes.
	fn spawn(mut command: std::process::Command, piped_stdin: bool) -> io::Result<Self> {
		crate::host::tool_process(&mut command, None, crate::host::ToolEnv::Inherited);
		let mut command = tokio::process::Command::from(command);
		command
			.stdin(if piped_stdin { Stdio::piped() } else { Stdio::null() })
			.stdout(Stdio::piped())
			.stderr(Stdio::piped())
			.kill_on_drop(true);
		let mut child = command.spawn()?;
		let stdout = child.stdout.take();
		let mut stderr = child.stderr.take().ok_or_else(|| io::Error::other("decompressor stderr missing"))?;
		let stderr = Aborting::spawn(async move {
			let mut bytes = Vec::new();
			stderr.read_to_end(&mut bytes).await.map(|_| bytes)
		});
		Ok(Self { child, stdout, stderr: Some(stderr), feeder: None })
	}

	/// Streams `source` into the decompressor's stdin on a task of its own.
	fn feed(&mut self, source: stdio::Source) {
		if let Some(stdin) = self.child.stdin.take() {
			self.feeder = Some(Aborting::spawn(feed_decompressor(source, stdin)));
		}
	}

	/// Reads decompressed bytes; at the end of the output, reports the decompressor's failure.
	async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		let Some(stdout) = self.stdout.as_mut() else {
			return Ok(0);
		};
		let read = stdout.read(buf).await?;
		if read > 0 {
			return Ok(read);
		}
		self.close(true).await?;
		if let Some(feeder) = self.feeder.take() {
			feeder.join().await??;
		}
		Ok(0)
	}

	/// Closes the output and reaps the child. A non-zero exit is an error when
	/// the output was read to its end or the child said anything on stderr.
	async fn close(&mut self, at_end: bool) -> io::Result<()> {
		let Some(stdout) = self.stdout.take() else {
			return Ok(());
		};
		drop(stdout);
		if self.child.wait().await?.success() {
			return Ok(());
		}
		let stderr = match self.stderr.take() {
			Some(stderr) => stderr.join().await??,
			None => Vec::new(),
		};
		if !at_end && stderr.is_empty() {
			return Ok(());
		}
		Err(decompressor_failure(&stderr))
	}
}

/// Where a search reads its bytes from.
enum Input<'a> {
	/// A file read through the filesystem.
	Source(stdio::Source),
	/// Stdin, handing the search's output on before each read.
	Stdin { host: &'a mut Host, pending: Pending, out: &'a mut (dyn Write + Send) },
	/// A decompressor's output.
	Child(Decompressor),
}

impl Input<'_> {
	async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		match self {
			Self::Source(source) => source.read(buf).await,
			Self::Child(child) => child.read(buf).await,
			Self::Stdin { host, pending, out } => {
				let produced = pending.take();
				if !produced.is_empty() {
					out.write_all(&produced)?;
					out.flush()?;
					host.flush_output().await?;
				}
				host.read_stdin(buf).await
			},
		}
	}

	/// Ends the input before its end; a decompressor's complaint about the cut-off is not an error.
	async fn abandon(&mut self) {
		if let Self::Child(child) = self {
			let _ = child.close(false).await;
		}
	}
}

/// What a search reuses across inputs: its searcher and read buffer.
struct Scratch {
	searcher: Searcher,
	buf:      Vec<u8>,
}

impl Scratch {
	fn new(builder: &SearcherBuilder) -> Self {
		Self { searcher: builder.build(), buf: vec![0; READ_CHUNK] }
	}
}

/// Feeds `input` to a search into `sink` until the input or the sink ends it.
async fn push_all<M: Matcher, S: Sink<Error = io::Error>>(
	matcher: &M,
	scratch: &mut Scratch,
	sink: S,
	input: &mut Input<'_>,
	halt: Option<&AtomicBool>,
) -> io::Result<()> {
	let Scratch { searcher, buf } = scratch;
	let terminator = bound_terminator(searcher, matcher);
	let mut run = 0;
	let mut search = searcher.search_push(matcher, sink);
	loop {
		if let Some(halt) = halt {
			check_halt(halt)?;
		}
		let read = input.read(buf).await?;
		if read == 0 {
			break;
		}
		check_run(terminator, &mut run, &buf[..read])?;
		if !search.push(&buf[..read])? {
			input.abandon().await;
			break;
		}
	}
	search.finish()
}

/// Searches `input`, appending the output to `out` and returning whether anything matched.
async fn process_input<M: Matcher, W: Write>(
	matcher: &M,
	scratch: &mut Scratch,
	mut input: Input<'_>,
	halt: Option<&AtomicBool>,
	display: Option<&[u8]>,
	opts: &SearchOptions,
	stats: &mut Stats,
	out: &mut W,
) -> io::Result<bool> {
	if opts.json {
		let mut builder = JSONBuilder::new();
		builder.replacement(opts.replacement.clone());
		let mut printer = builder.build(out);
		if let Some(display) = display {
			let path = PathBuf::from(String::from_utf8_lossy(display).into_owned());
			let mut sink = printer.sink_with_path(matcher, &path);
			push_all(matcher, scratch, &mut sink, &mut input, halt).await?;
			let matched = sink.has_match();
			*stats += sink.stats();
			return Ok(matched);
		}
		let mut sink = printer.sink(matcher);
		push_all(matcher, scratch, &mut sink, &mut input, halt).await?;
		let matched = sink.has_match();
		*stats += sink.stats();
		return Ok(matched);
	}

	let captures = matcher
		.new_captures()
		.map_err(|error| io::Error::other(error.to_string()))?;
	let mut sink = RgSink {
		out,
		matcher,
		display,
		opts,
		captures,
		scratch: Vec::new(),
		line_count: 0,
		match_count: 0,
		any_match: false,
	};
	push_all(matcher, scratch, &mut sink, &mut input, halt).await?;
	Ok(sink.any_match)
}

/// Raises its flag when dropped, stopping the file searches running under it.
struct HaltOnDrop(Arc<AtomicBool>);

impl HaltOnDrop {
	fn new() -> Self {
		Self(Arc::new(AtomicBool::new(false)))
	}

	fn flag(&self) -> Arc<AtomicBool> {
		Arc::clone(&self.0)
	}
}

impl Drop for HaltOnDrop {
	fn drop(&mut self) {
		self.0.store(true, Ordering::Relaxed);
	}
}

fn check_halt(halt: &AtomicBool) -> io::Result<()> {
	if halt.load(Ordering::Relaxed) {
		Err(io::Error::other("search halted"))
	} else {
		Ok(())
	}
}

/// One searched file's output, handed to the consumer in path order.
struct FileSearch {
	out:     Vec<u8>,
	err:     Vec<u8>,
	stats:   Stats,
	outcome: io::Result<SearchOutcome>,
}

async fn process_file<M: Matcher + Send + Sync + 'static, W: Write, E: Write>(
	shared: &Arc<DirSearch<M>>,
	scratch: &mut Scratch,
	path: &Path,
	display: Option<&[u8]>,
	stats: &mut Stats,
	out: &mut W,
	err: &mut E,
) -> io::Result<SearchOutcome> {
	let opts = &shared.opts;
	if let Some(stdout) = shared.stdout.as_ref()
		&& stdout.is(&shared.fs, path).await
	{
		return Ok(SearchOutcome { any_match: false, had_error: false });
	}
	let result = search_path(shared, scratch, path, display, stats, out).await;
	match result {
		Ok(any_match) => Ok(SearchOutcome { any_match, had_error: false }),
		Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Err(error),
		Err(error) => {
			let message = describe_search_error(&error);
			Ok(SearchOutcome {
				any_match: false,
				had_error: report_path_error(err, display, path, &message, opts),
			})
		},
	}
}

/// Reads `path` and searches it, decompressing first under `--search-zip`.
/// Files and decompressor output are read without blocking the runtime.
async fn search_path<M: Matcher + Send + Sync + 'static, W: Write>(
	shared: &Arc<DirSearch<M>>,
	scratch: &mut Scratch,
	path: &Path,
	display: Option<&[u8]>,
	stats: &mut Stats,
	out: &mut W,
) -> io::Result<bool> {
	let (fs, opts, halt) = (&shared.fs, &shared.opts, &*shared.halt);
	check_halt(halt)?;
	let command = if shared.search_zip {
		DecompressionMatcher::new().command(path)
	} else {
		None
	};
	let input = match command {
		// An unavailable decompressor falls back to searching the undecoded
		// bytes. External decompressors cannot open virtual paths, so a
		// provider file's bytes are streamed into the child's stdin instead.
		Some(mut command) if fs.is_native_local(path) => {
			command.arg(path);
			match Decompressor::spawn(command, false) {
				Ok(child) => Input::Child(child),
				Err(_) => Input::Source(stdio::Source::open(fs, path).await?),
			}
		},
		Some(command) => {
			let source = stdio::Source::open(fs, path).await?;
			match Decompressor::spawn(command, true) {
				Ok(mut child) => {
					child.feed(source);
					Input::Child(child)
				},
				Err(_) => Input::Source(source),
			}
		},
		None => Input::Source(stdio::Source::open(fs, path).await?),
	};
	process_input(&shared.matcher, scratch, input, Some(halt), display, opts, stats, out).await
}

fn report_path_error(
	err_out: &mut impl Write,
	display: Option<&[u8]>,
	fallback: &Path,
	err: &str,
	opts: &SearchOptions,
) -> bool {
	if !opts.no_messages {
		let name = display
			.map(|bytes| String::from_utf8_lossy(bytes).into_owned())
			.unwrap_or_else(|| fallback.display().to_string());
		let _ = writeln!(err_out, "rg: {name}: {err}");
	}
	true
}

/// Everything the concurrent per-file searches of one operand share. `direct`
/// operands are files named on the command line and print under their
/// operand spelling.
struct DirSearch<M> {
	fs:         omp_vfs::Fs,
	halt:       Arc<AtomicBool>,
	direct:     bool,
	stdout:     Option<StdoutFile>,
	search_zip: bool,
	opts:       SearchOptions,
	matcher:    M,
	searcher:   SearcherBuilder,
	operand:    OsString,
	root:       PathBuf,
	show_names: bool,
}

/// What one search worker reuses across files: its scratch and output buffer.
struct Worker {
	scratch: Scratch,
	out:     Vec<u8>,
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

impl<M: Matcher + Send + Sync + 'static> DirSearch<M> {
	/// A worker whose searcher is built once from the shared builder.
	fn worker(&self) -> Worker {
		Worker { scratch: Scratch::new(&self.searcher), out: Vec::new() }
	}

	async fn search(self: &Arc<Self>, worker: &mut Worker, path: &Path) -> FileSearch {
		let display_path = if self.direct {
			PathBuf::from(&self.operand)
		} else {
			display_path(&self.operand, &self.root, path)
		};
		let display =
			(self.show_names || self.opts.json).then_some(display_path.as_os_str().as_encoded_bytes());
		let (mut file_err, mut file_stats) = (Vec::<u8>::new(), Stats::new());
		let Worker { scratch, out } = &mut *worker;
		let outcome = process_file(self, scratch, path, display, &mut file_stats, out, &mut file_err).await;
		FileSearch { out: worker.take_out(), err: file_err, stats: file_stats, outcome }
	}
}

#[allow(
	clippy::too_many_arguments,
	reason = "gathers the shared state of one operand's searches"
)]
fn dir_search<M: Clone>(
	host: &Host,
	cli: &Rg,
	matcher: &M,
	searcher: &SearcherBuilder,
	operand: &OsStr,
	root: &Path,
	show_names: bool,
	opts: &SearchOptions,
	halt: &HaltOnDrop,
	direct: bool,
) -> Arc<DirSearch<M>> {
	Arc::new(DirSearch {
		fs: host.vfs(),
		halt: halt.flag(),
		direct,
		stdout: host.stdout_file(),
		search_zip: cli.search_zip && !cli.no_search_zip,
		opts: opts.clone(),
		matcher: matcher.clone(),
		searcher: searcher.clone(),
		operand: operand.to_owned(),
		root: root.to_owned(),
		show_names,
	})
}

/// Searches the files below `root` ([`exec::adaptive`]: inline, then on parallel workers), writing each file's
/// output in path order.
#[allow(
	clippy::too_many_arguments,
	reason = "required by standard walk/configure interfaces and search parameters"
)]
async fn search_dir<M: Matcher<Captures: Send> + Clone + Send + Sync + 'static, W: Write + Send>(
	host: &mut Host,
	cli: &Rg,
	filters: &Arc<PathFilters>,
	matcher: &M,
	searcher: &SearcherBuilder,
	operand: &OsStr,
	root: &Path,
	show_names: bool,
	opts: &SearchOptions,
	stats: &mut Stats,
	out: &mut W,
) -> io::Result<SearchOutcome> {
	let mut had_error = false;
	let Some(CollectedFiles { paths, parallelism }) =
		collect_files(host, cli, filters, root, opts.no_messages, &mut had_error).await
	else {
		return Ok(SearchOutcome { any_match: false, had_error });
	};
	let line_buffered = cli.line_buffered && !cli.no_line_buffered;
	let workers = if line_buffered { 1 } else { parallelism };
	let halt = HaltOnDrop::new();
	let shared = dir_search(host, cli, matcher, searcher, operand, root, show_names, opts, &halt, false);
	let mut any_match = false;
	let mut failed = None;
	let mut pace = host.output_pace();
	let mut results = exec::adaptive(paths.into_iter(), workers, exec::INLINE_BUDGET, || shared.worker(), {
		let shared = Arc::clone(&shared);
		move |mut worker: Worker, path: PathBuf| {
			let shared = Arc::clone(&shared);
			async move {
				let found = shared.search(&mut worker, &path).await;
				(worker, found)
			}
		}
	});
	while let Some(found) = results.next().await {
		*stats += &found.stats;
		if let Err(error) = out.write_all(&found.out) {
			failed = Some(error);
			break;
		}
		let _ = host.stderr.write_all(&found.err);
		let delivered = if line_buffered || !results.next_ready() {
			deliver(host, out).await
		} else {
			match out.flush() {
				Ok(()) => host.pace_output(&mut pace).await,
				Err(error) => Err(error),
			}
		};
		if let Err(error) = delivered {
			failed = Some(error);
			break;
		}
		match found.outcome {
			Ok(outcome) => {
				any_match |= outcome.any_match;
				had_error |= outcome.had_error;
			},
			Err(error) => {
				failed = Some(error);
				break;
			},
		}
		if opts.quiet && any_match {
			break;
		}
	}
	drop(results);
	if let Some(error) = failed {
		return Err(error);
	}
	if host.is_cancelled() {
		had_error = true;
	}
	Ok(SearchOutcome { any_match, had_error })
}

/// Hands everything written to `out` and `host.stderr` so far to the host's destinations.
async fn deliver<W: Write>(host: &Host, out: &mut W) -> io::Result<()> {
	out.flush()?;
	host.flush_output().await
}

/// Searches stdin chunk by chunk, handing its output to the host as it is
/// produced.
async fn search_stdin<M: Matcher, W: Write + Send>(
	host: &mut Host,
	matcher: &M,
	searcher: &SearcherBuilder,
	display: Option<&[u8]>,
	opts: &SearchOptions,
	stats: &mut Stats,
	out: &mut W,
) -> io::Result<bool> {
	let pending = Pending::default();
	let mut produced = pending.clone();
	let input = Input::Stdin { host, pending: pending.clone(), out: &mut *out };
	let result = process_input(
		matcher,
		&mut Scratch::new(searcher),
		input,
		None,
		display,
		opts,
		stats,
		&mut produced,
	)
	.await;
	out.write_all(&pending.take())?;
	result
}

/// Whether `path` is the file backing stdout.
async fn path_is_stdout(stdout: Option<&StdoutFile>, fs: &omp_vfs::Fs, path: &Path) -> bool {
	match stdout {
		Some(stdout) => stdout.is(fs, path).await,
		None => false,
	}
}

async fn list_files<W: Write>(
	host: &mut Host,
	cli: &Rg,
	operands: &Operands,
	record: &RecordFormat,
	out: &mut W,
) -> SearchOutcome {
	let no_messages = cli.no_messages && !cli.messages;
	let filters = build_path_filters(host, cli).await;
	let fs = host.vfs();
	let stdout = host.stdout_file();
	let mut any = false;
	let mut had_error = false;
	let mut processed_operand = false;
	for operand in &operands.paths {
		if processed_operand && host.is_cancelled() {
			had_error = true;
			break;
		}
		processed_operand = true;
		let resolved = host.resolve(operand);
		match fs.metadata(&resolved).await {
			Ok(meta) if meta.is_dir() => {
				let filters = match &filters {
					Ok(filters) => filters,
					Err(error) => {
						let _ = writeln!(host.stderr, "{error}");
						had_error = true;
						continue;
					},
				};
				let Some(files) =
					collect_files(host, cli, filters, &resolved, no_messages, &mut had_error).await
				else {
					if host.is_cancelled() {
						break;
					}
					continue;
				};
				for path in &files.paths {
					if path_is_stdout(stdout.as_ref(), &fs, path).await {
						continue;
					}
					let display = display_path(operands.spelling(operand), &resolved, path);
					let _ = record.write_path_record(out, Some(display.as_os_str().as_encoded_bytes()));
					any = true;
				}
			},
			Ok(meta) if meta.is_file() => {
				if !path_is_stdout(stdout.as_ref(), &fs, &resolved).await {
					let _ = record.write_path_record(out, Some(operand.as_encoded_bytes()));
					any = true;
				}
			},
			Ok(_) => {},
			Err(err) => {
				let _ = writeln!(host.stderr, "rg: {}: {err}", operand.display());
				had_error = true;
			},
		}
		if host.is_cancelled() {
			had_error = true;
			break;
		}
	}
	SearchOutcome { any_match: any, had_error }
}

/// What `rg` searches: the operands as given, or when none were, standard
/// input if it is the search input, else the working directory.
struct Operands {
	paths:    Vec<OsString>,
	/// `paths` is the default rather than given, so walked paths print
	/// without the `./` an explicit `.` keeps.
	implicit: bool,
}

impl Operands {
	fn new(mut paths: Vec<OsString>, implicit_stdin: bool) -> Self {
		let implicit = paths.is_empty();
		if implicit {
			paths.push(OsString::from(if implicit_stdin { "-" } else { "." }));
		}
		Self { paths, implicit }
	}

	/// How `operand` spells its walked paths, matching ripgrep: as given
	/// (`rg x .` prints `./a`, which a later `rg x "$f"` cannot mistake for a
	/// flag when `a` starts with `-`), or empty for the implicit `.`
	/// (`rg x` prints `a`).
	fn spelling<'a>(&self, operand: &'a OsStr) -> &'a OsStr {
		if self.implicit { OsStr::new("") } else { operand }
	}
}

fn show_names_for(paths: &[OsString], recursive: bool, cli: &Rg, opts: &SearchOptions) -> bool {
	if cli.no_filename {
		false
	} else if cli.with_filename || opts.files_with_matches || opts.files_without_match || cli.vimgrep
	{
		true
	} else {
		recursive || paths.len() > 1
	}
}

fn write_json_summary<W: Write>(out: &mut W, stats: &Stats) -> io::Result<()> {
	let elapsed = stats.elapsed();
	let summary = serde_json::json!({
		"type": "summary",
		"data": {
			"stats": {
				"elapsed": {
					"secs": elapsed.as_secs(),
					"nanos": elapsed.subsec_nanos(),
					"human": format!("{elapsed:?}"),
				},
				"searches": stats.searches(),
				"searches_with_match": stats.searches_with_match(),
				"bytes_searched": stats.bytes_searched(),
				"bytes_printed": stats.bytes_printed(),
				"matched_lines": stats.matched_lines(),
				"matches": stats.matches(),
			}
		}
	});
	serde_json::to_writer(&mut *out, &summary).map_err(|error| {
		io::Error::new(error.io_error_kind().unwrap_or(io::ErrorKind::Other), error)
	})?;
	out.write_all(b"\n")
}

async fn execute_search<M: Matcher<Captures: Send> + Clone + Send + Sync + 'static, W: Write + Send>(
	host: &mut Host,
	cli: &Rg,
	matcher: &M,
	operands: &Operands,
	opts: &SearchOptions,
	out: &mut W,
) -> i32 {
	let auto_searcher = match build_searcher(cli, opts, BinaryMode::Automatic) {
		Ok(searcher) => searcher,
		Err(error) => {
			let _ = writeln!(host.stderr, "rg: {error}");
			return 2;
		},
	};
	let explicit_builder = match build_searcher(cli, opts, BinaryMode::Explicit) {
		Ok(searcher) => searcher,
		Err(error) => {
			let _ = writeln!(host.stderr, "rg: {error}");
			return 2;
		},
	};
	let fs = host.vfs();
	let mut recursive = false;
	for path in &operands.paths {
		if path.as_os_str() != OsStr::new("-")
			&& fs.metadata(&host.resolve(path)).await.is_ok_and(|meta| meta.is_dir())
		{
			recursive = true;
			break;
		}
	}
	let show_names = show_names_for(&operands.paths, recursive, cli, opts);
	let mut filters = None;
	let mut stats = Stats::new();
	let mut any_match = false;
	let mut had_error = false;
	let mut processed_operand = false;
	for operand in &operands.paths {
		if opts.quiet && any_match {
			break;
		}
		if processed_operand && host.is_cancelled() {
			had_error = true;
			break;
		}
		processed_operand = true;
		if operand.as_os_str() == OsStr::new("-") {
			let display = show_names.then_some(b"<stdin>".as_slice());
			let searched =
				search_stdin(host, matcher, &explicit_builder, display, opts, &mut stats, out).await;
			let searched = match deliver(host, out).await {
				Ok(()) => searched,
				Err(error) => searched.and(Err(error)),
			};
			match searched {
				Ok(matched) => any_match |= matched,
				Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
					return crate::host::SIGPIPE_EXIT_CODE;
				},
				Err(error) => {
					had_error = true;
					if !opts.no_messages {
						let _ = writeln!(host.stderr, "rg: <stdin>: {}", describe_search_error(&error));
					}
				},
			}
			if host.is_cancelled() {
				had_error = true;
				break;
			}
			continue;
		}
		let resolved = host.resolve(operand);
		match fs.metadata(&resolved).await {
			Ok(meta) if meta.is_dir() => {
				let built = match filters.take() {
					Some(built) => built,
					None => build_path_filters(host, cli).await,
				};
				let searched = match &built {
					Ok(filters) => {
						search_dir(
							host,
							cli,
							filters,
							matcher,
							&auto_searcher,
							operands.spelling(operand),
							&resolved,
							show_names,
							opts,
							&mut stats,
							out,
						)
						.await
					},
					Err(error) => {
						if !opts.no_messages {
							let _ = writeln!(host.stderr, "{error}");
						}
						Ok(SearchOutcome { any_match: false, had_error: true })
					},
				};
				filters = Some(built);
				match searched {
					Ok(outcome) => {
						any_match |= outcome.any_match;
						had_error |= outcome.had_error;
					},
					Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
						return crate::host::SIGPIPE_EXIT_CODE;
					},
					Err(error) => {
						had_error = true;
						if !opts.no_messages {
							let _ = writeln!(host.stderr, "rg: {error}");
						}
					},
				}
			},
			Ok(meta) if meta.is_file() => {
				let halt = HaltOnDrop::new();
				let shared = dir_search(
					host,
					cli,
					matcher,
					&explicit_builder,
					operand.as_os_str(),
					&resolved,
					show_names,
					opts,
					&halt,
					true,
				);
				// Its own task, so dropping this body (cancellation) raises the
				// halt flag the search checks between reads.
				let path = resolved.clone();
				let found = match tokio::spawn(async move {
					let mut worker = shared.worker();
					shared.search(&mut worker, &path).await
				})
				.await
				{
					Ok(found) => found,
					Err(join) => std::panic::resume_unwind(join.into_panic()),
				};
				stats += &found.stats;
				let written = out.write_all(&found.out);
				let _ = host.stderr.write_all(&found.err);
				let delivered = deliver(host, out).await;
				let searched = written.and(delivered).and(found.outcome);
				match searched {
					Ok(outcome) => {
						any_match |= outcome.any_match;
						had_error |= outcome.had_error;
					},
					Err(error) if error.kind() == io::ErrorKind::BrokenPipe => {
						return crate::host::SIGPIPE_EXIT_CODE;
					},
					Err(error) => {
						had_error = true;
						if !opts.no_messages {
							let _ = writeln!(host.stderr, "rg: {error}");
						}
					},
				}
			},
			Ok(_) => {},
			Err(error) => {
				had_error = true;
				if !opts.no_messages {
					let _ =
						writeln!(host.stderr, "rg: {}: {error}", operand.display());
				}
			},
		}
		if host.is_cancelled() {
			had_error = true;
			break;
		}
	}
	if opts.json {
		if write_json_summary(out, &stats)
			.is_err_and(|error| error.kind() == io::ErrorKind::BrokenPipe)
		{
			return crate::host::SIGPIPE_EXIT_CODE;
		}
	}
	if out.flush().is_err_and(|error| error.kind() == io::ErrorKind::BrokenPipe) {
		return crate::host::SIGPIPE_EXIT_CODE;
	}
	exit_status(opts.quiet, any_match, had_error)
}

/// GNU grep's valueless short flags: how a grep user reads the tail of `-rn`.
const GREP_FLAGS: &[u8] = b"abcEFGHhIiLlnoPqRrsTUuVvwxyZz";

/// The letters of a short-option word (`-rn` → `rn`); `None` for long
/// options, `--`, `-` and operands.
fn short_flags(word: &OsStr) -> Option<&[u8]> {
	let flags = word.as_encoded_bytes().strip_prefix(b"-")?;
	flags.first().is_some_and(|&first| first != b'-').then_some(flags)
}

/// Refuses `-r` clustered the way grep spells recursion (`-rn`, `-nr`).
/// ripgrep reads `-r` as `--replace`, so `rg -rn pat` prints every match as
/// `n` and `rg -nr pat dir` replaces with `pat` and searches for `dir`, both
/// without complaint. `-r` as a word of its own, `--replace`, and a clustered
/// `-r` whose replacement holds a `$` capture reference keep ripgrep's reading.
///
/// # Errors
/// The diagnostic for the first grep-style cluster in `argv`.
fn refuse_grep_recursion(argv: &[OsString]) -> Result<(), String> {
	// Most calls cluster no `r`; they skip building the parser.
	if !argv
		.iter()
		.skip(1)
		.filter_map(|word| short_flags(word))
		.any(|flags| flags.contains(&b'r'))
	{
		return Ok(());
	}
	let command = Rg::command();
	let valued = || {
		command
			.get_arguments()
			.filter(|arg| arg.get_action().takes_values())
	};
	let mut words = argv.iter().skip(1);
	while let Some(word) = words.next() {
		let bytes = word.as_encoded_bytes();
		if bytes == b"--" {
			break;
		}
		if let Some(long) = bytes.strip_prefix(b"--") {
			// A value of its own may look like `-rn` (`--regexp -rn`).
			let named = |arg: &clap::Arg| {
				arg.get_long()
					.into_iter()
					.chain(arg.get_all_aliases().unwrap_or_default())
					.any(|name| name.as_bytes() == long)
			};
			if !long.contains(&b'=') && valued().any(named) {
				words.next();
			}
			continue;
		}
		let Some(flags) = short_flags(word) else {
			continue;
		};
		let Some(at) = flags
			.iter()
			.position(|&flag| valued().any(|arg| arg.get_short() == Some(char::from(flag))))
		else {
			continue;
		};
		let attached = &flags[at + 1..];
		let value = if attached.is_empty() {
			words.next().map(|next| next.as_encoded_bytes())
		} else {
			Some(attached)
		};
		let Some(value) = value.filter(|_| flags[at] == b'r') else {
			continue;
		};
		let grep_recursion = if attached.is_empty() {
			// `-nr pat dir`: the next word was meant as the pattern.
			at > 0 && !value.contains(&b'$')
		} else {
			// `-rn`: the rest of the cluster was meant as more flags.
			value.iter().all(|flag| GREP_FLAGS.contains(flag))
		};
		if grep_recursion {
			return Err(format!(
				"{}: -r is --replace (here replacing each match with {:?}), not grep's recursive \
				 flag; rg already searches directories recursively.\n\
				 Drop the r, or give a replacement as a word of its own: -r TEXT or --replace=TEXT.",
				word.display(),
				String::from_utf8_lossy(value),
			));
		}
	}
	Ok(())
}

impl AsyncUtility for Rg {
	const NAME: &'static str = "rg";
	const USAGE_ERROR: u8 = 2;
	const CHECKS_STDOUT_PATH: bool = true;

	/// Refuses grep's `-rn`; see [`refuse_grep_recursion`].
	fn rewrite_argv(argv: Vec<OsString>) -> Result<Vec<OsString>, String> {
		refuse_grep_recursion(&argv)?;
		Ok(argv)
	}

	async fn run(self, host: &mut Host) -> i32 {
		let cli = self;
	let mut opts = search_options(&cli);
	match parse_path_separator(cli.path_separator.as_deref()) {
		Ok(separator) => opts.record.path_separator = separator,
		Err(error) => {
			let _ = writeln!(host.stderr, "rg: {error}");
			return 2;
		},
	}
	if opts.json
		&& (cli.files
			|| cli.type_list
			|| opts.count
			|| opts.count_matches
			|| opts.files_with_matches
			|| opts.files_without_match
			|| opts.quiet
			|| cli.only_matching
			|| cli.vimgrep)
	{
		let _ = writeln!(host.stderr, "rg: --json cannot be combined with summary modes");
		return 2;
	}
	let mut out = if cli.line_buffered && !cli.no_line_buffered {
		StreamWriter::line(host.stdout_clone())
	} else if cli.no_line_buffered {
		StreamWriter::block(host.stdout_clone())
	} else {
		host.stdout_writer()
	};
	let (patterns, paths) = match resolve_patterns(host, &cli).await {
		Ok(resolved) => resolved,
		Err(error) => {
			let _ = writeln!(host.stderr, "{error}");
			return 2;
		},
	};
	if cli.type_list {
		return match print_type_list(&cli, &mut out) {
			Ok(()) => 0,
			Err(error) => {
				let _ = writeln!(host.stderr, "rg: {error}");
				2
			},
		};
	}
	let pattern_stdin_consumed = cli.pattern_files.iter().any(|file| file == OsStr::new("-"));
	let operands = Operands::new(
		paths,
		!cli.files && !pattern_stdin_consumed && host.stdin_is_search_input(),
	);
	if !cli.allow_root
		&& let Err(refusal) =
			root_guard::check(operands.paths.iter().map(|path| host.resolve(path)), cli.max_depth, ROOT_FLAGS)
	{
		let _ = writeln!(host.stderr, "rg: {refusal}");
		return 2;
	}
	opts.line_number = effective_line_number(&cli);
	if cli.files {
		// ripgrep ends each `--files` path with `\n` under --null-data too.
		let record = RecordFormat { summary_term: b'\n', ..opts.record };
		let outcome = list_files(host, &cli, &operands, &record, &mut out).await;
		let _ = out.flush();
		return exit_status(false, outcome.any_match, outcome.had_error);
	}
	if patterns.is_empty() {
		return 1;
	}
	let matcher = match build_matcher(host, &patterns, &cli) {
		Ok(matcher) => matcher,
		Err(error) => {
			let _ = writeln!(host.stderr, "rg: {error}");
			return 2;
		},
	};
	match &matcher {
		Engine::Rust(matcher) => execute_search(host, &cli, matcher, &operands, &opts, &mut out).await,
		Engine::Pcre(matcher) => execute_search(host, &cli, matcher, &operands, &opts, &mut out).await,
	}
}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::host::run_async_util;
	#[cfg(unix)]
	use crate::host::tree_with_sparse_file;

	/// Failure mode: a decompressor rg starts, its child included, keeps Oh
	/// My Pi's OOM adjustment, so the kernel, picking one process to kill for
	/// lack of memory, may kill Oh My Pi in its place; or the spawn changes Oh
	/// My Pi's own value.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn decompressor_and_its_child_inherit_tool_oom_score() {
		let score = "/proc/self/oom_score_adj";
		let Some(before) =
			crate::host::below_tool_score(module_path!(), "decompressor_and_its_child_inherit_tool_oom_score")
		else {
			return;
		};
		let mut command = std::process::Command::new("/bin/sh");
		command.args([
			"-c",
			"read -r score < /proc/self/oom_score_adj; printf '%s\\n' \"$score\"; \
			 /bin/cat /proc/self/oom_score_adj; :",
		]);
		let mut child = Decompressor::spawn(command, false).unwrap();
		let mut output = Vec::new();
		child.stdout.as_mut().unwrap().read_to_end(&mut output).await.unwrap();
		child.close(true).await.unwrap();
		assert_eq!(std::fs::read_to_string(score).unwrap(), before);
		assert_eq!(output, b"1000\n1000\n");
	}

	/// Set in the process [`with_gzip_on_path`] starts: the tree to search.
	#[cfg(target_os = "linux")]
	const GZIP_TREE: &str = "OMP_RG_TEST_GZIP_TREE";

	/// A tree holding `sample.gz`, plain text, and `bin/gzip`, `script`.
	#[cfg(target_os = "linux")]
	fn plain_gz_with_gzip(script: &str) -> tempfile::TempDir {
		let tree = tempfile::tempdir().unwrap();
		let bin = tree.path().join("bin");
		std::fs::create_dir(&bin).unwrap();
		crate::host::executable(&bin, "gzip", script);
		std::fs::write(tree.path().join("sample.gz"), "plain needle\n").unwrap();
		tree
	}

	/// In the process [`on_gzip_path`] starts, the tree to search.
	#[cfg(target_os = "linux")]
	fn gzip_tree() -> Option<PathBuf> {
		std::env::var_os(GZIP_TREE).map(PathBuf::from)
	}

	/// Run test `name` again, alone, in a process of its own whose `PATH` is
	/// the `bin` of `tree` ([`plain_gz_with_gzip`]) alone, and fail where it
	/// fails there: rg's decompressor spawn looks `gzip` up on the process's
	/// `PATH`, which this process keeps. There [`gzip_tree`] is `tree`.
	#[cfg(target_os = "linux")]
	fn on_gzip_path(name: &str, tree: &Path) {
		let bin = tree.join("bin");
		let env = [("PATH", bin.as_os_str()), (GZIP_TREE, tree.as_os_str())];
		assert!(!crate::host::alone(module_path!(), name, &env), "ran the test's body here");
	}

	/// The `gzip` of `tree`, for a failure's message.
	#[cfg(target_os = "linux")]
	fn gzip_of(tree: &Path) -> String {
		std::fs::read_to_string(tree.join("bin/gzip")).unwrap()
	}

	/// Failure mode: a decompressor that cannot start (a script whose `#!`
	/// interpreter is missing, a file without `#!` that the kernel cannot
	/// load) is reported as a decompressor that failed, or runs as shell
	/// code, where rg searched the file's undecoded bytes, as it does when
	/// no decompressor is installed.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn a_decompressor_that_cannot_exec_leaves_the_undecoded_bytes_searched() {
		let Some(tree) = gzip_tree() else {
			for script in ["#!/nonexistent/interpreter\n", "echo decompressed needle\n"] {
				let tree = plain_gz_with_gzip(script);
				on_gzip_path("a_decompressor_that_cannot_exec_leaves_the_undecoded_bytes_searched", tree.path());
			}
			return;
		};
		let (code, capture) = run_async_util::<Rg>(&["--search-zip", "needle", "sample.gz"], "", &tree).await;
		let err = capture.err();
		assert_eq!((code, err.as_str()), (0, ""), "{:?}", gzip_of(&tree));
		assert_eq!(capture.out(), "plain needle\n", "{:?}", gzip_of(&tree));
	}

	async fn run(args: &[&str], stdin: &str) -> (i32, String, String) {
		let (code, capture) = run_async_util::<Rg>(args, stdin, "/").await;
		(code, capture.out(), capture.err())
	}

	/// Failure mode: `rg x /` walked the whole disk for hours.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn refuses_to_search_the_filesystem_root() {
		let (code, out, err) = run(&["--max-depth", "3", "needle", "/"], "").await;
		assert_eq!((code, out.as_str()), (2, ""));
		assert!(err.starts_with("rg: refusing") && err.contains("--allow-root"), "stderr: {err}");
	}

	/// Failure mode: grep's `rg -rn pat` printed every match as `n`, and
	/// `rg -nr pat dir` searched for `dir` with `pat` as the replacement, both
	/// exiting 0.
	#[tokio::test(flavor = "multi_thread")]
	async fn refuses_grep_style_recursive_clusters() {
		for (args, word, replacement) in [
			(&["-rn", "hit", "-"][..], "-rn", "\"n\""),
			(&["-ril", "hit", "-"], "-ril", "\"il\""),
			(&["-nr", "hit", "-"], "-nr", "\"hit\""),
		] {
			let (code, out, err) = run(args, "hit\n").await;
			assert_eq!((code, out.as_str()), (2, ""), "{args:?}");
			assert!(
				err.starts_with(&format!("rg: {word}: -r is --replace")) && err.contains(replacement),
				"{args:?}: {err}"
			);
		}
	}

	/// `-r` on its own, a `$` capture reference, and values that only look
	/// like `-rn` keep ripgrep's `--replace` reading.
	#[tokio::test(flavor = "multi_thread")]
	async fn keeps_ripgrep_replace_spellings() {
		for (args, want) in [
			(&["-r", "n", "hit", "-"][..], "n\n"),
			(&["-nr", "$1", "h(i)t", "-"], "1:i\n"),
			(&["-r$1", "h(i)t", "-"], "i\n"),
			(&["-e", "-rn", "-"], "a -rn\n"),
			(&["--regexp", "-rn", "-"], "a -rn\n"),
			(&["-F", "--", "-rn", "-"], "a -rn\n"),
		] {
			let (code, out, err) = run(args, "hit\na -rn\n").await;
			assert_eq!((code, out.as_str()), (0, want), "{args:?}: {err}");
		}
	}

	fn anchored_glob_tree() -> tempfile::TempDir {
		let tree = tempfile::tempdir().unwrap();
		for file in ["docs/evidence/a.txt", "docs/c.txt", "src/b.txt"] {
			let path = tree.path().join(file);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, "needle\n").unwrap();
		}
		tree
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn max_count_stops_after_one_match() {
		let (code, out, err) = run(&["-m1", "hit", "-"], "hit\nmiss\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "hit\n");
	}

	/// `-e` exists so a pattern may start with `-` (ripgrep); clap used to
	/// read `-e --canary` as an unknown `--canary` flag and exit 2.
	#[tokio::test(flavor = "multi_thread")]
	async fn regexp_operand_may_start_with_a_dash() {
		let (code, out, err) = run(&["-e", "--canary", "-"], "x --canary\ny\n").await;
		assert_eq!((code, out.as_str()), (0, "x --canary\n"), "{err}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn crlf_anchors_end_of_line_before_carriage_return() {
		// Defends: `--crlf` must configure the matcher and searcher with the
		// same terminator; a mismatch fails every search with a config error.
		let (code, out, err) = run(&["--crlf", "-c", "x$", "-"], "ax\r\nbx\nc\r\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "2\n");
	}

	/// Runs `rg --null-data` with `args` on `input` from stdin (`-`) and from a
	/// file named `f`, checking both against ripgrep 15.2.0's bytes.
	async fn assert_null_data(args: &[&str], input: &str, want_stdin: &str, want_file: &str) {
		let mut stdin_args = Vec::with_capacity(args.len() + 2);
		stdin_args.push("--null-data");
		stdin_args.extend_from_slice(args);
		stdin_args.push("-");
		let (code, out, err) = run(&stdin_args, input).await;
		assert_eq!((code, out.as_str()), (0, want_stdin), "stdin {args:?}: {err}");

		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), input).unwrap();
		let mut file_args = Vec::with_capacity(args.len() + 2);
		file_args.push("--null-data");
		file_args.extend_from_slice(args);
		file_args.push("f");
		let (code, capture) = run_async_util::<Rg>(&file_args, "", tree.path()).await;
		let out = capture.out();
		assert_eq!((code, out.as_str()), (0, want_file), "file {args:?}: {}", capture.err());
	}

	/// Under `--null-data`, plain matching records end with NUL (also an
	/// unterminated last record), with no newline added. Expectations are
	/// ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_plain_records_end_with_nul() {
		assert_null_data(&["[0-9]$"], "a1\0b2\0", "a1\0b2\0", "a1\0b2\0").await;
		assert_null_data(&["[0-9]$"], "a1\0b2", "a1\0b2\0", "a1\0b2\0").await;
	}

	/// Under `--null-data`, `-n` ends each record with NUL. Expectations are
	/// ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_line_number_records_end_with_nul() {
		assert_null_data(
			&["-n", "[0-9]$"],
			"a1\0b2\0",
			concat!("1:a1\0", "2:b2\0"),
			concat!("1:a1\0", "2:b2\0"),
		)
		.await;
	}

	/// `-o` searches a record without its terminator and ends each match with
	/// NUL under `--null-data`, so `$` and `-x` match at the end of each
	/// record. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn only_matching_anchors_at_the_end_of_each_null_data_record() {
		assert_null_data(&["-o", "[0-9]$"], "a1\0b2\0", concat!("1\0", "2\0"), concat!("1\0", "2\0"))
			.await;
		assert_null_data(&["-xo", "a1"], "a1\0b2\0", "a1\0", "a1\0").await;
	}

	/// Under `--null-data`, `-c` ends each count record with NUL, also after
	/// the NUL that `-0` puts after a path. Expectations are ripgrep 15.2.0's
	/// bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_count_records_end_with_nul() {
		assert_null_data(&["-c", "[0-9]$"], "a1\0b2\0", "2\0", "2\0").await;
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0b2\0").unwrap();
		std::fs::write(tree.path().join("g"), "xx\0").unwrap();
		for (args, want) in [
			(&["--null-data", "-c", "[0-9]$", "f", "g"][..], "f:2\0"),
			(&["--null-data", "-0", "-c", "[0-9]$", "f", "g"][..], concat!("f\0", "2\0")),
		] {
			let (code, capture) = run_async_util::<Rg>(args, "", tree.path()).await;
			assert_eq!((code, capture.out().as_str()), (0, want), "{args:?}: {}", capture.err());
		}
	}

	/// Under `--null-data`, `--count-matches` counts the matches in a record
	/// without its NUL and ends the count with NUL. It used to search the
	/// record with its NUL, where `$` cannot match, and counted `[a-z]|[0-9]$`
	/// once in each record. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_count_matches_counts_a_match_at_the_end_of_each_record() {
		for (pattern, want) in [("[0-9]$", "2\0"), ("[a-z]|[0-9]$", "4\0")] {
			assert_null_data(&["--count-matches", pattern], "a1\0b2\0", want, want).await;
		}
	}

	/// Under `--null-data`, `--column` is the column of the first match in a
	/// record without its NUL and ends each record with NUL. It used to search
	/// the record with its NUL, where `$` cannot match, and printed column 1.
	/// Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_column_is_that_of_a_match_at_the_end_of_the_record() {
		let want = concat!("1:2:a1\0", "2:2:b2\0");
		assert_null_data(&["--column", "[0-9]$"], "a1\0b2\0", want, want).await;
	}

	/// Under `--null-data`, `--vimgrep` prints a record once for each match in
	/// it without its NUL and ends each record with NUL. It used to search the
	/// record with its NUL, where `$` cannot match, and printed each record
	/// once, at column 1 or at its other match. Expectations are ripgrep
	/// 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_vimgrep_prints_a_match_at_the_end_of_each_record() {
		for (pattern, want_stdin, want_file) in [
			(
				"[0-9]$",
				concat!("<stdin>:1:2:a1\0", "<stdin>:2:2:b2\0"),
				concat!("f:1:2:a1\0", "f:2:2:b2\0"),
			),
			(
				"[a-z]|[0-9]$",
				concat!(
					"<stdin>:1:1:a1\0",
					"<stdin>:1:2:a1\0",
					"<stdin>:2:1:b2\0",
					"<stdin>:2:2:b2\0"
				),
				concat!("f:1:1:a1\0", "f:1:2:a1\0", "f:2:1:b2\0", "f:2:2:b2\0"),
			),
		] {
			assert_null_data(&["--vimgrep", pattern], "a1\0b2\0", want_stdin, want_file).await;
		}
	}

	/// Under `--null-data`, `--replace` replaces the matches in a record
	/// without its NUL and ends each record with NUL. It used to search the
	/// record with its NUL, where `$` cannot match, and left that match in
	/// place. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_replace_replaces_a_match_at_the_end_of_each_record() {
		for (pattern, want) in
			[("[0-9]$", concat!("aX\0", "bX\0")), ("[a-z]|[0-9]$", concat!("XX\0", "XX\0"))]
		{
			assert_null_data(&["--replace=X", pattern], "a1\0b2\0", want, want).await;
		}
	}

	/// Under `--null-data`, `-b` ends each record with NUL. Expectations are
	/// ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_byte_offset_records_end_with_nul() {
		let want = concat!("0:a1\0", "3:b2\0");
		assert_null_data(&["-b", "[0-9]$"], "a1\0b2\0", want, want).await;
	}

	/// Under `--null-data`, `-l` and `--files-without-match` end each path
	/// with NUL. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_file_name_records_end_with_nul() {
		assert_null_data(&["-l", "[0-9]$"], "a1\0b2\0", "<stdin>\0", "f\0").await;
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0b2\0").unwrap();
		std::fs::write(tree.path().join("g"), "xx\0").unwrap();
		for (args, want) in [
			(["--null-data", "-l", "[0-9]$", "f", "g"], "f\0"),
			(["--null-data", "--files-without-match", "[0-9]$", "f", "g"], "g\0"),
		] {
			let (code, capture) = run_async_util::<Rg>(&args, "", tree.path()).await;
			assert_eq!((code, capture.out().as_str()), (0, want), "{args:?}: {}", capture.err());
		}
	}

	/// Under `--null-data`, context records and the `--` separator between
	/// context groups end with NUL. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_context_and_separator_end_with_nul() {
		let input = "a1\0bb\0cc\0dd\0e2\0";
		let want = concat!("a1\0", "bb\0", "--\0", "e2\0");
		assert_null_data(&["-A", "1", "[0-9]$"], input, want, want).await;
		let want = concat!("1:a1\0", "2-bb\0", "--\0", "4-dd\0", "5:e2\0");
		assert_null_data(&["-n", "-C", "1", "[0-9]$"], input, want, want).await;
	}

	/// Under `--null-data`, `--max-columns` ends each omitted-line notice with
	/// NUL. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_max_columns_omission_ends_with_nul() {
		let want = concat!("[Omitted long matching line]\0", "[Omitted long matching line]\0");
		assert_null_data(&["-M", "1", "[0-9]$"], "a1\0b2\0", want, want).await;
	}

	/// `--files` lists paths ended by `\n` under `--null-data` too, and by NUL
	/// under `-0`. Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn null_data_files_listing_keeps_newline_terminator() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("f"), "a1\0").unwrap();
		let (code, capture) =
			run_async_util::<Rg>(&["--null-data", "--files", "f"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "f\n"), "{}", capture.err());
		let (code, capture) =
			run_async_util::<Rg>(&["--null-data", "--files", "-0", "f"], "", tree.path()).await;
		assert_eq!((code, capture.out().as_str()), (0, "f\0"), "{}", capture.err());
	}

	/// On newline-terminated lines, `--count-matches`, `--column`, `--vimgrep`
	/// and `--replace` still find a match at the end of each line now that they
	/// search the line without its newline. Expectations are ripgrep 15.2.0's
	/// bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_match_at_the_end_of_a_line_is_counted_located_and_replaced() {
		for (args, want) in [
			(["--count-matches", "[0-9]$"], "2\n"),
			(["--count-matches", "[a-z]|[0-9]$"], "4\n"),
			(["--column", "[0-9]$"], concat!("1:2:a1\n", "2:2:b2\n")),
			(["--vimgrep", "[0-9]$"], concat!("<stdin>:1:2:a1\n", "<stdin>:2:2:b2\n")),
			(
				["--vimgrep", "[a-z]|[0-9]$"],
				concat!("<stdin>:1:1:a1\n", "<stdin>:1:2:a1\n", "<stdin>:2:1:b2\n", "<stdin>:2:2:b2\n"),
			),
			(["--replace=X", "[0-9]$"], concat!("aX\n", "bX\n")),
			(["--replace=X", "[a-z]|[0-9]$"], concat!("XX\n", "XX\n")),
		] {
			let (code, out, err) = run(&[args[0], args[1], "-"], "a1\nb2\n").await;
			assert_eq!((code, out.as_str()), (0, want), "{args:?}: {err}");
		}
	}

	/// `--replace` and `--vimgrep` search a line without its newline, so an
	/// empty match is not also found after the newline. It was, so `--replace`
	/// printed an extra line and `--vimgrep` a match past the end of each line.
	/// Expectations are ripgrep 15.2.0's bytes.
	#[tokio::test(flavor = "multi_thread")]
	async fn an_empty_match_is_not_found_after_the_line_terminator() {
		for (args, want) in [
			(["--replace=X", "x*"], concat!("XaX1X\n", "XbX2X\n")),
			(
				["--vimgrep", "x*"],
				concat!(
					"<stdin>:1:1:a1\n",
					"<stdin>:1:2:a1\n",
					"<stdin>:1:3:a1\n",
					"<stdin>:2:1:b2\n",
					"<stdin>:2:2:b2\n",
					"<stdin>:2:3:b2\n"
				),
			),
		] {
			let (code, out, err) = run(&[args[0], args[1], "-"], "a1\nb2\n").await;
			assert_eq!((code, out.as_str()), (0, want), "{args:?}: {err}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn count_skips_files_without_matches_unless_include_zero() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("a"), "hit\nhit\n").unwrap();
		std::fs::write(tree.path().join("b"), "miss\n").unwrap();
		let count = async |args: &[&str]| {
			let (code, capture) = run_async_util::<Rg>(args, "", tree.path()).await;
			(code, capture.out())
		};

		assert_eq!(count(&["-c", "hit", "a", "b"]).await, (0, "a:2\n".to_owned()));
		assert_eq!(count(&["--count-matches", "hit", "a", "b"]).await, (0, "a:2\n".to_owned()));
		assert_eq!(count(&["-c", "hit", "b"]).await, (1, String::new()));
		assert_eq!(count(&["-c", "--include-zero", "hit", "a", "b"]).await, (0, "a:2\nb:0\n".to_owned()));
		assert_eq!(count(&["-c", "--include-zero", "--no-include-zero", "hit", "a", "b"]).await, (0, "a:2\n".to_owned()));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pcre2_supports_lookbehind() {
		let (code, out, err) = run(&["--pcre2", "(?<=foo)bar", "-"], "foobar\nbar\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foobar\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn replacement_expands_named_capture() {
		let (code, out, err) = run(&["-o", "--replace=${word}-x", "(?P<word>foo)", "-"], "foo bar\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foo-x\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn json_emits_search_events_and_summary() {
		let (code, out, err) = run(&["--json", "hit", "-"], "miss\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		let events: Vec<serde_json::Value> = out.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
		let kinds: Vec<_> = events.iter().map(|event| event["type"].as_str().unwrap()).collect();
		assert_eq!(kinds, ["begin", "match", "end", "summary"]);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn ignore_file_is_resolved_against_shell_cwd() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("keep.txt"), "hit\n").unwrap();
		std::fs::write(tree.path().join("skip.txt"), "hit\n").unwrap();
		std::fs::write(tree.path().join("rules.ignore"), "skip.txt\n").unwrap();
		let (code, capture) = run_async_util::<Rg>(&["--ignore-file=rules.ignore", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert!(capture.out().contains("keep.txt:hit\n"));
		assert!(!capture.out().contains("skip.txt"));
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn follows_a_symlinked_root_operand_but_not_nested_links() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::create_dir_all(tree.path().join("real/sub")).unwrap();
		std::fs::write(tree.path().join("real/a.txt"), "hit\n").unwrap();
		std::fs::write(tree.path().join("real/sub/b.txt"), "hit\n").unwrap();
		std::os::unix::fs::symlink("real", tree.path().join("link")).unwrap();
		std::fs::create_dir(tree.path().join("parent")).unwrap();
		std::os::unix::fs::symlink("../real", tree.path().join("parent/inner")).unwrap();
		let files = async |args: &[&str]| {
			let (code, capture) = run_async_util::<Rg>(args, "", tree.path()).await;
			let mut lines: Vec<String> = capture.out().lines().map(str::to_owned).collect();
			lines.sort();
			(code, lines)
		};

		let linked = (0, vec!["link/a.txt".to_owned(), "link/sub/b.txt".to_owned()]);
		assert_eq!(files(&["-l", "hit", "link"]).await, linked);
		assert_eq!(files(&["-l", "--no-follow", "hit", "link"]).await, linked);
		assert_eq!(files(&["--files", "link"]).await, linked);
		// Links met during the walk stay unfollowed unless -L asks for them.
		assert_eq!(files(&["-l", "hit", "parent"]).await, (1, Vec::new()));
		assert_eq!(
			files(&["-l", "-L", "hit", "parent"]).await,
			(0, vec!["parent/inner/a.txt".to_owned(), "parent/inner/sub/b.txt".to_owned()])
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn recursive_search_prints_files_in_path_order() {
		let tree = tempfile::tempdir().unwrap();
		for file in ["z.txt", "b/1.txt", "a/c/2.txt", "a/b/3.txt", "a/0.txt", "m.txt"] {
			let path = tree.path().join(file);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, "hit\n").unwrap();
		}
		let sorted = "./a/0.txt\n./a/b/3.txt\n./a/c/2.txt\n./b/1.txt\n./m.txt\n./z.txt\n";
		let (code, capture) = run_async_util::<Rg>(&["-l", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), sorted);
		let (code, capture) = run_async_util::<Rg>(&["--sortr", "path", "-l", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		let reversed: String = sorted.lines().rev().map(|line| format!("{line}\n")).collect();
		assert_eq!(capture.out(), reversed);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn files_mode_preserves_relative_paths() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::create_dir(tree.path().join("sub")).unwrap();
		std::fs::write(tree.path().join("sub/file.txt"), "x\n").unwrap();
		let (code, capture) = run_async_util::<Rg>(&["--files", "sub"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "sub/file.txt\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn explicit_dot_operand_keeps_its_prefix() {
		// Defends: `rg -l x . | while read f; do rg y "$f"; done` must not
		// hand the second rg `--dir/file` (an unrecognized flag); like real rg,
		// an explicit `.` prints `./--dir/file` and only the implicit one strips it.
		let tree = tempfile::tempdir().unwrap();
		std::fs::create_dir(tree.path().join("--dir")).unwrap();
		std::fs::write(tree.path().join("--dir/file.txt"), "hit\n").unwrap();
		for (args, out) in [
			(&["-l", "hit", "."][..], "./--dir/file.txt\n"),
			(&["-l", "hit"][..], "--dir/file.txt\n"),
			(&["--files", "."][..], "./--dir/file.txt\n"),
			(&["--files"][..], "--dir/file.txt\n"),
		] {
			let (code, capture) = run_async_util::<Rg>(args, "", tree.path()).await;
			assert_eq!(code, 0, "{args:?}: {}", capture.err());
			assert_eq!(capture.out(), out, "{args:?}");
		}
	}


	#[tokio::test(flavor = "multi_thread")]
	async fn auto_engine_and_byte_offsets_match_ripgrep() {
		let (code, out, err) = run(&["--engine=auto", "(?<=foo)bar", "-"], "foobar\nbar\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "foobar\n");
		let (code, out, err) = run(&["--byte-offset", "hit", "-"], "zero\nhit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "5:hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn encoding_and_case_insensitive_globs_apply_to_files() {
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("utf16.txt"), b"h\0i\0t\0\n\0").unwrap();
		let (code, capture) =
			run_async_util::<Rg>(&["--encoding=utf-16le", "hit", "utf16.txt"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "hit\n");
		std::fs::write(tree.path().join("UPPER.TXT"), "hit\n").unwrap();
		let (code, capture) = run_async_util::<Rg>(
			&["--glob-case-insensitive", "--glob=*.txt", "hit", "."],
			"",
			tree.path(),
		).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert!(capture.out().contains("UPPER.TXT:hit\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn anchored_negative_glob_excludes_under_dot_operand() {
		let tree = anchored_glob_tree();
		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "--glob", "!docs/evidence/**", "."], "", tree.path())
				.await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./docs/c.txt:1:needle\n./src/b.txt:1:needle\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn anchored_positive_glob_includes_under_dot_operand() {
		let tree = anchored_glob_tree();
		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "-g", "src/*.txt", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./src/b.txt:1:needle\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn anchored_glob_uses_dot_when_no_operand() {
		let tree = anchored_glob_tree();
		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "--glob", "!docs/evidence/**"], "", tree.path())
				.await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "docs/c.txt:1:needle\nsrc/b.txt:1:needle\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn anchored_glob_is_relative_to_cwd_with_directory_operand() {
		let tree = anchored_glob_tree();
		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "-g", "!docs/evidence/**", "docs"], "", tree.path())
				.await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "docs/c.txt:1:needle\n");

		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "-g", "!evidence/**", "docs"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "docs/c.txt:1:needle\ndocs/evidence/a.txt:1:needle\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn anchored_iglob_matches_case_insensitively_under_dot_operand() {
		let tree = anchored_glob_tree();
		let (code, capture) =
			run_async_util::<Rg>(&["-n", "needle", "--iglob", "SRC/*.TXT", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./src/b.txt:1:needle\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn search_zip_decompresses_gzip() {
		let tree = tempfile::tempdir().unwrap();
		let gzip = [
			31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 203, 205, 44, 46, 230, 202, 200, 44, 225, 2,
			0, 26, 30, 21, 140, 9, 0, 0, 0,
		];
		std::fs::write(tree.path().join("sample.gz"), gzip).unwrap();
		let (code, capture) =
			run_async_util::<Rg>(&["--search-zip", "hit", "sample.gz"], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn line_numbers_stay_off_when_piped_unless_requested() {
		// Defends: the builtin's output is always consumed piped, where real
		// rg omits line numbers; `1:` prefixes sprouting by default break
		// text consumers. `-n` opts in, `-N` beats `-n`.
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("a.txt"), "miss\nhit\n").unwrap();
		let (code, capture) = run_async_util::<Rg>(&["hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt:hit\n");
		let (code, capture) = run_async_util::<Rg>(&["-n", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt:2:hit\n");
		let (code, capture) = run_async_util::<Rg>(&["-n", "-N", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt:hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn null_terminates_paths_without_trailing_newline() {
		// Defends: `rg -l0 | xargs -0` must see `path\0`, not `path\0\n`.
		let tree = tempfile::tempdir().unwrap();
		std::fs::write(tree.path().join("a.txt"), "hit\n").unwrap();
		let (code, capture) = run_async_util::<Rg>(&["-l0", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt\0");
		// Match lines: `path\0text` with no `:` after the NUL; with -n the
		// line number follows the NUL (`path\0N:text`).
		let (code, capture) = run_async_util::<Rg>(&["-0", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt\0hit\n");
		let (code, capture) = run_async_util::<Rg>(&["-n0", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "./a.txt\01:hit\n");
		// --files-without-match also emits bare `path\0`. (Exit code for this
		// mode is a pre-existing divergence outside this test's contract.)
		let (_code, capture) =
			run_async_util::<Rg>(&["--files-without-match", "-0", "nope", "."], "", tree.path()).await;
		assert_eq!(capture.out(), "./a.txt\0");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn last_case_flag_wins() {
		// Defends: real rg resolves -s/-i/-S by last occurrence, not by a
		// fixed precedence.
		let (code, out, err) = run(&["-s", "-i", "HIT", "-"], "hit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "hit\n");
		let (code, out, _) = run(&["-i", "-s", "HIT", "-"], "hit\n").await;
		assert_eq!(code, 1);
		assert_eq!(out, "");
		// -i then -S: smart case wins, and an uppercase pattern stays sensitive.
		let (code, _, _) = run(&["-i", "-S", "HIT", "-"], "hit\n").await;
		assert_eq!(code, 1);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn compat_flags_are_accepted() {
		// Defends: `--no-config`/`-j`/`--threads`/`--no-column` must not be
		// clap parse errors.
		let (code, out, err) = run(&["--no-config", "-j2", "-S", "hit", "-"], "hit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "hit\n");
		let (code, out, err) =
			run(&["--threads", "4", "-n", "--column", "--no-column", "hit", "-"], "hit\n").await;
		assert_eq!(code, 0, "{err}");
		assert_eq!(out, "1:hit\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn path_separator_replaces_slash() {
		// Defends: --path-separator must rewrite `/` in printed paths and
		// reject multi-byte separators like real rg.
		let tree = tempfile::tempdir().unwrap();
		std::fs::create_dir(tree.path().join("sub")).unwrap();
		std::fs::write(tree.path().join("sub/a.txt"), "hit\n").unwrap();
		let (code, capture) =
			run_async_util::<Rg>(&["--path-separator", "|", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), ".|sub|a.txt:hit\n");
		let (code, capture) =
			run_async_util::<Rg>(&["--path-separator", "::", "hit", "."], "", tree.path()).await;
		assert_eq!(code, 2);
		assert!(capture.err().contains("exactly one byte"));
		// An explicit operand is printed as spelled (`-H`: a lone file operand
		// prints no path otherwise); on Windows its native `\` separators are
		// rewritten too, so displayed paths stay uniform.
		let (code, capture) = run_async_util::<Rg>(
			&["--path-separator", "|", "-H", "hit", if cfg!(windows) { "sub\\a.txt" } else { "sub/a.txt" }],
			"",
			tree.path(),
		).await;
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "sub|a.txt:hit\n");
	}

	/// `rg -a` searches a sparse file as one endless line of NUL bytes; with no
	/// bound on the line buffer the host process grew until the kernel killed
	/// it. Now that file is a per-file error and the other files are searched.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn text_search_of_a_line_longer_than_the_limit_is_a_file_error() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Rg>(&["-a", "needle", "."], "", tree.path()).await;

		assert_eq!(code, 2, "{}", capture.err());
		assert!(capture.out().lines().any(|line| line.ends_with("small:needle")), "{}", capture.out());
		let err = capture.err();
		assert!(err.contains("big: line longer than 256 MiB, not searched"), "{err}");
	}

	/// A multi-line search (`-U`) that can match across lines buffers the whole
	/// file, which on a sparse file grew the host without bound.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn multiline_text_search_of_a_file_larger_than_the_limit_is_a_file_error() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Rg>(&["-U", "-a", "needle\\n", "."], "", tree.path()).await;

		assert_eq!(code, 2, "{}", capture.err());
		assert!(capture.out().lines().any(|line| line.ends_with("small:needle")), "{}", capture.out());
		let err = capture.err();
		assert!(err.contains("big: file larger than 256 MiB, not searched"), "{err}");
	}

	/// `-f` used to read the whole pattern file into memory; on a sparse file
	/// that killed the host. Now an over-size pattern file is refused.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn pattern_file_larger_than_the_limit_is_refused() {
		let tree = tree_with_sparse_file();

		let (code, capture) = run_async_util::<Rg>(&["-f", "big", "small"], "", tree.path()).await;

		assert_eq!(code, 2);
		assert_eq!(capture.out(), "");
		let err = capture.err();
		assert!(err.contains("rg: big: pattern file larger than 256 MiB"), "{err}");
	}
}
