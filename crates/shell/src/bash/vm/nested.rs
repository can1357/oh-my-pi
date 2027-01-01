//! The in-engine nested shell: a command the host resolves to
//! [`Resolved::SelfShell`](crate::bash::Resolved::SelfShell) (`bash`, `sh`)
//! runs as a child vproc with a fresh shell's state instead of an OS process.
//!
//! The child's image keeps nothing its parent shell sees (variables,
//! functions, aliases, the hash table, traps, the directory stack, jobs)
//! and holds what a new bash starts with: the exported environment of the
//! command, bash's startup variables, the invocation's options
//! ([`crate::bash::invocation::ShellArgs`]), `$0`, the positional parameters,
//! its own `$$` (its vpid), `$BASH_SUBSHELL` zero and `SHLVL` one more. Signals
//! the parent ignores stay ignored. It reads its commands from `-c`, a
//! script file or its standard input, after the startup files
//! (`BASH_ENV`); the command's status is its exit status.
//!
//! A text file the OS would not execute (`ENOEXEC`, no `#!`) starts the
//! same way ([`start_script`]): bash's `shell_execve` reinitializes the
//! shell from the command's environment and reads the file as its script.

use bstr::{BStr, BString, ByteSlice};

use super::{
	Cx, Kernel, builtins,
	command::command_probe,
	exec::{self, Flow, push_script},
	exported_function_name, imported_function, is_ident, probe,
	proc::{
		Awaited, ExecState, Frame, FrameKind, PendingWrite, Probe, ProbeResult, ScriptKind, Stage,
		Vproc,
	},
	shadowed_legacy_export, startup_values,
	state::{self, Var},
};
use crate::bash::{
	event::{EventData, WaitKey},
	fs::{Stat, StatKind},
	host::EnvView,
	ids::{Dialect, ModeId},
	invocation::{Input, ShellArgs, default_path},
	store::{Attrs, Key, KeyBuf, MiscKey, OptId, Record, StateStore, StoreError, Table, TrapKey},
};

fn st(vp: &mut Vproc) -> &mut ExecState {
	exec::scratch(vp)
		.exec
		.as_mut()
		.expect("Exec state is created first")
}

/// Whether `vp` is a nested shell's own vproc (not one of its subshells).
pub(super) fn is_nested_root(store: &mut dyn StateStore, vp: &Vproc) -> bool {
	matches!(
		state::record(store, vp, Key::Misc(MiscKey::NestedShell)),
		Ok(Some(Record::Misc(v))) if v.as_slice() == vp.vpid.0.to_string().as_bytes()
	)
}

/// Whether `vp` runs in a subshell (bash's `subshell_environment`): a child
/// vproc that is not a nested shell itself.
pub fn in_subshell(store: &mut dyn StateStore, vp: &Vproc) -> bool {
	vp.parent.is_some() && !is_nested_root(store, vp)
}

/// Finish the command with `bytes` written to its `fd` and `status`.
fn reply(vp: &mut Vproc, fd: i32, bytes: Vec<u8>, status: i32) -> Option<Flow> {
	let s = st(vp);
	s.writes
		.push_back(PendingWrite { fd, bytes: bytes.into(), off: 0 });
	s.status = status;
	s.stage = Stage::Output;
	None
}

/// `NAME: FILE: what` and a newline.
fn message(name: &[u8], file: &[u8], what: &[u8]) -> Vec<u8> {
	let mut out = Vec::with_capacity(name.len() + file.len() + what.len() + 5);
	out.extend_from_slice(name);
	out.extend_from_slice(b": ");
	out.extend_from_slice(file);
	out.extend_from_slice(b": ");
	out.extend_from_slice(what);
	out.push(b'\n');
	out
}

