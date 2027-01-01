//! `#!` lines: parse them and decide how a script runs.
//!
//! Windows has no kernel `#!` support, so the host parses the line itself; on
//! every platform a script whose interpreter is a shell the engine
//! implements (`sh`, `bash`, `zsh`, directly or through `/usr/bin/env`) runs
//! in-engine as [`Resolved::SelfShell`](crate::bash::Resolved::SelfShell)
//!, which keeps nested shells visible and on the VFS.
//!
//! Parsing follows Linux `binfmt_script`: at most [`HEAD_LEN`] bytes are
//! read, the interpreter is the first word after `#!`, and the rest of the
//! line (trimmed) is one optional argument. `/usr/bin/env` arguments are
//! split on blanks (`env -S` semantics), since that is what scripts using
//! `#!/usr/bin/env bash -e` expect on macOS and with `-S` on Linux.

use std::{fs, io, io::Read, path::Path};

use bstr::{BStr, BString, ByteSlice};

/// Bytes of a file the kernel looks at for `#!` (Linux `BINPRM_BUF_SIZE`).
pub const HEAD_LEN: usize = 256;

/// Shells run in-engine ([`is_self_shell`]).
pub const SELF_SHELLS: [&str; 3] = ["sh", "bash", "zsh"];

/// POSIX-compatible shells outside [`SELF_SHELLS`] that run in-engine on
/// Windows only when a `#!` lookup misses on `PATH`.
pub const POSIX_SHELL_FALLBACKS: [&str; 4] = ["dash", "ash", "ksh", "mksh"];

/// Literal `NAME=VALUE` prefix, target shell, and shell flags from a
/// `#!/usr/bin/env -S` line (`#!/usr/bin/env -S FOO=1 BAR=2 bash -e`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EnvShell<'a> {
	/// Target shell name (in [`SELF_SHELLS`] or [`POSIX_SHELL_FALLBACKS`]).
	pub shell:   &'a BStr,
	/// Simple shell options following `shell` (for example `["-e"]`).
	pub args:    Vec<&'a BStr>,
	/// Literal variable assignments, in order (later duplicates win).
	pub assigns: Vec<(&'a BStr, &'a BStr)>,
}

/// A parsed `#!` line, borrowing the file head.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shebang<'a> {
	/// Interpreter path as written (`/usr/bin/env`, `/bin/bash`).
	pub interpreter: &'a BStr,
	/// The rest of the line, trimmed; `None` when empty.
	pub arg:         Option<&'a BStr>,
}

/// How to run a script with a `#!` line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Launch<'a> {
	/// In-engine ([`Resolved::SelfShell`](crate::bash::Resolved::SelfShell)):
	/// `name` is the shell's `argv[0]` (`sh`, `bash`, `zsh`), `args` the
	/// options before the script path.
	SelfShell {
		/// Shell name.
		name: &'a BStr,
		/// Options from the `#!` line.
		args: Vec<&'a BStr>,
	},
	/// Search `name` on `PATH` (`#!/usr/bin/env name …`, or any interpreter
	/// on Windows, see [`Launch::for_windows`]).
	Search {
		/// Program name.
		name: &'a BStr,
		/// Arguments from the `#!` line.
		args: Vec<&'a BStr>,
	},
	/// Run the interpreter at `path`.
	Path {
		/// Interpreter path.
		path: &'a BStr,
		/// The single argument from the `#!` line, if any.
		args: Vec<&'a BStr>,
	},
}

/// Parse the `#!` line at the start of `head` (the first bytes of a file;
/// only [`HEAD_LEN`] of them count). `None` without `#!` or interpreter.
///
/// A carriage return that ends the line is dropped; [`exec_interpreter`]
/// keeps it, as the kernel does.
pub fn parse(head: &[u8]) -> Option<Shebang<'_>> {
	let line = line(head)?;
	let (interp, rest) = split(line.strip_suffix(b"\r").unwrap_or(line))?;
	let rest = rest.trim_with(|c| c == ' ' || c == '\t');
	Some(Shebang {
		interpreter: interp.as_bstr(),
		arg:         (!rest.is_empty()).then(|| rest.as_bstr()),
	})
}

