//! pi's extra commands for an embedding shell.
//!
//! The extras are the in-process utilities (`cat`, `sort`, `grep`, `sed`, …)
//! and the process builtins (`ps`, `top`, `sleep`, `pgrep`, `pkill`,
//! `pidwait`, `lsof`). A host fills an [`Invocation`] and awaits [`run`]; one table,
//! [`extras`], names every extra this build compiled.
//!
//! [`run`] must be awaited on a tokio runtime: synchronous utilities run on its
//! blocking pool, and process builtins use its timers.

use std::{ffi::OsString, sync::LazyLock};

use futures::future::BoxFuture;

#[allow(unused_imports, reason = "the table names whichever modules the enabled features compile")]
use super::*;
pub use crate::{
	host::{CommandRunner, CommandStatus, EnvChange, Invocation, ShellCommand, SourceSnapshot},
	openfile::Fd,
	speech::{SpeechAudio, SpeechHost, SpeechOutcome, SpeechRequest, SpeechVoice},
};
#[allow(unused_imports, reason = "used by whichever table entries the enabled features compile")]
use crate::host::{AsyncUtility, Process, Utility, run_async_utility, run_process, run_utility};

/// Invokes `$callback!` with one line per extra:
/// `kind [cfg predicate] "name" type;`.
///
/// Kinds:
/// - `utility` / `async_utility`: a [`Utility`] / [`AsyncUtility`].
/// - `process`: a [`Process`] builtin.
///
/// The predicate is the cargo feature (and platform) gate the module itself
/// is compiled under.
macro_rules! for_each_extra {
	($callback:ident) => {
		$callback! {
			async_utility [feature = "util.ast-grep"] "ast-grep" ast_grep::AstGrep;
			async_utility [feature = "util.ast-grep"] "sg" ast_grep::AstGrep;
			utility [feature = "util.awk"] "awk" awk::Awk;
			utility [feature = "util.b2sum"] "b2sum" b2sum::B2sum;
			utility [feature = "util.base32"] "base32" base32::Base32;
			utility [feature = "util.base64"] "base64" base64::Base64;
			utility [feature = "util.basename"] "basename" basename::Basename;
			utility [feature = "util.cat"] "cat" cat::Cat;
			utility [all(feature = "util.chmod", unix)] "chmod" chmod::Chmod;
			utility [feature = "util.cksum"] "cksum" cksum::Cksum;
			utility [feature = "util.cmp"] "cmp" cmp::Cmp;
			utility [feature = "util.column"] "column" column::Column;
			utility [feature = "util.comm"] "comm" comm::Comm;
			utility [feature = "util.cp"] "cp" cp::Cp;
			utility [feature = "util.combine"] "combine" combine::Combine;
			utility [feature = "util.cut"] "cut" cut::Cut;
			utility [feature = "util.date"] "date" date::Date;
			utility [feature = "util.dd"] "dd" dd::Dd;
			utility [feature = "util.df"] "df" df::Df;
			utility [feature = "util.diff"] "diff" diff::Diff;
			utility [feature = "util.direnv"] "direnv" direnv::Direnv;
			utility [feature = "util.dirname"] "dirname" dirname::Dirname;
			utility [feature = "util.du"] "du" du::Du;
			async_utility [all(feature = "util.entr", any(unix, windows))] "entr" entr::Entr;
			utility [feature = "util.env"] "env" env::Env;
			utility [all(feature = "util.errno", unix)] "errno" errno::Errno;
			async_utility [feature = "util.fd"] "fd" fd::FdCli;
			utility [all(feature = "util.file", any(unix, windows))] "file" file::FileCli;
			async_utility [feature = "util.find"] "find" find::Find;
			async_utility [all(feature = "util.flock", any(unix, windows))] "flock" flock::Flock;
			utility [feature = "util.fold"] "fold" fold::Fold;
			async_utility [all(feature = "util.fswatch", any(unix, windows))] "fswatch" fswatch::Fswatch;
			async_utility [feature = "util.grep"] "grep" grep::Grep;
			async_utility [feature = "util.rg"] "rg" rg::Rg;
			utility [feature = "util.head"] "head" head::Head;
			utility [feature = "util.hostname"] "hostname" hostname::Hostname;
			utility [all(feature = "util.id", unix)] "id" id::Id;
			utility [feature = "util.ifne"] "ifne" ifne::Ifne;
			utility [feature = "util.isutf8"] "isutf8" isutf8::Isutf8;
			utility [feature = "util.jq"] "jq" jq::Jq;
			utility [feature = "util.ln"] "ln" ln::Ln;
			utility [feature = "util.ls"] "ls" ls::Ls;
			utility [feature = "util.md5"] "md5" md5::Md5;
			utility [feature = "util.md5sum"] "md5sum" md5sum::Md5sum;
			utility [feature = "util.mkdir"] "mkdir" mkdir::Mkdir;
			utility [feature = "util.mktemp"] "mktemp" mktemp::Mktemp;
			utility [feature = "util.mv"] "mv" mv::Mv;
			utility [feature = "util.nl"] "nl" nl::Nl;
			utility [feature = "util.nproc"] "nproc" nproc::Nproc;
			utility [feature = "util.od"] "od" od::Od;
			utility [all(
				feature = "util.open",
				any(target_os = "macos", target_os = "linux", windows)
			)] "open" open::Open;
			utility [all(
				feature = "util.open",
				any(target_os = "macos", target_os = "linux", windows)
			)] "xdg-open" open::Open;
			utility [all(feature = "util.open", windows)] "start" open::windows::Start;
			utility [feature = "util.paste"] "paste" paste::Paste;
			utility [feature = "util.perl"] "perl" perl::Perl;
			utility [feature = "util.printenv"] "printenv" printenv::Printenv;
			utility [feature = "util.readlink"] "readlink" readlink::Readlink;
			utility [feature = "util.realpath"] "realpath" realpath::Realpath;
			utility [feature = "util.rm"] "rm" rm::Rm;
			utility [feature = "util.rmdir"] "rmdir" rmdir::Rmdir;
			utility [all(feature = "util.rsync", any(unix, windows))] "rsync" rsync::Rsync;
			async_utility [feature = "util.say"] "say" say::Say;
			utility [feature = "util.sd"] "sd" sd::Sd;
			utility [feature = "util.sed"] "sed" sed::Sed;
			utility [feature = "util.seq"] "seq" seq::Seq;
			utility [feature = "util.sha1sum"] "sha1sum" sha1sum::Sha1sum;
			utility [feature = "util.sha224sum"] "sha224sum" sha224sum::Sha224sum;
			utility [feature = "util.sha256sum"] "sha256sum" sha256sum::Sha256sum;
			utility [feature = "util.sha384sum"] "sha384sum" sha384sum::Sha384sum;
			utility [feature = "util.sha512sum"] "sha512sum" sha512sum::Sha512sum;
			utility [feature = "util.shasum"] "shasum" shasum::Shasum;
			utility [feature = "util.sort"] "sort" sort::Sort;
			utility [feature = "util.sponge"] "sponge" sponge::Sponge;
			utility [feature = "util.stat"] "stat" stat::Stat;
			utility [feature = "util.strings"] "strings" strings::Strings;
			utility [feature = "util.tac"] "tac" tac::Tac;
			utility [feature = "util.tail"] "tail" tail::Tail;
			utility [all(feature = "util.tar", any(unix, windows))] "tar" tar::Tar;
			utility [feature = "util.tee"] "tee" tee::Tee;
			utility [feature = "util.touch"] "touch" touch::Touch;
			utility [feature = "util.tr"] "tr" tr::Tr;
			utility [feature = "util.truncate"] "truncate" truncate::Truncate;
			utility [feature = "util.ts"] "ts" ts::Ts;
			utility [feature = "util.uname"] "uname" uname::Uname;
			utility [feature = "util.uniq"] "uniq" uniq::Uniq;
			utility [feature = "util.uptime"] "uptime" uptime::Uptime;
			async_utility [all(feature = "util.watchexec", any(unix, windows))] "watchexec" watchexec::Watchexec;
			utility [feature = "util.wc"] "wc" wc::Wc;
			utility [feature = "util.which"] "which" which::WhichCli;
			utility [feature = "util.whoami"] "whoami" whoami::Whoami;
			utility [feature = "util.xargs"] "xargs" xargs::Xargs;
			utility [feature = "util.yes"] "yes" yes::Yes;
			process [feature = "util.pgrep"] "pgrep" pgrep::PgrepCommand;
			process [feature = "util.pidwait"] "pidwait" pidwait::PidwaitCommand;
			process [feature = "util.pkill"] "pkill" pkill::PkillCommand;
			process [all(
				feature = "util.lsof",
				any(target_os = "linux", target_os = "macos", target_os = "windows")
			)] "lsof" lsof::LsofCommand;
			process [feature = "util.ps"] "ps" ps::PsCommand;
			process [feature = "util.sleep"] "sleep" sleep::SleepCommand;
			process [feature = "util.top"] "top" top::TopCommand;
		}
	};
}

