//! pi's extras that run command lines (`env`, `ifne`, `xargs`, `find
//! -exec`): the utility runs on the session's runtime like any extra
//! ([`crate::extras`]), and its [`CommandRunner`] hands each command to the
//! driver, which runs it in a subshell of the caller.
//!
//! As in pi, a command is looked up before it runs, so the utility reports
//! a missing or unexecutable command in its own words (`xargs: nope: No such
//! file or directory`, status 127): a builtin (an engine intrinsic, a tool or
//! an extra) runs through `command`, so shell functions never run, as in
//! pi's earlier shell; any other name is searched on the
//! command's own `PATH` (with environment changes applied; the C library's
//! default path without one) and runs by absolute path through `exec -a`, so
//! the program sees the name it was asked for. A command line
//! ([`ShellCommand::line`]: `awk`'s `system()` and pipes) is not looked up:
//! its source runs verbatim in the subshell, with no positional parameters,
//! so pi's builtins and `scheme://` paths work in it and a missing command is
//! the shell's own diagnostic and status 127. Environment changes (`env -i`,
//! `-u`, `NAME=VALUE`) apply in the subshell: before the command, in order,
//! except behind a single external program, which `exec`s the subshell that
//! already carries them at its fork — so `env FOO=1 server &` is known by
//! the server's OS pid, like `nohup server &` (`env -i` needs its masking
//! commands, and a backgrounded call of that shape keeps its virtual pid).
//!
//! The subshell's stdin is what the utility asks for (the null device by
//! default; `env`'s own stdin is the caller's fd 0). Stdout is the caller's
//! unless the utility overrides it, and stderr is always inherited.
//! Each subshell carries the call's lineage label, so a signal to
//! the utility's job reaches its commands too. Externals replace their
//! subshell through `exec`, so their actual signal deaths reach the utility
//! as [`CommandStatus::Signaled`], distinct from an ordinary exit of `128+n`.
//! In-engine commands report [`CommandStatus::Exited`], except that a builtin
//! ended by the emulated `SIGPIPE` (status `128+SIGPIPE`, which builtins use
//! for nothing else) reports [`CommandStatus::Signaled`] as an external would.
//!
//! A command the utility may signal ([`ShellCommand::signals`]: `watchexec`,
//! `entr -r`) runs under a label of its own below the call's, so each signal
//! reaches that command's tree alone, as one to its process group would;
//! `KILL` also goes to the externals the tree left running, as for `timeout`.
//!
//! A program the lookup found whose `exec` still fails (a `#!` interpreter
//! past `NAME_MAX`, a file busy being written) is the shell's diagnostic,
//! unless the command asked to hear of it
//! ([`ShellCommand::refusal_as_error`]: `env`): then the shell prints nothing
//! and the utility gets the error, which it reports in its own words.

use std::{
	ffi::OsStr,
	future::Future,
	io,
	path::PathBuf,
	pin::Pin,
	sync::Arc,
	task::{Context, Poll, Waker},
};

use bstr::{BString, ByteSlice};
use omp_builtins::extras::{CommandRunner, CommandStatus, EnvChange, Fd, ShellCommand};
use tokio_util::sync::CancellationToken;

use super::{Child, ToolConfig, Turn, signal_os};
use crate::{
	bash::{
		CallOutcome, IntrinsicId, Lineage, ModeId, Platform, RunId, RunStdio, Script, ShellApi,
		SigTarget, Signal, ToolCall, VprocSel,
	},
	extras::Done,
	sys::StdFile,
};

/// `execvp`'s search path when a command's environment has no `PATH`.
const DEFAULT_PATH: &str = if cfg!(any(target_os = "linux", target_os = "android")) {
	"/bin:/usr/bin"
} else {
	"/usr/bin:/bin"
};

/// How a command a utility asked for ended, back to the utility.
type Reply = flume::Sender<io::Result<CommandStatus>>;

/// What the utility asks of the driver.
enum Request {
	/// Run a command.
	Run {
		command:   Box<ShellCommand>,
		program:   Program,
		reply:     Reply,
		/// The id later [`Request::Signal`]s name the command by; `None` when
		/// the utility sends it no signals.
		signalled: Option<u64>,
	},
	/// Deliver the signal numbered `signal` to the tree of the command `id`.
	Signal { id: u64, signal: i32 },
}

/// A command's subshell, still running.
struct Run {
	id:      RunId,
	reply:   Reply,
	/// The id and label of a command the utility may signal: its tree has a
	/// label of its own.
	own:     Option<(u64, u32)>,
	/// Whether it runs a builtin in-engine ([`Program::Builtin`]).
	builtin: bool,
}

/// What a requested command is, decided by the lookup before it is sent.
enum Program {
	/// A builtin: runs through `command`.
	Builtin,
	/// A program at this path: runs through `exec -a`.
	Path(PathBuf),
	/// A command line: its source runs as it is.
	Line,
}

/// The utility, once started.
struct Running {
	done:      Arc<Done>,
	cancel:    CancellationToken,
	requests:  flume::Receiver<Request>,
	env_names: Vec<BString>,
}

/// A call of an extra that runs command lines.
pub(super) struct Extra {
	/// Only the label: the lineage of every command's subshell.
	pub(super) child: Child,
	/// The call, until the utility starts.
	call:             Option<ToolCall>,
	running:          Option<Running>,
	/// The commands' subshells still running, with their replies.
	runs:             Vec<Run>,
	/// Labels of signalled commands that ended since the last turn.
	ended:            Vec<u32>,
	/// Labels of ended signalled commands, for the next one: a utility
	/// restarting its command for days holds one label, not one per run.
	spare:            Vec<u32>,
	/// The call [holds](ShellApi::hold_callout) its background job's pid
	/// until its one command starts: `env`, which stands for that command.
	holds:            bool,
}

