//! Launcher-prefix walking for command lines (`env`, `sudo`, `nice`,
//! `timeout`, `xargs`, `npx`, `npm exec`, `bunx`, `uv run`, `ssh host`, …),
//! and the words of a script `omp` takes as its own ([`omp_words`]).
//!
//! Shared policy imported by:
//! - spawn-time URL rewriting (`crate::host::urls`),
//! - client-terminal URL rewriting (via `omp-natives`'s `shell_omp_words`),
//! - embedded-language preview highlighting
//!   (`crate::bash::trace::viz::embedded`).
//!
//! Additions or option changes here affect all three callers.

use crate::{
	approval::{
		ApprovalDialect, ZshNestedSub, backtick_unescape_offsets, scan_zsh_nested_subs,
		zsh_has_nested_sub,
	},
	bash::{
		syntax::{
			ArithText, ArrayElem, Assign, AssignValue, Command, CommandKind, Cond, CondExpr, List,
			NO_ALIASES, ParamOp, Parser, Part, RedirTarget, Seq, Simple, Span, Word, WordPart,
			command_value,
		},
		vm::eval_operands,
	},
};

/// A command line past its launchers (`env`, `timeout`, `sudo`, `uv run`,
/// `ssh host`, …).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Launch {
	/// Index of the word naming the program; for `ssh`, of its first remote
	/// word, if any (none: the remote login shell runs stdin).
	pub at:     usize,
	/// The program runs on an `ssh` host.
	pub remote: bool,
	/// The program's name when the word at `at` holds an `env -S`/
	/// `--split-string` command line rather than the name itself
	/// (`env -S "nice omp read"`, `env -Somp`).
	pub split:  Option<Vec<u8>>,
	/// The word at `at` is that command line, split into other words than
	/// itself: none of it names a file on its own. An ordinary path keeps
	/// its spaces.
	pub packed: bool,
}

impl Launch {
	/// The program the command line runs: its name in a split command line,
	/// else the word at `at`.
	pub fn program<'a, W: AsRef<[u8]>>(&'a self, words: &'a [W]) -> Option<&'a str> {
		let name = match &self.split {
			Some(name) => name.as_slice(),
			None => words.get(self.at)?.as_ref(),
		};
		std::str::from_utf8(name).ok()
	}
}

/// Walk past launchers at the start of `words` using host path conventions.
pub fn launch<W: AsRef<[u8]>>(words: &[W]) -> Launch {
	launch_with(words, cfg!(windows))
}

/// Walk past launchers at the start of `words`, stripping `\` path prefixes and
/// `.exe` suffixes when `windows` is `true`.
pub fn launch_with<W: AsRef<[u8]>>(words: &[W], windows: bool) -> Launch {
	launch_for_dialect(words, windows, ApprovalDialect::Bash)
}

fn launch_for_dialect<W: AsRef<[u8]>>(
	words: &[W],
	windows: bool,
	dialect: ApprovalDialect,
) -> Launch {
	let mut launch = Launch::default();
	if dialect == ApprovalDialect::Zsh {
		launch.at = super::vm::zsh_precommand_prefix(words);
	}
	while let Some(step) = launcher(&words[launch.at..], windows) {
		match step {
			Step::Skip(skip, remote) => {
				launch.at = (launch.at + skip).min(words.len());
				launch.remote |= remote;
			},
			Step::Split(split) => return split_launch(words, launch, &split, windows),
		}
	}
	launch
}

/// The launch behind the `env` at `env.at` that `split` splits a command line
/// for. `env` puts the split words in the option's place among its own
/// arguments and scans them again, so the walk goes on from `env` through
/// them and the words after them (`env -S "-i nice -n 5" omp`). A line known
/// only once `env` runs (`${VARNAME}`) names its first word.
fn split_launch<W: AsRef<[u8]>>(
	words: &[W],
	env: Launch,
	split: &omp_builtins::EnvSplit,
	windows: bool,
) -> Launch {
	let line_at = env.at + split.line_at();
	let Some(value) = words.get(line_at).map(AsRef::as_ref) else {
		return Launch { at: words.len(), ..env };
	};
	let line = value.get(split.value_offset..).unwrap_or(value);
	let Some(parts) = omp_builtins::split_command_line(line) else {
		let end = line.iter().position(u8::is_ascii_whitespace);
		return Launch {
			at:     line_at,
			remote: env.remote,
			split:  Some(line[..end.unwrap_or(line.len())].to_vec()),
			packed: end.is_some(),
		};
	};
	let option = env.at + split.option_at;
	let rest = line_at + 1;
	let mut rescan: Vec<&[u8]> = Vec::with_capacity(words.len() - env.at + parts.len());
	rescan.extend(words[env.at..option].iter().map(AsRef::as_ref));
	if split.prefix_len > 0 {
		rescan.push(&words[option].as_ref()[..split.prefix_len]);
	}
	let first = rescan.len();
	rescan.extend(parts.iter().map(Vec::as_slice));
	let after = rescan.len();
	rescan.extend(words[rest..].iter().map(AsRef::as_ref));

	let inner = launch_with(&rescan, windows);
	let remote = env.remote | inner.remote;
	if inner.at < first {
		return Launch { at: env.at + inner.at, remote, ..inner };
	}
	if inner.at >= after {
		return Launch { at: rest + (inner.at - after), remote, ..inner };
	}
	// The program is one of the split words.
	let packed = inner.split.is_some() || parts.len() > 1 || parts[0] != line;
	let name = inner.split.unwrap_or_else(|| rescan[inner.at].to_vec());
	Launch { at: line_at, remote, split: Some(name), packed }
}