/// How a host runs an extra, and what it must supply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExtraKind {
	/// An in-process utility (`cat`, `sort`, `grep`, …), run by [`run`].
	Utility {
		/// The utility runs command lines (`env`, `ifne`, `xargs`, `find
		/// -exec`): give its [`Invocation::commands`] a [`CommandRunner`], or
		/// it reports that it cannot run commands.
		runs_commands: bool,
	},
	/// A process builtin (`ps`, `top`, `sleep`, `pgrep`, `pkill`,
	/// `pidwait`, `lsof`), run by [`run`].
	Process,
}

type RunFn = fn(Invocation) -> BoxFuture<'static, i32>;

type LacksFn = fn(Vec<OsString>) -> bool;

/// An option of an extra, as its parser declares it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandOption {
	/// Every spelling, aliases included: `-d`, `--max-depth`, `--maxdepth`.
	pub names:       Vec<String>,
	/// The next word is its value when its own word holds none. False when the
	/// value may be left out (`od -w`).
	pub takes_value: bool,
}

/// One row of the table.
struct Extra {
	name:   &'static str,
	kind:   ExtraKind,
	run:    RunFn,
	lacks:  LacksFn,
	parser: fn() -> clap::Command,
}

fn utility<U: Utility>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_utility::<U>(invocation))
}

