//! Launcher-prefix walking for command lines (`env`, `sudo`, `nice`,
//! `timeout`, `xargs`, `npx`, `bunx`, `uv run`, `ssh host`, …).
//!
//! Shared policy imported by:
//! - spawn-time URL rewriting (`crate::host::urls`),
//! - client-terminal URL rewriting (via `omp-natives`'s `shell_launch`),
//! - embedded-language preview highlighting
//!   (`crate::bash::trace::viz::embedded`).
//!
//! Additions or option changes here affect all three callers.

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
	let mut launch = Launch::default();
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

fn command_name(word: &[u8], windows: bool) -> Option<&str> {
	let mut name = word
		.rsplit(|&b| b == b'/' || (windows && b == b'\\'))
		.next()
		.unwrap_or(word);
	if windows && name.len() > 4 && name[name.len() - 4..].eq_ignore_ascii_case(b".exe") {
		name = &name[..name.len() - 4];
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
		"time" => {
			let at = skip_options(words, 1, b"of", &["--output", "--format"], b"", &[])?;
			at + words[at..]
				.iter()
				.take_while(|w| is_assignment(w.as_ref()))
				.count()
		},
		"stdbuf" => skip_options(words, 1, b"ioe", &["--input", "--output", "--error"], b"", &[])?,
		"command" => skip_options(words, 1, b"", &[], b"vV", &[])?,
		"exec" => skip_options(words, 1, b"a", &[], b"", &[])?,
		"xargs" => skip_options(
			words,
			1,
			b"adEILnPs",
			&[
				"--arg-file",
				"--delimiter",
				"--max-args",
				"--max-procs",
				"--max-chars",
				"--process-slot-var",
			],
			b"",
			&[],
		)?,
		"npx" => skip_options(
			words,
			1,
			b"pcw",
			&[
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
			],
			b"c",
			&["--call"],
		)?,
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

#[cfg(test)]
mod tests {
	use super::launch;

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
