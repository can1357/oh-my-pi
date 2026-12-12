//! pi's commands that need more than argv and stdio: host callouts
//! ([`Resolved::Tool`](crate::bash::Resolved::Tool)) that run their operands in
//! subshells of the caller through the engine.
//!
//! - `timeout`: runs its command in a labeled subshell
//!   ([`ShellApi::run_subshell_in`]), signals that tree at the deadline
//!   ([`SigTarget::Label`](crate::bash::SigTarget::Label)), waits for it and
//!   the externals it started, and escalates to `KILL` after `-k`. Once its
//!   command ended it kills what that left running ([`SpawnLog::sweep`]).
//! - `time` with options (`-l`, `-v`, `-p`): runs its command in a subshell and
//!   reports the times and resource usage of the externals it waited for
//!   ([`crate::bash::ProcUsage`]), as macOS and GNU `/usr/bin/time` do.
//! - `nohup`: runs its command in a detached tree ([`Lineage::detached`]): the
//!   shell's cancel spares it and the spawner leaves its externals running when
//!   the shell is torn down.
//! - `setsid`: util-linux's options over the same detached tree; `-f` answers
//!   at once and leaves the tree running.
//! - `git` (with `PI_SMART_GIT`/`PI_GIT_GUARD`, or `git worktree` subcommands):
//!   the [`crate::git`] layers on a worker thread, then the git binary found on
//!   `PATH`, by absolute path so it never resolves back to the tool.
//!   Non-`worktree` invocations defer to `PATH` via `Host::defers_to_path` when
//!   no layer is on.
//! - `urlmap`: the session's URL mounts ([`crate::mounts`]), which live with
//!   its filesystem rather than in any utility.
//! - pi's extras that run command lines (`env`, `ifne`, `xargs`, `find`): the
//!   utility runs on the session's runtime, and each command it runs is a
//!   subshell of the caller ([`crate::extras`] for the other extras).
//!
//! The engine reports a callout as [`Step::Call`](crate::bash::Step::Call);
//! the session driver owns a [`ToolCalls`] and hands it every call, every
//! [`Step::Done`](crate::bash::Step::Done) of a run that is not its own, and a
//! [`ToolCalls::poll`] on each turn, parking no longer than
//! [`ToolCalls::next_deadline`]. A tool's subshells are ordinary runs of the
//! engine: functions, builtins and externals run as anywhere else, and the
//! tool only watches their `Done`.
//!
//! The `kill` builtin is the engine's intrinsic (`%job` operands stay on the
//! virtual signal bus); the host's policy for OS pids is
//! [`crate::host::check_signal_target`].

mod extra;
mod git;
mod nohup;
mod setsid;
mod time;
mod timeout;
mod urlmap;

use std::{collections::VecDeque, sync::Arc, task::Waker, time::Duration};
#[cfg(unix)]
use std::{
	io,
	task::{Context, Poll},
};

use bstr::{BStr, BString, ByteSlice};
use parking_lot::Mutex;

#[cfg(unix)]
use crate::bash::{ExitStatus, ProcEvent, Signal};
use crate::{
	bash::{
		CallId, CallOutcome, ControlHandle, Cx, ExtProc, IoPoll, Lineage, NativeRef, ProcUsage,
		RunId, Script, Shell, ShellApi, ToolCall, ToolRef,
	},
	commands::CommandSlot,
	extras::{ExtrasGate, ReportedError, Speech},
	git::{GitLayers, flag_on},
	vfs::VfsFs,
};

const TIMEOUT: ToolRef = ToolRef(1);
const NOHUP: ToolRef = ToolRef(2);
const GIT: ToolRef = ToolRef(3);
/// Every extra that runs command lines; `argv[0]` names it.
const EXTRA: ToolRef = ToolRef(4);
const URLMAP: ToolRef = ToolRef(5);
const TIME: ToolRef = ToolRef(6);
const SETSID: ToolRef = ToolRef(7);

/// pi's tools other than the extras, by name; [`ToolConfig::lookup`] offers
/// `timeout`, `nohup`, `setsid`, and `git` (non-`worktree` calls defer to
/// `PATH` when no git layer is active).
const TOOLS: [(&str, ToolRef); 6] = [
	("time", TIME),
	("timeout", TIMEOUT),
	("urlmap", URLMAP),
	("nohup", NOHUP),
	("setsid", SETSID),
	("git", GIT),
];

/// The switch that hands `nohup` to the system binary.
const NOHUP_OFF: &str = "PI_DISABLE_NOHUP_BUILTIN";

/// The switch that hands `setsid` to the system binary.
const SETSID_OFF: &str = "PI_DISABLE_SETSID_BUILTIN";

/// The switch that hands `timeout` to the system binary.
const TIMEOUT_OFF: &str = "PI_DISABLE_TIMEOUT_BUILTIN";