fn async_utility<U: AsyncUtility>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_async_utility::<U>(invocation))
}

fn process<P: Process>(invocation: Invocation) -> BoxFuture<'static, i32> {
	Box::pin(run_process::<P>(invocation))
}

/// clap's verdict on `argv`: an option the parser does not know.
fn unknown_argument<T: clap::Parser>(argv: &[std::ffi::OsString]) -> bool {
	matches!(T::try_parse_from(argv), Err(err) if err.kind() == clap::error::ErrorKind::UnknownArgument)
}

fn utility_lacks<U: Utility>(argv: Vec<OsString>) -> bool {
	utility_lacks_with::<U>(argv, |_| false)
}

fn utility_lacks_with<U: Utility>(argv: Vec<OsString>, unsupported: impl FnOnce(&U) -> bool) -> bool {
	U::DEFERS_TO_PATH
		&& U::rewrite_argv(argv).is_ok_and(|argv| {
			match U::try_parse_from(argv) {
				Ok(parsed) => unsupported(&parsed),
				Err(err) => err.kind() == clap::error::ErrorKind::UnknownArgument,
			}
		})
}

fn async_utility_lacks<U: AsyncUtility>(argv: Vec<OsString>) -> bool {
	U::rewrite_argv(argv)
		.is_ok_and(|argv| unknown_argument::<U>(&argv))
}

fn process_lacks<P: Process>(argv: Vec<OsString>) -> bool {
	match P::try_parse_from(P::rewrite_argv(argv)) {
		Ok(parsed) => parsed.lacks_option(),
		Err(err) => err.kind() == clap::error::ErrorKind::UnknownArgument,
	}
}