/// What a launcher at the start of the words takes before its command.
enum Step {
	/// Words before the command it runs, and whether that command runs on an
	/// `ssh` host.
	Skip(usize, bool),
	/// `env -S`/`--split-string`: the command is in the line it splits.
	Split(omp_builtins::EnvSplit),
}

/// `NAME=VALUE` (or `NAME+=VALUE`), as `sudo`, `doas`, `time`, and `env`
/// shebangs take before the command they run.
pub fn is_assignment(word: &[u8]) -> bool {
	let Some(eq) = word.iter().position(|&b| b == b'=') else {
		return false;
	};
	let name = word[..eq].strip_suffix(b"+").unwrap_or(&word[..eq]);
	!name.is_empty()
		&& (name[0].is_ascii_alphabetic() || name[0] == b'_')
		&& name[1..]
			.iter()
			.all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

/// What a PATHEXT search appends to a program name on Windows: the executable
/// and the script shims an npm-managed install launches through (`omp.exe`,
/// `omp.cmd`, `omp.ps1`, `omp.bat`).
const WINDOWS_SUFFIXES: [&[u8]; 4] = [b".exe", b".cmd", b".ps1", b".bat"];

fn command_name(word: &[u8], windows: bool) -> Option<&str> {
	let mut name = word
		.rsplit(|&b| b == b'/' || (windows && b == b'\\'))
		.next()
		.unwrap_or(word);
	if windows {
		for suffix in WINDOWS_SUFFIXES {
			if name.len() > suffix.len()
				&& name[name.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
			{
				name = &name[..name.len() - suffix.len()];
				break;
			}
		}
	}
	std::str::from_utf8(name).ok()
}

/// Index of the first operand from `from` on, past the options.
/// `short_vals`/`long_vals` name options whose value is the next word (or
/// attached to the short cluster); `stop_shorts`/`stop_longs` name options
/// that prevent executing a positional command (`command -v`, `npx -c`,
/// `uv run -m`).
fn skip_options<W: AsRef<[u8]>>(
	words: &[W],
	from: usize,
	short_vals: &[u8],
	long_vals: &[&str],
	stop_shorts: &[u8],
	stop_longs: &[&str],
) -> Option<usize> {
	let mut i = from;
	while let Some(word) = words.get(i) {
		let w = word.as_ref();
		if w == b"--" {
			return Some((i + 1).min(words.len()));
		}
		if !w.starts_with(b"-") || w == b"-" {
			break;
		}
		if w.starts_with(b"--") {
			let opt_name = w.iter().position(|&b| b == b'=').map_or(w, |eq| &w[..eq]);
			if stop_longs.iter().any(|&opt| opt_name == opt.as_bytes()) {
				return None;
			}
			if w.contains(&b'=') {
				i += 1;
			} else if long_vals.iter().any(|&opt| w == opt.as_bytes()) {
				i += 2;
			} else {
				i += 1;
			}
			continue;
		}
		let mut consumed = false;
		for k in 1..w.len() {
			if stop_shorts.contains(&w[k]) {
				return None;
			}
			if short_vals.contains(&w[k]) {
				i += if k + 1 < w.len() { 1 } else { 2 };
				consumed = true;
				break;
			}
		}
		if !consumed {
			i += 1;
		}
	}
	Some(i.min(words.len()))
}

/// Skip `command` options (`-p`, `--`) before the command it executes.
/// Returns `None` for query flags (`-v`, `-V`) or unknown options.
fn command_prefix<W: AsRef<[u8]>>(words: &[W]) -> Option<usize> {
	let mut i = 1;
	while let Some(word) = words.get(i) {
		let w = word.as_ref();
		if w == b"--" {
			return Some((i + 1).min(words.len()));
		}
		if w.len() <= 1 || !w.starts_with(b"-") {
			break;
		}
		if w[1..].iter().all(|&b| b == b'p') {
			i += 1;
			continue;
		}
		return None;
	}
	Some(i.min(words.len()))
}

/// Skip `builtin` and an optional `--`. Any other `-…` option is invalid.
fn builtin_prefix<W: AsRef<[u8]>>(words: &[W]) -> Option<usize> {
	match words.get(1).map(AsRef::as_ref) {
		Some(b"--") => Some(2.min(words.len())),
		Some(w) if w.len() > 1 && w.starts_with(b"-") => None,
		_ => Some(1),
	}
}

/// Skip leading shell prefix modifiers (`noglob`/`nocorrect`/`-` in zsh, plus
/// `command` and `builtin` with their options) to find the invoked shell
/// builtin, returning `None` when a prefix option prevents execution.
fn shell_builtin_prefix<W: AsRef<[u8]>>(words: &[W], dialect: ApprovalDialect) -> Option<usize> {
	let mut at = if dialect == ApprovalDialect::Zsh {
		super::vm::zsh_precommand_prefix(words)
	} else {
		0
	};
	while let Some(word) = words.get(at) {
		match word.as_ref() {
			b"command" => at += command_prefix(&words[at..])?,
			b"builtin" => at += builtin_prefix(&words[at..])?,
			_ => break,
		}
	}
	Some(at)
}

/// What a launcher at the start of `words` takes before the command it runs
/// (`timeout 5 cmd` → 2 words), or `None` when `words` starts with no
/// launcher.
fn launcher<W: AsRef<[u8]>>(words: &[W], windows: bool) -> Option<Step> {
	let skip = match command_name(words.first()?.as_ref(), windows)? {
		"env" => {
			// `env`'s own option walk finds what it runs: the `-S`/
			// `--split-string` command line, or the command past the options,
			// `-` and `NAME=VALUE` operands. An option's separate value
			// (`--chdir /tmp`, an unambiguous `--un FOO`) is not the command.
			return match omp_builtins::env_command(words) {
				omp_builtins::EnvCommand::Split(split) => Some(Step::Split(split)),
				omp_builtins::EnvCommand::Command(at) => Some(Step::Skip(at, false)),
				omp_builtins::EnvCommand::None => None,
			};
		},
		"sudo" | "doas" => {
			let at = skip_options(
				words,
				1,
				b"ugCDhpRrTtUac",
				&[
					"--user",
					"--group",
					"--close-from",
					"--chdir",
					"--host",
					"--prompt",
					"--chroot",
					"--role",
					"--command-timeout",
					"--type",
					"--other-user",
				],
				b"",
				&[],
			)?;
			at + words[at..]
				.iter()
				.take_while(|w| is_assignment(w.as_ref()))
				.count()
		},
		// The first operand is the duration.
		"timeout" | "gtimeout" => {
			skip_options(words, 1, b"sk", &["--signal", "--kill-after"], b"", &[])? + 1
		},
		"nice" => skip_options(words, 1, b"n", &["--adjustment"], b"", &[])?,
		"nohup" | "setsid" | "ifne" => skip_options(words, 1, b"", &[], b"", &[])?,
		// `flock [options] <file>|<directory> <command> [<argument>…]`: the
		// first operand is what it locks; `--fd N` locks a descriptor, so the
		// command follows it at once. `-c`/`--command` runs a shell string
		// instead of a positional command.
		"flock" => {
			let at = skip_options(
				words,
				1,
				b"wE",
				&["--timeout", "--wait", "--conflict-exit-code", "--start", "--length", "--fd"],
				b"c",
				&["--command"],
			)?;
			if words[1..at]
				.iter()
				.any(|w| w.as_ref() == b"--fd" || w.as_ref().starts_with(b"--fd="))
			{
				at
			} else if words.get(at + 1).map(AsRef::as_ref) == Some(b"--") {
				// `flock <file> -- <command>`: the separator is not the command.
				at + 2
			} else {
				at + 1
			}
		},
		"time" => {
			let at = skip_options(words, 1, b"of", &["--output", "--format"], b"", &[])?;
			at + words[at..]
				.iter()
				.take_while(|w| is_assignment(w.as_ref()))
				.count()
		},
		"stdbuf" => skip_options(words, 1, b"ioe", &["--input", "--output", "--error"], b"", &[])?,
		"command" => command_prefix(words)?,
		"builtin" if words[0].as_ref() == b"builtin" => {
			let at = builtin_prefix(words)?;
			matches!(words.get(at).map(AsRef::as_ref), Some(b"builtin" | b"command" | b"exec"))
				.then_some(at)?
		},
		"exec" => skip_options(words, 1, b"a", &[], b"", &[])?,
		// `xargs`'s own argument model finds what it runs: a long option by
		// any unambiguous prefix (`--max-ar 1`), as GNU `xargs` reads it.
		"xargs" => omp_builtins::xargs_command(words)?,
		"npx" => skip_options(words, 1, b"pcwCLm", &NPM_VALUE_OPTIONS, b"c", &["--call"])?,
		// `npm [options] exec|x [options] [--] command` runs what `npx` does.
		// npm reads `-p` as `--parseable`, not `--package`.
		"npm" => {
			let exec = skip_options(words, 1, b"cwCLm", &NPM_VALUE_OPTIONS, b"c", &["--call"])?;
			if !matches!(words.get(exec)?.as_ref(), b"exec" | b"x") {
				return None;
			}
			skip_options(words, exec + 1, b"cwCLm", &NPM_VALUE_OPTIONS, b"c", &["--call"])?
		},
		"bunx" => bunx_command(words, 1)?,
		// `bun x` runs a package binary as `bunx` does.
		"bun" if words.get(1).is_some_and(|w| w.as_ref() == b"x") => bunx_command(words, 2)?,
		// `uv [global options] run [options] command`. Value-taking options
		// from `uv --help` and `uv run --help`. A missing one hides the command
		// behind its value (`uv run --color never omp`). `-s` is `--script`:
		// no positional command runs.
		"uv" => {
			let run = skip_options(
				words,
				1,
				b"",
				&[
					"--cache-dir",
					"--color",
					"--allow-insecure-host",
					"--directory",
					"--project",
					"--config-file",
				],
				b"",
				&[],
			)?;
			if words.get(run)?.as_ref() != b"run" {
				return None;
			}
			skip_options(
				words,
				run + 1,
				b"CPwpifm",
				&[
					"--with",
					"--with-editable",
					"--with-requirements",
					"--python",
					"--package",
					"--project",
					"--directory",
					"--env-file",
					"--extra",
					"--group",
					"--only-group",
					"--no-group",
					"--index",
					"--default-index",
					"--index-url",
					"--extra-index-url",
					"--find-links",
					"--config-file",
					"--cache-dir",
					"--module",
					"--script",
					"--gui-script",
					"--no-extra",
					"--no-editable-package",
					"--python-platform",
					"--index-strategy",
					"--keyring-provider",
					"--upgrade-package",
					"--upgrade-group",
					"--resolution",
					"--prerelease",
					"--prerelease-package",
					"--fork-strategy",
					"--exclude-newer",
					"--exclude-newer-package",
					"--no-sources-package",
					"--reinstall-package",
					"--link-mode",
					"--config-setting",
					"--config-settings-package",
					"--no-build-isolation-package",
					"--no-build-package",
					"--no-binary-package",
					"--refresh-package",
					"--color",
					"--allow-insecure-host",
				],
				b"ms",
				&["--module", "--script", "--gui-script"],
			)?
		},
		"ssh" => {
			let host = skip_options(words, 1, b"BbcDEeFIiJLlmOopQRSWw", &[], b"", &[])?;
			return (host < words.len()).then_some(Step::Skip(host + 1, true));
		},
		_ => return None,
	};
	Some(Step::Skip(skip, false))
}

/// Index of the command `bunx` (or `bun x`) runs, past its options from
/// `from` on.
fn bunx_command<W: AsRef<[u8]>>(words: &[W], from: usize) -> Option<usize> {
	skip_options(
		words,
		from,
		b"pc",
		&["--package", "--shell", "--registry", "--minimum-release-age", "--cwd", "--config"],
		b"c",
		&[],
	)
}

/// npm config options whose value is the next word, which `npx` and
/// `npm exec` both read (`npm help config`).
const NPM_VALUE_OPTIONS: [&str; 11] = [
	"--package",
	"--call",
	"--cache",
	"--userconfig",
	"--prefix",
	"--loglevel",
	"--workspace",
	"--shell",
	"--script-shell",
	"--registry",
	"--node-options",
];

/// Whether `word` names the `omp` program, by any path; with `windows`, in
/// any case and with or without a PATHEXT suffix (`.exe`, `.cmd`, `.ps1`,
/// `.bat`).
pub fn is_omp(word: &[u8], windows: bool) -> bool {
	command_name(word, windows).is_some_and(|name| {
		if windows {
			name.eq_ignore_ascii_case("omp")
		} else {
			name == "omp"
		}
	})
}

/// Byte offsets of the words in `script` whose URLs `omp` resolves itself
/// (`omp read skill://x:1-20`), in order.
///
/// For each command that runs `omp` locally, behind its launchers
/// ([`launch`]): its arguments, the word holding an `env -S` command line that
/// names it, and its leading assignments when no launcher runs it (a
/// launcher is handed them first). Compound commands, function and `coproc`
/// bodies, `$(…)` and `<(…)` count, and so does the script `eval` joins its
/// arguments into: an argument holding part of an `omp` command there is
/// `omp`'s. The script is read under `dialect` (bash or zsh), up to its first
/// syntax error.
pub fn omp_words(script: &[u8], windows: bool, dialect: ApprovalDialect) -> Vec<u32> {
	let mut walk = OmpWords { script, windows, dialect, starts: Vec::new() };
	let mut parser = Parser::new(script, dialect.features(), NO_ALIASES);
	while let Some(Ok(command)) = parser.next_command() {
		walk.list(command.list());
	}
	walk.starts.sort_unstable();
	walk.starts.dedup();
	walk.starts
}

/// The walk behind [`omp_words`]: the start of each word found so far.
struct OmpWords<'a> {
	script:  &'a [u8],
	windows: bool,
	dialect: ApprovalDialect,
	starts:  Vec<u32>,
}

impl OmpWords<'_> {
	fn list(&mut self, list: List<'_>) {
		for item in list.items() {
			for pipeline in item.and_or().pipelines() {
				for command in pipeline.stages() {
					self.command(command);
				}
			}
		}
	}

	fn command(&mut self, command: Command<'_>) {
		match command.kind() {
			CommandKind::Simple(simple) => self.simple(simple),
			CommandKind::Brace(list) | CommandKind::Subshell(list) => self.list(list),
			CommandKind::If(if_cmd) => {
				for arm in if_cmd.arms() {
					self.list(arm.cond);
					self.list(arm.body);
				}
				if let Some(body) = if_cmd.else_body() {
					self.list(body);
				}
			},
			CommandKind::While(while_cmd) => {
				self.list(while_cmd.cond());
				self.list(while_cmd.body());
			},
			CommandKind::For(for_cmd) | CommandKind::Select(for_cmd) => {
				for word in for_cmd.words().into_iter().flatten() {
					self.word(word);
				}
				self.list(for_cmd.body());
			},
			CommandKind::ArithFor(arith_for) => {
				for expr in [arith_for.init(), arith_for.cond(), arith_for.step()] {
					self.arith(expr);
				}
				self.list(arith_for.body());
			},
			CommandKind::Case(case) => {
				self.word(case.word());
				for arm in case.arms() {
					for pattern in arm.patterns() {
						self.word(pattern);
					}
					self.list(arm.body());
				}
			},
			CommandKind::Cond(cond) => self.cond(cond),
			CommandKind::FuncDef(func) => self.command(func.body()),
			CommandKind::Coproc(coproc) => self.command(coproc.body()),
			CommandKind::Repeat(repeat) => {
				self.word(repeat.count());
				self.list(repeat.body());
			},
			CommandKind::Try(try_cmd) => {
				self.list(try_cmd.body());
				self.list(try_cmd.always());
			},
			CommandKind::AnonFunc(anon) => {
				for arg in anon.args() {
					self.word(arg);
				}
				self.command(anon.body());
			},
			CommandKind::Arith(arith) => self.arith(arith),
		}
		for redir in command.redirs() {
			if let RedirTarget::Word(word) = redir.target() {
				self.word(word);
			}
		}
	}

	fn simple(&mut self, simple: Simple<'_>) {
		let words = simple.words();
		for assign in simple.assigns() {
			self.assign(assign);
		}
		for word in words {
			self.word(word);
		}
		let values: Vec<Vec<u8>> = words.iter().map(command_value).collect();
		if let Some(at) = shell_builtin_prefix(&values, self.dialect)
			&& values.get(at).map(Vec::as_slice) == Some(b"eval")
		{
			let eval_values = &values[at + 1..];
			if let Ok(operands) = eval_operands(eval_values) {
				let skip = eval_values.len() - operands.len();
				self.eval(words.skip(at + 1 + skip), operands);
			}
			return;
		}
		let zsh_skip = if self.dialect == ApprovalDialect::Zsh {
			super::vm::zsh_precommand_prefix(&values)
		} else {
			0
		};
		let launch = launch_for_dialect(&values, self.windows, self.dialect);
		if launch.remote
			|| !launch
				.program(&values)
				.is_some_and(|program| is_omp(program.as_bytes(), self.windows))
		{
			return;
		}
		if launch.at == zsh_skip {
			let first = words.first().map(|word| word.span().lo);
			self.starts.extend(
				simple
					.assigns()
					.iter()
					.map(|assign| assign.span().lo)
					.filter(|&lo| first.is_none_or(|first| lo < first)),
			);
		}
		if launch.packed {
			self
				.starts
				.extend(words.get(launch.at).map(|word| word.span().lo));
		}
		self
			.starts
			.extend(words.skip(launch.at + 1).iter().map(|word| word.span().lo));
	}

	/// `eval ARG…` runs its arguments, joined by spaces, as a script: the
	/// arguments holding a word `omp` takes there are `omp`'s.
	fn eval(&mut self, args: Seq<'_, Word<'_>>, values: &[Vec<u8>]) {
		let mut script = Vec::new();
		let mut offsets = Vec::with_capacity(values.len());
		for value in values {
			if !offsets.is_empty() {
				script.push(b' ');
			}
			offsets.push(script.len());
			script.extend_from_slice(value);
		}
		for start in omp_words(&script, self.windows, self.dialect) {
			// The first argument starts at 0, so one always holds the word.
			let arg = offsets.partition_point(|&offset| offset <= start as usize) - 1;
			self.starts.extend(args.get(arg).map(|word| word.span().lo));
		}
	}

	fn assign(&mut self, assign: Assign<'_>) {
		match assign.value() {
			AssignValue::Scalar(word) => self.word(word),
			AssignValue::Array(elems) => self.elems(elems),
		}
	}

	fn elems(&mut self, elems: Seq<'_, ArrayElem<'_>>) {
		for elem in elems {
			if let Some(key) = elem.key() {
				self.word(key);
			}
			self.word(elem.value());
		}
	}

	fn cond(&mut self, cond: CondExpr<'_>) {
		match cond.get() {
			Cond::Unary { arg, .. } | Cond::Word(arg) => self.word(arg),
			Cond::Binary { lhs, rhs, .. } => {
				self.word(lhs);
				self.word(rhs);
			},
			Cond::Not(inner) | Cond::Group(inner) => self.cond(inner),
			Cond::And(lhs, rhs) | Cond::Or(lhs, rhs) => {
				self.cond(lhs);
				self.cond(rhs);
			},
		}
	}

	/// The commands `word` substitutes (`$(…)`, `<(…)`, also inside
	/// `${…}` and array values).
	fn word(&mut self, word: Word<'_>) {
		self.parts(word.parts(), word.span());
	}

	fn parts(&mut self, parts: Seq<'_, WordPart<'_>>, word_span: Span) {
		for part in parts {
			match part.get() {
				Part::DQuote(parts) | Part::Locale(parts) => self.parts(parts, word_span),
				Part::Comsub(comsub) => self.list(comsub.body()),
				Part::ProcSub(procsub) => self.list(procsub.body()),
				Part::Param(param) => {
					for (_, word) in param.words().into_iter().flatten() {
						self.word(word);
					}
					if let ParamOp::Substr { offset, len } = param.op() {
						self.arith(offset);
						if let Some(len) = len {
							self.arith(len);
						}
					}
				},
				Part::Compound(elems) => self.elems(elems),
				Part::Arith(arith) => self.arith(arith),
				Part::Zsh(bytes) if zsh_has_nested_sub(bytes) => {
					self.zsh_nested_subs(word_span.slice(self.script), word_span.lo);
				},
				_ => {},
			}
		}
	}

	/// The commands an arithmetic expression substitutes (`$(( $(omp …) ))`,
	/// `${x:$(omp …):1}`, `(( … ))`, `for (( … ))`), read from the source it
	/// was written in: zsh's arithmetic text is tokenized, so its own bytes
	/// carry no offsets into the script.
	fn arith(&mut self, arith: ArithText<'_>) {
		let span = arith.span();
		if let Some(bytes) = self.script.get(span.lo as usize..span.hi as usize) {
			self.zsh_nested_subs(bytes, span.lo);
		}
	}

	fn zsh_nested_subs(&mut self, bytes: &[u8], base_lo: u32) {
		scan_zsh_nested_subs(bytes, self.dialect.features(), false, &mut |sub| match sub {
			ZshNestedSub::Parsed { offset, slice, .. } | ZshNestedSub::Slice { offset, slice } => {
				let base = base_lo + offset as u32;
				for start in omp_words(slice, self.windows, self.dialect) {
					self.starts.push(base + start);
				}
			},
			ZshNestedSub::Backtick { offset, raw, unescaped, in_dquote } => {
				let base = base_lo + offset as u32;
				if unescaped == raw {
					for start in omp_words(raw, self.windows, self.dialect) {
						self.starts.push(base + start);
					}
				} else {
					let map = backtick_unescape_offsets(raw, in_dquote);
					let end = *map.last().unwrap_or(&0);
					for start in omp_words(&unescaped, self.windows, self.dialect) {
						let mapped = map.get(start as usize).copied().unwrap_or(end);
						self.starts.push(base + mapped);
					}
				}
			},
			ZshNestedSub::Arith { offset, slice } => {
				self.zsh_nested_subs(slice, base_lo + offset as u32);
			},
			ZshNestedSub::Unparsed(_) | ZshNestedSub::Incomplete => {},
		});
	}
}