/// The commands pi adds to bash's own builtins, sorted.
///
/// `time`, `timeout`, `urlmap`, `nohup`, `setsid` and the extras [`ExtrasGate`]
/// offers, in a shell whose starting environment turns on the switches `on`
/// names ([`flag_on`] of their values). Not `git`, whose layers wrap the
/// binary.
/// omp's bash tool lists them to the model.
pub fn builtins(on: impl Fn(&str) -> bool) -> Vec<&'static str> {
	let extras = ExtrasGate::from_switches(&on);
	let mut names: Vec<&'static str> = omp_builtins::extras::extras()
		.filter(|&(name, kind)| extras.allows(name, kind))
		.map(|(name, _)| name)
		.chain(["time", "urlmap"])
		.chain((!on(TIMEOUT_OFF)).then_some("timeout"))
		.chain((!on(NOHUP_OFF)).then_some("nohup"))
		.chain((!on(SETSID_OFF)).then_some("setsid"))
		.collect();
	names.sort_unstable();
	names
}

/// Whether tool `name` was given an option it does not implement, so
/// `PATH`'s program of that name runs instead
/// ([`crate::bash::Host::defers_to_path`]): `time -o file`.
pub fn lacks_option(name: &BStr, argv: &[BString]) -> bool {
	name == "time" && time::lacks_option(argv)
}

/// Every name [`ToolConfig::lookup`] or [`ToolConfig::native_extra`] can
/// resolve, whatever the session's switches: the tools and all of pi's
/// extras.
pub fn names() -> impl Iterator<Item = &'static str> {
	TOOLS
		.iter()
		.map(|&(name, _)| name)
		.chain(omp_builtins::extras::extras().map(|(name, _)| name))
}

/// Which tools a session offers; fixed when the session starts, as pi
/// registers its builtins once per shell.
#[derive(Clone, Default)]
pub struct ToolConfig {
	/// `nohup` is the tool (off with `PI_DISABLE_NOHUP_BUILTIN`: the system
	/// binary runs).
	pub nohup:             bool,
	/// `setsid` is the tool (off with `PI_DISABLE_SETSID_BUILTIN`: the
	/// system binary runs).
	pub setsid:            bool,
	/// `timeout` is the tool (off with `PI_DISABLE_TIMEOUT_BUILTIN`: the
	/// system binary runs).
	pub timeout:           bool,
	/// The `git` layers on at the start; when none is active, non-`worktree`
	/// invocations defer to `PATH` in `Host::defers_to_path`, while `git
	/// worktree` still runs through the wrapper to report created worktrees.
	pub git:               GitLayers,
	/// The session's filesystem slot ([`VfsFs::filesystem`], read per call):
	/// what pi's extras run on, and whose native paths in-process `git
	/// worktree add` may touch. `None` when every path is native (`StdFs`).
	pub vfs:               Option<VfsFs>,
	/// pi's extras the shell offers (`PI_DISABLE_UUTILS_*`).
	pub extras:            ExtrasGate,
	/// Where pi's extras run, and with it the extras that run command lines;
	/// without one those fail.
	pub runtime:           Option<tokio::runtime::Handle>,
	/// The reported-error flag of the command in flight, for the extras.
	pub reported_error:    ReportedError,
	/// The application's speech synthesizer, for `say`.
	pub speech:            Speech,
	/// The session commands of the run in flight ([`crate::commands`]).
	pub commands:          CommandSlot,
	/// Worktrees created by `git worktree add` during the current command.
	pub created_worktrees: CreatedWorktrees,
}

impl ToolConfig {
	/// The tools and extras a shell started with environment `env` offers,
	/// on the filesystem slot `vfs`, running extras on `runtime`.
	pub fn from_env(
		env: &[(BString, BString)],
		vfs: Option<VfsFs>,
		runtime: tokio::runtime::Handle,
	) -> Self {
		let var = |name: &str| {
			env.iter()
				.rev()
				.find(|(k, _)| k == name.as_bytes())
				.and_then(|(_, v)| v.to_str().ok())
		};
		let on = |name: &str| flag_on(var(name));
		Self {
			nohup: !on(NOHUP_OFF),
			setsid: !on(SETSID_OFF),
			timeout: !on(TIMEOUT_OFF),
			git: GitLayers::from_env(var),
			vfs,
			extras: ExtrasGate::from_switches(on),
			runtime: Some(runtime),
			reported_error: ReportedError::default(),
			speech: Speech::default(),
			commands: CommandSlot::default(),
			created_worktrees: CreatedWorktrees::default(),
		}
	}