/// The `#!` interpreter `execve` looks up for a file starting with `head`.
///
/// It reads the first [`HEAD_LEN`] bytes of the file as Linux reads a script's
/// first line, a shorter file padded with NULs. The line is what follows `#!`
/// up to the first newline (a NUL before it hides it), or else to the end of
/// the head. The interpreter is its first word, which a blank or a
/// NUL ends, so unlike [`parse`] this keeps a carriage return that ends the
/// line right after it: `#!/bin/sh\r` names `/bin/sh\r`. A NUL before any word
/// leaves the name empty (`Some("")`), which `execve` refuses with `EACCES`.
///
/// `None` where the kernel refuses the file with `ENOEXEC`, and `execvp` runs
/// it with `/bin/sh`: without `#!`, with no word before a newline, and, with
/// no newline, with no first word that starts and ends within the head (the
/// last byte of the head can end a word, not start one).
pub fn exec_interpreter(head: &[u8]) -> Option<&BStr> {
	if !head.starts_with(b"#!") {
		return None;
	}
	let last = HEAD_LEN - 1;
	let mut buf = [0; HEAD_LEN];
	let len = head.len().min(HEAD_LEN);
	buf[..len].copy_from_slice(&head[..len]);
	let newline = buf
		.iter()
		.position(|&c| c == b'\n' || c == 0)
		.filter(|&at| buf[at] == b'\n');
	let mut end = if let Some(newline) = newline {
		newline
	} else {
		// With no newline the line runs to the last byte, and a word has to
		// end by it.
		let word = next_non_blank(&buf, 2, last)?;
		next_terminator(&buf, word, last)?;
		last
	};
	while is_blank(buf[end - 1]) {
		end -= 1;
	}
	let word = next_non_blank(&buf, 2, end).filter(|&word| word != end)?;
	let stop = next_terminator(&buf, word, end).unwrap_or(end);
	// The word holds no NUL, so it lies in `head`, not in the padding.
	Some(head[word..stop].as_bstr())
}

/// The `#!` line at the start of `head`, after `#!` and up to the newline;
/// only [`HEAD_LEN`] bytes count.
fn line(head: &[u8]) -> Option<&[u8]> {
	let line = head[..head.len().min(HEAD_LEN)].strip_prefix(b"#!")?;
	Some(line.find_byte(b'\n').map_or(line, |n| &line[..n]))
}

/// `line`'s first word (the blanks before it skipped) and the rest after it;
/// `None` when the line has no word.
fn split(line: &[u8]) -> Option<(&[u8], &[u8])> {
	let line = line.trim_start_with(|c| c == ' ' || c == '\t');
	let (word, rest) = line.split_at(line.find_byteset(b" \t").unwrap_or(line.len()));
	(!word.is_empty()).then_some((word, rest))
}

const fn is_blank(c: u8) -> bool {
	c == b' ' || c == b'\t'
}

/// The first index in `first..=last` of `buf` that holds no blank.
fn next_non_blank(buf: &[u8; HEAD_LEN], first: usize, last: usize) -> Option<usize> {
	(first..=last).find(|&at| !is_blank(buf[at]))
}

/// The first index in `first..=last` of `buf` that holds a blank or a NUL.
fn next_terminator(buf: &[u8; HEAD_LEN], first: usize, last: usize) -> Option<usize> {
	(first..=last).find(|&at| is_blank(buf[at]) || buf[at] == 0)
}

/// Last path component (either separator, so Windows paths work too).
fn basename(path: &[u8]) -> &[u8] {
	path.rfind_byteset(b"/\\").map_or(path, |i| &path[i + 1..])
}

/// Whether `name` (a bare command name, no directory) is a shell the engine
/// implements itself: `sh`, `bash` or `zsh`.
pub fn is_self_shell(name: &[u8]) -> bool {
	SELF_SHELLS.iter().any(|shell| shell.as_bytes() == name)
}

/// Whether `name` (a bare command name, no directory) is a POSIX shell the
/// engine falls back to running in-engine on Windows when `PATH` lacks it.
pub fn is_posix_shell_fallback(name: &[u8]) -> bool {
	POSIX_SHELL_FALLBACKS
		.iter()
		.any(|shell| shell.as_bytes() == name)
}

/// Whether `path` names a Windows-specific location (`//host/...`,
/// `/\host\...`, or an MSYS drive path `/c/...`, `/mnt/c/...`) rather than a
/// generic POSIX path like `/usr/bin/python3`.
pub fn is_windows_rooted_path(path: &[u8]) -> bool {
	path.starts_with(b"//") || path.starts_with(b"/\\") || omp_vfs::msys_drive(path).is_some()
}