impl Extra {
	pub(super) fn new(call: ToolCall) -> Self {
		Self {
			child:   Child::default(),
			call:    Some(call),
			running: None,
			runs:    Vec::new(),
			ended:   Vec::new(),
			spare:   Vec::new(),
			holds:   false,
		}
	}

	pub(super) fn advance(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
	) -> Option<CallOutcome> {
		if let Some(call) = self.call.take() {
			let Some(runtime) = turn.config.runtime.clone() else {
				return Some(CallOutcome::Error("pi's extras need a runtime".into()));
			};
			self.child.label = turn.labels.fresh(api.lineage().label);
			// `env` runs one command in its place, as `nohup` does, so a
			// backgrounded `env … server &` may be known by the server's OS pid.
			// Utilities that run many commands (`xargs`, `find -exec`) keep the
			// virtual pid: no one child stands for the job.
			if call.argv.first().is_some_and(|name| name == "env") {
				api.hold_callout();
				self.holds = true;
			}
			let (requests, received) = flume::unbounded();
			let cancel = CancellationToken::new();
			let mut invocation = crate::extras::invocation(
				&call.argv,
				&call.env,
				call.cwd.as_bstr(),
				&call.stdio,
				&call.extra_fds,
				call.umask,
				turn.config,
			);
			invocation.cancel = Some(cancel.clone());
			invocation.source_snapshot = call.source_snapshot;
			let lookup = Lookup {
				path:   invocation.env.get("PATH").cloned(),
				cwd:    invocation.cwd.clone(),
				config: turn.config.clone(),
			};
			invocation.commands =
				Some(Box::new(Runner { requests, waker: turn.waker.clone(), lookup, signalled: 0 }));
			let done = crate::extras::spawn(&runtime, invocation);
			let env_names = call
				.env
				.iter()
				.map(|(name, _)| BString::from(name))
				.collect();
			self.running = Some(Running { done, cancel, requests: received, env_names });
		}
		// The externals of an ended command pass to the utility's tree.
		for label in self.ended.drain(..) {
			turn.log.adopt(&[label], self.child.label);
			self.spare.push(label);
		}
		let running = self.running.as_ref()?;
		while let Ok(request) = running.requests.try_recv() {
			match request {
				Request::Run { command, program, reply, signalled } => {
					let own = signalled.map(|id| {
						let label = self
							.spare
							.pop()
							.unwrap_or_else(|| turn.labels.fresh(self.child.label));
						(id, label)
					});
					let label = own.map_or(self.child.label, |(_, label)| label);
					let lineage = Lineage { label, detached: false };
					let builtin = matches!(program, Program::Builtin);
					let (script, lone_program) = script(*command, &program, &running.env_names);
					// A held job passes to the subshell of a command that is one
					// external program, so `$!` is its OS pid (`env FOO=1 server
					// &`); any other command settles the job on its virtual pid now.
					let id = if std::mem::take(&mut self.holds) {
						if lone_program {
							api.exec_subshell_in(script, lineage)
						} else {
							api.release_callout();
							api.run_subshell_in(script, lineage)
						}
					} else {
						api.run_subshell_in(script, lineage)
					};
					self.runs.push(Run { id, reply, own, builtin });
				},
				Request::Signal { id, signal } => {
					// A command that ended already has no tree to signal.
					let label = self
						.runs
						.iter()
						.find_map(|run| run.own.filter(|&(own, _)| own == id))
						.map(|(_, label)| label);
					let signal = u8::try_from(signal)
						.ok()
						.and_then(|number| Signal::from_number(number, Platform::current()));
					if let (Some(label), Some(signal)) = (label, signal) {
						signal_tree(turn, label, signal);
					}
				},
			}
		}
		match running.done.poll(&Context::from_waker(turn.waker)) {
			// The utility waits for every command it started; one whose
			// reply nobody awaits any more still ends before the call does.
			Poll::Ready(code) if self.runs.is_empty() => Some(CallOutcome::Exit(code)),
			_ => None,
		}
	}

	/// `run` ended with `status`; `false` when it is not one of this call's
	/// commands. `refusal` is the error of its program's `exec` that failed,
	/// for a command that asked to hear of it
	/// ([`ShellCommand::refusal_as_error`]).
	pub(super) fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		refusal: Option<i32>,
	) -> bool {
		let Some(at) = self.runs.iter().position(|r| r.id == run) else {
			return false;
		};
		let Run { reply, own, builtin, .. } = self.runs.swap_remove(at);
		self.ended.extend(own.map(|(_, label)| label));
		let code = u8::try_from(status.rem_euclid(256)).unwrap_or(u8::MAX);
		let platform = Platform::current();
		let outcome = match signal {
			Some(signal) => CommandStatus::Signaled(signal),
			None if builtin && status == Signal::Pipe.exit_status(platform) => {
				CommandStatus::Signaled(i32::from(Signal::Pipe.number(platform)))
			},
			None => CommandStatus::Exited(code),
		};
		let outcome = refusal.map_or(Ok(outcome), |errno| Err(io::Error::from_raw_os_error(errno)));
		// The utility may have stopped waiting (cancelled).
		let _ = reply.send(outcome);
		true
	}

	/// The commands' subshells still running.
	pub(super) fn pending(&self) -> Vec<RunId> {
		self.runs.iter().map(|run| run.id).collect()
	}
}

impl Drop for Extra {
	/// An abandoned call (its caller was cancelled or killed) cancels the
	/// utility, which unwinds on the runtime; the replies of its commands
	/// are dropped, so it stops waiting for them.
	fn drop(&mut self) {
		if let Some(running) = &self.running {
			running.cancel.cancel();
		}
	}
}