	/// The tool `name` resolves to, if it is one of these.
	pub fn lookup(&self, name: &BStr) -> Option<ToolRef> {
		let tool = TOOLS
			.iter()
			.find(|&&(tool, _)| tool.as_bytes() == name.as_bytes())
			.map(|&(_, tool)| tool);
		match tool {
			Some(NOHUP) => self.nohup.then_some(NOHUP),
			Some(SETSID) => self.setsid.then_some(SETSID),
			Some(TIMEOUT) => self.timeout.then_some(TIMEOUT),
			Some(GIT) => Some(GIT),
			Some(tool) => Some(tool),
			None => self.extra(name),
		}
	}

	/// The tool `name` resolves to when it is an offered extra that runs
	/// command lines (`env`, `xargs`, `find`, `awk`, `perl`, …), not one of
	/// pi's other tools: what a process shell offers
	/// ([`crate::process::NativeHost::offer_extras`]).
	pub fn extra(&self, name: &BStr) -> Option<ToolRef> {
		self.extras.runs_commands(name).then_some(EXTRA)
	}

	/// The extra `name` resolves to when it is an offered extra that runs
	/// as a task ([`crate::extras::ExtraTask`]).
	pub fn native_extra(&self, name: &BStr) -> Option<NativeRef> {
		self.extras.native(name)
	}

	/// The filesystem extras started now run on.
	pub fn filesystem(&self) -> omp_vfs::Fs {
		self
			.vfs
			.as_ref()
			.map_or_else(omp_vfs::Fs::native, VfsFs::filesystem)
	}

	/// Whether `path` is a plain host filesystem object.
	fn native(&self, path: &std::path::Path) -> bool {
		self
			.vfs
			.as_ref()
			.is_none_or(|fs| fs.filesystem().is_native_local(path))
	}
}

/// Worktree paths created by `git worktree add` during a command, keyed by
/// [`RunId`]. Only accepts records for active runs so late background
/// completions cannot leak.
#[derive(Clone, Default)]
pub struct CreatedWorktrees(Arc<Mutex<CreatedWorktreesState>>);

#[derive(Default)]
struct CreatedWorktreesState {
	active: Option<RunId>,
	paths:  Vec<std::path::PathBuf>,
}

impl CreatedWorktrees {
	/// Marks `run` as the active foreground run, clearing any stale paths from
	/// an earlier run.
	pub fn begin_run(&self, run: RunId) {
		let mut state = self.0.lock();
		state.active = Some(run);
		state.paths.clear();
	}

	/// Records `path` if `run` is the currently active run, ignoring duplicates.
	pub fn push(&self, run: RunId, path: &std::path::Path) {
		let mut state = self.0.lock();
		if state.active == Some(run) && !state.paths.iter().any(|existing| existing == path) {
			state.paths.push(path.to_path_buf());
		}
	}

	/// Takes and clears all recorded paths if `run` is the active run.
	pub fn take_for_run(&self, run: RunId) -> Vec<String> {
		let mut state = self.0.lock();
		if state.active != Some(run) {
			return Vec::new();
		}
		state.active = None;
		state
			.paths
			.drain(..)
			.map(|path| path.to_string_lossy().into_owned())
			.collect()
	}
}

/// The externals spawned in labeled subshell trees, and which trees `time`
/// measures.
///
/// The host hands each spawn whose [`Lineage::label`] is set to
/// [`SpawnLog::track`]. `timeout` waits for those externals, escalates on them
/// and kills what they leave running ([`SpawnLog::sweep`]); the externals of an
/// ended tool pass to the tool it ran in ([`SpawnLog::adopt`]). The host spawns
/// the externals of measured labels for measurement ([`SpawnLog::measured`]).
/// Cheap to clone; clones share the log.
#[derive(Clone, Default)]
pub struct SpawnLog(Arc<Mutex<LogState>>);

#[derive(Default)]
struct LogState {
	spawns:   Vec<Spawn>,
	/// Labels of `time` subshells and of the tool subshells below them.
	measured: Vec<u32>,
}

/// One recorded external.
#[cfg_attr(not(unix), expect(dead_code, reason = "only the Unix sweep reads the scope"))]
struct Spawn {
	label:    u32,
	pid:      u32,
	/// [`ExtProc::pgid`]: the group it leads (with `Sessions::Detach` also
	/// the session), or the group it joined.
	group:    Option<u32>,
	/// Spawned in a `nohup` tree ([`Lineage::detached`]).
	detached: bool,
	/// [`crate::sys::proc::now`] when the engine let go of it, read while it
	/// was still unreaped ([`Tracked`]); `None` while the engine holds it.
	released: Option<u64>,
}

impl SpawnLog {
	/// Record `child`, spawned with `lineage`, and hand it back: on Unix a
	/// labeled external outside `nohup` comes back [`Tracked`].
	pub fn track(&self, lineage: Lineage, child: Box<dyn ExtProc>) -> Box<dyn ExtProc> {
		if lineage.label == 0 {
			return child;
		}
		self.0.lock().spawns.push(Spawn {
			label:    lineage.label,
			pid:      child.pid(),
			group:    child.pgid(),
			detached: lineage.detached,
			released: None,
		});
		#[cfg(unix)]
		if !lineage.detached {
			return Box::new(Tracked { child, log: self.clone(), released: false });
		}
		child
	}