/// Whether `path` is a generic POSIX path (`/usr/bin/env`, `/bin/bash`) or a
/// bare command name (`env`, `node`), as opposed to an explicit Windows, MSYS,
/// UNC, or relative path (`C:\...`, `/c/...`, `//host/...`, `./...`).
fn is_generic_interpreter_path(path: &[u8]) -> bool {
	(path.starts_with(b"/") && !is_windows_rooted_path(path))
		|| !path.iter().any(|b| b"/\\".contains(b))
}

/// Whether `name` is a POSIX environment variable identifier
/// (`[A-Za-z_][A-Za-z0-9_]*`).
fn is_env_ident(name: &[u8]) -> bool {
	let Some((&first, rest)) = name.split_first() else {
		return false;
	};
	(first.is_ascii_alphabetic() || first == b'_')
		&& rest.iter().all(|&b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Whether `arg` contains GNU `env -S` metacharacters (quoting, backslash
/// escapes, `$` expansion, or `#` comments) that whitespace splitting cannot
/// interpret faithfully.
fn has_env_s_special(arg: &[u8]) -> bool {
	arg.iter()
		.any(|&b| matches!(b, b'\'' | b'"' | b'\\' | b'$' | b'#'))
}

impl<'a> Shebang<'a> {
	/// How to run the script.
	pub fn launch(&self) -> Launch<'a> {
		if is_generic_interpreter_path(self.interpreter) {
			let base = basename(self.interpreter);
			if base == b"env" {
				let mut split_special = false;
				let mut words: Vec<&'a BStr> = self.arg.map_or_else(Vec::new, |a| {
					let bytes = a.as_bytes();
					let rest = if let Some(rest) = bytes.strip_prefix(b"-S") {
						split_special = has_env_s_special(rest);
						rest
					} else {
						bytes
					};
					// ASCII blanks (bstr's Unicode `fields` would link its
					// whitespace DFA into every shell).
					rest
						.split(u8::is_ascii_whitespace)
						.filter(|w| !w.is_empty())
						.map(BStr::new)
						.collect()
				});
				if !split_special
					&& !words.is_empty()
					&& !words[0].starts_with(b"-")
					&& !words[0].contains(&b'=')
				{
					let name = words.remove(0);
					return if is_self_shell(name) {
						Launch::SelfShell { name, args: words }
					} else {
						Launch::Search { name, args: words }
					};
				}
			} else if is_self_shell(base) {
				return Launch::SelfShell {
					name: base.as_bstr(),
					args: self.arg.into_iter().collect(),
				};
			}
		}
		Launch::Path { path: self.interpreter, args: self.arg.into_iter().collect() }
	}

	/// Recognize a literal `env -S VAR=val ... <shell> [flags]` line whose
	/// target is an in-engine or POSIX fallback shell.
	///
	/// Rejects explicit Windows/MSYS/UNC/relative `env` paths and anything
	/// that requires full GNU `env -S` parsing (quoting, backslash escapes,
	/// `$` expansion, `#` comments, `env` options like `-i` or `-u`, missing
	/// commands, non-shell commands, or shell options that take an operand
	/// such as `-c` or `-o`).
	pub fn env_shell(&self) -> Option<EnvShell<'a>> {
		if !is_generic_interpreter_path(self.interpreter) || basename(self.interpreter) != b"env" {
			return None;
		}
		let rest = self.arg?.as_bytes().strip_prefix(b"-S")?;
		if has_env_s_special(rest) {
			return None;
		}
		let mut words = rest
			.split(u8::is_ascii_whitespace)
			.filter(|w| !w.is_empty());
		let mut assigns = Vec::new();
		let mut shell = None;
		for word in &mut words {
			if word.starts_with(b"-") {
				return None;
			}
			if let Some(eq) = word.iter().position(|&b| b == b'=') {
				let (key, val) = (&word[..eq], &word[eq + 1..]);
				if !is_env_ident(key) {
					return None;
				}
				assigns.push((key.as_bstr(), val.as_bstr()));
			} else {
				shell = Some(word);
				break;
			}
		}
		let shell = shell?;
		if assigns.is_empty() || (!is_self_shell(shell) && !is_posix_shell_fallback(shell)) {
			return None;
		}
		// Remaining words may only be simple shell flags (no `-c`, `-o`,
		// `--long`, or positional operands; `--` is only allowed at the end).
		let mut args = Vec::new();
		let mut saw_end = false;
		for flag in words {
			if saw_end {
				return None;
			}
			if flag == b"--" {
				saw_end = true;
				args.push(flag.as_bstr());
				continue;
			}
			if !flag.starts_with(b"-") || flag.len() < 2 || flag.starts_with(b"--") {
				return None;
			}
			if flag[1..].iter().any(|&c| matches!(c, b'c' | b'o')) {
				return None;
			}
			args.push(flag.as_bstr());
		}
		Some(EnvShell { shell: shell.as_bstr(), args, assigns })
	}
}