macro_rules! extra_row {
	(utility, $name:literal, $ty:path) => {
		Extra {
			name: $name,
			kind:  ExtraKind::Utility { runs_commands: <$ty as Utility>::RUNS_COMMANDS },
			run:   utility::<$ty>,
			lacks: utility_lacks::<$ty>,
			parser: <$ty as clap::CommandFactory>::command,
		}
	};
	(async_utility, $name:literal, $ty:path) => {
		Extra {
			name: $name,
			kind:  ExtraKind::Utility { runs_commands: <$ty as AsyncUtility>::RUNS_COMMANDS },
			run:   async_utility::<$ty>,
			lacks: async_utility_lacks::<$ty>,
			parser: <$ty as clap::CommandFactory>::command,
		}
	};
	(process, $name:literal, $ty:path) => {
		Extra {
			name: $name,
			kind:  ExtraKind::Process,
			run:   process::<$ty>,
			lacks: process_lacks::<$ty>,
			parser: <$ty as clap::CommandFactory>::command,
		}
	};
}

macro_rules! extra_table {
	($($kind:ident [$cfg:meta] $name:literal $ty:path;)*) => {{
		#[allow(unused_mut, reason = "empty when no extra features are enabled")]
		let mut table = Vec::new();
		$(
			#[cfg($cfg)]
			table.push(extra_row!($kind, $name, $ty));
		)*
		table
	}};
}

/// Every extra compiled into this build.
static EXTRAS: LazyLock<Vec<Extra>> = LazyLock::new(|| for_each_extra!(extra_table));

fn find(name: &str) -> Option<&'static Extra> {
	EXTRAS.iter().find(|extra| extra.name == name)
}

/// Every extra a host must expose for pi's command set, by name, under the
/// cargo features this build enabled.
pub fn extras() -> impl Iterator<Item = (&'static str, ExtraKind)> {
	EXTRAS.iter().map(|extra| (extra.name, extra.kind))
}

/// The kind of the extra named `name`, or `None` when no extra has that name.
#[must_use]
pub fn kind(name: &str) -> Option<ExtraKind> {
	find(name).map(|extra| extra.kind)
}

/// Whether `argv` (command name first) asks the extra named `name` for an
/// option it does not implement, which a host program of that name may: the
/// shell then runs `PATH`'s program instead. `false` for any other name.
#[must_use]
pub fn lacks_option(name: &str, argv: Vec<OsString>) -> bool {
	#[cfg(all(feature = "util.chmod", target_os = "macos"))]
	if name == chmod::Chmod::NAME {
		return utility_lacks_with(argv, chmod::Chmod::has_acl_mode);
	}
	find(name).is_some_and(|extra| (extra.lacks)(argv))
}

/// The options the parser of the extra named `name` declares: none for any
/// other name, and none but clap's own for an extra that reads its words
/// itself (`awk`). `rsync`'s come from its own option table, where an alias is
/// an option of its own, and `strings`' from the tables it rewrites its words
/// by.
#[must_use]
pub fn command_options(name: &str) -> Vec<CommandOption> {
	#[cfg(all(feature = "util.rsync", any(unix, windows)))]
	if name == rsync::Rsync::NAME {
		return rsync::command_options();
	}
	#[cfg(feature = "util.strings")]
	if name == strings::Strings::NAME {
		return strings::command_options();
	}
	let Some(extra) = find(name) else {
		return Vec::new();
	};
	let mut parser = (extra.parser)();
	parser.build();
	parser
		.get_arguments()
		.filter(|arg| !arg.is_positional())
		.map(|arg| {
			let shorts = arg.get_short().into_iter().chain(arg.get_all_short_aliases().unwrap_or_default());
			let longs = arg.get_long().into_iter().chain(arg.get_all_aliases().unwrap_or_default());
			CommandOption {
				names: shorts
					.map(|short| format!("-{short}"))
					.chain(longs.map(|long| format!("--{long}")))
					.collect(),
				takes_value: !arg.is_require_equals_set()
					&& arg.get_num_args().is_some_and(|values| values.min_values() > 0),
			}
		})
		.collect()
}

/// Runs the extra named [`Invocation::name`] to completion, returning its
/// exit status: 130 once [`Invocation::cancel`] fires (unless the utility
/// reports its own end, as `rsync` does).
///
/// An unknown name reports `<name>: not a pi extra` on stderr with status
/// 127.
pub async fn run(invocation: Invocation) -> i32 {
	if let Some(extra) = find(&invocation.name) {
		return (extra.run)(invocation).await;
	}
	let Invocation { name, stdio: [_, _, stderr], .. } = invocation;
	crate::host::report_async(
		crate::openfile::OpenFile::from_fd(stderr),
		format!("{name}: not a pi extra\n"),
	)
	.await;
	127
}