	/// The tracked external `pid` is about to be reaped or let go of.
	#[cfg(unix)]
	fn release(&self, pid: u32) {
		// 0 when the clock cannot be read: no member predates it, so a sweep
		// leaves the scope alone.
		let at = crate::sys::proc::now().unwrap_or(0);
		// Unique: every other unreleased record is of an unreaped process.
		if let Some(spawn) = self
			.0
			.lock()
			.spawns
			.iter_mut()
			.find(|s| s.pid == pid && !s.detached && s.released.is_none())
		{
			spawn.released = Some(at);
		}
	}

	/// Whether externals of label `label` run for `time`, which reports
	/// their resource usage
	/// ([`NativeSpawner::spawn_measured`](crate::sys::NativeSpawner::spawn_measured)).
	pub fn measured(&self, label: u32) -> bool {
		label != 0 && self.0.lock().measured.contains(&label)
	}

	/// The recorded externals of `labels` that are still running.
	fn live(&self, labels: &[u32]) -> Vec<u32> {
		self
			.0
			.lock()
			.spawns
			.iter()
			.filter(|s| labels.contains(&s.label) && running(s.pid))
			.map(|s| s.pid)
			.collect()
	}

	fn forget(&self, labels: &[u32]) {
		self.0.lock().spawns.retain(|s| !labels.contains(&s.label));
	}

	/// The externals of `labels`, an ended tool's tree, belong to the tree of
	/// `parent`, the tool it ran in: a process stays in its group when the
	/// program that started it exits.
	fn adopt(&self, labels: &[u32], parent: u32) {
		for spawn in &mut self.0.lock().spawns {
			if labels.contains(&spawn.label) {
				spawn.label = parent;
			}
		}
	}

	/// `KILL` what the externals of `labels` left running: each one the
	/// engine still holds, with every member of the group or session it
	/// leads. `nohup`'s externals are spared, and so is a process that moved
	/// to a group or session of its own (a daemon's `setsid`).
	///
	/// A scope's id is the external's while the external is unreaped. Later
	/// it names another scope only once this one emptied and the pid was
	/// reused, so a member that started before the external was released
	/// ([`Spawn::released`]) has kept the scope from emptying and every member
	/// is the external's. A released scope without such a member is left
	/// alone. Starting in the same clock tick counts as before: reusing the
	/// pid takes the pid counter a full wrap.
	#[cfg(unix)]
	fn sweep(&self, labels: &[u32]) {
		use crate::sys::proc;

		// (pid, whether it leads its group, released)
		let spawns: Vec<(i32, bool, Option<u64>)> = self
			.0
			.lock()
			.spawns
			.iter()
			.filter(|s| !s.detached && labels.contains(&s.label))
			.filter_map(|s| Some((i32::try_from(s.pid).ok()?, s.group == Some(s.pid), s.released)))
			.collect();
		if spawns.is_empty() {
			return;
		}
		let Ok(table) = proc::list() else {
			return;
		};
		let me = std::process::id() as i32;
		let scope = |id: i32| {
			table
				.iter()
				.filter(move |p| p.pid != me && (p.sid == id || p.pgid == id))
		};
		let mut doomed: Vec<&proc::ProcInfo> = Vec::new();
		for (pid, leads, released) in spawns {
			if leads {
				if released.is_none_or(|at| scope(pid).any(|p| p.start <= at)) {
					doomed.extend(scope(pid));
				}
			} else if released.is_none() {
				// The pid is its only scope (`Sessions::Inherit`), or the group
				// is another external's.
				doomed.extend(table.iter().filter(|p| p.pid == pid));
			}
		}
		doomed.sort_unstable_by_key(|p| p.pid);
		doomed.dedup_by_key(|p| p.pid);
		proc::signal_each(doomed, libc::SIGKILL);
	}

	/// Off Unix externals are not watched ([`running`]).
	#[cfg(not(unix))]
	#[allow(
		clippy::unused_self,
		clippy::missing_const_for_fn,
		reason = "the same method as the Unix one, which reads the log; const here would make \
		          callers const off Unix only"
	)]
	fn sweep(&self, _labels: &[u32]) {}

	/// Measure the externals of `label`, and of the labels started below it.
	fn measure(&self, label: u32) {
		self.0.lock().measured.push(label);
	}

	fn unmeasure(&self, labels: &[u32]) {
		self
			.0
			.lock()
			.measured
			.retain(|label| !labels.contains(label));
	}
}