impl Launch<'_> {
	/// Windows has no `/usr/bin/python3`: an absolute POSIX interpreter path
	/// (also one `env` is given) becomes a `PATH` search for its basename
	/// (`python3`, resolved with `PATHEXT`). So does a bare name (`#!node`), as
	/// in Git Bash. Explicit Windows paths (`C:\...`, `/c/...`, `/mnt/c/...`,
	/// `//server/share/...`) and relative paths are unchanged.
	pub fn for_windows(self) -> Self {
		match self {
			Self::Path { path, args } | Self::Search { name: path, args }
				if is_generic_interpreter_path(path) =>
			{
				Self::Search { name: basename(path).as_bstr(), args }
			},
			other => other,
		}
	}

	/// The argument vector that runs `script` with `script_args`: the
	/// interpreter (or shell, or program name), the `#!` arguments, the script
	/// path, then the script's own arguments.
	pub fn argv(&self, script: &BStr, script_args: &[BString]) -> Vec<BString> {
		let (head, args) = match self {
			Self::SelfShell { name, args } | Self::Search { name, args } => (*name, args),
			Self::Path { path, args } => (*path, args),
		};
		let mut argv = Vec::with_capacity(2 + args.len() + script_args.len());
		argv.push(BString::from(head.as_bytes()));
		argv.extend(args.iter().map(|a| BString::from(a.as_bytes())));
		argv.push(BString::from(script.as_bytes()));
		argv.extend(script_args.iter().cloned());
		argv
	}
}

/// The `#!` line of the file at `path`, owned. `Ok(None)` when the file has
/// none.
pub fn read(path: &Path) -> io::Result<Option<OwnedShebang>> {
	let mut head = [0u8; HEAD_LEN];
	let n = read_head(path, &mut head)?;
	Ok(parse(&head[..n]).map(|s| OwnedShebang {
		interpreter: BString::from(s.interpreter.as_bytes()),
		arg:         s.arg.map(|a| BString::from(a.as_bytes())),
	}))
}

/// Whether the file at `path` starts with `#!` (Windows `test -x`).
pub fn has_shebang(path: &Path) -> bool {
	let mut head = [0u8; 2];
	read_head(path, &mut head).is_ok_and(|n| n == 2 && head == *b"#!")
}

/// Read the first bytes of the file at `path` into `buf`, as many as fit or
/// the file has; their count.
pub fn read_head(path: &Path, buf: &mut [u8]) -> io::Result<usize> {
	let mut f = fs::File::open(path)?;
	let mut n = 0;
	while n < buf.len() {
		match f.read(&mut buf[n..]) {
			Ok(0) => break,
			Ok(m) => n += m,
			Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
			Err(e) => return Err(e),
		}
	}
	Ok(n)
}

/// An owned [`Shebang`] (from [`read`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct OwnedShebang {
	/// Interpreter path as written.
	pub interpreter: BString,
	/// The rest of the line, trimmed.
	pub arg:         Option<BString>,
}

impl OwnedShebang {
	/// Borrow as a [`Shebang`].
	pub fn as_shebang(&self) -> Shebang<'_> {
		Shebang {
			interpreter: self.interpreter.as_bstr(),
			arg:         self.arg.as_ref().map(|a| a.as_bstr()),
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn launch(head: &str) -> Option<Launch<'_>> {
		parse(head.as_bytes()).map(|s| s.launch())
	}

	fn b(s: &str) -> &BStr {
		s.as_bytes().as_bstr()
	}