/// Start the nested shell for the command in `vp` (its argv parsed as
/// bash's command line, `env` its environment) and wait for it. Invocation
/// errors, `--help` and `--version` answer at once, as bash does.
pub fn start(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	env: &EnvView,
) -> Option<Flow> {
	let argv = st(vp).argv.clone();
	let args = match ShellArgs::parse(&argv) {
		Ok(args) => args,
		Err(err) => return reply(vp, 2, err.render(&argv[0]), err.status()),
	};
	if args.help {
		return reply(vp, 1, args.help_text(), 0);
	}
	if args.version {
		return reply(vp, 1, args.version_text(), 0);
	}
	if args.pretty_print {
		let diag = crate::bash::diag::Diag::Unsupported {
			what: std::borrow::Cow::Borrowed("--pretty-print in a nested shell"),
		};
		k.diag(cx, vp, line, diag);
		let s = st(vp);
		s.status = 2;
		s.stage = Stage::Output;
		return None;
	}
	let pairs = env_pairs(env);
	let mut dollar0 = args.dollar0_in(&pairs);
	let mut found = None;
	// What the shell reads: `-c`, the script (bash's `open_shell_script`
	// messages and statuses) or its standard input.
	let (src, stdin, origin) = match &args.input {
		Input::Command(cmd) => (cmd.clone(), false, "c"),
		Input::Stdin => (BString::default(), true, "s"),
		Input::Script(name) => match read_script_input(k, vp, cx, env, &args, name, &mut dollar0) {
			Ok((text, resolved)) => {
				found = resolved;
				(text, false, "")
			},
			Err(flow) => return flow,
		},
	};
	// Bash rewrites an inherited `$PWD` only in the POSIX mode it starts in,
	// not in the one `sh` turns on after its startup files.
	let posix = args.mode.dialect() != Dialect::Zsh && args.posix_at_start(&pairs);
	let new = New {
		args: &args,
		env,
		pairs: &pairs,
		dollar0: &dollar0,
		argv0: found.as_ref().unwrap_or(&dollar0),
		origin,
		posix,
		script_file: false,
	};
	launch(k, vp, cx, &new, &src, stdin)
}

/// The first file called `name` in the command's own `PATH`, unless `path`,
/// its place in the cwd, exists.
fn script_on_path(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	env: &EnvView,
	path: &[u8],
	name: &[u8],
) -> Result<Option<BString>, WaitKey> {
	if stat(k, cx, vp, path)?.is_some() {
		return Ok(None);
	}
	let platform = k.engine.config().platform;
	let search = env
		.get(b"PATH")
		.map_or_else(|| default_path(platform).as_bytes(), |v| v.as_bytes());
	for cand in probe::candidates(search, name, &vp.cwd, platform, &[]) {
		if stat(k, cx, vp, &cand)?.is_some_and(|st| st.kind != StatKind::Dir) {
			return Ok(Some(cand));
		}
	}
	Ok(None)
}

/// Read a script file named `name` as bash's `open_shell_script` does
/// (resolving `scheme://` backing files and `PATH` lookups when `pathscript`
/// is on, rejecting binaries and directories). Returns `Ok((text, path_found))`
/// or `Err(flow)` when blocked or already answered.
fn read_script_input(
	k: &Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	env: &EnvView,
	args: &ShellArgs,
	name: &[u8],
	dollar0: &mut BString,
) -> Result<(BString, Option<BString>), Option<Flow>> {
	let mut path = probe::absolute(&vp.cwd, name);
	let mut found = None;
	// A `scheme://` script that is an alias of a host file runs as that file:
	// `$0` is a path the script can take the directory of and hand to any
	// program (`. "$(dirname "$0")/lib.sh"`). One the filesystem only serves is
	// read through it, `$0` the URL.
	if crate::bash::fs::url_root_len(&path).is_some() {
		match command_probe(k, cx, vp, &Probe::Backing { path: path.clone() }) {
			Err(key) => return Err(Some(Flow::Block(key))),
			Ok(ProbeResult::Path(Some(file))) => {
				dollar0.clone_from(&file);
				path = file;
			},
			Ok(_) => {},
		}
	}
	if args.pathscript() && !name.contains(&b'/') {
		match script_on_path(k, cx, vp, env, &path, name) {
			Err(key) => return Err(Some(Flow::Block(key))),
			Ok(None) => {},
			Ok(Some(file)) => {
				path.clone_from(&file);
				found = Some(file);
			},
		}
	}
	let max = super::command::EXEC_HEADER_PROBE_BYTES;
	let head = match command_probe(k, cx, vp, &Probe::ReadHead { path: path.clone(), max }) {
		Err(key) => return Err(Some(Flow::Block(key))),
		Ok(ProbeResult::Bytes(Ok(head))) => {
			let prefix = &head[..head.len().min(80)];
			let first = prefix.split(|&c| c == b'\n').next().unwrap_or(prefix);
			if first.contains(&0) {
				let text = message(dollar0, name, b"cannot execute binary file");
				return Err(reply(vp, 2, text, 126));
			}
			head
		},
		Ok(ProbeResult::Bytes(Err(msg))) if msg.as_slice() == b"Is a directory" => {
			return Err(reply(vp, 2, message(dollar0, name, &msg), 126));
		},
		Ok(ProbeResult::Bytes(Err(msg))) => {
			let status = if msg.as_slice() == b"No such file or directory" {
				127
			} else {
				126
			};
			return Err(reply(vp, 2, message(&args.shell_name, name, &msg), status));
		},
		Ok(_) => BString::default(),
	};
	let text = if head.len() < max || probe::dev_fd(&path).is_some() {
		head
	} else {
		match command_probe(k, cx, vp, &Probe::Read { path }) {
			Err(key) => return Err(Some(Flow::Block(key))),
			Ok(ProbeResult::Bytes(Ok(text))) => text,
			Ok(ProbeResult::Bytes(Err(msg))) => {
				return Err(reply(vp, 2, message(&args.shell_name, name, &msg), 126));
			},
			Ok(_) => BString::default(),
		}
	};
	Ok((text, found))
}