/// An external of a labeled tree ([`SpawnLog::track`]): marks its spawn
/// released when the engine reaps it ([`ExtProc::usage`]) or lets go of it,
/// before the process is reaped.
#[cfg(unix)]
struct Tracked {
	child:    Box<dyn ExtProc>,
	log:      SpawnLog,
	released: bool,
}

#[cfg(unix)]
impl Tracked {
	fn release(&mut self) {
		if !std::mem::replace(&mut self.released, true) {
			self.log.release(self.child.pid());
		}
	}
}

#[cfg(unix)]
impl ExtProc for Tracked {
	fn take_custody(&mut self) {
		self.child.take_custody();
	}

	fn pid(&self) -> u32 {
		self.child.pid()
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		self.child.poll_wait(cx)
	}

	fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
		self.child.poll_event(cx)
	}

	fn pgid(&self) -> Option<u32> {
		self.child.pgid()
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.child.signal(sig)
	}

	fn stop(&mut self) -> io::Result<()> {
		self.child.stop()
	}

	fn cont(&mut self) -> io::Result<()> {
		self.child.cont()
	}

	fn usage(&mut self) -> Option<ProcUsage> {
		self.release();
		self.child.usage()
	}
}

#[cfg(unix)]
impl Drop for Tracked {
	fn drop(&mut self) {
		self.release();
	}
}

/// Whether `pid` runs (exited but unreaped counts as gone).
#[cfg(unix)]
fn running(pid: u32) -> bool {
	i32::try_from(pid)
		.ok()
		.and_then(crate::sys::proc::info)
		.is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
}

/// Externals off Unix are not watched: their process tree is the Job
/// Object's, which the spawner ends with the subshell.
#[cfg(not(unix))]
const fn running(_pid: u32) -> bool {
	false
}

/// Send `signal` to `pid`'s process group (each external leads its own),
/// or to `pid` alone.
#[cfg(unix)]
fn signal_os(pid: u32, signal: crate::bash::Signal, group: bool) {
	let Ok(pid) = i32::try_from(pid) else {
		return;
	};
	let number = i32::from(signal.number(crate::bash::Platform::current()));
	let target = if group { -pid } else { pid };
	// SAFETY: plain syscall without pointer arguments.
	unsafe { libc::kill(target, number) };
}

#[cfg(not(unix))]
const fn signal_os(_pid: u32, _signal: crate::bash::Signal, _group: bool) {}

/// Lineage labels handed out to tool subshells, and which label each was
/// started under (a `timeout` inside another one's command).
#[derive(Default)]
struct Labels {
	last:    u32,
	parents: Vec<(u32, u32)>,
	/// Where measured labels are kept: a label below one is measured too.
	log:     SpawnLog,
}

impl Labels {
	/// A fresh label for a subshell of a caller labeled `parent`.
	fn fresh(&mut self, parent: u32) -> u32 {
		self.last = self.last.wrapping_add(1).max(1);
		if parent != 0 {
			self.parents.push((self.last, parent));
			if self.log.measured(parent) {
				self.log.measure(self.last);
			}
		}
		self.last
	}

	/// The label `label` was started under, while that tool runs.
	fn parent(&self, label: u32) -> Option<u32> {
		self
			.parents
			.iter()
			.find(|&&(child, _)| child == label)
			.map(|&(_, parent)| parent)
	}

	/// `label` and every label started below it.
	fn group(&self, label: u32) -> Vec<u32> {
		let mut group = vec![label];
		let mut at = 0;
		while let Some(&parent) = group.get(at) {
			group.extend(
				self
					.parents
					.iter()
					.filter(|&&(_, p)| p == parent)
					.map(|&(child, _)| child),
			);
			at += 1;
		}
		group
	}

	fn release(&mut self, group: &[u32]) {
		self.parents.retain(|(child, _)| !group.contains(child));
		self.log.unmeasure(group);
	}
}

/// What a tool sees on each turn ([`Tool::advance`]).
struct Turn<'a> {
	/// [`crate::bash::Host::now_ns`].
	now:    u64,
	ctl:    &'a ControlHandle,
	log:    &'a SpawnLog,
	/// The tool's label and those below it ([`Labels::group`]).
	group:  &'a [u32],
	/// A vproc of `group` still exists.
	live:   bool,
	labels: &'a mut Labels,
	/// Wakes the driver (worker threads).
	waker:  &'a Waker,
	config: &'a ToolConfig,
}

/// One running tool call.
enum Tool {
	Time(time::Time),
	Timeout(timeout::Timeout),
	Nohup(nohup::Nohup),
	Setsid(setsid::Setsid),
	Git(git::Git),
	Extra(extra::Extra),
	Urlmap(urlmap::Urlmap),
}