#[cfg(test)]
mod tests {
	use std::{
		ffi::OsString,
		io::{PipeReader, PipeWriter, Read as _, Write as _},
		time::Duration,
	};

	use tokio_util::sync::CancellationToken;

	use super::{ExtraKind, Fd, Invocation, command_options, extras, kind, lacks_option, run};

	/// An invocation of `argv` with pipes on fds 0, 1, and 2 and no shell.
	/// Returns it with the write end of stdin and the read ends of stdout
	/// and stderr.
	fn piped(argv: &[&str]) -> (Invocation, PipeWriter, PipeReader, PipeReader) {
		let (stdin_reader, stdin_writer) = std::io::pipe().expect("stdin pipe");
		let (stdout_reader, stdout_writer) = std::io::pipe().expect("stdout pipe");
		let (stderr_reader, stderr_writer) = std::io::pipe().expect("stderr pipe");
		let mut invocation = Invocation::new(
			argv.iter().map(OsString::from).collect(),
			std::env::current_dir().expect("current dir"),
			omp_vfs::Fs::native(),
		);
		invocation.stdio = [Fd::from(stdin_reader), Fd::from(stdout_writer), Fd::from(stderr_writer)];
		(invocation, stdin_writer, stdout_reader, stderr_reader)
	}

	fn read_all(mut reader: PipeReader) -> String {
		let mut text = String::new();
		reader.read_to_string(&mut text).expect("read pipe");
		text
	}

	/// Runs `argv` with `input` on stdin, returning status, stdout, stderr.
	async fn run_piped(argv: &[&str], input: &str) -> (i32, String, String) {
		let (invocation, mut stdin, stdout, stderr) = piped(argv);
		stdin.write_all(input.as_bytes()).expect("write stdin");
		drop(stdin);
		let code = run(invocation).await;
		(code, read_all(stdout), read_all(stderr))
	}

	fn argv(args: &[&str]) -> Vec<OsString> {
		args.iter().map(OsString::from).collect()
	}

	/// Failure mode: an option only the host program has (`ps --forest`)
	/// must send the command to it, while options the extra implements, and
	/// names that are no extra, keep running in-process.
	#[cfg(all(feature = "util.cat", feature = "util.ps"))]
	#[test]
	fn lacks_option_flags_only_options_the_extra_does_not_implement() {
		assert!(lacks_option("ps", argv(&["ps", "-eo", "pid,args", "--forest"])));
		assert!(!lacks_option("ps", argv(&["ps", "-ef"])));
		assert!(lacks_option("cat", argv(&["cat", "--no-such-option", "file"])));
		assert!(!lacks_option("cat", argv(&["cat", "-n", "file"])));
		assert!(!lacks_option("cat", argv(&["cat", "--help"])));
		assert!(!lacks_option("git", argv(&["git", "--no-such-option"])));
	}

	/// Failure mode: a caller that skips option values takes the value of an
	/// alias (`rg --maxdepth 1`) for an operand, or an operand for the value
	/// of an option that takes one only after `=` (`cp --backup file`).
	#[cfg(all(feature = "util.cp", feature = "util.rg"))]
	#[test]
	fn command_options_tell_aliases_and_which_options_take_the_next_word() {
		let takes_value = |command: &str, name: &str| {
			command_options(command)
				.into_iter()
				.find(|option| option.names.iter().any(|known| known == name))
				.map(|option| option.takes_value)
		};
		for name in ["-d", "--max-depth", "--maxdepth"] {
			assert_eq!(takes_value("rg", name), Some(true), "{name}");
		}
		assert_eq!(takes_value("rg", "--ignore"), Some(false));
		assert_eq!(takes_value("cp", "--target-directory"), Some(true));
		assert_eq!(takes_value("cp", "--backup"), Some(false));
		assert!(command_options("git").is_empty());
	}