#[cfg(test)]
mod tests {
	use super::{ApprovalDialect, launch, omp_words};

	/// The words of `script` `omp` takes as its own under `dialect`, each cut at
	/// the blank, `;` or `)` after its start.
	fn omp_owned_in(script: &str, dialect: ApprovalDialect) -> Vec<&str> {
		omp_words(script.as_bytes(), false, dialect)
			.into_iter()
			.map(|start| {
				let rest = &script[start as usize..];
				&rest[..rest.find([' ', ';', ')']).unwrap_or(rest.len())]
			})
			.collect()
	}

	fn omp_owned(script: &str) -> Vec<&str> {
		omp_owned_in(script, ApprovalDialect::Bash)
	}

	#[test]
	fn eval_arguments_holding_an_omp_command_are_omps() {
		assert_eq!(omp_owned("eval omp read skill://tdd"), ["read", "skill://tdd"]);
		assert_eq!(omp_owned("eval -- omp read skill://tdd"), ["read", "skill://tdd"]);
		assert_eq!(omp_owned("command -p eval omp read skill://tdd"), ["read", "skill://tdd"]);
		assert_eq!(omp_owned("command -- eval omp read skill://tdd"), ["read", "skill://tdd"]);
		assert_eq!(omp_owned("command -p -- builtin -- eval -- omp read skill://tdd"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned("builtin -- eval omp read skill://tdd"), ["read", "skill://tdd"]);
		assert_eq!(omp_owned("builtin command -p omp read skill://tdd"), ["read", "skill://tdd"]);
		assert!(omp_owned("command -v eval omp read skill://tdd").is_empty());
		assert!(omp_owned("command -x eval omp read skill://tdd").is_empty());
		assert!(omp_owned("builtin -x eval omp read skill://tdd").is_empty());
		assert!(omp_owned("builtin omp read skill://tdd").is_empty());
		assert_eq!(omp_owned(r#"eval "omp read skill://tdd""#), [r#""omp"#]);
		assert_eq!(omp_owned("eval 'omp read' skill://tdd"), ["'omp", "skill://tdd"]);
		assert_eq!(omp_owned("builtin eval eval omp read skill://tdd"), ["read", "skill://tdd"]);
		assert!(omp_owned("eval -x omp read skill://tdd").is_empty());
		assert!(omp_owned("eval cat skill://tdd").is_empty());
		assert!(omp_owned("eval 'cat skill://tdd; echo omp'").is_empty());
	}

	#[test]
	fn zsh_dialect_parses_zsh_compound_commands_including_inside_eval() {
		assert_eq!(omp_owned_in("repeat 1 omp read skill://tdd", ApprovalDialect::Zsh), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned_in("noglob omp read skill://tdd", ApprovalDialect::Zsh), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(
			omp_owned_in("nocorrect - noglob env FOO=1 omp read skill://tdd", ApprovalDialect::Zsh),
			["read", "skill://tdd"]
		);
		assert_eq!(
			omp_owned_in("noglob command -p eval omp read skill://tdd", ApprovalDialect::Zsh),
			["read", "skill://tdd"]
		);
		assert_eq!(omp_owned_in("eval -- 'repeat 1 omp read skill://tdd'", ApprovalDialect::Zsh), [
			"'repeat"
		]);
		assert_eq!(
			omp_owned_in("cat $(omp read skill://a) <(omp read skill://b)", ApprovalDialect::Zsh),
			["read", "skill://a", "read", "skill://b"]
		);
		assert!(omp_owned_in("repeat 1 omp read skill://tdd", ApprovalDialect::Bash).is_empty());
		assert!(omp_owned_in("noglob omp read skill://tdd", ApprovalDialect::Bash).is_empty());
	}

	#[test]
	fn backtick_body_offsets_map_back_through_escapes_and_line_continuations() {
		assert_eq!(omp_owned(r"echo `echo \$x; omp read skill://tdd; true`"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned("echo \"`echo \\\"hi\\\"; omp read skill://tdd; true`\""), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned("echo `echo \\\nx; omp read skill://tdd; true`"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned(r"echo `echo \`echo \\$x; omp read skill://tdd; true\``"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(
			omp_owned_in(r"echo ${(f):=`echo \$x; omp read skill://tdd; true`}", ApprovalDialect::Zsh),
			["read", "skill://tdd"]
		);
	}

	#[test]
	fn omp_words_follow_the_parsed_commands() {
		// A substitution runs a command of its own.
		assert_eq!(omp_owned(r#"omp read "$(cat skill://a)" skill://b"#), [
			"read",
			r#""$(cat"#,
			"skill://b"
		]);
		assert_eq!(omp_owned("cat $(omp read skill://a) <(omp read skill://b)"), [
			"read",
			"skill://a",
			"read",
			"skill://b"
		]);
		// Redirections are the shell's, and a launcher is handed the
		// assignments before `omp`.
		assert_eq!(omp_owned("A=skill://a 2>skill://e omp read skill://b >skill://f"), [
			"A=skill://a",
			"read",
			"skill://b"
		]);
		assert_eq!(omp_owned("A=skill://a nice omp read skill://b"), ["read", "skill://b"]);
		assert_eq!(
			omp_owned("if omp read a; then cat b; fi; coproc N { omp read c; }; f() { omp read d; }"),
			["read", "a", "read", "c", "read", "d"]
		);
		// A packed `env -S` line holds `omp`'s words.
		assert_eq!(omp_owned(r#"env -S "omp read" skill://a"#), [r#""omp"#, "skill://a"]);
		assert!(omp_owned("ssh host omp read skill://a").is_empty());
		assert_eq!(omp_owned("/usr/bin/xargs -E STOP omp read skill://tdd </dev/null"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_owned("xargs --process-slot-var SLOT omp read skill://tdd"), [
			"read",
			"skill://tdd"
		]);
		assert_eq!(omp_words(br#""C:\Tools\OMP.EXE" read x"#, true, ApprovalDialect::Bash), [19, 24]);
	}

	#[test]
	fn env_long_option_value_does_not_hide_the_split_command() {
		let words = ["/usr/bin/env", "--chdir", "/tmp", "-S", "omp", "read", "x"];
		let found = launch(&words);
		assert_eq!(found.at, 4);
		assert_eq!(found.program(&words), Some("omp"));
		assert!(!found.packed);

		// Unambiguous prefix of `--chdir`, as `env` itself accepts.
		let prefixed = ["env", "--ch", "/tmp", "-S", "omp", "read", "x"];
		assert_eq!(launch(&prefixed).program(&prefixed), Some("omp"));

		let unset = ["env", "--unset", "FOO", "-S", "omp"];
		assert_eq!(launch(&unset).program(&unset), Some("omp"));

		let short = ["env", "-u", "FOO", "-S", "omp"];
		assert_eq!(launch(&short).program(&short), Some("omp"));

		let packed = ["env", "--chdir", "/tmp", "-S", "omp read x"];
		let packed_launch = launch(&packed);
		assert_eq!(packed_launch.at, 4);
		assert!(packed_launch.packed);
		assert_eq!(packed_launch.program(&packed), Some("omp"));

		let other = ["/usr/bin/env", "--chdir", "/tmp", "-S", "grep", "omp", "x"];
		assert_eq!(launch(&other).program(&other), Some("grep"));
	}

	#[test]
	fn env_split_lines_are_walked_as_env_rescans_them() {
		// The line's launchers run the command after it.
		let after = ["/usr/bin/env", "-S", "nice -n 5", "omp", "read", "x"];
		let found = launch(&after);
		assert_eq!((found.at, found.program(&after), found.packed), (3, Some("omp"), false));

		// The command inside the line, behind its launchers.
		let inside = ["env", "-S", "nice -n 5 omp read", "x"];
		let found = launch(&inside);
		assert_eq!((found.at, found.program(&inside), found.packed), (2, Some("omp"), true));

		// Options and assignments in the line are `env`'s own (`-S "-i omp"`).
		let options = ["env", "-S", "-i FOO=1 omp", "read"];
		assert_eq!(launch(&options).program(&options), Some("omp"));

		// Quotes split as `env` splits them.
		let quoted = ["env", "--split-string='/opt/My Tools/omp' read", "x"];
		assert_eq!(launch(&quoted).program(&quoted), Some("/opt/My Tools/omp"));

		let other = ["env", "-S", "grep omp", "x"];
		assert_eq!(launch(&other).program(&other), Some("grep"));

		// Known only once `env` runs: the line's first word.
		let unknown = ["env", "-S", "${TOOL} omp", "x"];
		assert_eq!(launch(&unknown).program(&unknown), Some("${TOOL}"));
	}

	#[test]
	fn uv_run_value_options_do_not_hide_the_command() {
		let color = ["uv", "run", "--no-project", "--color", "never", "omp", "read", "x"];
		assert_eq!(launch(&color).at, 5);
		assert_eq!(launch(&color).program(&color), Some("omp"));

		let link = ["uv", "run", "--link-mode", "copy", "omp"];
		assert_eq!(launch(&link).program(&link), Some("omp"));

		let resolution = ["uv", "run", "--resolution", "lowest", "omp"];
		assert_eq!(launch(&resolution).program(&resolution), Some("omp"));

		let other = ["uv", "run", "--color", "never", "grep", "omp"];
		assert_eq!(launch(&other).program(&other), Some("grep"));

		// Global options, and their values, come before `run`.
		let global = ["uv", "--offline", "--directory", "/tmp", "run", "--no-project", "omp", "read"];
		assert_eq!(launch(&global).at, 6);

		let pip = ["uv", "--color", "never", "pip", "install", "omp"];
		assert_eq!(launch(&pip).at, 0);
	}
}