impl Tool {
	fn start(call: ToolCall, config: &ToolConfig) -> Option<Self> {
		Some(match call.tool {
			TIME => Self::Time(time::Time::new(call)),
			TIMEOUT => Self::Timeout(timeout::Timeout::new(call)),
			NOHUP => Self::Nohup(nohup::Nohup::new(call)),
			SETSID => Self::Setsid(setsid::Setsid::new(call)),
			GIT => Self::Git(git::Git::new(call)),
			EXTRA => Self::Extra(extra::Extra::new(call)),
			URLMAP => Self::Urlmap(urlmap::Urlmap::new(&call, config)),
			_ => return None,
		})
	}

	/// Make progress; the outcome once the call is answered.
	fn advance(&mut self, api: &mut ShellApi<'_, '_>, turn: &mut Turn<'_>) -> Option<CallOutcome> {
		match self {
			Self::Time(t) => t.advance(api, turn),
			Self::Timeout(t) => t.advance(api, turn),
			Self::Nohup(t) => t.advance(api, turn),
			Self::Setsid(t) => t.advance(api, turn),
			Self::Git(t) => t.advance(api, turn),
			Self::Extra(t) => t.advance(api, turn),
			Self::Urlmap(t) => t.advance(api),
		}
	}

	/// `run` (one of the tool's subshells) ended, having used `usage`;
	/// `false` when it is not the tool's.
	fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		usage: Option<ProcUsage>,
	) -> bool {
		let child = match self {
			Self::Time(t) => return t.on_done(run, status, signal, usage),
			Self::Timeout(t) => &mut t.child,
			Self::Nohup(t) => &mut t.child,
			Self::Setsid(t) => &mut t.child,
			Self::Git(t) => &mut t.child,
			Self::Urlmap(t) => &mut t.child,
			Self::Extra(t) => return t.on_done(run, status, signal),
		};
		child.on_done(run, status)
	}

	const fn child(&self) -> &Child {
		match self {
			Self::Time(t) => &t.child,
			Self::Timeout(t) => &t.child,
			Self::Nohup(t) => &t.child,
			Self::Setsid(t) => &t.child,
			Self::Git(t) => &t.child,
			Self::Extra(t) => &t.child,
			Self::Urlmap(t) => &t.child,
		}
	}

	/// The tool's subshells whose `Done` is still to come.
	fn pending(&self) -> Vec<RunId> {
		match self {
			Self::Extra(t) => t.pending(),
			_ => self.child().pending().into_iter().collect(),
		}
	}

	/// When the tool must be advanced even if nothing wakes the driver.
	fn deadline(&self) -> Option<u64> {
		match self {
			Self::Timeout(t) => t.deadline(),
			Self::Time(_)
			| Self::Nohup(_)
			| Self::Setsid(_)
			| Self::Git(_)
			| Self::Extra(_)
			| Self::Urlmap(_) => None,
		}
	}
}

/// Where a tool's subshell runs ([`Child::start`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Placement {
	/// In the caller's tree: the session's cancel and teardown end it.
	Attached,
	/// In a detached tree ([`Lineage::detached`]), standing for the command
	/// the call runs as a program it `exec`s would (`nohup`, `setsid`): `$!`
	/// of `nohup cmd &` is the program's pid.
	Exec,
	/// In a detached tree that runs on after the call answers (`setsid -f`).
	Fork,
}

/// A tool's subshell: its run and label, and its status once it ended.
#[derive(Default)]
struct Child {
	run:      Option<RunId>,
	label:    u32,
	status:   Option<i32>,
	/// Its externals are spawned for measurement (`time`).
	measured: bool,
}

impl Child {
	/// Run `argv` (`"$@"`, so functions, builtins and externals run as
	/// anywhere) in a subshell of the caller under a fresh label, placed as
	/// `placement` says; `redirect` is appended to the command (`>&2`).
	fn start(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
		call: &ToolCall,
		argv: Vec<BString>,
		placement: Placement,
		redirect: &str,
	) {
		self.label = turn.labels.fresh(api.lineage().label);
		if self.measured {
			turn.log.measure(self.label);
		}
		let mut script = Script::command(format!("\"$@\"{redirect}").into_bytes());
		script.args = Some(argv);
		// The command's environment, per-command assignments included.
		script.env = call
			.env
			.iter()
			.map(|(name, value)| (BString::from(name), BString::from(value)))
			.collect();
		self.status = None;
		let detached = placement != Placement::Attached;
		let lineage = Lineage { label: self.label, detached, unit: None };
		self.run = Some(match placement {
			Placement::Exec => api.exec_subshell_in(script, lineage),
			Placement::Attached | Placement::Fork => api.run_subshell_in(script, lineage),
		});
	}

	fn on_done(&mut self, run: RunId, status: i32) -> bool {
		if self.run != Some(run) || self.status.is_some() {
			return false;
		}
		self.status = Some(status);
		true
	}