/// Send `signal` to the tree of the command labeled `label` and, for `KILL`,
/// to the externals it started (each leads its own process group).
fn signal_tree(turn: &Turn<'_>, label: u32, signal: Signal) {
	let group = turn.labels.group(label);
	for &label in &group {
		turn.ctl.signal(SigTarget::Label(label), signal);
	}
	// The tree's live externals get the signal from the engine; those it
	// already abandoned are reached here, but only by the uncatchable `KILL`
	// (a trapped signal must not run its handler twice).
	if signal == Signal::Kill {
		for pid in turn.log.live(&group) {
			signal_os(pid, signal, true);
		}
	}
}

/// The script of one command: its environment changes, then the command,
/// with the argv as the positional parameters (a command line runs verbatim,
/// with none).
///
/// Returns whether the script is just the one `exec`'d external
/// ([`Program::Path`]) whose environment changes were applied to the
/// subshell at its fork ([`Script::env`], [`Script::unexport_env`]): a
/// background job's lone callout may then hand the job to this subshell
/// ([`ShellApi::exec_subshell_in`]), so `$!` is the program's OS pid.
fn script(mut command: ShellCommand, program: &Program, env_names: &[BString]) -> (Script, bool) {
	let stdin = child_stdin(command.take_stdin());
	let stdout = child_output(command.take_stdout());
	let stderr = child_output(command.take_stderr());
	let mut source = Vec::new();
	let mut foreign_env = Vec::new();
	let mut unexport_env = Vec::new();
	let mut sets = Vec::new();
	// A single external program leaves the script bare (`exec …`): no
	// leading `export`/`unset` command runs before it, which would settle
	// the job of `env FOO=1 server &` on its virtual pid. Its changes go
	// into the subshell's forked state instead. `Clear` needs commands to
	// mask every exported name, so it keeps the plain script out of reach.
	let mut plain = matches!(program, Program::Path(_));
	for change in command.env_changes() {
		match change {
			// Every variable goes (a readonly one stops being exported), and
			// every function, so no `BASH_FUNC_` export is left either.
			EnvChange::Clear => {
				plain = false;
				foreign_env.push((None, None));
				// Unsetting a command-prefix or local binding would uncover
				// an exported outer one, so every name in the call's
				// environment is masked too ([`Script::unexport_env`]).
				for name in env_names {
					if let Ok(name) = std::str::from_utf8(name)
						&& is_name(name)
					{
						unexport_env.push(BString::from(name));
						source.extend_from_slice(b"unset -v ");
						source.extend_from_slice(name.as_bytes());
						source.extend_from_slice(b" 2>/dev/null || export -n ");
						source.extend_from_slice(name.as_bytes());
						source.extend_from_slice(b" 2>/dev/null; ");
					}
				}
				// The tool profile has no `compgen`: every variable name comes
				// from `${!X@}` over each possible first character, and every
				// function from `declare -F` (`declare -f[x…] name` lines).
				source.extend_from_slice(b"for __pi_var in");
				for first in (b'A'..=b'Z').chain(b'a'..=b'z').chain(*b"_") {
					source.extend_from_slice(b" ${!");
					source.push(first);
					source.extend_from_slice(b"@}");
				}
				source.extend_from_slice(
					b"; do unset -v \"$__pi_var\" 2>/dev/null \
					  || export -n \"$__pi_var\" 2>/dev/null; done; unset -v __pi_var; \
					  while read -r _ _ __pi_fn; do [ -n \"$__pi_fn\" ] && unset -f \"$__pi_fn\"; \
					  done <<< \"$(declare -F)\"; unset -v __pi_fn; ",
				);
			},
			EnvChange::Remove(name) if is_name(name) => {
				plain = false;
				unexport_env.push(BString::from(name.as_bytes()));
				source.extend_from_slice(b"unset -v ");
				source.extend_from_slice(name.as_bytes());
				source.extend_from_slice(b" 2>/dev/null || export -n ");
				source.extend_from_slice(name.as_bytes());
				source.extend_from_slice(b" 2>/dev/null; ");
			},
			EnvChange::Set(name, value) if plain && is_name(name) => {
				sets.push((BString::from(name.as_bytes()), BString::from(value.as_bytes())));
			},
			EnvChange::Set(name, value) if is_name(name) => {
				source.extend_from_slice(b"export ");
				source.extend_from_slice(name.as_bytes());
				source.push(b'=');
				quote(&mut source, value.as_bytes());
				source.extend_from_slice(b"; ");
			},
			EnvChange::Remove(name) => foreign_env.push((Some(BString::from(name.as_bytes())), None)),
			EnvChange::Set(name, value) => foreign_env
				.push((Some(BString::from(name.as_bytes())), Some(BString::from(value.as_bytes())))),
		}
	}
	let mut args: Vec<BString> = command.args().iter().map(|arg| os_bytes(arg)).collect();
	match program {
		Program::Line => {
			if let Some(line) = command.source() {
				source.extend_from_slice(line.as_encoded_bytes());
			}
		},
		Program::Builtin => source.extend_from_slice(b"command -- \"$@\""),
		Program::Path(path) => {
			let argv0 = command
				.presented_argv0()
				.map_or_else(|| args[0].clone(), os_bytes);
			source.extend_from_slice(b"exec -a ");
			quote(&mut source, &argv0);
			source.extend_from_slice(b" -- \"$@\"");
			args[0] = os_bytes(path.as_os_str());
		},
	}
	let mut script = Script::command(source);
	script.env = sets;
	script.foreign_env = foreign_env;
	script.unexport_env = unexport_env;
	script.source_snapshot = command.take_source_snapshot();
	script.args = Some(args);
	// Only the generated `exec` of a program: a builtin's failure is its own.
	script.refusal_to_host = matches!(program, Program::Path(_)) && command.refusal_is_error();
	// The working directory is logical, as after `cd`: `-execdir` hands over
	// `<root>/./sub`, and the command's `$PWD` is `<root>/sub`.
	script.cwd = command
		.dir()
		.map(|dir| os_bytes(omp_vfs::normalize_lexically(dir).as_os_str()));
	script.vproc = VprocSel::NewSubshellWithStdio([stdin, stdout, stderr]);
	(script, plain)
}