	#[test]
	fn lines_parse_like_binfmt_script() {
		assert_eq!(
			parse(b"#! /usr/bin/python3  -u -x \r\nprint()"),
			Some(Shebang { interpreter: b("/usr/bin/python3"), arg: Some(b("-u -x")) }),
			"blanks skipped, the rest is one argument, CR stripped"
		);
		assert_eq!(parse(b"#!/bin/sh"), Some(Shebang { interpreter: b("/bin/sh"), arg: None }));
		assert_eq!(parse(b"#!\n"), None);
		assert_eq!(parse(b"#!   \t\n"), None);
		assert_eq!(parse(b"# !/bin/sh\n"), None);
		assert_eq!(parse(b"echo hi\n"), None);
		let mut long = b"#!/bin/".to_vec();
		long.extend(std::iter::repeat_n(b'x', 400));
		assert_eq!(parse(&long).unwrap().interpreter.len(), HEAD_LEN - 2, "truncated at HEAD_LEN");
	}

	#[test]
	fn the_execve_interpreter_ends_at_a_blank_or_a_nul() {
		assert_eq!(exec_interpreter(b"#!/bin/sh -e\nx"), Some(b("/bin/sh")));
		assert_eq!(exec_interpreter(b"#!/bin/sh\r\nx"), Some(b("/bin/sh\r")), "a CR stays");
		assert_eq!(exec_interpreter(b"#!/missing\0suffix\nx"), Some(b("/missing")));
		assert_eq!(exec_interpreter(b"#! \t/bin/sh \0suffix\nx"), Some(b("/bin/sh")));
		assert_eq!(exec_interpreter(b"#!/bin/sh\r\0suffix\nx"), Some(b("/bin/sh\r")));
		assert_eq!(exec_interpreter(b"#!\0/bin/sh\nx"), Some(b("")), "a NUL before a word: empty");
		assert_eq!(exec_interpreter(b"#! \0/bin/sh\nx"), Some(b("")));
		assert_eq!(exec_interpreter(b"#!\n\0x"), None, "a NUL after the line is not in it");
	}

	#[test]
	fn the_end_of_a_short_file_ends_the_execve_interpreter_like_a_nul() {
		assert_eq!(exec_interpreter(b"#!"), Some(b("")));
		assert_eq!(exec_interpreter(b"#!  "), Some(b("")));
		assert_eq!(exec_interpreter(b"#!\t"), Some(b("")));
		assert_eq!(exec_interpreter(b"#!/bin/sh"), Some(b("/bin/sh")));
		assert_eq!(exec_interpreter(b"#!\n"), None, "a newline ends the line before any name");
		assert_eq!(exec_interpreter(b"#!  \nx"), None);
		let mut head = b"#!".to_vec();
		head.resize(HEAD_LEN - 2, b' ');
		assert_eq!(exec_interpreter(&head), Some(b("")), "254 bytes");
		head.push(b' ');
		assert_eq!(exec_interpreter(&head), None, "255 bytes");
	}

	#[test]
	fn a_carriage_return_is_part_of_the_execve_interpreter_where_nothing_else_names_one() {
		assert_eq!(exec_interpreter(b"#!\r"), Some(b("\r")));
		assert_eq!(exec_interpreter(b"#!\r\nx"), Some(b("\r")));
		assert_eq!(exec_interpreter(b"#!\r  "), Some(b("\r")));
		assert_eq!(exec_interpreter(b"#!  \r"), Some(b("\r")));
		assert_eq!(exec_interpreter(b"#!/x\r"), Some(b("/x\r")));
		assert_eq!(exec_interpreter(b"#!/x\r\nx"), Some(b("/x\r")));
	}