/// Run `text`, the file at `path` the OS would not execute (`ENOEXEC`), as
/// bash's `shell_execve` does: the shell starts over as a new one (see the
/// module docs) from the command's environment `env` and reads the file as
/// its script, `$0` the path, the command's arguments its positional
/// parameters. An `sh` starts an `sh`, as does zsh, which runs `/bin/sh`.
///
/// When `shebang` is `Some((shell, options))` (a Windows `#!` shell line),
/// the nested shell starts as `shell` (`sh`, `bash` or `zsh`) with `options`
/// parsed before `path` (preserving `-e`, `-n`, `zsh` mode, etc.).
pub fn start_script(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	line: u32,
	env: &EnvView,
	path: &[u8],
	text: &[u8],
	shebang: Option<(&[u8], &[BString])>,
) -> Option<Flow> {
	let default_shell: &[u8] = if vp.mode == ModeId::Bash {
		b"bash"
	} else {
		b"sh"
	};
	let mut argv =
		Vec::with_capacity(3 + shebang.map_or(0, |(_, opts)| opts.len()) + st(vp).argv.len());
	if let Some((shell, opts)) = shebang {
		argv.push(BString::from(shell));
		argv.extend_from_slice(opts);
		// Protect option-like relative script paths (such as `-dir/s`) with
		// `--` only when `opts` itself parses completely and `ShellArgs::parse`
		// is still parsing options after `opts` (so `--rcfile`, `-`, zsh's `-b`,
		// `--`, `-s foo`, `-c`, and explicit script operands never get a stray
		// `--`).
		if matches!(
			ShellArgs::parse(&argv),
			Ok(prefix) if matches!(prefix.input, Input::Stdin) && prefix.args.is_empty()
		) {
			let mut probe = argv.clone();
			probe.push(BString::from("--"));
			if matches!(
				ShellArgs::parse(&probe),
				Ok(prefix) if matches!(prefix.input, Input::Stdin) && prefix.args.is_empty()
			) {
				argv.push(BString::from("--"));
			}
		}
	} else {
		argv.push(BString::from(default_shell));
		argv.push(BString::from("--"));
	}
	argv.push(BString::from(path));
	argv.extend_from_slice(st(vp).argv.get(1..).unwrap_or_default());
	let args = match ShellArgs::parse(&argv) {
		Ok(args) => args,
		Err(err) => return reply(vp, 2, err.render(&argv[0]), err.status()),
	};
	if args.help {
		return reply(vp, 1, args.help_text(), 0);
	}
	if args.version {
		return reply(vp, 1, args.version_text(), 0);
	}
	if args.pretty_print {
		let diag = crate::bash::diag::Diag::Unsupported {
			what: std::borrow::Cow::Borrowed("--pretty-print in a nested shell"),
		};
		k.diag(cx, vp, line, diag);
		let s = st(vp);
		s.status = 2;
		s.stage = Stage::Output;
		return None;
	}
	let pairs = env_pairs(env);
	let mut dollar0 = args.dollar0_in(&pairs);
	let mut found = None;
	let loaded;
	let (src, stdin, origin) = match &args.input {
		Input::Command(cmd) => (cmd.as_slice(), false, "c"),
		Input::Stdin => (&b""[..], true, "s"),
		Input::Script(selected) if selected.as_slice() == path => (text, false, ""),
		Input::Script(selected) => {
			match read_script_input(k, vp, cx, env, &args, selected, &mut dollar0) {
				Ok((other, resolved)) => {
					loaded = other;
					found = resolved;
					(loaded.as_slice(), false, "")
				},
				Err(flow) => return flow,
			}
		},
	};
	// Bash starts a shebang-less script with POSIX mode off when it reads
	// `$PWD`; an explicit `#!` shell honors its own startup mode.
	let posix =
		shebang.is_some() && args.mode.dialect() != Dialect::Zsh && args.posix_at_start(&pairs);
	let new = New {
		args: &args,
		env,
		pairs: &pairs,
		dollar0: &dollar0,
		argv0: found.as_ref().unwrap_or(&dollar0),
		origin,
		posix,
		script_file: true,
	};
	launch(k, vp, cx, &new, src, stdin)
}