/// fd 0 of a command: the null device unless the utility gave one. A host
/// descriptor goes in as it is; a provider file (an engine object the
/// utility got as one, which only `env` passes on: its own stdin) is the
/// caller's fd 0.
fn child_stdin(stdin: Option<Fd>) -> RunStdio {
	let file = match stdin {
		None => std::fs::File::open(if cfg!(windows) { "NUL" } else { "/dev/null" }),
		Some(Fd::File(file)) => Ok(file),
		Some(Fd::Vfs(_)) => return RunStdio::Inherit,
		Some(Fd::Closed) => return RunStdio::Closed,
	};
	file.map_or(RunStdio::Closed, |file| RunStdio::File(Box::new(StdFile::new(file))))
}

/// fd 1 or 2 of a command: the caller's descriptor unless the utility
/// overrides it with a host descriptor or closes it. A provider file inherits
/// the caller's descriptor.
fn child_output(fd: Option<Fd>) -> RunStdio {
	match fd {
		Some(Fd::File(file)) => RunStdio::File(Box::new(StdFile::new(file))),
		Some(Fd::Closed) => RunStdio::Closed,
		Some(Fd::Vfs(_)) | None => RunStdio::Inherit,
	}
}

fn os_bytes(s: &OsStr) -> BString {
	BString::from(s.as_encoded_bytes())
}

/// A shell variable name.
fn is_name(name: &str) -> bool {
	let mut bytes = name.bytes();
	bytes
		.next()
		.is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
		&& bytes.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Append `word` single-quoted.
fn quote(out: &mut Vec<u8>, word: &[u8]) {
	out.push(b'\'');
	for &c in word {
		if c == b'\'' {
			out.extend_from_slice(b"'\\''");
		} else {
			out.push(c);
		}
	}
	out.push(b'\'');
}

/// The utility's [`CommandRunner`]: looks each command up, then sends it to
/// the driver and waits for its reply.
struct Runner {
	requests:  flume::Sender<Request>,
	/// Wakes the driver.
	waker:     Waker,
	lookup:    Lookup,
	/// The id of the last command the utility may signal.
	signalled: u64,
}

impl CommandRunner for Runner {
	fn start(
		&mut self,
		mut command: ShellCommand,
	) -> Pin<Box<dyn Future<Output = io::Result<CommandStatus>> + Send + 'static>> {
		let signals = command.take_signals().map(|signals| {
			self.signalled += 1;
			(signals, self.signalled, self.requests.clone(), self.waker.clone())
		});
		let signalled = signals.as_ref().map(|&(_, id, ..)| id);
		let response = self.lookup.program(&command).map(|program| {
			let (reply, response) = flume::bounded(1);
			let sent = self
				.requests
				.send(Request::Run { command: Box::new(command), program, reply, signalled })
				.is_ok();
			self.waker.wake_by_ref();
			sent.then_some(response)
		});
		Box::pin(async move {
			let response = response?.ok_or_else(cancelled)?;
			let Some((signals, id, requests, waker)) = signals else {
				return response.recv_async().await.map_err(|_| cancelled())?;
			};
			// Hand the driver each signal until the command ends.
			let mut signals = Some(signals);
			loop {
				let next = async {
					match &signals {
						Some(signals) => signals.recv_async().await.ok(),
						None => std::future::pending().await,
					}
				};
				tokio::select! {
					biased;
					outcome = response.recv_async() => return outcome.map_err(|_| cancelled())?,
					signal = next => match signal {
						Some(signal) => {
							let _ = requests.send(Request::Signal { id, signal });
							waker.wake_by_ref();
						},
						// The utility sends no more.
						None => signals = None,
					},
				}
			}
		})
	}
}

/// The error a utility sees once the driver dropped its command unanswered:
/// the call was abandoned.
fn cancelled() -> io::Error {
	io::Error::new(io::ErrorKind::Interrupted, "command cancelled")
}

/// What a command name runs, as of the utility's start.
struct Lookup {
	/// The utility's `PATH`.
	path:   Option<String>,
	/// The utility's working directory.
	cwd:    PathBuf,
	config: ToolConfig,
}