	#[test]
	fn a_nul_in_the_last_byte_of_the_head_ends_no_name() {
		let mut head = b"#!".to_vec();
		head.resize(HEAD_LEN - 1, b' ');
		head.push(0);
		assert_eq!(exec_interpreter(&head), None, "blanks, then a NUL as the 256th byte");
		head.truncate(HEAD_LEN - 1);
		head[2] = b'\t';
		head.push(0);
		assert_eq!(exec_interpreter(&head), None, "a tab first");
		head.extend(b"y");
		assert_eq!(exec_interpreter(&head), None, "more bytes after the head");
		head.truncate(HEAD_LEN - 1);
		head.push(b'\n');
		assert_eq!(exec_interpreter(&head), None, "a newline in place of the NUL");
		let mut head = b"#!".to_vec();
		head.resize(HEAD_LEN - 2, b' ');
		head.push(0);
		assert_eq!(exec_interpreter(&head), Some(b("")), "a NUL as the 255th byte");
		head.push(b'y');
		assert_eq!(exec_interpreter(&head), Some(b("")), "the same, in a head of 256 bytes");
		let mut head = b"#!".to_vec();
		head.resize(HEAD_LEN - 2, b' ');
		head.extend(b"x\0");
		assert_eq!(exec_interpreter(&head), Some(b("x")), "a name before the NUL");
		let mut head = b"#!".to_vec();
		head.resize(HEAD_LEN - 2, b' ');
		head.extend(b"\0\n");
		assert_eq!(exec_interpreter(&head), Some(b("")), "a newline after the NUL, in the head");
	}

	#[test]
	fn shells_run_in_engine_directly_or_through_env() {
		assert_eq!(launch("#!/bin/sh\n"), Some(Launch::SelfShell { name: b("sh"), args: vec![] }));
		assert_eq!(
			launch("#!/usr/local/bin/bash -e\n"),
			Some(Launch::SelfShell { name: b("bash"), args: vec![b("-e")] })
		);
		assert_eq!(
			launch("#!/usr/bin/env bash\n"),
			Some(Launch::SelfShell { name: b("bash"), args: vec![] })
		);
		assert_eq!(
			launch("#!/usr/bin/env -S zsh -f\n"),
			Some(Launch::SelfShell { name: b("zsh"), args: vec![b("-f")] })
		);
		assert_eq!(
			launch("#!/usr/bin/env bash -eu\n"),
			Some(Launch::SelfShell { name: b("bash"), args: vec![b("-eu")] })
		);
	}

	#[test]
	fn other_interpreters_are_searched_or_run_by_path() {
		assert_eq!(
			launch("#!/usr/bin/env python3\n"),
			Some(Launch::Search { name: b("python3"), args: vec![] })
		);
		assert_eq!(
			launch("#!/usr/bin/python3 -u\n"),
			Some(Launch::Path { path: b("/usr/bin/python3"), args: vec![b("-u")] })
		);
		assert_eq!(
			launch("#!/usr/bin/env FOO=1 node\n"),
			Some(Launch::Path { path: b("/usr/bin/env"), args: vec![b("FOO=1 node")] }),
			"env with assignments runs env itself"
		);
		assert_eq!(
			launch("#!/bin/bashful\n"),
			Some(Launch::Path { path: b("/bin/bashful"), args: vec![] })
		);
	}

	#[test]
	fn windows_searches_posix_interpreter_paths_by_basename() {
		let l = launch("#!/usr/bin/python3 -u\n").unwrap().for_windows();
		assert_eq!(l, Launch::Search { name: b("python3"), args: vec![b("-u")] });
		let l = launch("#!/usr/bin/env /opt/python3\n")
			.unwrap()
			.for_windows();
		assert_eq!(l, Launch::Search { name: b("python3"), args: vec![] });
		let l = launch("#!/usr/bin/env ./py/python.exe -u\n")
			.unwrap()
			.for_windows();
		assert_eq!(l, Launch::Search { name: b("./py/python.exe"), args: vec![b("-u")] });
		let l = launch("#!node -u\n").unwrap().for_windows();
		assert_eq!(l, Launch::Search { name: b("node"), args: vec![b("-u")] });
		let l = launch("#!C:\\Python\\python.exe\n").unwrap().for_windows();
		assert_eq!(l, Launch::Path { path: b("C:\\Python\\python.exe"), args: vec![] });
		assert_eq!(l.argv(b("s.py"), &[BString::from("a")]), vec![
			BString::from("C:\\Python\\python.exe"),
			BString::from("s.py"),
			BString::from("a")
		]);
		// Explicit Windows-rooted spellings (MSYS drive, UNC, drive letter,
		// relative) stay exact paths even when their basename is `env` or
		// `bash`.
		for explicit in [
			"#!/c/missing/dash\n",
			"#!/mnt/c/missing/python.exe\n",
			"#!//server/share/dash\n",
			"#!/\\server\\share\\dash\n",
			"#!/c/missing/env node\n",
			"#!//server/share/env node\n",
			"#!C:/missing/bash\n",
			"#!./missing/env node\n",
		] {
			let l = launch(explicit).unwrap().for_windows();
			assert!(matches!(l, Launch::Path { .. }), "{explicit:?}: {l:?}");
		}
	}

