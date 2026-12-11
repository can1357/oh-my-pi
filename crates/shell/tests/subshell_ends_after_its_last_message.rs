//! Fatal expansion errors in subshells, command substitutions, background
//! jobs and pipeline stages must finish with their diagnostics and status
//! intact on pipe, socket and terminal stderr. The VM's ended_subshell_output
//! tests force real socket backpressure; these exercise the obash CLI and
//! each real stdio kind. Ordinary output is the unchanged control.

#![cfg(unix)]

mod obash_support;

use std::{
	fs::File,
	io::{self, Read},
	os::{
		fd::OwnedFd,
		unix::{net::UnixStream, process::CommandExt as _},
	},
	process::{Output, Stdio},
	thread::{self, JoinHandle},
};

use obash_support::{LIMIT, finish, obash};

#[derive(Clone, Copy, Debug)]
enum Stderr {
	Pipe,
	Socket,
	Terminal,
}

const STDERRS: [Stderr; 3] = [Stderr::Pipe, Stderr::Socket, Stderr::Terminal];

/// `(id, script, stdout, stderr)` cases invoked by `-c` under the name `bash`,
/// each exiting 0. In background vprocs (`bg-fn`, `bg-fn-eval`), `stop_flow`
/// exits 1 on fatal expansion errors; all six fatal forms must settle their
/// stderr and finish without hanging across pipe, socket, and terminal.
const FATAL: &[(&str, &str, &str, &str)] = &[
	("subshell", "( : ${x:?u} ); echo \"st=$?\"", "st=1\n", "bash: line 1: x: u\n"),
	("substitution", "v=$(: ${x:?u}); echo \"st=$?\"", "st=1\n", "bash: line 1: x: u\n"),
	("background", "( : ${x:?u} ) & wait $!; echo \"st=$?\"", "st=1\n", "bash: line 1: x: u\n"),
	("stage", ": ${x:?u} | cat; echo \"st=$?\"", "st=0\n", "bash: line 1: x: u\n"),
	("bg-fn", "f() { echo ${x:?u}; }; f & wait $!; echo \"s=$?\"", "s=1\n", "bash: line 1: x: u\n"),
	(
		"bg-fn-eval",
		"f() { eval 'echo ${x:?u}'; }; f & wait $!; echo \"s=$?\"",
		"s=1\n",
		"bash: line 1: x: u\n",
	),
];

/// A terminal master reports EIO on Linux once its last slave closes;
/// other read errors must not hide missing diagnostic bytes.
fn drain(mut from: File, terminal: bool) -> JoinHandle<Vec<u8>> {
	thread::spawn(move || {
		let mut bytes = Vec::new();
		let mut buf = [0; 4096];
		loop {
			match from.read(&mut buf) {
				Ok(0) => return bytes,
				Ok(n) => bytes.extend_from_slice(&buf[..n]),
				Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
				Err(e) if terminal && e.raw_os_error() == Some(libc::EIO) => return bytes,
				Err(e) => panic!("reading stderr: {e}"),
			}
		}
	})
}

/// Use the hermetic process helper's deadline and process-group cleanup.
fn run(script: &str, stderr: Stderr) -> Output {
	let mut cmd = obash();
	cmd.arg0("bash").arg("-c").arg(script);
	let err = match stderr {
		Stderr::Pipe => None,
		Stderr::Socket => {
			let (ours, theirs) = UnixStream::pair().unwrap();
			cmd.stderr(Stdio::from(OwnedFd::from(theirs)));
			Some(drain(File::from(OwnedFd::from(ours)), false))
		},
		Stderr::Terminal => {
			let (master, slave, _) = omp_shell::sys::tty::open_pty(None).unwrap();
			cmd.stderr(Stdio::from(slave));
			Some(drain(File::from(master), true))
		},
	};
	let child = cmd.spawn().unwrap();
	// Close the parent's copy so the reader sees EOF when the child exits.
	drop(cmd);
	let mut out = finish(child, LIMIT);
	if let Some(err) = err {
		let bytes = err.join().unwrap();
		out.stderr = if matches!(stderr, Stderr::Terminal) {
			// Terminal output processing maps LF to CRLF.
			String::from_utf8(bytes)
				.unwrap()
				.replace("\r\n", "\n")
				.into_bytes()
		} else {
			bytes
		};
	}
	out
}

fn check(rows: &[(&str, &str, &str, &str)]) {
	for &(id, script, out, err) in rows {
		for stderr in STDERRS {
			let got = run(script, stderr);
			assert_eq!(
				(got.status.code(), got.stdout.as_slice(), got.stderr.as_slice()),
				(Some(0), out.as_bytes(), err.as_bytes()),
				"{id} ({stderr:?}): `{script}`"
			);
		}
	}
}

#[test]
fn a_fatal_error_that_ends_a_subshell_ends_it_whatever_its_stderr() {
	check(FATAL);
}

#[test]
fn a_subshells_write_that_is_not_its_last_op_ends_it_whatever_its_stderr() {
	check(&[("echo", "( echo e >&2 ); echo \"st=$?\"", "st=0\n", "e\n")]);
}