impl Lookup {
	/// How `command` runs; when nothing has its name, the last `PATH`
	/// candidate's error, as `execvp` ends with it (`NotFound` for a missing
	/// file, `ENOTDIR` for an entry that is a file); `PermissionDenied` when
	/// only files that cannot be executed have it; and the error that ends
	/// `execvp`'s search ([`crate::sys::execvp_fatal`], such as `ELOOP`) where
	/// the search meets one first. A `PATH` entry `execvp` passes over
	/// unsearched ([`crate::sys::execvp_skips`]) has no candidate. A name with
	/// a slash is not searched: its own error is the answer, as `execve`'s.
	fn program(&self, command: &ShellCommand) -> io::Result<Program> {
		if command.source().is_some() {
			return Ok(Program::Line);
		}
		let name = command
			.args()
			.first()
			.ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
		// An empty name names no file: `execve` refuses it with `ENOENT`, where
		// the search below would take each directory of `PATH` for it.
		if name.is_empty() {
			return Err(io::ErrorKind::NotFound.into());
		}
		let cwd = command.dir().unwrap_or(&self.cwd);
		if has_separator(name) {
			return match executable(cwd.join(name), cwd, false) {
				Some(Candidate::Runs(file)) => Ok(Program::Path(file)),
				Some(Candidate::Denied) => Err(io::ErrorKind::PermissionDenied.into()),
				Some(Candidate::Refused(errno) | Candidate::Missing(errno)) => {
					Err(io::Error::from_raw_os_error(errno))
				},
				None => Err(io::ErrorKind::NotFound.into()),
			};
		}
		let builtin = self.builtin(name);
		// A tool or an extra given an option it does not implement goes to
		// `PATH`'s program of its name, as ordinary dispatch defers it
		// ([`super::defers_to_path`]), and runs where `PATH` has none; a
		// builtin of the shell and a session command never defer.
		let defers = || {
			let args: Vec<BString> = command.args().iter().map(|arg| os_bytes(arg)).collect();
			super::defers_to_path(args[0].as_bstr(), &args)
		};
		let deferred = builtin == Some(Builtin::Added) && defers();
		// What pi adds to the shell's builtins has no program of its name to
		// match, so `PATH` never refuses it: it runs in-process.
		if !deferred && matches!(builtin, Some(Builtin::Added | Builtin::Session)) {
			return Ok(Program::Builtin);
		}
		let path = command
			.env_changes()
			.iter()
			.fold(self.path.as_deref(), |path, change| match change {
				EnvChange::Clear => None,
				EnvChange::Remove(var) if var == "PATH" => None,
				EnvChange::Set(var, value) if var == "PATH" => Some(value.as_str()),
				_ => path,
			})
			.unwrap_or(DEFAULT_PATH);
		if builtin == Some(Builtin::Shell) {
			// A builtin of the shell stands in for a program of its name, and
			// runs unless `execvp` refuses the name on `PATH`: where it holds
			// only files that cannot be executed under the name (`.` is a
			// directory in each entry), or its search ends at an error.
			return match path_refusal(path, cwd, name) {
				Some(error) => Err(error),
				None => Ok(Program::Builtin),
			};
		}
		let mut denied = false;
		// The last candidate's error, unless it was a missing file.
		let mut last = None;
		for dir in std::env::split_paths(OsStr::new(path)) {
			if crate::sys::execvp_skips(dir.as_os_str().as_encoded_bytes()) {
				continue;
			}
			let candidate = cwd.join(&dir).join(name);
			if cwd_overlong(&dir, name, candidate.as_os_str().as_encoded_bytes().len()) {
				last = None;
				continue;
			}
			match executable(candidate, cwd, true) {
				Some(Candidate::Runs(file)) => return Ok(Program::Path(file)),
				Some(Candidate::Denied) => denied = true,
				Some(Candidate::Refused(errno)) => return Err(io::Error::from_raw_os_error(errno)),
				Some(Candidate::Missing(errno)) => last = Some(errno),
				None => last = None,
			}
		}
		let end = crate::sys::execvp_end(denied, last);
		// A deferred tool or extra whose program `PATH` lacks (`ENOENT`) runs
		// after all, as ordinary dispatch falls back to it. On Linux it runs too
		// for a `PATH` script whose `#!` interpreter is missing, which the search
		// counts as nothing found, where `timeout` and `nohup` report 127, as
		// GNU's `env` does. A file that cannot be executed (`EACCES`), or
		// another error the search ends with, stays the answer.
		if deferred && end.kind() == io::ErrorKind::NotFound {
			return Ok(Program::Builtin);
		}
		Err(end)
	}

	/// What runs `name` in-process: an engine intrinsic or a shell the engine
	/// runs itself (`env bash -c …`, `xargs sh -c …`), or what pi adds to
	/// them, a tool or an extra this shell offers, or a session command of the
	/// run in flight, in the order [`PiHost::resolve`](crate::host::PiHost)
	/// takes them.
	fn builtin(&self, name: &OsStr) -> Option<Builtin> {
		let name = os_bytes(name);
		if IntrinsicId::lookup(&name, ModeId::Bash).is_some()
			|| crate::sys::shebang::is_self_shell(&name)
		{
			return Some(Builtin::Shell);
		}
		if self.config.lookup(name.as_bstr()).is_some()
			|| self.config.native_extra(name.as_bstr()).is_some()
		{
			return Some(Builtin::Added);
		}
		self
			.config
			.commands
			.lookup(name.as_bstr())
			.map(|_| Builtin::Session)
	}
}

/// What a name that runs in-process is.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Builtin {
	/// A builtin of the shell or a shell the engine runs itself. It stands in
	/// for the program of its name that `execvp` finds, so `PATH` can refuse
	/// it ([`path_refusal`]).
	Shell,
	/// A tool or an extra. No program has its name, and it runs in-process by
	/// design, so `PATH` never refuses it; an option it does not implement
	/// defers it to `PATH`'s program ([`super::defers_to_path`]), and it runs
	/// where `PATH` has none.
	Added,
	/// A session command of the run in flight: in-process like [`Self::Added`],
	/// and never deferred to `PATH`, as ordinary dispatch runs it
	/// (`Resolved::Device`).
	Session,
}

fn has_separator(name: &OsStr) -> bool {
	let bytes = name.as_encoded_bytes();
	bytes.contains(&b'/') || (cfg!(windows) && bytes.contains(&b'\\'))
}

/// A file found for a command name.
enum Candidate {
	/// The file that runs.
	Runs(PathBuf),
	/// A file that cannot be executed (Unix only).
	#[cfg_attr(not(unix), expect(dead_code, reason = "only Unix has execute bits"))]
	Denied,
	/// A path `execve` refuses with this error, which ends `execvp`'s search
	/// (Unix only, [`crate::sys::execvp_fatal`]).
	#[cfg_attr(not(unix), expect(dead_code, reason = "only Unix searches as `execvp`"))]
	Refused(i32),
	/// A `PATH` candidate `execvp` passes over with this error, other than a
	/// missing file (`ENOTDIR`: an entry that is a file), which it ends with
	/// when no later candidate runs (Unix only).
	#[cfg_attr(not(unix), expect(dead_code, reason = "only Unix searches as `execvp`"))]
	Missing(i32),
}

