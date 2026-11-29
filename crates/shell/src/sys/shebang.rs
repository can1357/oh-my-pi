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
/// Linux splits the `#!` line on blanks only, so unlike [`parse`] this keeps
/// a carriage return that ends the line right after the interpreter:
/// `#!/bin/sh\r` names `/bin/sh\r`. A NUL ends the name as a blank does, and a
/// NUL before any word leaves it empty (`Some("")`), which `execve` refuses
/// with `EACCES`. The end of a `head` of fewer than 255 bytes with no newline
/// ends the line like a NUL: on Linux 6.12, `#!` alone, or `#!` and blanks,
/// fails with `EACCES` below 255 bytes, where a newline, or 255 bytes or
/// more, gives `ENOEXEC`. With no newline in a `head` of [`HEAD_LEN`] bytes,
/// the kernel takes the last byte as a terminator, never as part of a name, and
/// trims the blanks before it: blanks alone up to a NUL there name nothing
/// (`ENOEXEC`, `None`), where a NUL earlier leaves the name empty. `None`
/// without `#!` or interpreter.
pub fn exec_interpreter(head: &[u8]) -> Option<&BStr> {
	let line = line(head)?;
	let ended = line.find_byte(0).or_else(|| {
		let ends_short = head.len() < HEAD_LEN - 1 && !head.contains(&b'\n');
		ends_short.then_some(line.len())
	});
	let Some(end) = ended else {
		return split(line).map(|(interp, _)| interp.as_bstr());
	};
	let name = split(&line[..end]);
	if name.is_none() && end + 3 == HEAD_LEN && head.len() >= HEAD_LEN && !head.contains(&b'\n') {
		return None;
	}
	Some(name.map_or_else(|| BStr::new(""), |(interp, _)| interp.as_bstr()))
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

/// Whether the Linux kernel takes the `#!` interpreter of a file starting
/// with `head` as cut short.
///
/// The kernel reads the `#!` line from the first [`HEAD_LEN`] bytes of the
/// file only (execve(2)). The interpreter is cut short when the file has at
/// least [`HEAD_LEN`] bytes, with no newline in the first [`HEAD_LEN`], and no
/// blank or NUL from the interpreter's first byte to the last of them.
/// `execve` then refuses the file, and `execvp` runs it with `/bin/sh`: on
/// Linux 6.12 such a file ran under `/bin/sh`.
pub fn interpreter_cut(head: &[u8]) -> bool {
	let Some(line) = head.get(2..HEAD_LEN).filter(|_| head.starts_with(b"#!")) else {
		return false;
	};
	let Some(start) = line.iter().position(|&c| c != b' ' && c != b'\t') else {
		return false;
	};
	!line.contains(&b'\n') && !line[start..].iter().any(|&c| matches!(c, b' ' | b'\t' | 0))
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

impl<'a> Shebang<'a> {
	/// How to run the script.
	pub fn launch(&self) -> Launch<'a> {
		let base = basename(self.interpreter);
		if base == b"env" {
			let mut words: Vec<&'a BStr> = self.arg.map_or_else(Vec::new, |a| {
				// ASCII blanks (bstr's Unicode `fields` would link its
				// whitespace DFA into every shell).
				a.split(u8::is_ascii_whitespace)
					.filter(|w| !w.is_empty())
					.map(BStr::new)
					.collect()
			});
			if words.first().is_some_and(|w| *w == "-S") {
				words.remove(0);
			}
			if !words.is_empty() && !words[0].starts_with(b"-") && !words[0].contains(&b'=') {
				let name = words.remove(0);
				return if is_self_shell(name) {
					Launch::SelfShell { name, args: words }
				} else {
					Launch::Search { name, args: words }
				};
			}
		} else if is_self_shell(base) {
			return Launch::SelfShell { name: base.as_bstr(), args: self.arg.into_iter().collect() };
		}
		Launch::Path { path: self.interpreter, args: self.arg.into_iter().collect() }
	}
}

impl Launch<'_> {
	/// Windows has no `/usr/bin/python3`: an absolute POSIX interpreter path
	/// becomes a `PATH` search for its basename (`python3`, resolved with
	/// `PATHEXT`). Other launches are unchanged.
	pub fn for_windows(self) -> Self {
		match self {
			Self::Path { path, args } if path.starts_with(b"/") => {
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
		let l = launch("#!C:\\Python\\python.exe\n").unwrap().for_windows();
		assert_eq!(l, Launch::Path { path: b("C:\\Python\\python.exe"), args: vec![] });
		assert_eq!(l.argv(b("s.py"), &[BString::from("a")]), vec![
			BString::from("C:\\Python\\python.exe"),
			BString::from("s.py"),
			BString::from("a")
		]);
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