	/// The run, while its `Done` is still to come.
	fn pending(&self) -> Option<RunId> {
		self.run.filter(|_| self.status.is_none())
	}
}

/// Output a tool writes to the caller's fds, in order, without blocking.
#[derive(Default)]
struct Out(VecDeque<(i32, Vec<u8>)>);

impl Out {
	fn push(&mut self, fd: i32, bytes: impl Into<Vec<u8>>) {
		let bytes = bytes.into();
		if !bytes.is_empty() {
			self.0.push_back((fd, bytes));
		}
	}

	/// Write what fits; `true` once everything is written (or failed: a
	/// closed stderr loses the message, as it would for any command).
	fn flush(&mut self, api: &mut ShellApi<'_, '_>) -> bool {
		while let Some((fd, bytes)) = self.0.front_mut() {
			match api.write(*fd, bytes) {
				IoPoll::Ready(Ok(n)) if n > 0 && n < bytes.len() => {
					bytes.drain(..n);
				},
				IoPoll::Ready(_) => {
					self.0.pop_front();
				},
				IoPoll::WouldBlock(_) => return false,
			}
		}
		true
	}
}

/// The host callouts in flight; owned by the session driver.
pub struct ToolCalls {
	active:  Vec<(CallId, Tool)>,
	/// Runs of tools that ended before them (an abandoned call): their
	/// `Done` is swallowed.
	orphans: Vec<RunId>,
	labels:  Labels,
	log:     SpawnLog,
	waker:   Waker,
	config:  ToolConfig,
}

impl ToolCalls {
	/// Tools of a shell with `config`, whose host records labeled spawns in
	/// `log`; worker threads wake the driver with `waker`.
	pub fn new(config: ToolConfig, log: SpawnLog, waker: Waker) -> Self {
		Self {
			active: Vec::new(),
			orphans: Vec::new(),
			labels: Labels { log: log.clone(), ..Labels::default() },
			log,
			waker,
			config,
		}
	}

	/// Mark `run` as active for `git worktree add` attribution.
	pub fn begin_worktree_run(&self, run: RunId) {
		self.config.created_worktrees.begin_run(run);
	}

	/// Drain worktree paths created by `git worktree add` during `run`.
	pub fn take_created_worktrees(&self, run: RunId) -> Vec<String> {
		self.config.created_worktrees.take_for_run(run)
	}

	/// Start the callout `id` the engine returned.
	pub fn on_call(&mut self, shell: &mut Shell, cx: &mut Cx<'_>, id: CallId, call: ToolCall) {
		let name = call.argv.first().cloned().unwrap_or_default();
		if let Some(tool) = Tool::start(call, &self.config) {
			self.active.push((id, tool));
			self.poll(shell, cx);
		} else {
			let mut msg = BString::from("not a pi tool: ");
			msg.extend_from_slice(&name);
			shell.complete(id, CallOutcome::Error(msg));
		}
	}

	/// A run that is not the session's own ended; `true` when it belonged
	/// to a tool (the driver ignores it then). `signal` is the actual
	/// signal death of a command replacing the run, not an exit code;
	/// `usage` what its externals used ([`Shell::run_usage`]).
	pub fn on_done(
		&mut self,
		run: RunId,
		status: i32,
		signal: Option<i32>,
		usage: Option<ProcUsage>,
	) -> bool {
		if self
			.active
			.iter_mut()
			.any(|(_, tool)| tool.on_done(run, status, signal, usage))
		{
			return true;
		}
		match self.orphans.iter().position(|&r| r == run) {
			Some(at) => {
				self.orphans.swap_remove(at);
				true
			},
			None => false,
		}
	}

	/// Advance every tool; answer the calls that finished and drop those
	/// the engine abandoned (their caller was cancelled or killed).
	pub fn poll(&mut self, shell: &mut Shell, cx: &mut Cx<'_>) {
		if self.active.is_empty() {
			return;
		}
		let now = cx.host.now_ns();
		let ctl = shell.control();
		let mut at = 0;
		while at < self.active.len() {
			let (id, tool) = &mut self.active[at];
			let id = *id;
			let group = self.labels.group(tool.child().label);
			let live = tool.child().label != 0 && group.iter().any(|&l| shell.label_live(l));
			let outcome = match shell.api(cx, id) {
				Some(mut api) => {
					let mut turn = Turn {
						now,
						ctl: &ctl,
						log: &self.log,
						group: &group,
						live,
						labels: &mut self.labels,
						waker: &self.waker,
						config: &self.config,
					};
					tool.advance(&mut api, &mut turn).map(Some)
				},
				// Abandoned: nothing awaits the answer any more.
				None => Some(None),
			};
			let Some(answer) = outcome else {
				at += 1;
				continue;
			};
			let (_, tool) = self.active.swap_remove(at);
			self.orphans.extend(tool.pending());
			match self.labels.parent(tool.child().label) {
				Some(parent) => self.log.adopt(&group, parent),
				None => self.log.forget(&group),
			}
			self.labels.release(&group);
			if let Some(outcome) = answer {
				shell.complete(id, outcome);
			}
		}
	}