/// What `path` names as a command, as `execve` would take it: `None` for
/// nothing; [`Candidate::Denied`] for a directory, a file without an execute
/// bit, or a path through a directory the user cannot search (`EACCES`);
/// [`Candidate::Refused`] where `stat` fails with another error that is
/// final. For a `PATH` candidate (`searched`), only an error `execvp` does
/// not pass over is (`ELOOP`, `ENAMETOOLONG`), and one it passes over but a
/// missing file is [`Candidate::Missing`]; for a name with a slash, which
/// `execvp` hands to `execve` once, every error but `ENOENT` is final. Only
/// on Linux is a script also refused for its `#!` interpreter
/// ([`interpreted`]); elsewhere the run reports it.
#[cfg(unix)]
fn executable(path: PathBuf, cwd: &std::path::Path, searched: bool) -> Option<Candidate> {
	let meta = match std::fs::metadata(&path) {
		Ok(meta) => meta,
		// A path through a directory the user cannot search: `execve` fails
		// with `EACCES`.
		Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
			return Some(Candidate::Denied);
		},
		Err(error) if searched => {
			return match crate::sys::execvp_fatal(&error) {
				Some(errno) => Some(Candidate::Refused(errno)),
				None => error
					.raw_os_error()
					.filter(|&errno| errno != libc::ENOENT)
					.map(Candidate::Missing),
			};
		},
		Err(error) => {
			return error
				.raw_os_error()
				.filter(|&errno| errno != libc::ENOENT)
				.map(Candidate::Refused);
		},
	};
	if !runs(&meta) {
		return Some(Candidate::Denied);
	}
	if cfg!(target_os = "linux") {
		interpreted(path, cwd)
	} else {
		Some(Candidate::Runs(path))
	}
}

/// Whether `meta` is a file with an execute bit.
#[cfg(unix)]
fn runs(meta: &std::fs::Metadata) -> bool {
	use std::os::unix::fs::PermissionsExt as _;
	meta.is_file() && meta.permissions().mode() & 0o111 != 0
}

/// What `execvp` refuses `name` with on `PATH` entries `path`, where no entry
/// has it as an executable file before its search ends: the error that ends
/// the search ([`crate::sys::execvp_fatal`], such as `ELOOP`), else
/// `EACCES` where an entry has it only as a file that cannot be executed (a
/// directory, a file without an execute bit, or a path through an entry the
/// user cannot search). `None` where an entry has an executable file first,
/// or none has the name, and on systems without execute bits. An entry
/// `execvp` passes over unsearched ([`crate::sys::execvp_skips`]) counts for
/// nothing, and so does a relative entry whose candidate only `cwd` makes
/// overlong ([`cwd_overlong`]).
#[cfg(unix)]
fn path_refusal(path: &str, cwd: &std::path::Path, name: &OsStr) -> Option<io::Error> {
	let mut denied = false;
	for dir in std::env::split_paths(OsStr::new(path)) {
		if crate::sys::execvp_skips(dir.as_os_str().as_encoded_bytes()) {
			continue;
		}
		let candidate = cwd.join(&dir).join(name);
		if cwd_overlong(&dir, name, candidate.as_os_str().as_encoded_bytes().len()) {
			continue;
		}
		match std::fs::metadata(candidate) {
			Ok(meta) if runs(&meta) => return None,
			Ok(_) => denied = true,
			Err(error) if error.kind() == io::ErrorKind::PermissionDenied => denied = true,
			Err(error) => {
				if let Some(errno) = crate::sys::execvp_fatal(&error) {
					return Some(io::Error::from_raw_os_error(errno));
				}
			},
		}
	}
	denied.then(|| io::ErrorKind::PermissionDenied.into())
}

#[cfg(not(unix))]
const fn path_refusal(_path: &str, _cwd: &std::path::Path, _name: &OsStr) -> Option<io::Error> {
	None
}

/// Whether `cwd.join(dir).join(name)` (of `joined_len` bytes) reached
/// [`crate::sys::PATH_MAX`] only because this engine prefixed a relative
/// `PATH` entry `dir` with `cwd`, while `dir.join(name)` itself neither
/// reaches `PATH_MAX` nor holds a component over Unix's `NAME_MAX` (255). On
/// Unix, `stat` on the joined path then fails with `ENAMETOOLONG` that
/// `execvp` would not see; the search passes over the candidate as `main` did
/// instead of ending at 126.
#[cfg(unix)]
fn cwd_overlong(dir: &std::path::Path, name: &OsStr, joined_len: usize) -> bool {
	// Linux and macOS `NAME_MAX`.
	const NAME_MAX: usize = 255;

	if dir.is_absolute() || joined_len < crate::sys::PATH_MAX {
		return false;
	}
	let dir_bytes = dir.as_os_str().as_encoded_bytes();
	let name_bytes = name.as_encoded_bytes();
	let rel_len = if dir_bytes.is_empty() {
		name_bytes.len()
	} else if dir_bytes.ends_with(b"/") {
		dir_bytes.len() + name_bytes.len()
	} else {
		dir_bytes.len() + 1 + name_bytes.len()
	};
	rel_len < crate::sys::PATH_MAX
		&& name_bytes.len() <= NAME_MAX
		&& dir_bytes
			.split(|&b| b == b'/')
			.all(|part| part.len() <= NAME_MAX)
}

#[cfg(not(unix))]
const fn cwd_overlong(_dir: &std::path::Path, _name: &OsStr, _joined_len: usize) -> bool {
	false
}

/// The executable file `path` as Linux's `execve` takes its `#!`
/// interpreter: `None` where the interpreter is missing (`ENOENT`),
/// [`Candidate::Denied`] where it cannot be executed or is empty (`EACCES`).
/// The interpreter is read as the kernel reads it
/// ([`crate::sys::shebang::exec_interpreter`]), and a relative one is looked
/// up from `cwd`, the directory the command runs in, as the kernel looks it
/// up. A file the kernel refuses with `ENOEXEC` (`execvp` runs it with
/// `/bin/sh`), and any other failure, are left to the run.
#[cfg(unix)]
fn interpreted(path: PathBuf, cwd: &std::path::Path) -> Option<Candidate> {
	use std::os::unix::ffi::OsStrExt as _;

	use crate::sys::shebang;
	let mut head = [0; shebang::HEAD_LEN];
	let Ok(len) = shebang::read_head(&path, &mut head) else {
		return Some(Candidate::Runs(path));
	};
	let head = &head[..len];
	let Some(interpreter) = shebang::exec_interpreter(head) else {
		return Some(Candidate::Runs(path));
	};
	if interpreter.is_empty() {
		return Some(Candidate::Denied);
	}
	let interpreter = cwd.join(OsStr::from_bytes(interpreter));
	match std::fs::metadata(interpreter) {
		Ok(meta) if runs(&meta) => Some(Candidate::Runs(path)),
		Ok(_) => Some(Candidate::Denied),
		Err(error) if error.kind() == io::ErrorKind::NotFound => None,
		Err(_) => Some(Candidate::Runs(path)),
	}
}