	/// Failure mode: `rsync`, which hides its words from clap, lists no
	/// options, so a caller takes the value of one (`--compress-threads 4`)
	/// for the destination.
	#[cfg(all(feature = "util.rsync", any(unix, windows)))]
	#[test]
	fn command_options_lists_rsyncs_own_option_table() {
		let options = command_options("rsync");
		let takes_value = |name: &str| {
			options
				.iter()
				.find(|option| option.names.iter().any(|known| known == name))
				.map(|option| option.takes_value)
		};
		for name in ["-e", "--rsh", "--compress-threads", "--zc"] {
			assert_eq!(takes_value(name), Some(true), "{name}");
		}
		for name in ["-a", "--archive", "-P"] {
			assert_eq!(takes_value(name), Some(false), "{name}");
		}
	}

	/// Failure mode: `strings` reads its short options before clap does, so
	/// they are missing and a caller takes the value of one (`-t x`) for a
	/// file; or a caller takes a file after an option whose value may be left
	/// out (`od -w file`) for that value.
	#[cfg(all(feature = "util.strings", feature = "util.od"))]
	#[test]
	fn command_options_list_strings_letters_and_no_optional_value() {
		let takes_value = |command: &str, name: &str| {
			command_options(command)
				.into_iter()
				.find(|option| option.names.iter().any(|known| known == name))
				.map(|option| option.takes_value)
		};
		for name in ["-t", "--radix", "-n", "--bytes"] {
			assert_eq!(takes_value("strings", name), Some(true), "{name}");
		}
		assert_eq!(takes_value("strings", "-a"), Some(false));
		assert_eq!(takes_value("od", "-t"), Some(true));
		assert_eq!(takes_value("od", "-w"), Some(false));
	}

	/// Failure mode: on macOS, `basename --foo` deferred to BSD `basename`,
	/// which printed `illegal option -- -` plus its own usage. `basename` implements
	/// GNU's full option set, so unknown options must stay in-process.
	#[cfg(feature = "util.basename")]
	#[test]
	fn basename_reports_unknown_options_itself() {
		assert!(!lacks_option("basename", argv(&["basename", "--foo"])));
		assert!(!lacks_option("basename", argv(&["basename", "-x", "a"])));
	}