	#[test]
	fn env_s_special_syntax_defers_to_real_env_and_env_shell_parses_boundaries() {
		// Attached `-S<cmd>` matches spaced `-S <cmd>`.
		assert_eq!(
			launch("#!/usr/bin/env -Sbash -e\n"),
			Some(Launch::SelfShell { name: b("bash"), args: vec![b("-e")] })
		);
		assert_eq!(
			launch("#!/usr/bin/env -Snode --test\n"),
			Some(Launch::Search { name: b("node"), args: vec![b("--test")] })
		);
		// Quoted arguments, comments, escapes and expansions after `env -S`
		// stay `Launch::Path { /usr/bin/env }` so real `env` parses them.
		for line in [
			"#!/usr/bin/env -S node --title=\"hello world\"\n",
			"#!/usr/bin/env -Snode --title=\"hello world\"\n",
			"#!/usr/bin/env -S node 'a b'\n",
			"#!/usr/bin/env -S node # comment\n",
			"#!/usr/bin/env -S node $ARG\n",
			"#!/usr/bin/env -S node a\\ b\n",
		] {
			let arg = line.trim_end().strip_prefix("#!/usr/bin/env ").unwrap();
			assert_eq!(
				launch(line),
				Some(Launch::Path { path: b("/usr/bin/env"), args: vec![b(arg)] }),
				"{line:?}"
			);
		}

		assert_eq!(
			parse(b"#!/usr/bin/env -S FOO=1 BAR=a=b EMPTY= bash -eu --\n")
				.unwrap()
				.env_shell(),
			Some(EnvShell {
				shell:   b("bash"),
				args:    vec![b("-eu"), b("--")],
				assigns: vec![(b("FOO"), b("1")), (b("BAR"), b("a=b")), (b("EMPTY"), b(""))],
			})
		);
		assert_eq!(
			parse(b"#!/usr/bin/env -S FOO=1 dash\n")
				.unwrap()
				.env_shell(),
			Some(EnvShell { shell: b("dash"), args: vec![], assigns: vec![(b("FOO"), b("1"))] })
		);
		for rejected in [
			"#!/usr/bin/env FOO=1 bash\n",
			"#!/usr/bin/env -S FOO=1\n",
			"#!/usr/bin/env -S -i FOO=1 bash\n",
			"#!/usr/bin/env -S FOO=\"a b\" bash\n",
			"#!/usr/bin/env -S FOO='a b' bash\n",
			"#!/usr/bin/env -S FOO=$BAR bash\n",
			"#!/usr/bin/env -S FOO=a\\ b bash\n",
			"#!/usr/bin/env -S FOO=1 # comment\n",
			"#!/usr/bin/env -S 1BAD=1 bash\n",
			"#!/usr/bin/env -S FOO=1 node\n",
			"#!/usr/bin/env -S FOO=1 bash -c echo\n",
			"#!/usr/bin/env -S FOO=1 bash -o errexit\n",
			"#!/usr/bin/env -S FOO=1 bash other.sh\n",
			"#!/usr/bin/env -S FOO=1 bash -- other.sh\n",
		] {
			assert_eq!(parse(rejected.as_bytes()).unwrap().env_shell(), None, "{rejected:?}");
		}
	}

	#[test]
	fn reading_a_file_head() {
		let dir = std::env::temp_dir().join(format!("obash-shebang-{}", std::process::id()));
		fs::create_dir_all(&dir).unwrap();
		let script = dir.join("s");
		fs::write(&script, b"#!/usr/bin/env bash\necho hi\n").unwrap();
		let owned = read(&script).unwrap().unwrap();
		assert_eq!(owned.as_shebang().launch(), Launch::SelfShell { name: b("bash"), args: vec![] });
		assert!(has_shebang(&script));
		fs::write(&script, b"#").unwrap();
		assert!(!has_shebang(&script));
		assert_eq!(read(&script).unwrap(), None);
		fs::remove_dir_all(&dir).unwrap();
	}
}