/// What `path` names as a command: the file itself, else the file with `.exe`
/// appended (as a shell's `PATHEXT` search does, so `python3.11` finds
/// `python3.11.exe`, not `python3.exe`); `None` for nothing (or a directory).
#[cfg(not(unix))]
fn executable(path: PathBuf, _cwd: &std::path::Path, _searched: bool) -> Option<Candidate> {
	if path.is_file() {
		return Some(Candidate::Runs(path));
	}
	let mut exe = path.into_os_string();
	exe.push(".exe");
	let exe = PathBuf::from(exe);
	exe.is_file().then_some(Candidate::Runs(exe))
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The default tools and extras, and the session command `notify`.
	#[cfg(unix)]
	fn config_with_a_session_command() -> ToolConfig {
		use crate::commands::{
			SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
			SessionCommands,
		};

		struct Quiet;
		impl SessionCommandHandler for Quiet {
			fn call(&self, _request: SessionCommandRequest) -> SessionCommandFuture {
				Box::pin(async {
					Ok(SessionCommandResult {
						stdout:    String::new(),
						stderr:    String::new(),
						exit_code: 0,
					})
				})
			}
		}
		let config = ToolConfig::default();
		config
			.commands
			.set(Some(SessionCommands::new(["notify".to_owned()], Arc::new(Quiet))));
		config
	}

	#[test]
	fn quoting_survives_single_quotes() {
		let mut out = Vec::new();
		quote(&mut out, b"it's");
		assert_eq!(out, b"'it'\\''s'");
	}

	#[test]
	fn only_shell_names_are_variables() {
		assert!(is_name("PATH"));
		assert!(is_name("_x1"));
		assert!(!is_name("1x"));
		assert!(!is_name("a-b"));
		assert!(!is_name(""));
	}

	/// The lookup refuses a command as `execve` refuses it, before it runs: a
	/// directory or a file without an execute bit cannot be executed, and, on
	/// Linux, a script cannot run when its `#!` interpreter is missing or cannot
	/// be executed itself.
	#[cfg(unix)]
	#[test]
	fn a_command_lookup_fails_as_execve_fails() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		std::fs::create_dir(root.join("d")).unwrap();
		std::fs::write(root.join("noexec"), "#!/bin/sh\necho hi\n").unwrap();
		for (name, text) in [
			("runs", "#!/bin/sh\necho hi\n".to_owned()),
			("badint", "#!/nonexistent/sh\n".to_owned()),
			("badint2", format!("#!{}\n", root.join("noexec").display())),
			("dirint", format!("#!{}\n", root.join("d").display())),
			// An interpreter path longer than the head the kernel reads: the
			// kernel takes the path as cut short and refuses the file with
			// `ENOEXEC`, and `execvp` runs it with `/bin/sh`.
			("long", format!("#!/{}\necho ran \"$@\"\n", "0".repeat(300))),
			// The kernel splits the `#!` line on blanks only, so a carriage
			// return that ends it is part of the interpreter's name: `crlf`
			// names `/bin/sh\r`, which is missing, and `crlfi` names `i\r`,
			// which runs. After a blank, the carriage return is the argument.
			("crlf", "#!/bin/sh\r\necho hi\n".to_owned()),
			("i\r", "#!/bin/sh\necho hi\n".to_owned()),
			("crlfi", format!("#!{}\r\necho hi\n", root.join("i").display())),
			("crlfsp", "#!/bin/sh \r\necho hi\n".to_owned()),
		] {
			let path = root.join(name);
			std::fs::write(&path, text).unwrap();
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let lookup = Lookup {
			path:   Some(root.display().to_string()),
			cwd:    root.to_path_buf(),
			config: ToolConfig::default(),
		};
		let mut rows = vec![
			("./runs", Ok(())),
			("./d", Err(ErrorKind::PermissionDenied)),
			("./noexec", Err(ErrorKind::PermissionDenied)),
			// Searched on `PATH` as `execvp` searches it.
			("d", Err(ErrorKind::PermissionDenied)),
		];
		// Only on Linux does the lookup read a script's `#!` interpreter.
		if cfg!(target_os = "linux") {
			rows.extend([
				("./badint", Err(ErrorKind::NotFound)),
				("./badint2", Err(ErrorKind::PermissionDenied)),
				("./dirint", Err(ErrorKind::PermissionDenied)),
				("./long", Ok(())),
				("./crlf", Err(ErrorKind::NotFound)),
				("./crlfi", Ok(())),
				("./crlfsp", Ok(())),
				("badint", Err(ErrorKind::NotFound)),
			]);
		}
		for (name, expected) in rows {
			let outcome = lookup
				.program(&ShellCommand::new(vec![name.into()]))
				.map(drop)
				.map_err(|error| error.kind());
			assert_eq!(outcome, expected, "{name}");
		}
	}

	/// The lookup's answer for `name`: `Ok(())` where a command runs.
	fn lookup_outcome(lookup: &Lookup, name: &str) -> Result<(), io::ErrorKind> {
		lookup
			.program(&ShellCommand::new(vec![name.into()]))
			.map(drop)
			.map_err(|error| error.kind())
	}

	/// An empty name is `ENOENT` for `execve`, not each `PATH` directory.
	#[test]
	fn an_empty_command_name_is_not_found() {
		let dir = tempfile::tempdir().unwrap();
		let lookup = Lookup {
			path:   Some(dir.path().display().to_string()),
			cwd:    dir.path().to_path_buf(),
			config: ToolConfig::default(),
		};
		assert_eq!(lookup_outcome(&lookup, ""), Err(io::ErrorKind::NotFound));
	}

	/// Linux resolves a relative `#!` interpreter from the working directory,
	/// refuses an empty one with `EACCES`, and runs a file whose `#!` line
	/// names nothing before its newline with `/bin/sh` (`ENOEXEC`).
	#[cfg(target_os = "linux")]
	#[test]
	fn a_shebang_interpreter_is_looked_up_as_the_kernel_does() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		std::fs::write(root.join("plain"), "data").unwrap();
		for (name, text) in [
			("quiet", "#!/bin/sh\nexit 0\n"),
			("rel-missing", "#!nosuch\n"),
			("rel-denied", "#!./plain\n"),
			("rel-runs", "#!quiet\n"),
			("empty", "#!"),
			("no-name", "#!  \necho hi\n"),
		] {
			let path = root.join(name);
			std::fs::write(&path, text).unwrap();
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
		}
		let lookup = Lookup {
			path:   Some(root.display().to_string()),
			cwd:    root.to_path_buf(),
			config: ToolConfig::default(),
		};
		for (name, expected) in [
			("./rel-missing", Err(ErrorKind::NotFound)),
			("./rel-denied", Err(ErrorKind::PermissionDenied)),
			("./rel-runs", Ok(())),
			("./empty", Err(ErrorKind::PermissionDenied)),
			("./no-name", Ok(())),
		] {
			assert_eq!(lookup_outcome(&lookup, name), expected, "{name}");
		}
	}

	/// A builtin of the shell stands in for a program of its name, so `execvp`
	/// refuses it where `PATH` holds that name only as files that cannot run
	/// (`.` is a directory in every entry). What pi adds (tools, extras,
	/// session commands) has no program to stand in for and always runs.
	#[cfg(unix)]
	#[test]
	fn path_refuses_a_shell_builtin_but_never_what_pi_adds() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		for name in ["test", "time", "sort", "notify"] {
			std::fs::create_dir(root.join(name)).unwrap();
		}
		std::fs::write(root.join("printf"), "data").unwrap();
		std::fs::write(root.join("echo"), "#!/bin/sh\n").unwrap();
		std::fs::set_permissions(root.join("echo"), std::fs::Permissions::from_mode(0o755)).unwrap();
		let lookup = Lookup {
			path:   Some(root.display().to_string()),
			cwd:    root.to_path_buf(),
			config: config_with_a_session_command(),
		};
		for (name, expected) in [
			(".", Err(ErrorKind::PermissionDenied)),
			("test", Err(ErrorKind::PermissionDenied)),
			("printf", Err(ErrorKind::PermissionDenied)),
			("echo", Ok(())),
			(":", Ok(())),
			("time", Ok(())),
			("sort", Ok(())),
			("notify", Ok(())),
		] {
			assert_eq!(lookup_outcome(&lookup, name), expected, "{name}");
		}
	}

	/// A `PATH` entry the user cannot search is `EACCES`, which `execvp`
	/// answers when no entry has an executable file of the name.
	#[cfg(unix)]
	#[test]
	fn a_path_entry_the_user_cannot_search_counts_as_denied() {
		use std::{io::ErrorKind, os::unix::fs::PermissionsExt as _};

		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		let blocked = root.join("blocked");
		std::fs::create_dir(&blocked).unwrap();
		std::fs::create_dir(root.join("bin")).unwrap();
		std::fs::write(root.join("bin/found"), "#!/bin/sh\n").unwrap();
		std::fs::set_permissions(root.join("bin/found"), std::fs::Permissions::from_mode(0o755))
			.unwrap();
		std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o000)).unwrap();
		// A user that can search anyway (root) has nothing to refuse.
		let refused = std::fs::metadata(blocked.join("x"))
			.is_err_and(|error| error.kind() == ErrorKind::PermissionDenied);
		let both = std::env::join_paths([blocked.as_path(), root.join("bin").as_path()]).unwrap();
		let mut outcomes = Vec::new();
		for (path, name, expected) in [
			(blocked.as_os_str(), "printf", Err(ErrorKind::PermissionDenied)),
			(blocked.as_os_str(), "time", Ok(())),
			(both.as_os_str(), "nosuchcmd", Err(ErrorKind::PermissionDenied)),
			(both.as_os_str(), "found", Ok(())),
			(blocked.as_os_str(), "./blocked/x", Err(ErrorKind::PermissionDenied)),
		] {
			let lookup = Lookup {
				path:   Some(path.to_str().unwrap().to_owned()),
				cwd:    root.to_path_buf(),
				config: ToolConfig::default(),
			};
			outcomes.push((name, lookup_outcome(&lookup, name), expected));
		}
		std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o755)).unwrap();
		if !refused {
			eprintln!("skipping: this user can search a directory without permissions");
			return;
		}
		for (name, outcome, expected) in outcomes {
			assert_eq!(outcome, expected, "{name}");
		}
	}

	#[cfg(not(unix))]
	#[test]
	fn a_dotted_name_runs_its_own_exe() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("python3.11.exe"), b"").unwrap();
		std::fs::write(dir.path().join("python3.exe"), b"").unwrap();
		let Some(Candidate::Runs(file)) = executable(dir.path().join("python3.11"), dir.path(), true)
		else {
			panic!("python3.11 did not resolve");
		};
		assert_eq!(file, dir.path().join("python3.11.exe"));
		assert!(executable(dir.path().join("missing"), dir.path(), true).is_none());
	}
}