/// The environment as name/value pairs.
fn env_pairs(env: &EnvView) -> Vec<(BString, BString)> {
	env.iter()
		.map(|(n, v)| (BString::from(n.as_bytes()), BString::from(v.as_bytes())))
		.collect()
}

/// What a new shell starts from.
struct New<'a> {
	args:        &'a ShellArgs,
	env:         &'a EnvView,
	/// [`Self::env`] as pairs.
	pairs:       &'a [(BString, BString)],
	dollar0:     &'a [u8],
	/// The script as `BASH_SOURCE` and diagnostics name it: where `PATH` had it,
	/// else `$0`.
	argv0:       &'a [u8],
	/// `$-`'s `c` or `s` (`MiscKey::RunOrigin`), empty for a script.
	origin:      &'static str,
	/// Whether the shell starts in POSIX mode (`--posix`, `-o posix`,
	/// `POSIXLY_CORRECT`) when it reads the inherited `$PWD` ([`new_pwd`]).
	posix:       bool,
	/// Started by [`start_script`] (see [`EventData::Subshell`]).
	script_file: bool,
}

/// Start the new shell `new` describes, reading `src` (standard input when
/// `stdin`) after its startup files, and wait for it.
#[expect(
	clippy::unnecessary_wraps,
	reason = "`start` and `start_script` both return `Option<Flow>` (the nested-shell entry \
	          protocol), so the wrap is shared by every caller"
)]
fn launch(
	k: &mut Kernel,
	vp: &mut Vproc,
	cx: &mut Cx<'_>,
	new: &New<'_>,
	src: &[u8],
	stdin: bool,
) -> Option<Flow> {
	let New { args, env, pairs, posix, script_file, .. } = *new;
	// The environment the new shell starts from, with the `$PWD` it binds:
	// bash binds it before it expands `BASH_ENV` or `ENV`.
	let rebound;
	let pairs = match new_pwd(k, cx, vp, pairs, posix) {
		Ok(None) => pairs,
		Ok(Some(pwd)) => {
			rebound = with_pwd(pairs, pwd);
			&rebound[..]
		},
		Err(key) => return Some(Flow::Block(key)),
	};
	// The startup files (`BASH_ENV` for a non-interactive bash): the first
	// readable candidate of each.
	let home = env
		.get(b"HOME")
		.map_or_else(|| cx.host.user().home, |h| BString::from(h.as_bytes()));
	let mut startup = Vec::new();
	let mut notes = Vec::new();
	// A program's shell sets up no user completion or history: an
	// interactive nested shell skips its rc files
	// ([`crate::bash::Profile::Tool`]).
	let rc = match super::is_tool(cx.store, vp) {
		Ok(tool) => !tool,
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	match args.startup_files_with(pairs, &home, args.interactive, rc) {
		Ok(files) => {
			for candidates in files {
				for path in candidates {
					let path = probe::absolute(&vp.cwd, &path);
					match command_probe(k, cx, vp, &Probe::Read { path }) {
						Err(key) => return Some(Flow::Block(key)),
						Ok(ProbeResult::Bytes(Ok(text))) => {
							startup.push(text);
							break;
						},
						Ok(_) => {},
					}
				}
			}
		},
		Err(err) => {
			notes.extend_from_slice(&args.shell_name);
			notes.extend_from_slice(b": ");
			notes.extend_from_slice(err.to_string().as_bytes());
			notes.push(b'\n');
		},
	}
	let mut child = match fresh_shell(k, cx, vp, new, pairs) {
		Ok(child) => child,
		Err(err) => {
			k.fail(err);
			return Some(Flow::Discard(1));
		},
	};
	if let Some(text) = args.listing_text() {
		child
			.out
			.push_back(PendingWrite { fd: 1, bytes: text.into(), off: 0 });
	}
	if !notes.is_empty() {
		child
			.out
			.push_back(PendingWrite { fd: 2, bytes: notes.into(), off: 0 });
	}
	let mut kind = FrameKind::script(src, crate::bash::syntax::Pos::START, ScriptKind::Run);
	if let FrameKind::Script { stdin: s, .. } = &mut kind {
		*s = stdin;
	}
	child.frames.push(Frame::new(None, 0, kind));
	if k.mask.contains(crate::bash::event::EventKind::UnitCompiled)
		&& k.trace_sources.len() < crate::bash::trace::history::HISTORY_EVENTS
	{
		let source = exec::ScriptSource {
			literal: if stdin {
				None
			} else {
				exec::literal_script_origin(vp, src, true)
			},
			runner:  exec::command_origin(vp),
		};
		k.trace_sources
			.entry(child.vpid)
			.or_default()
			.insert(child.frames.len(), source);
	}
	for text in startup.iter().rev() {
		push_script(&mut child, text, 1, ScriptKind::Source);
	}
	let vpid = child.vpid;
	k.emit_op(cx, vp, 0, EventData::Subshell { child: vpid, script_file });
	k.spawned.push(Box::new(child));
	let s = st(vp);
	s.wait_for = vec![vpid];
	s.waiting = Some(Awaited::Jobs { force: true });
	s.stage = Stage::Await;
	Some(Flow::Block(WaitKey::Proc(vpid)))
}

/// The `$PWD` a new shell binds, as bash 5.2.37 binds it; `None` keeps the
/// inherited one as it is. An inherited absolute `$PWD` that names the working
/// directory (the same file, however it is spelled: `D/`, a symlink to `D`)
/// stays. A shell that starts in POSIX mode (`posix`) binds its lexical form
/// instead (`.` and `..` resolved textually, a leading `//` kept), or the
/// working directory where that form, or a prefix before one of its `..`, is
/// no directory. Any other `$PWD` gives way to the working directory, unless
/// the working directory cannot be stat'ed (it was removed): then any
/// inherited `$PWD` stays as it is.
fn new_pwd(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	env: &[(BString, BString)],
	posix: bool,
) -> Result<Option<BString>, WaitKey> {
	let cwd = vp.cwd.clone();
	let Some((_, pwd)) = env.iter().find(|(name, _)| name.as_slice() == b"PWD") else {
		return Ok(Some(cwd));
	};
	if *pwd != cwd {
		// bash keeps any inherited `$PWD` where it cannot read the working
		// directory (it was removed).
		if stat(k, cx, vp, &cwd)?.is_none() {
			return Ok(None);
		}
		if probe::absolute(&cwd, pwd) != *pwd || !same_file(k, cx, vp, pwd, &cwd)? {
			return Ok(Some(cwd));
		}
	}
	if !posix {
		return Ok(None);
	}
	let is_dir = |stat: Option<Stat>| stat.is_some_and(|stat| stat.kind == StatKind::Dir);
	let mut at = 0;
	for part in pwd.split(|&c| c == b'/') {
		if part == b".." && !is_dir(stat(k, cx, vp, &builtins::dir::logical(b"/", &pwd[..at]))?) {
			return Ok(Some(cwd));
		}
		at += part.len() + 1;
	}
	let mut lexical = builtins::dir::logical(b"/", pwd);
	if pwd.starts_with(b"//") && pwd.get(2) != Some(&b'/') {
		lexical.insert(0, b'/');
	}
	if !is_dir(stat(k, cx, vp, &lexical)?) {
		return Ok(Some(cwd));
	}
	Ok(Some(lexical))
}

/// `env` (sorted by name, as an [`EnvView`] is) with `PWD` bound to `pwd`.
fn with_pwd(env: &[(BString, BString)], pwd: BString) -> Vec<(BString, BString)> {
	let mut env = env.to_vec();
	match env.binary_search_by(|(name, _)| name.as_slice().cmp(b"PWD")) {
		Ok(at) => env[at].1 = pwd,
		Err(at) => env.insert(at, (BString::from("PWD"), pwd)),
	}
	env
}

/// `stat` of `path`, following links.
fn stat(k: &Kernel, cx: &mut Cx<'_>, vp: &mut Vproc, path: &[u8]) -> Result<Option<Stat>, WaitKey> {
	let probe = Probe::Stat { path: BString::from(path), follow: true };
	Ok(match command_probe(k, cx, vp, &probe)? {
		ProbeResult::Stat(stat) => stat,
		_ => None,
	})
}

/// Whether `a` and `b` name the same file: the same device and inode
/// ([`Stat::same_file`]), or the same canonical path where the filesystem
/// gives no inode (`ino` 0, as for every file of the OS filesystem on
/// Windows).
fn same_file(
	k: &Kernel,
	cx: &mut Cx<'_>,
	vp: &mut Vproc,
	a: &[u8],
	b: &[u8],
) -> Result<bool, WaitKey> {
	let (Some(stat_a), Some(stat_b)) = (stat(k, cx, vp, a)?, stat(k, cx, vp, b)?) else {
		return Ok(false);
	};
	if stat_a.ino != 0 && stat_b.ino != 0 {
		return Ok(stat_a.same_file(&stat_b));
	}
	let mut real = |path: &[u8]| {
		let probe = Probe::RealPath { path: BString::from(path) };
		command_probe(k, cx, vp, &probe).map(|answer| match answer {
			ProbeResult::Path(real) => real,
			_ => None,
		})
	};
	Ok(matches!((real(a)?, real(b)?), (Some(real_a), Some(real_b)) if real_a == real_b))
}

/// A child of `vp` holding a new shell's state (see the module docs).
fn fresh_shell(
	k: &mut Kernel,
	cx: &mut Cx<'_>,
	vp: &Vproc,
	new: &New<'_>,
	env: &[(BString, BString)],
) -> Result<Vproc, StoreError> {
	let New { args, dollar0, argv0, origin, .. } = *new;
	let vpid = k.vpid(cx.store);
	let (mut image, _) = state::fork_image(&k.root, cx.store, vp)?;
	// Nothing of the parent shell shows through.
	image.clear_vars();
	let mut hidden = Vec::new();
	for table in [Table::Func, Table::Alias, Table::CmdHash, Table::DirStack] {
		image.each_record(table, &mut |key, _| hidden.push(key.to_buf()));
	}
	// Signals ignored by the parent stay ignored (a new process inherits
	// them); every other trap is reset.
	image.each_record(Table::Trap, &mut |key, rec| {
		let ignored = matches!(
			(key, rec),
			(Key::Trap(TrapKey::Signal(_)), Record::Trap { action, .. }) if action.is_empty()
		);
		if !ignored {
			hidden.push(key.to_buf());
		}
	});
	hidden.extend(
		[
			MiscKey::LastArg,
			MiscKey::History,
			MiscKey::HistoryCounts,
			MiscKey::HistoryTimes,
			MiscKey::ZshHistory,
			MiscKey::ZshHistoryState,
			MiscKey::ZshHistoryLine,
			MiscKey::ZshHistoryStack,
			MiscKey::DisabledBuiltins,
			MiscKey::LoadedBuiltins,
			MiscKey::ForeignEnv,
			MiscKey::HardIgnored,
		]
		.map(KeyBuf::Misc),
	);
	for key in hidden {
		image.del(key.as_key());
	}
	let vpid_text = BString::from(vpid.0.to_string());
	let interactive = if args.interactive { "1" } else { "0" };
	for (key, value) in [
		(MiscKey::Argv0, BString::from(argv0)),
		(MiscKey::Dollar0, BString::from(dollar0)),
		(MiscKey::ShellPid, vpid_text.clone()),
		(MiscKey::NestedShell, vpid_text),
		(MiscKey::RunOrigin, BString::from(origin)),
		(MiscKey::Interactive, BString::from(interactive)),
	] {
		image.put(Key::Misc(key), Record::Misc(value));
	}
	image.put(Key::Misc(MiscKey::Positional), Record::Words(args.args.clone()));
	// The environment, as `Shell::create` imports it.
	let mut foreign = Vec::new();
	for (name, value) in env {
		if let Some(func) = exported_function_name(name) {
			if shadowed_legacy_export(env, name, func) {
				continue;
			}
			if let Some(rec) = imported_function(k, func, value) {
				if let Record::Func { unit, .. } = &rec
					&& let Some(unit) = k.engine.cached(unit)
				{
					exec::announce(k, cx, vp.vpid, vp.runs.front(), &unit, unit.line);
				}
				image.put(Key::Func(BStr::new(func)), rec);
			}
		} else if is_ident(name) {
			image.set_var(name, Some(Var::scalar(value.clone(), Attrs::EXPORT)));
		} else {
			let mut entry = name.clone();
			entry.push(b'=');
			entry.extend_from_slice(value);
			foreign.push(entry);
		}
	}
	if !foreign.is_empty() {
		image.put(Key::Misc(MiscKey::ForeignEnv), Record::Words(foreign));
	}
	let zsh = args.mode.dialect() == crate::bash::ids::Dialect::Zsh;
	let shlvl = env
		.iter()
		.find(|(n, _)| n.as_slice() == b"SHLVL")
		.map_or(0, |(_, v)| super::imported_shlvl(v, zsh));
	image.set_var(b"SHLVL", Some(Var::scalar((shlvl + 1).to_string(), Attrs::EXPORT)));
	// `$PPID` is the parent shell's `$$`.
	let ppid = match state::record(cx.store, vp, Key::Misc(MiscKey::ShellPid))? {
		Some(Record::Misc(v)) => std::str::from_utf8(v)
			.ok()
			.and_then(|v| v.parse().ok())
			.unwrap_or(k.shell_pid),
		_ => k.shell_pid,
	};
	let need_shell = image.var(b"SHELL").is_none();
	let values = if args.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		super::zsh_startup_values(cx, k.engine.config().platform)
	} else {
		startup_values(cx, &args.shell_name, ppid, k.engine.config().platform, super::StartupVars {
			lookup_shell: need_shell,
			interactive:  args.interactive,
		})
	};
	for (name, var, forced) in values {
		// bash leaves `HOME` unset when the environment has none (`env -i
		// bash -c …`, `env -u HOME sh -c …`); zsh sets it.
		if name == b"HOME" && !zsh {
			continue;
		}
		if forced || image.var(name).is_none() {
			image.set_var(name, Some(var));
		}
	}
	let mut child =
		Vproc::new(vpid, Some(vp.vpid), vp.fds.clone(), vp.cwd.clone(), Some(image), true);
	child.rlimits.clone_from(&vp.rlimits);
	child.lineage.clone_from(&vp.lineage);
	child.source_snapshot.clone_from(&vp.source_snapshot);
	// A new shell's options, then the invocation's.
	state::reset_options(&mut k.root, cx.store, &mut child);
	for opt in [OptId::LoginShell, OptId::RestrictedShell] {
		let rec = Some(Record::Opt(false));
		state::store_record(&mut k.root, cx.store, &mut child, KeyBuf::Opt(opt), rec);
	}
	for (opt, on) in args.startup_options(env, args.interactive) {
		if opt == OptId::Posix {
			state::set_posix(&mut k.root, cx.store, &mut child, on)?;
		} else {
			let rec = Some(Record::Opt(on));
			state::store_record(&mut k.root, cx.store, &mut child, KeyBuf::Opt(opt), rec);
		}
	}
	state::sync_option_vars(&mut k.root, cx.store, &mut child)?;
	child.mode = args.mode;
	child.zsh = None;
	if args.mode.dialect() == crate::bash::ids::Dialect::Zsh {
		let start = super::mode::ZshStart {
			mode:        args.mode,
			options:     &args.zsh_options,
			interactive: args.interactive,
			login:       args.login_flag || args.login_name,
			stdin:       matches!(args.input, Input::Stdin),
		};
		super::mode::init_zsh_options(&mut k.root, cx.store, &mut child, &start)?;
	}
	builtins::hard_ignore(k, cx.store, vp, &mut child)?;
	Ok(child)
}
