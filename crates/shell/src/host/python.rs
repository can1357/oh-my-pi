//! The agent's `PYTHONUNBUFFERED`, for the Python programs a command runs
//! directly.
//!
//! Python block-buffers standard output into a pipe, so what a program prints
//! reaches the command's preview in 8 KiB pieces, or when it exits. The
//! agent's environment sets `PYTHONUNBUFFERED` to [`OURS`]
//! (`packages/coding-agent/src/exec/non-interactive-env.ts`). A launch keeps
//! that value only when its program is a Python launcher
//! ([`launches_python`]); every other launch goes without it. The Python
//! hooks drop it from a launched interpreter's own environment (the touch
//! hook's `sitecustomize.py`, a warm spare's `boot.py`), so the processes the
//! program starts inherit nothing. Any other value, such as a command's own
//! `PYTHONUNBUFFERED=1`, passes untouched, and after `unset` there is nothing
//! to pass.

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt as _;
use std::{fs, io::Read as _};

use bstr::ByteSlice;

use crate::bash::EnvView;

const NAME: &[u8] = b"PYTHONUNBUFFERED";

/// The agent's value; `1` is what a command sets itself.
const OURS: &[u8] = b"2";

/// The environment to launch `path` with instead of `env`: `env` without the
/// agent's `PYTHONUNBUFFERED` when `path` is no Python launcher. `None`
/// launches with `env`.
pub(super) fn scoped_env(path: &[u8], env: &EnvView) -> Option<EnvView> {
	if env.get(NAME)? != OURS || launches_python(path) {
		return None;
	}
	let kept = env
		.iter()
		.filter(|&(name, _)| name != NAME)
		.map(|(name, value)| (name.to_owned(), value.to_owned()))
		.collect();
	Some(EnvView::new(kept))
}

/// Whether the program at `path` is a Python launcher: named like one
/// ([`launcher_name`]), or a script whose `#!` line runs one.
fn launches_python(path: &[u8]) -> bool {
	launcher_name(basename(path)) || script_runs_python(path)
}

/// `python`, `python3`, `python3.13t`, `pypy3`, `py`, `uv` or `uvx`, with or
/// without `.exe`.
fn launcher_name(name: &[u8]) -> bool {
	let name = match name.split_last_chunk::<4>() {
		Some((stem, ext)) if ext.eq_ignore_ascii_case(b".exe") => stem,
		_ => name,
	};
	if matches!(name, b"uv" | b"uvx") {
		return true;
	}
	let Some(version) = [&b"python"[..], b"pypy", b"py"]
		.into_iter()
		.find_map(|stem| name.strip_prefix(stem))
	else {
		return false;
	};
	// A version (`3`, `3.13`), free-threaded builds with a `t`.
	let version = version
		.strip_suffix(b"t")
		.filter(|v| !v.is_empty())
		.unwrap_or(version);
	version.is_empty()
		|| (version.first().is_some_and(u8::is_ascii_digit)
			&& version.iter().all(|&b| b.is_ascii_digit() || b == b'.'))
}

/// Whether `path` is a script whose `#!` line runs a Python launcher, itself
/// (`#!/opt/venv/bin/python3`) or through `env` (`#!/usr/bin/env python3`,
/// `#!/usr/bin/env -S uv run --script`).
fn script_runs_python(path: &[u8]) -> bool {
	let Ok(path) = path.to_path() else {
		return false;
	};
	let mut options = fs::File::options();
	options.read(true);
	// A FIFO named as the program must not stall the launch.
	#[cfg(unix)]
	options.custom_flags(libc::O_NONBLOCK);
	let Ok(mut file) = options.open(path) else {
		return false;
	};
	// The kernel reads no more of a `#!` line either.
	let mut head = [0; 256];
	let Ok(len) = file.read(&mut head) else {
		return false;
	};
	let Some(line) = head[..len].strip_prefix(b"#!") else {
		return false;
	};
	let line = line.split(|&b| b == b'\n').next().unwrap_or_default();
	let mut words = line
		.split(u8::is_ascii_whitespace)
		.filter(|word| !word.is_empty());
	let Some(interpreter) = words.next() else {
		return false;
	};
	let program = if basename(interpreter) == b"env" {
		// `env [-S] [-i] [NAME=VALUE]... program [args]`
		words.find(|word| !word.starts_with(b"-") && !word.contains(&b'='))
	} else {
		Some(interpreter)
	};
	program.is_some_and(|program| launcher_name(basename(program)))
}

fn basename(path: &[u8]) -> &[u8] {
	path
		.rsplit(|&b| b == b'/' || (cfg!(windows) && b == b'\\'))
		.next()
		.unwrap_or(path)
}

#[cfg(test)]
mod tests {
	use bstr::{BStr, BString};

	use super::*;

	#[test]
	fn names_python_launchers_and_nothing_else() {
		for name in [
			"python",
			"python3",
			"python3.12",
			"python3.13t",
			"python2.7",
			"pypy3",
			"py",
			"py3",
			"uv",
			"uvx",
			"python.exe",
			"py.EXE",
		] {
			assert!(launcher_name(name.as_bytes()), "{name}");
		}
		for name in ["pyright", "pythonw", "pyt", "python3-config", "uvicorn", "pip", ".exe"] {
			assert!(!launcher_name(name.as_bytes()), "{name}");
		}
	}

	#[test]
	fn reads_the_launcher_a_script_names() {
		let dir = tempfile::tempdir().unwrap();
		let cases: [(&str, &[u8], bool); 7] = [
			("venv", b"#!/opt/venv/bin/python3.12\r\nimport sys\n", true),
			("env", b"#!/usr/bin/env python3\n", true),
			("uv-script", b"#!/usr/bin/env -S uv run --script\n# /// script\n", true),
			("assigned", b"#!/usr/bin/env PYTHONPATH=src python\n", true),
			("shell", b"#!/bin/sh\nexec python3 \"$@\"\n", false),
			("node", b"#!/usr/bin/env node\n", false),
			("binary", b"\x7fELF\x02\x01\x01python3", false),
		];
		for (name, text, python) in cases {
			let path = dir.path().join(name);
			fs::write(&path, text).unwrap();
			let path = path.into_os_string().into_encoded_bytes();
			assert_eq!(launches_python(&path), python, "{name}");
		}
		assert!(!launches_python(dir.path().as_os_str().as_encoded_bytes()), "a directory");
	}

	#[test]
	fn only_the_agents_value_leaves_other_programs() {
		let env = |value: &str| {
			EnvView::new(vec![
				(BString::from("PATH"), BString::from("/bin")),
				(BString::from(NAME), BString::from(value)),
			])
		};
		let ours = env("2");
		let stripped = scoped_env(b"/usr/bin/git", &ours).expect("git goes without it");
		assert_eq!(stripped.get(NAME), None);
		assert_eq!(stripped.get(b"PATH"), Some(BStr::new("/bin")));
		assert_eq!(scoped_env(b"/usr/bin/python3", &ours), None, "a launcher keeps it");
		assert_eq!(scoped_env(b"/usr/bin/git", &env("1")), None, "a command's own value passes");
	}
}