	#[cfg(feature = "util.sort")]
	#[tokio::test]
	async fn sort_runs_from_stdin_pipe_to_stdout_pipe() {
		let (code, out, err) = run_piped(&["sort"], "pear\napple\nfig\n").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "apple\nfig\npear\n", ""));
	}

	#[cfg(feature = "util.head")]
	#[tokio::test]
	async fn head_takes_its_arguments() {
		let (code, out, _) = run_piped(&["head", "-n", "1"], "first\nsecond\n").await;
		assert_eq!((code, out.as_str()), (0, "first\n"));
	}

	#[cfg(feature = "util.cat")]
	#[tokio::test]
	async fn cat_reports_a_missing_file_with_its_own_status() {
		let (code, out, err) = run_piped(&["cat", "/definitely/not/here"], "").await;
		assert_eq!((code, out.as_str()), (1, ""));
		assert!(err.starts_with("cat: /definitely/not/here:"), "stderr: {err:?}");
	}

	#[cfg(feature = "util.cat")]
	#[tokio::test]
	async fn cancelling_a_blocked_read_returns_130() {
		let (mut invocation, stdin, _stdout, _stderr) = piped(&["cat"]);
		let cancel = CancellationToken::new();
		invocation.cancel = Some(cancel.clone());
		let running = tokio::spawn(run(invocation));
		tokio::time::sleep(Duration::from_millis(100)).await;
		assert!(!running.is_finished(), "cat must block on its open stdin pipe");
		cancel.cancel();
		let code = tokio::time::timeout(Duration::from_secs(10), running)
			.await
			.expect("cancelled cat should end promptly")
			.expect("cat task");
		assert_eq!(code, 130);
		drop(stdin);
	}

	#[cfg(feature = "util.sleep")]
	#[tokio::test]
	async fn sleep_runs_as_a_process_builtin() {
		let (code, out, err) = run_piped(&["sleep", "0"], "").await;
		assert_eq!((code, out.as_str(), err.as_str()), (0, "", ""));
		let (code, _, err) = run_piped(&["sleep", "soon"], "").await;
		assert_eq!((code, err.as_str()), (1, "sleep: invalid time interval 'soon'\n"));
	}

	#[cfg(feature = "util.sleep")]
	#[tokio::test]
	async fn cancelling_sleep_returns_130() {
		let (mut invocation, _stdin, _stdout, _stderr) = piped(&["sleep", "100"]);
		let cancel = CancellationToken::new();
		invocation.cancel = Some(cancel.clone());
		let running = tokio::spawn(run(invocation));
		tokio::time::sleep(Duration::from_millis(50)).await;
		cancel.cancel();
		let code = tokio::time::timeout(Duration::from_secs(10), running)
			.await
			.expect("cancelled sleep should end promptly")
			.expect("sleep task");
		assert_eq!(code, 130);
	}

	#[cfg(feature = "util.env")]
	#[tokio::test]
	async fn command_running_utility_without_a_runner_says_so() {
		let (code, _, err) = run_piped(&["env", "true"], "").await;
		assert_eq!(code, 126);
		assert!(err.contains("cannot run commands"), "stderr: {err:?}");
	}

	#[cfg(feature = "util.env")]
	#[tokio::test]
	async fn command_running_utility_uses_the_injected_runner() {
		use std::ffi::OsString;

		use futures::future::BoxFuture;
		use parking_lot::Mutex;

		use super::{CommandRunner, CommandStatus, EnvChange, ShellCommand};

		type Seen = std::sync::Arc<Mutex<Vec<(Vec<OsString>, Vec<EnvChange>)>>>;
		struct Recorder(Seen);
		impl CommandRunner for Recorder {
			fn start(&mut self, command: ShellCommand) -> BoxFuture<'static, std::io::Result<CommandStatus>> {
				self.0.lock().push((command.args().to_vec(), command.env_changes().to_vec()));
				Box::pin(async { Ok(CommandStatus::Exited(3)) })
			}
		}

		let seen = Seen::default();
		let (mut invocation, stdin, stdout, stderr) = piped(&["env", "A=1", "prog", "arg"]);
		invocation.commands = Some(Box::new(Recorder(std::sync::Arc::clone(&seen))));
		drop(stdin);
		let code = run(invocation).await;
		assert_eq!((code, read_all(stdout), read_all(stderr)), (3, String::new(), String::new()));
		let seen = seen.lock();
		assert_eq!(seen.len(), 1);
		assert_eq!(seen[0].0, vec![OsString::from("prog"), OsString::from("arg")]);
		assert!(seen[0].1.contains(&EnvChange::Set("A".into(), "1".into())), "env: {:?}", seen[0].1);
	}

	#[tokio::test]
	async fn unknown_names_are_refused() {
		let (code, _, err) = run_piped(&["no-such-extra"], "").await;
		assert_eq!((code, err.as_str()), (127, "no-such-extra: not a pi extra\n"));
	}

	/// Contract: closed descriptors read as end of input and swallow output.
	#[cfg(feature = "util.cat")]
	#[tokio::test]
	async fn closed_stdio_reads_empty_and_discards() {
		let invocation = Invocation::new(
			vec!["cat".into()],
			std::env::current_dir().expect("current dir"),
			omp_vfs::Fs::native(),
		);
		assert_eq!(run(invocation).await, 0);
	}

	#[test]
	fn table_kinds() {
		let names: Vec<_> = extras().map(|(name, _)| name).collect();
		let mut unique = names.clone();
		unique.sort_unstable();
		unique.dedup();
		assert_eq!(unique.len(), names.len(), "duplicate extra names");
		assert_eq!(kind("no-such-extra"), None);

		#[cfg(feature = "util.xargs")]
		assert_eq!(kind("xargs"), Some(ExtraKind::Utility { runs_commands: true }));
		#[cfg(feature = "util.cat")]
		assert_eq!(kind("cat"), Some(ExtraKind::Utility { runs_commands: false }));
		#[cfg(feature = "util.ps")]
		assert_eq!(kind("ps"), Some(ExtraKind::Process));
		for removed in ["kill", "timeout", "nohup", "echo", "cd"] {
			assert_eq!(kind(removed), None, "{removed}");
		}
	}
}