	/// The earliest host time ([`crate::bash::Host::now_ns`]) a tool must be
	/// polled at even if nothing wakes the driver.
	pub fn next_deadline(&self) -> Option<u64> {
		self
			.active
			.iter()
			.filter_map(|(_, tool)| tool.deadline())
			.min()
	}
}

/// `d` in host nanoseconds (saturating: "never").
fn nanos(d: Duration) -> u64 {
	u64::try_from(d.as_nanos()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn labels_group_their_nested_trees() {
		let mut labels = Labels::default();
		let outer = labels.fresh(0);
		let inner = labels.fresh(outer);
		let innermost = labels.fresh(inner);
		let other = labels.fresh(0);
		assert_eq!(labels.group(outer), [outer, inner, innermost]);
		assert_eq!(labels.group(other), [other]);
		labels.release(&labels.group(inner));
		assert_eq!(labels.group(outer), [outer]);
	}

	#[test]
	fn tools_follow_the_session_environment() {
		let env = |pairs: &[(&str, &str)]| -> Vec<(BString, BString)> {
			pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect()
		};
		let runtime = tokio::runtime::Builder::new_current_thread()
			.build()
			.expect("runtime");
		let config =
			|pairs: &[(&str, &str)]| ToolConfig::from_env(&env(pairs), None, runtime.handle().clone());
		let plain = config(&[]);
		assert_eq!(plain.lookup("timeout".into()), Some(TIMEOUT));
		assert_eq!(plain.lookup("nohup".into()), Some(NOHUP));
		assert_eq!(plain.lookup("setsid".into()), Some(SETSID));
		assert_eq!(plain.lookup("git".into()), Some(GIT));
		assert_eq!(plain.lookup("xargs".into()), Some(EXTRA));
		assert_eq!(plain.lookup("sort".into()), None);
		assert!(plain.native_extra("sort".into()).is_some());
		let layered = config(&[
			("PI_GIT_GUARD", "1"),
			(NOHUP_OFF, "true"),
			(SETSID_OFF, "true"),
			(TIMEOUT_OFF, "true"),
		]);
		assert_eq!(layered.lookup("git".into()), Some(GIT));
		assert_eq!(layered.lookup("nohup".into()), None);
		assert_eq!(layered.lookup("setsid".into()), None);
		assert_eq!(layered.lookup("timeout".into()), None);
		let off = config(&[("PI_SMART_GIT", "false"), ("PI_GIT_GUARD", "0")]);
		assert_eq!(off.lookup("git".into()), Some(GIT));
		let no_utils = config(&[("PI_DISABLE_UUTILS_BUILTINS", "1")]);
		assert_eq!(no_utils.lookup("xargs".into()), None);
		assert!(no_utils.native_extra("sort".into()).is_none());
		assert_eq!(no_utils.lookup("timeout".into()), Some(TIMEOUT));
		let no_timeout = config(&[(TIMEOUT_OFF, "1")]);
		assert_eq!(no_timeout.lookup("timeout".into()), None);
	}

	/// `builtins` lists exactly the names a session started with the same
	/// switches resolves to pi (a tool or an extra), so the model is never
	/// told a system binary is pi's, or the reverse.
	#[test]
	fn builtins_are_what_the_session_resolves() {
		let runtime = tokio::runtime::Builder::new_current_thread()
			.build()
			.expect("runtime");
		let candidates: Vec<&str> = omp_builtins::extras::extras()
			.map(|(name, _)| name)
			.chain(["time", "timeout", "nohup", "setsid", "urlmap"])
			.collect();
		for pairs in [
			&[][..],
			&[
				("PI_DISABLE_UUTILS_BUILTINS", "1"),
				(NOHUP_OFF, "true"),
				(SETSID_OFF, "true"),
				(TIMEOUT_OFF, "true"),
			],
			&[("PI_DISABLE_UUTILS_DESTRUCTIVE", "1"), ("PI_DISABLE_MV_BUILTIN", "0")],
		] {
			let env: Vec<(BString, BString)> =
				pairs.iter().map(|&(k, v)| (k.into(), v.into())).collect();
			let config = ToolConfig::from_env(&env, None, runtime.handle().clone());
			let mut resolved: Vec<&str> = candidates
				.iter()
				.copied()
				.filter(|&name| {
					config.lookup(name.into()).is_some() || config.native_extra(name.into()).is_some()
				})
				.collect();
			resolved.sort_unstable();
			let on = |name: &str| flag_on(pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| *v));
			assert_eq!(builtins(on), resolved, "{pairs:?}");
		}
	}
}
