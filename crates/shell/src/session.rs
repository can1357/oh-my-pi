//! A persistent engine shell driven per command.
//!
//! **Threading.** The engine is step-driven and synchronous: [`Shell::step`]
//! runs a budget of work and returns, and everything it waits on (pipes,
//! externals, pending filesystem operations, timers) wakes a waker. A
//! [`Session`] gives the shell, its [`MemStore`] and its [`PiHost`] to one
//! task (the *driver*) on [`SessionConfig::runtime`], which steps the shell
//! and, while every virtual process waits, suspends on the engine's waker, a
//! wake bell (requests, cancellation, tool completion) and the next tool
//! deadline. Nothing blocks a thread: a current-thread runtime drives the
//! driver, the provider futures of a `omp_vfs`-backed [`Fs`], external
//! spawning and output pumps together, and a step that exhausts its budget
//! yields to the runtime. The async side ([`Session::run`]) only sends jobs
//! over a channel and awaits the reply. Between commands the driver keeps
//! stepping background work (`cmd &` in-engine jobs, reaping background
//! externals).
//! **State.** Variables, functions, aliases, options, traps and the working
//! directory live in the store and the root virtual process; every command
//! runs on the root ([`VprocSel::Root`]), so they persist across commands.
//! A host that wants each of its commands to start like a new `bash -c` sets
//! [`RunOptions::reset_errexit`] on the command's first run.
//! An `EXIT` trap is consumed when it fires at a run boundary; other traps
//! remain installed.
//! Each command starts with its own standard streams, even if an earlier
//! command redirected them with `exec`. Higher-numbered descriptors persist;
//! duplicates of standard streams follow the current command's streams.
//!
//! **Forks.** Between engine calls the store holds the whole root state, so
//! the driver publishes a copy of it at each command boundary
//! ([`Session::latest_image`]); [`Session::restore`] starts a second session
//! from that copy while the first one keeps running its command.
//!
//! **`exit`.** A root run is a `bash -c` script: `exit N` (or `set -e`)
//! unwinds the run with status `N`, runs the `EXIT` trap at the run boundary,
//! and the shell stays usable for the next command with its state intact
//! (pi's `exit_and_errexit_keep_session_state`). The engine does this
//! itself; the session only reports the status.
//!
//! **Cancellation.** A cancelled run is stopped through the engine's
//! [`ControlHandle::cancel`](crate::bash::ControlHandle::cancel): first `TERM`
//! (signal traps run, externals get `TERM`, status 143), then `KILL` after
//! [`TERM_GRACE`]. A direct `SIGTERM` to a Unix process shell only forwards
//! `TERM`. A hangup still starts the grace period, even after `SIGTERM`.
//! That process owns its stop: every process it runs, `nohup`'s included, gets
//! one `TERM`, and the run ends once they are all gone.
//! The cancel request reaches the engine only from the driver, while the run
//! it targets is still in flight, so a late cancel never leaks into the next
//! command. What `nohup` started ([`crate::tools`]) is detached: neither a
//! cancel nor closing the session ends it. Background jobs an earlier command
//! left running are not part of the cancelled one: a cancel spares them, but
//! closing the session ends them.
//!
//! **Subshell jobs.** Unlike bash, a subshell's background jobs that run
//! in-engine work (builtins, loops) end when the subshell exits
//! ([`EngineConfig::end_orphan_jobs`]): no process stands for them, so
//! nothing could reach them afterwards. So does what a job was waiting for
//! (`cd d && ( … ) &`) when a signal to its pid ends it. A job that is just
//! an external runs on as its own process, as in bash. So does the reader of
//! a `>( … )` or a coprocess, to read what is left, and a trap, to its end.
//!
//! **Tools.** `timeout`, `nohup` and (with `PI_SMART_GIT`/`PI_GIT_GUARD`)
//! `git` are host callouts: the driver hands them to its
//! [`ToolCalls`](crate::tools::ToolCalls), routes the `Done` of their
//! subshells there, polls them every turn, and parks no longer than their
//! next deadline.

use std::{
	future::poll_fn,
	io,
	pin::Pin,
	sync::{
		Arc, Weak,
		atomic::{AtomicBool, AtomicU8, Ordering},
	},
	task::{Context, Wake, Waker},
	time::{Duration, Instant},
};

use bstr::{BString, ByteSlice};
use omp_builtins::extras::SpeechHost;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
	bash::{
		Budget, CallId, Cx, Engine, EngineConfig, EventMask, EventSink, ExtProc, Fs, ImageDiff,
		JobToken, Lineage, LiveJob, MemStore, PipeTap, Profile, RestoreError, RestoreOpts, RunId,
		Script, Shell, ShellError, ShellInit, Signal, StateStore, Step, ToolCall, UnitId, VprocSel,
		store::{BlobSlot, Key, MiscKey, OptId, Record, Table},
	},
	cancel::CancelToken,
	commands::SessionCommands,
	host::{PiHost, SpawnObserver, TERM_GRACE},
	proctree::{KILL_SIGNAL, Process, TERM_SIGNAL},
	sys::{OutputDecoding, Sessions},
	taps::PipeTaps,
	tools::{ToolCalls, ToolConfig},
	units::{Admission, UnitExit, UnitFamily, UnitInfo, UnitListener, Units},
	vfs::VfsFs,
};

/// How long a run may take to end after the `KILL` cancel before the session
/// gives up on it ([`SessionError::Unresponsive`]).
const KILL_WAIT: Duration = Duration::from_secs(5);

/// Most default-budget steps of background work a command's end waits for
/// ([`Driver::settle`]): about 8 ms.
const SETTLE_STEPS: u32 = 4;

/// Longest suspension of the driver: every wake it waits for is delivered by
/// a waker, so this only bounds the cost of a lost one.
const MAX_PARK: Duration = Duration::from_secs(1);

/// Configuration of a new [`Session`].
pub struct SessionConfig {
	/// The shell's initial environment, all exported (no inheritance from
	/// the pi process beyond what is listed).
	pub env:             Vec<(BString, BString)>,
	/// Initial working directory (absolute).
	pub cwd:             BString,
	/// The filesystem: `crate::vfs::VfsFs`, or `crate::sys::StdFs`.
	pub fs:              Box<dyn Fs + Send>,
	/// The omp-vfs filesystem slot behind [`SessionConfig::fs`] (a clone of
	/// the same [`VfsFs`]), when there is one: pi's utilities and in-process
	/// `git worktree add` ([`crate::tools`]) work on the filesystem it holds
	/// when they run, and externals get the host files its URLs alias
	/// ([`PiHost::spawn`](crate::bash::Host::spawn)). `None`: every path is
	/// native.
	pub vfs:             Option<VfsFs>,
	/// Runtime the host's timers (`read -t`, `TMOUT`) sleep on.
	pub runtime:         tokio::runtime::Handle,
	/// Runtime pi's in-process utilities run on; `None` is `runtime`.
	pub extras:          Option<tokio::runtime::Handle>,
	/// Decodes what externals write into a text capture
	/// ([`RunOptions::text_capture`]); `None` is the platform default
	/// ([`crate::output_decode::external_output_decoding`]).
	pub output_decoding: Option<Arc<dyn OutputDecoding>>,
}

/// Variable records by name; `None` is an unset variable.
type Overlay = Vec<(BString, Option<Record>)>;

/// [`RunOptions::env`] as one run of a command left it, for the command's next
/// run.
#[derive(Clone, Default)]
pub struct EnvCarry(Arc<Mutex<Option<Overlay>>>);

/// One command of a [`Session`].
#[derive(Clone, Default)]
pub struct RunOptions {
	/// The command string (`bash -c` semantics).
	pub command:        String,
	/// Variables exported to this command only (pi's per-run env). They are
	/// visible to everything the command runs; afterwards each named
	/// variable is back to what it was before, whatever the command did to
	/// it.
	pub env:            Vec<(BString, BString)>,
	/// Shared by the runs of one command that a host splits: each starts with
	/// the `env` variables as the previous one left them.
	pub env_carry:      Option<EnvCarry>,
	/// Working directory to change to before the command (absolute, or a
	/// `scheme://` URL path the filesystem serves); like `cd`, it persists.
	pub cwd:            Option<BString>,
	/// Gets a copy of the bytes crossing the pipes of the command's pipelines
	/// ([`crate::bash::Host::pipe_tap`]); pipelines it leaves running in the
	/// background stay tapped.
	pub pipe_tap:       Option<Arc<dyn PipeTap>>,
	/// Set when a utility reports an error its exit status hides (`jq`
	/// after a failing input that is not the last).
	pub reported_error: Option<Arc<AtomicBool>>,
	/// The application's speech synthesizer, which `say` speaks through;
	/// `None` leaves `say` to the system's.
	pub speech:         Option<Arc<dyn SpeechHost>>,
	/// Commands the host provides for this command ([`crate::commands`]):
	/// resolved after the shell's builtins, pi's tools and extras, and before
	/// shell functions, aliases and `PATH` while it or a background job it
	/// left runs; unknown to other commands.
	pub commands:       Option<SessionCommands>,
	/// The filesystem of this command and the background jobs it leaves;
	/// `None`: the session's own.
	pub filesystem:     Option<omp_vfs::Fs>,
	/// The command's stdout and stderr are one pipe whose reader takes its
	/// bytes as shell text: what externals write there is decoded per
	/// program by the host's output decoding
	/// ([`PiHost::set_output_decoding`](crate::host::PiHost::set_output_decoding)),
	/// through one relay for both streams. Pipeline pipes and files are
	/// never decoded.
	pub text_capture:   bool,
	/// Observes the engine events of this command (a
	/// [`RunTrace`](crate::bash::trace::RunTrace)); the shell's event mask
	/// is the sink's while the command runs and `NONE` otherwise. Each
	/// observer receives units lazily, including persistent function bodies
	/// only when this command executes them.
	pub events:         Option<Arc<dyn EventSink>>,
	/// Turn `errexit` off before the command, as a new `bash -c` starts. A
	/// host running one command as several runs sets it on the first only,
	/// so a `set -e` holds for the rest of that command but never stops a
	/// later one ([`RunOutcome::errexit`] says one was left on).
	pub reset_errexit:  bool,
	/// Observe commands this run leaves running in the background.
	pub observe_units:  bool,
	/// Maximum live observed commands originating from this run.
	pub unit_limit:     Option<u32>,
}

impl RunOptions {
	/// Run `command` with no env overlay in the current directory.
	pub fn new(command: impl Into<String>) -> Self {
		Self {
			command:        command.into(),
			env:            Vec::new(),
			env_carry:      None,
			cwd:            None,
			pipe_tap:       None,
			reported_error: None,
			speech:         None,
			commands:       None,
			filesystem:     None,
			text_capture:   false,
			events:         None,
			reset_errexit:  false,
			observe_units:  false,
			unit_limit:     None,
		}
	}
}

impl std::fmt::Debug for RunOptions {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("RunOptions")
			.field("command", &self.command)
			.field("env", &self.env)
			.field("env_carry", &self.env_carry.is_some())
			.field("cwd", &self.cwd)
			.field("pipe_tap", &self.pipe_tap.is_some())
			.field("reported_error", &self.reported_error)
			.field("speech", &self.speech)
			.field("commands", &self.commands)
			.field("filesystem", &self.filesystem.is_some())
			.field("events", &self.events.is_some())
			.field("reset_errexit", &self.reset_errexit)
			.field("observe_units", &self.observe_units)
			.field("unit_limit", &self.unit_limit)
			.finish()
	}
}

/// The standard streams of one command, as OS handles.
///
/// `None` behaves like `/dev/null`. The session closes its copies when the
/// command ends, so a reader of a pipe passed here sees end of file once the
/// command (and any external still holding the pipe) is done.
#[derive(Debug, Default)]
pub struct RunStdio {
	/// fd 0.
	pub stdin:  Option<std::fs::File>,
	/// fd 1.
	pub stdout: Option<std::fs::File>,
	/// fd 2.
	pub stderr: Option<std::fs::File>,
}

/// How a command ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunOutcome {
	/// Exit status, bash semantics (127 not found, 128 + n for a signal).
	pub status:    i32,
	/// The run was stopped by its cancellation token.
	pub cancelled: bool,
	/// `exit` or `set -e` ended the command (rather than its end): a caller
	/// running one command as several runs stops here, as bash would have.
	pub exited:    bool,
	/// The shell's working directory after the command.
	pub cwd:       BString,
	/// `errexit` was on when the command ended.
	pub errexit:   bool,
	pub units:     Vec<UnitInfo>,
}

/// Failure of a [`Session`] call.
#[derive(Debug, thiserror::Error)]
pub enum SessionError {
	/// The engine refused the initial state.
	#[error("could not create the shell")]
	Create(#[source] ShellError),
	/// The engine refused the [`Image`] of [`Session::restore`].
	#[error("could not restore the shell")]
	Restore(#[source] RestoreError),
	/// The driver task is gone (it panicked, or its runtime shut down), or
	/// an earlier run became
	/// [`SessionError::Unresponsive`].
	#[error("the shell session is closed")]
	Closed,
	/// A cancelled run did not end even after the `KILL` cancel; the session
	/// is closed.
	#[error("the shell did not stop after cancellation")]
	Unresponsive,
	/// [`RunOptions::cwd`] is not absolute.
	#[error("working directory {0} is not absolute")]
	RelativeCwd(BString),
}

/// The live externals of the run in flight (pi's `Shell::pids()`). Cheap to
/// clone; clones share the list.
#[derive(Clone, Default)]
pub struct Children(Arc<ChildrenState>);

#[derive(Default)]
struct ChildrenState {
	/// A run is in flight.
	active:    AtomicBool,
	/// Held from before an external starts until `pids` lists it: a reader
	/// waits out a launch rather than miss a program that already runs.
	launching: Mutex<()>,
	/// Live pids in spawn order, each with whether it runs in a detached
	/// (`nohup`) tree.
	pids:      Mutex<Vec<(u32, Lineage)>>,
}

impl Children {
	/// Pids of the live externals spawned by the run in flight, in spawn
	/// order; empty while no run is in flight. Waits out a launch under way.
	pub fn pids(&self) -> Vec<i32> {
		if !self.0.active.load(Ordering::Acquire) {
			return Vec::new();
		}
		let _launched = self.0.launching.lock();
		self
			.0
			.pids
			.lock()
			.iter()
			.filter_map(|&(pid, _)| i32::try_from(pid).ok())
			.collect()
	}

	/// Every live external the session holds, whether a run is in flight or
	/// not, background jobs (`cmd &`, `nohup cmd &`) that outlived their run
	/// included: its pid, and whether it runs in a detached (`nohup`) tree.
	/// A held external is unreaped, so its pid cannot name another process.
	/// Waits out a launch under way.
	pub fn held(&self) -> Vec<(i32, bool, Option<JobToken>)> {
		let _launched = self.0.launching.lock();
		self
			.0
			.pids
			.lock()
			.iter()
			.filter_map(|&(pid, lineage)| {
				Some((i32::try_from(pid).ok()?, lineage.detached, lineage.unit))
			})
			.collect()
	}

	fn set_active(&self, active: bool) {
		self.0.active.store(active, Ordering::Release);
	}
}

impl SpawnObserver for Children {
	fn launch(
		&self,
		lineage: Lineage,
		spawn: Box<dyn FnOnce() -> io::Result<Box<dyn ExtProc>> + '_>,
	) -> io::Result<Box<dyn ExtProc>> {
		let _launching = self.0.launching.lock();
		let child = spawn()?;
		self.0.pids.lock().push((child.pid(), lineage));
		Ok(child)
	}

	fn released(&self, pid: u32) {
		let mut pids = self.0.pids.lock();
		if let Some(i) = pids.iter().position(|&(p, _)| p == pid) {
			pids.remove(i);
		}
	}
}

/// The root state of a [`Session`] between two commands.
///
/// Variables, functions, aliases, options, traps, the working directory and
/// the job table; [`Session::restore`] starts a new session from it. Cheap to
/// clone; clones share the state.
#[derive(Clone)]
pub struct Image {
	store: Arc<MemStore>,
	/// The jobs that ran when `store` was taken, each reporting its end from
	/// the session that runs it.
	jobs:  Vec<LiveJob>,
}

impl Image {
	/// The shell's working directory in this state.
	pub fn cwd(&self) -> BString {
		store_cwd(&self.store)
	}
}

/// The [`Image`] a [`Session`] published at its last command boundary, with
/// the fork changes adopted since ([`LatestImage::adopt`]).
///
/// Boundaries are its creation and the end of each command. Readable while a
/// command runs: pi forks a busy session from it. Cheap to clone; clones share
/// the slot.
#[derive(Clone)]
pub struct LatestImage {
	slot:  Arc<Mutex<Latest>>,
	/// Rings the session's driver, which writes adopted changes into the
	/// session between commands.
	waker: Waker,
}

/// The state behind a [`LatestImage`].
struct Latest {
	/// The published state with the queued merges applied.
	image:  Image,
	/// Adopted fork changes the driver has yet to write into the session.
	merges: Vec<Merge>,
}

impl LatestImage {
	/// The state as of the last command boundary, with the fork changes
	/// adopted since: while a command runs, the state it started from.
	pub fn get(&self) -> Image {
		self.slot.lock().image.clone()
	}

	/// Carry what a fork of this session changed, from `base` (the image it
	/// started from) to `state` (its image now), into the session: the state
	/// a command sets up for the commands after it ([`carried`]). The session
	/// takes it at its next command boundary (at once between commands);
	/// [`Self::get`] shows it now. A key the session's running command
	/// changes too keeps the command's value: that command ends after the
	/// fork, and the later write wins.
	pub fn adopt(&self, base: &Image, state: &Image) {
		let mut changes = state.store.image().diff(base.store.image());
		changes.retain(carried);
		if changes.is_empty() {
			return;
		}
		let units = changes
			.records()
			.filter_map(|record| match record {
				Record::Func { unit, .. } => {
					let blob = state.store.blob(BlobSlot::Unit(*unit))?;
					Some((*unit, blob.to_vec()))
				},
				_ => None,
			})
			.collect();
		let mut latest = self.slot.lock();
		let merge = Merge { changes, units, reference: latest.image.store.clone() };
		let mut view = MemStore::clone(&merge.reference);
		merge.apply(&mut view);
		latest.image.store = Arc::new(view);
		latest.merges.push(merge);
		drop(latest);
		self.waker.wake_by_ref();
	}

	fn new(store: &MemStore, jobs: Vec<LiveJob>, waker: Waker) -> Self {
		let image = Image { store: Arc::new(store.clone()), jobs };
		let latest = Latest { image, merges: Vec::new() };
		Self { slot: Arc::new(Mutex::new(latest)), waker }
	}

	/// Write the adopted changes into `store` and publish it with the `jobs`
	/// that run: a command boundary.
	fn publish(&self, store: &mut MemStore, jobs: Vec<LiveJob>) {
		let mut latest = self.slot.lock();
		latest.publish(store);
		latest.image.jobs = jobs;
	}

	/// [`Self::publish`] when changes were adopted since the last boundary
	/// (the driver between commands).
	fn publish_adopted(&self, store: &mut MemStore) {
		let mut latest = self.slot.lock();
		if !latest.merges.is_empty() {
			latest.publish(store);
		}
	}
}

impl Latest {
	fn publish(&mut self, store: &mut MemStore) {
		for merge in self.merges.drain(..) {
			merge.apply(store);
		}
		self.image.store = Arc::new(store.clone());
	}
}

/// Fork changes adopted into a session ([`LatestImage::adopt`]).
struct Merge {
	/// What the fork changed of the state a session carries ([`carried`]).
	changes:   ImageDiff,
	/// The compiled bodies of the functions among them, so the session keeps
	/// their line numbers.
	units:     Vec<(UnitId, Vec<u8>)>,
	/// The session's state ([`LatestImage::get`]) when the fork ended.
	reference: Arc<MemStore>,
}

impl Merge {
	/// Write the changes into `store`, out of band, where it still holds the
	/// reference's record: a key changed since was changed by a command that
	/// ended after the fork, and keeps that command's value.
	fn apply(&self, store: &mut MemStore) {
		let mut path_set = false;
		for (key, record) in self.changes.changes() {
			if store.record(key) != self.reference.record(key) {
				continue;
			}
			match record {
				// The record came from a store under this key, so it fits.
				Some(record) => drop(store.put_out_of_band(key, record.clone())),
				None => store.del_out_of_band(key),
			}
			path_set |= matches!(key, Key::Var(name) if resets_hash(name));
		}
		for (unit, blob) in &self.units {
			// A memory store's blob writes cannot fail.
			drop(store.put_blob(BlobSlot::Unit(*unit), blob));
		}
		if path_set {
			flush_hash(store);
		}
	}
}

/// Whether a fork's change to `key` carries into the session it was forked
/// from ([`LatestImage::adopt`]): what a command sets up for the commands
/// after it (variables, functions, aliases, options, traps, `umask`, `set
/// --`). Not carried: the working directory and what follows it (`PWD`,
/// `OLDPWD`, the directory stack), which pi sets for every command; the
/// command hash table, a cache ([`flush_hash`] empties it when `PATH`
/// carries); the shell's bookkeeping (`$_`, history, counters); and the
/// process state a fork does not copy (jobs, scopes).
fn carried(key: Key<'_>) -> bool {
	match key {
		Key::Var(name) => !matches!(name.as_bytes(), b"PWD" | b"OLDPWD"),
		Key::Func(_)
		| Key::Alias(_)
		| Key::Opt(_)
		| Key::Trap(_)
		| Key::ZshOpt(_)
		| Key::ZshAlias { .. } => true,
		Key::Misc(misc) => matches!(
			misc,
			MiscKey::Umask
				| MiscKey::Positional
				| MiscKey::DisabledBuiltins
				| MiscKey::LoadedBuiltins
				| MiscKey::ZshTies
				| MiscKey::ZshDisabledAliases
				| MiscKey::ZshDisabledSuffixAliases
				| MiscKey::ZshDisabledFuncs
				| MiscKey::ZshDisabledReswords
				| MiscKey::ZshPatDisables
				| MiscKey::ZshNamedDirs
				| MiscKey::ZshModules
				| MiscKey::ZshStyles
				| MiscKey::ZshMathFuncs
		),
		Key::DirStack
		| Key::CmdHash(_)
		| Key::Job(_)
		| Key::Proc(_)
		| Key::Scope(_)
		| Key::Local { .. } => false,
	}
}

/// Whether writing variable `name` empties the command hash table, as the
/// engine's `resets_hash` decides for the host platform.
fn resets_hash(name: &[u8]) -> bool {
	name == b"PATH" || (cfg!(windows) && name == b"PATHEXT")
}

/// Empty `store`'s command hash table out of band, as the engine's
/// `flush_hash` does when `PATH` is assigned.
fn flush_hash(store: &mut MemStore) {
	let mut hashed = Vec::new();
	// A memory store's scans cannot fail.
	drop(store.scan(Table::CmdHash, &mut |key, _| hashed.push(key.to_buf())));
	for key in hashed {
		store.del_out_of_band(key.as_key());
	}
	store.del_out_of_band(Key::Misc(MiscKey::ZshPathChecked));
}

/// The shell's working directory as `store` records it.
fn store_cwd(store: &MemStore) -> BString {
	match store.record(Key::Misc(MiscKey::Cwd)) {
		Some(Record::Misc(cwd)) => cwd.clone(),
		_ => BString::default(),
	}
}

/// The wake bell of a driver task: its waker (handed to worker threads and
/// held by the [`Session`]) stores a permit the driver awaits; it never
/// blocks.
#[derive(Default)]
struct Bell(tokio::sync::Notify);

impl Wake for Bell {
	fn wake(self: Arc<Self>) {
		self.0.notify_one();
	}

	fn wake_by_ref(self: &Arc<Self>) {
		self.0.notify_one();
	}
}

/// A persistent shell: commands run one at a time on a driver task of the
/// session's runtime (see the module docs), and state persists between them.
pub struct Session {
	/// Requests for the driver; `None` once the session is closed.
	jobs:     Option<Arc<flume::Sender<Request>>>,
	units:    UnitControl,
	driver:   tokio::task::AbortHandle,
	/// Rings the driver's bell.
	waker:    Waker,
	children: Children,
	image:    LatestImage,
}

impl Session {
	/// Start a shell with `config`'s environment and working directory.
	///
	/// The shell is created here (no I/O) and its driver task is spawned on
	/// [`SessionConfig::runtime`], which must keep running for the session
	/// to answer.
	///
	/// # Errors
	///
	/// [`SessionError::Create`] when the engine refuses the initial state.
	pub fn new(config: SessionConfig) -> Result<Self, SessionError> {
		Self::start(config, None, Sessions::Detach, Units::default())
	}

	/// [`Session::new`] for a process that exists to run this shell (a
	/// service, a command on a pseudo-terminal the process leads): externals
	/// stay in the process's session and process group
	/// ([`Sessions::Inherit`]), so they share its controlling terminal and
	/// the signals the terminal sends its foreground group.
	///
	/// # Errors
	///
	/// [`SessionError::Create`] when the engine refuses the initial state.
	pub fn for_process(config: SessionConfig) -> Result<Self, SessionError> {
		Self::start(config, None, Sessions::Inherit, Units::default())
	}

	/// Start a shell from `image` (a fork of the session it came from): its
	/// variables, functions, options and working directory are the image's,
	/// so [`SessionConfig::env`] only configures pi's commands and
	/// [`SessionConfig::cwd`] is unused. Background jobs the image lists as
	/// running belong to the source session: listed here until they end there,
	/// but not waitable. Without that session they are lost (status 137).
	/// `$RANDOM` is reseeded.
	///
	/// # Errors
	///
	/// [`SessionError::Restore`] when the engine refuses the image.
	pub fn restore(config: SessionConfig, image: &Image) -> Result<Self, SessionError> {
		Self::start(config, Some(image), Sessions::Detach, Units::default())
	}

	pub(crate) fn for_shell(
		config: SessionConfig,
		image: Option<&Image>,
		process: bool,
		family: Arc<UnitFamily>,
	) -> Result<Self, SessionError> {
		Self::start(
			config,
			image,
			if process {
				Sessions::Inherit
			} else {
				Sessions::Detach
			},
			Units::new(family),
		)
	}

	fn start(
		config: SessionConfig,
		image: Option<&Image>,
		sessions: Sessions,
		units: Units,
	) -> Result<Self, SessionError> {
		let SessionConfig { env, cwd, fs, vfs, runtime, extras, output_decoding } = config;
		let (jobs, rx) = flume::unbounded();
		let children = Children::default();
		let bell = Arc::new(Bell::default());
		let waker = Waker::from(Arc::clone(&bell));
		let extras = extras.unwrap_or_else(|| runtime.clone());
		let tools = ToolConfig::from_env(&env, vfs.clone(), extras);
		let mut host = PiHost::with_sessions(fs, runtime.clone(), sessions);
		host.units = units.clone();
		if output_decoding.is_some() {
			host.set_output_decoding(output_decoding);
		}
		host.set_spawn_observer(Arc::new(children.clone()));
		host.set_vfs(vfs);
		host.set_tools(tools.clone());
		let tools = ToolCalls::new(tools, host.spawn_log(), waker.clone());
		// A subshell's background in-engine work ends with it: nothing
		// (no process for `pkill`, no job for `kill %N`) could reach it.
		let engine = Engine::new(EngineConfig { end_orphan_jobs: true, ..EngineConfig::default() });
		let (mut shell, store) = match image {
			None => {
				let mut store = MemStore::new();
				// A program's shell: no history, line editor or completion system.
				let init = ShellInit { env, cwd, profile: Profile::Tool, ..ShellInit::default() };
				let shell =
					Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, init)
						.map_err(SessionError::Create)?;
				(shell, store)
			},
			Some(image) => {
				let mut store = MemStore::clone(&image.store);
				let opts = RestoreOpts { reseed_random: true, fork: true, ..RestoreOpts::default() };
				let (shell, _) =
					Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, opts)
						.map_err(SessionError::Restore)?;
				(shell, store)
			},
		};
		// Nothing observes events: skip building them.
		shell.set_event_mask(EventMask::NONE);
		let source_jobs = image.map_or_else(Vec::new, |image| image.jobs.clone());
		let image = LatestImage::new(&store, source_jobs.clone(), waker.clone());
		let driver = Driver {
			shell,
			store,
			host,
			bell,
			jobs: rx,
			pending: std::collections::VecDeque::new(),
			escalations: Vec::new(),
			children: children.clone(),
			tools,
			image: image.clone(),
			source_jobs,
		};
		let driver = runtime.spawn(driver.serve()).abort_handle();
		let jobs = Arc::new(jobs);
		let units = UnitControl { units, jobs: Arc::downgrade(&jobs), waker: waker.clone(), runtime };
		Ok(Self { jobs: Some(jobs), units, driver, waker, children, image })
	}

	/// The session's state as of its last command boundary; see
	/// [`LatestImage`].
	pub fn latest_image(&self) -> LatestImage {
		self.image.clone()
	}

	/// The live externals of the run in flight; usable while
	/// [`Session::run`] borrows the session.
	pub fn children(&self) -> Children {
		self.children.clone()
	}

	/// Observation and control without borrowing the running session.
	pub fn units(&self) -> UnitControl {
		self.units.clone()
	}

	/// Number of background jobs (`cmd &`) still running an external
	/// process ([`Shell::live_external_jobs`]); jobs of in-engine work only
	/// are not counted. Exited externals are reaped between commands, so
	/// a later `wait` still reports their status.
	///
	/// # Errors
	///
	/// [`SessionError::Closed`] when the session is closed.
	pub async fn live_external_jobs(&self) -> Result<usize, SessionError> {
		let jobs = self.jobs.as_ref().ok_or(SessionError::Closed)?;
		let (reply_tx, reply_rx) = flume::bounded(1);
		jobs
			.send(Request::LiveJobs(reply_tx))
			.map_err(|_| SessionError::Closed)?;
		self.waker.wake_by_ref();
		reply_rx
			.recv_async()
			.await
			.map_err(|_| SessionError::Closed)
	}

	/// Run `command` with `stdio`; see [`Session::run_with`].
	///
	/// # Errors
	///
	/// See [`Session::run_with`].
	pub async fn run(
		&mut self,
		command: &str,
		stdio: RunStdio,
		cancel: CancellationToken,
	) -> Result<RunOutcome, SessionError> {
		self.run_with(RunOptions::new(command), stdio, cancel).await
	}

	/// Run one command to completion and report how it ended.
	///
	/// When `cancel` fires the run is stopped (`TERM`, then `KILL` after
	/// [`TERM_GRACE`]) and the outcome says `cancelled`. Dropping the future
	/// stops the run with `KILL`. A non-zero status (`exit 3`, `set -e`,
	/// `nosuchcmd`) is an outcome, not an error: the session stays usable.
	///
	/// # Errors
	///
	/// [`SessionError::RelativeCwd`] for a relative [`RunOptions::cwd`];
	/// [`SessionError::Closed`] when the session is closed;
	/// [`SessionError::Unresponsive`] (closing the session) when a cancelled
	/// run does not end.
	pub async fn run_with(
		&mut self,
		options: RunOptions,
		stdio: RunStdio,
		cancel: CancellationToken,
	) -> Result<RunOutcome, SessionError> {
		self.run_in_group(options, stdio, cancel, None, None).await
	}

	pub(crate) async fn run_in_group(
		&mut self,
		options: RunOptions,
		stdio: RunStdio,
		cancel: CancellationToken,
		group: Option<Arc<std::sync::OnceLock<RunId>>>,
		process_term: Option<&CancelToken>,
	) -> Result<RunOutcome, SessionError> {
		if let Some(cwd) = &options.cwd
			&& !is_absolute(cwd)
		{
			return Err(SessionError::RelativeCwd(cwd.clone()));
		}
		let jobs = self.jobs.as_ref().ok_or(SessionError::Closed)?;
		let level = Arc::new(CancelLevel::default());
		let (reply_tx, reply_rx) = flume::bounded(1);
		let owns_stop = process_term.is_some();
		let job =
			Job { options, stdio, group, owns_stop, cancel: Arc::clone(&level), reply: reply_tx };
		jobs
			.send(Request::Run(Box::new(job)))
			.map_err(|_| SessionError::Closed)?;
		self.waker.wake_by_ref();
		let mut guard = CancelOnDrop { level: &level, waker: &self.waker, armed: true };
		let reply = reply_rx.recv_async();
		tokio::pin!(reply);
		let stop = async {
			if let Some(term) = process_term {
				// Forward TERM once, whichever signal came first. Only a
				// hangup, interrupt or explicit cancellation starts the timer.
				tokio::select! {
					_ = term.wait() => {},
					() = cancel.cancelled() => {},
				}
				guard.raise(CancelLevel::TERM);
				cancel.cancelled().await;
			} else {
				cancel.cancelled().await;
				guard.raise(CancelLevel::TERM);
			}
		};
		let outcome = tokio::select! {
			r = &mut reply => Some(r),
			() = stop => {
				if let Ok(r) = tokio::time::timeout(TERM_GRACE, &mut reply).await {
					Some(r)
				} else {
					guard.raise(CancelLevel::KILL);
					tokio::time::timeout(KILL_WAIT, &mut reply).await.ok()
				}
			},
		};
		guard.armed = false;
		drop(guard);
		match outcome {
			Some(Ok(outcome)) => Ok(outcome),
			Some(Err(_)) => {
				self.close();
				Err(SessionError::Closed)
			},
			None => {
				// Closing the channel alone cannot interrupt an unresponsive run.
				// The driver owns the kernel and settles its live records on drop.
				self.driver.abort();
				self.close();
				Err(SessionError::Unresponsive)
			},
		}
	}

	/// Stop accepting jobs and let the driver task end (it drops the
	/// shell; externals still running are terminated by the spawner).
	fn close(&mut self) {
		if self.jobs.take().is_some() {
			self.waker.wake_by_ref();
		}
	}
}

impl Drop for Session {
	fn drop(&mut self) {
		self.close();
	}
}

/// Whether `path` is absolute for the engine (a Windows drive path, or a
/// `scheme://` URL path, too).
fn is_absolute(path: &[u8]) -> bool {
	path.first() == Some(&b'/')
		|| (cfg!(windows)
			&& path.get(1) == Some(&b':')
			&& path.first().is_some_and(u8::is_ascii_alphabetic))
		|| path.to_path().is_ok_and(omp_vfs::is_virtual_path)
}

/// Cancellation requested for one run: none, `TERM` or `KILL`.
#[derive(Default)]
struct CancelLevel(AtomicU8);

impl CancelLevel {
	const KILL: u8 = 2;
	const TERM: u8 = 1;

	fn get(&self) -> u8 {
		self.0.load(Ordering::Acquire)
	}
}

/// Escalates the run's cancel level and wakes the driver; stops the run with
/// `KILL` when the run future is dropped before the reply.
struct CancelOnDrop<'a> {
	level: &'a CancelLevel,
	waker: &'a Waker,
	armed: bool,
}

impl CancelOnDrop<'_> {
	fn raise(&self, level: u8) {
		self.level.0.fetch_max(level, Ordering::AcqRel);
		self.waker.wake_by_ref();
	}
}

impl Drop for CancelOnDrop<'_> {
	fn drop(&mut self) {
		if self.armed {
			self.raise(CancelLevel::KILL);
		}
	}
}

/// Live handles neither keep the driver running nor wait for its current
/// command.
#[derive(Clone)]
pub struct UnitControl {
	units:   Units,
	runtime: tokio::runtime::Handle,
	jobs:    Weak<flume::Sender<Request>>,
	waker:   Waker,
}

impl UnitControl {
	fn send(&self, request: UnitRequest) -> bool {
		let sent = self
			.jobs
			.upgrade()
			.is_some_and(|s| s.send(Request::Unit(request)).is_ok());
		if sent {
			self.waker.wake_by_ref();
		}
		sent
	}

	pub fn cancel(&self, token: JobToken) -> bool {
		let mut sent = false;
		for target in self.units.cancel(token) {
			sent |= self.send(UnitRequest::Cancel(target));
		}
		sent
	}

	pub fn release(&self, token: JobToken) {
		self.units.release(token);
		self.send(UnitRequest::Release(token));
	}

	pub fn exit(&self, token: JobToken) -> Option<UnitExit> {
		self.units.exit(token)
	}

	pub fn streams(&self, token: JobToken) -> Option<Arc<PipeTaps>> {
		self.units.streams(token)
	}

	pub fn watch_output(&self, token: JobToken, on: bool) {
		self.units.watch(token, on, &self.runtime);
	}

	pub fn set_listener(&self, listener: Option<UnitListener>) {
		self.units.set_listener(listener);
	}

	pub(crate) fn publish_group(&self, run: RunId) -> Vec<UnitInfo> {
		self.units.publish(run)
	}

	pub(crate) fn discard_job_group(&self, token: JobToken) {
		if let Some(group) = self.units.group_of(token) {
			self.discard_group(group);
		}
	}

	pub(crate) fn discard_group(&self, run: RunId) {
		for token in self.units.discard(run) {
			self.send(UnitRequest::Cancel(token));
		}
	}
}

enum UnitRequest {
	Cancel(JobToken),
	Release(JobToken),
}

/// What the driver is asked to do.
enum Request {
	/// Run a command (boxed: a job is far larger than the other requests).
	Run(Box<Job>),
	/// Count the background jobs running an external.
	LiveJobs(flume::Sender<usize>),
	Unit(UnitRequest),
}

/// One command for the driver.
struct Job {
	options:   RunOptions,
	group:     Option<Arc<std::sync::OnceLock<RunId>>>,
	stdio:     RunStdio,
	/// A process shell's run: a cancel signals and awaits every process it
	/// started ([`Stopping`]) instead of leaving them to the spawner.
	owns_stop: bool,
	cancel:    Arc<CancelLevel>,
	reply:     flume::Sender<RunOutcome>,
}

/// Resolves once a process has exited.
type Exit = Pin<Box<dyn Future<Output = ()> + Send>>;

/// What a stopped process shell signalled and still waits for.
#[derive(Default)]
struct Stopping {
	programs:    Vec<Box<dyn ExtProc>>,
	/// What ran below `programs` at the `TERM`, each with its exit. A program
	/// that ends first (`sh -c 'server; …'`) leaves them cleaning up.
	descendants: Vec<(Process, Exit)>,
}

impl Stopping {
	fn is_empty(&self) -> bool {
		self.programs.is_empty() && self.descendants.is_empty()
	}

	/// Send `TERM` to `programs` and everything below them, once each. A script
	/// hears of it before the program it waits for: with `set -e`, losing that
	/// program first can start `EXIT`, which `TERM` would then interrupt.
	fn term(&mut self, programs: Vec<Box<dyn ExtProc>>) {
		// The stages of a job-controlled pipeline share a group: one signal
		// reaches them all.
		let mut groups = Vec::new();
		for mut program in programs {
			// Taken before any trap starts helpers, which get no signal.
			let descendants = live_descendants(program.as_ref());
			let group = program.pgid().and_then(|id| i32::try_from(id).ok());
			// Members of its group get the program's own signal.
			let reached: Vec<bool> = descendants
				.iter()
				.map(|p| group.is_some() && p.group_id() == group)
				.collect();
			if group.is_none_or(|id| !groups.contains(&id)) {
				let _ = program.signal(Signal::Term);
				let _ = program.cont();
				groups.extend(group);
			}
			// Ordered leaves first.
			for (process, reached) in descendants.into_iter().zip(reached).rev() {
				if !reached {
					let _ = process.signal(TERM_SIGNAL);
				}
				let pinned = process.clone();
				let exit: Exit = Box::pin(async move {
					let _ = pinned.wait_for_exit(None, CancelToken::default()).await;
				});
				self.descendants.push((process, exit));
			}
			self.programs.push(program);
		}
	}

	/// `KILL` what is left, with `programs` started since the `TERM`.
	fn kill(&mut self, programs: Vec<Box<dyn ExtProc>>) {
		self.programs.extend(programs);
		for program in &mut self.programs {
			let descendants = live_descendants(program.as_ref());
			let _ = program.signal(Signal::Kill);
			for process in descendants {
				let _ = process.signal(KILL_SIGNAL);
			}
		}
		for (process, _) in &self.descendants {
			for below in process.live_descendants() {
				let _ = below.signal(KILL_SIGNAL);
			}
			let _ = process.signal(KILL_SIGNAL);
		}
	}

	/// Let go of what has exited; the waker rings at the next exit.
	fn poll(&mut self, cx: &mut Context<'_>) {
		self
			.programs
			.retain_mut(|program| program.poll_wait(cx).is_pending());
		self
			.descendants
			.retain_mut(|(_, exit)| exit.as_mut().poll(cx).is_pending());
	}
}

fn live_descendants(program: &dyn ExtProc) -> Vec<Process> {
	i32::try_from(program.pid())
		.ok()
		.and_then(Process::from_pid)
		.map_or_default(|p| p.live_descendants())
}

/// The driver task's state: the shell and everything it is stepped with.
struct Driver {
	shell:       Shell,
	store:       MemStore,
	host:        PiHost,
	bell:        Arc<Bell>,
	jobs:        flume::Receiver<Request>,
	pending:     std::collections::VecDeque<Request>,
	escalations: Vec<(JobToken, Instant)>,
	children:    Children,
	/// The host callouts in flight (`timeout`, `nohup`, `git`).
	tools:       ToolCalls,
	/// Updated at the end of each command.
	image:       LatestImage,
	/// The jobs listed here that run in a session this one descends from.
	source_jobs: Vec<LiveJob>,
}

impl Drop for Driver {
	fn drop(&mut self) {
		self.host.units.lost();
	}
}

impl Driver {
	/// Run jobs until the session is closed; step background work between
	/// them.
	async fn serve(mut self) {
		loop {
			// Adopted fork changes land before any request that follows them.
			self.image.publish_adopted(&mut self.store);
			self.service_units();
			match self
				.pending
				.pop_front()
				.map_or_else(|| self.jobs.try_recv(), Ok)
			{
				Ok(Request::Unit(unit)) => self.unit_request(unit),
				Ok(Request::Run(job)) => self.run(*job).await,
				Ok(Request::LiveJobs(reply)) => {
					let _ = reply.send(self.shell.live_external_jobs(&mut self.store));
				},
				Err(flume::TryRecvError::Disconnected) => break,
				Err(flume::TryRecvError::Empty) => self.idle_turn().await,
			}
		}
	}

	fn unit_request(&mut self, request: UnitRequest) {
		match request {
			UnitRequest::Cancel(token) => {
				if !self.escalations.iter().any(|&(t, _)| t == token)
					&& self.shell.signal_unit(token, Signal::Term)
				{
					self.escalations.push((token, Instant::now() + TERM_GRACE));
				}
			},
			UnitRequest::Release(token) => {
				// Observation was removed synchronously. An earlier explicit cancel
				// still owns its escalation, even after the caller released the
				// row.
				self
					.escalations
					.retain(|&(t, _)| t != token || self.shell.unit_live(t));
			},
		}
	}

	fn service_units(&mut self) {
		let now = Instant::now();
		self.escalations.retain(|&(t, deadline)| {
			if deadline > now {
				true
			} else {
				self.shell.signal_unit(t, Signal::Kill);
				false
			}
		});
	}

	fn discard_units(&mut self, run: RunId) {
		for token in self.host.units.discard(run) {
			self.unit_request(UnitRequest::Cancel(token));
		}
	}

	/// One step of background work while no command runs, or a suspension
	/// when there is none to do (a new job's ring ends it).
	async fn idle_turn(&mut self) {
		self.poll_tools();
		match self.step(Budget::default()) {
			Step::Done { run, status } => self.on_done(run, status),
			Step::Call { id, call } => self.on_call(id, call),
			Step::Yield => tokio::task::yield_now().await,
			Step::Blocked | Step::Paused => self.wait().await,
			Step::Idle => self.idle().await,
			Step::SuspendReady => {},
		}
	}

	/// Run one job to completion and send its outcome.
	async fn run(&mut self, job: Job) {
		let Job { options, stdio, group, owns_stop, cancel, reply } = job;
		let RunOptions {
			command,
			mut env,
			env_carry,
			cwd,
			pipe_tap,
			reported_error,
			speech,
			commands,
			filesystem,
			text_capture,
			events,
			reset_errexit,
			observe_units,
			unit_limit,
		} = options;
		if reset_errexit {
			self
				.shell
				.set_root_option(&mut self.store, OptId::Errexit, false);
		}
		self.host.set_speech(speech);
		self.host.set_pipe_tap(pipe_tap);
		// A command owns its observer generation, even when successive
		// observers request identical event masks.
		self
			.shell
			.set_event_mask(events.as_ref().map_or(EventMask::NONE, |sink| sink.mask()));
		self.host.set_reported_error(reported_error);
		// The values the overlay hides, restored after the run.
		let saved = self.overlay(env.iter().map(|(name, _)| name));
		if let Some(carried) = env_carry.as_ref().and_then(|carry| carry.0.lock().take()) {
			self.restore_overlay(carried);
			env.clear();
		}
		// Submission only queues the script. Bind its exact identity before
		// any scheduler turn can announce an older background tool child.
		let run = self.shell.submit(Script {
			cwd,
			env,
			vproc: VprocSel::Root,
			..Script::command(command.as_bytes())
		});
		if let Some(sink) = &events {
			sink.run_submitted(run);
		}
		self.host.bind_run(run, filesystem, commands);
		let origin = group.as_ref().map_or(run, |g| *g.get_or_init(|| run));
		self.host.observing = observe_units.then_some(Admission {
			run,
			group: origin,
			limit: unit_limit,
			text: text_capture,
		});
		self.host.set_event_sink(events);
		self
			.host
			.streams()
			.install([stdio.stdin, stdio.stdout, stdio.stderr], text_capture);
		self.shell.reset_root_stdio(&mut self.host);
		self.children.set_active(true);
		let mut applied = 0;
		let mut stopping = Stopping::default();
		let mut root_status = None;
		let status = loop {
			while let Ok(request) = self.jobs.try_recv() {
				match request {
					Request::Unit(unit) => self.unit_request(unit),
					other => self.pending.push_back(other),
				}
			}
			self.service_units();
			let wanted = cancel.get();
			if wanted > applied {
				let sig = if wanted >= CancelLevel::KILL {
					Signal::Kill
				} else {
					Signal::Term
				};
				if owns_stop {
					let programs = self.shell.take_run_externals(run);
					let spawns = self.host.spawn_log();
					for program in &programs {
						spawns.disown(program.pid());
					}
					if sig == Signal::Kill {
						stopping.kill(programs);
					} else {
						stopping.term(programs);
					}
				}
				applied = wanted;
				for token in self.host.units.live_in(origin) {
					if sig == Signal::Kill {
						self.shell.signal_unit(token, sig);
					} else {
						self.unit_request(UnitRequest::Cancel(token));
					}
				}
				self.shell.control().cancel(sig);
			}
			self.poll_tools();
			let step = self.step(Budget::default());
			let blocked = matches!(step, Step::Blocked | Step::Paused);
			let idle = matches!(step, Step::Idle);
			match step {
				Step::Done { run: done, status } if done == run => root_status = Some(status),
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				Step::Yield => tokio::task::yield_now().await,
				Step::Idle if stopping.is_empty() => break root_status.unwrap_or(1),
				Step::Blocked | Step::Paused | Step::SuspendReady | Step::Idle => {},
			}
			if !stopping.is_empty() {
				let waker = Waker::from(Arc::clone(&self.bell));
				stopping.poll(&mut Context::from_waker(&waker));
			}
			// A process shell exits as soon as we reply: first let this run's
			// traps and everything it signalled finish.
			if let Some(status) = root_status
				&& stopping.is_empty()
				&& !(owns_stop && applied == CancelLevel::TERM && self.shell.cancellation_pending(run))
			{
				break status;
			}
			if blocked {
				self.wait().await;
			} else if idle {
				// Only `stopping` is left. `wait` would return at once: an idle
				// shell does not park its control handle.
				self.idle().await;
			}
		};
		if applied > 0 {
			// A cancel that raced the run's natural end is still pending:
			// apply it now (it ends the background jobs this run started
			// too), not at the start of the next command.
			match self.step(Budget { max_ops: 1, max_ns: u64::MAX }) {
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				_ => {},
			}
		}
		let exited = self.shell.ended_by_exit(run);
		self.settle().await;
		self.host.finish_unit_capture().await;
		// A job that ended awaiting its output's flush to the run is reaped
		// now, not published as a job this run left running: a step without
		// budget runs nothing, but reaps. The first may only ask for the flush.
		for _ in 0..2 {
			match self.step(Budget { max_ops: 0, max_ns: u64::MAX }) {
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				_ => {},
			}
			if !self.host.flush_ended_units().await {
				break;
			}
		}
		let cancelled = applied > 0 || cancel.get() > 0;
		let units = if cancelled {
			self.discard_units(origin);
			Vec::new()
		} else if observe_units && group.is_none() {
			self.host.units.publish(run)
		} else {
			Vec::new()
		};
		self.host.observing = None;
		self.children.set_active(false);
		self.host.streams().clear();
		self.host.set_pipe_tap(None);
		self.host.set_event_sink(None);
		self.shell.set_event_mask(EventMask::NONE);
		self.host.set_reported_error(None);
		self.host.close_touch_routes();
		if let Some(carry) = env_carry {
			*carry.0.lock() = Some(self.overlay(saved.iter().map(|(name, _)| name)));
		}
		self.restore_overlay(saved);
		let mut jobs = self.source_jobs.clone();
		jobs.extend(self.shell.live_jobs());
		self.image.publish(&mut self.store, jobs);
		let cwd = store_cwd(&self.store);
		let errexit = self.shell.root_option(&mut self.store, OptId::Errexit);
		// The caller may have stopped waiting (dropped future).
		if reply
			.send(RunOutcome { status, cancelled, exited, cwd, errexit, units })
			.is_err()
		{
			self.discard_units(origin);
		}
	}

	/// Let the background work a command started reach its first wait (an
	/// external spawned, a pipe read) before the command reports, so the
	/// caller's next look at the session (`live_external_jobs`) sees what the
	/// command left running. Bounded: a busy background loop never waits.
	async fn settle(&mut self) {
		for _ in 0..SETTLE_STEPS {
			self.poll_tools();
			match self.step(Budget::default()) {
				Step::Done { run, status } => self.on_done(run, status),
				Step::Call { id, call } => self.on_call(id, call),
				Step::Yield => tokio::task::yield_now().await,
				Step::SuspendReady => {},
				Step::Blocked | Step::Paused | Step::Idle => break,
			}
		}
	}

	/// The current records of the variables `names`.
	fn overlay<'n>(&self, names: impl Iterator<Item = &'n BString>) -> Overlay {
		names
			.map(|name| (name.clone(), self.store.record(Key::Var(name.as_bstr())).cloned()))
			.collect()
	}

	/// Put back the variables a run's env overlay replaced, newest first so
	/// a name given twice ends at its original value.
	fn restore_overlay(&mut self, saved: Overlay) {
		for (name, record) in saved.into_iter().rev() {
			let key = Key::Var(name.as_bstr());
			match record {
				// A variable record always fits a variable key.
				Some(record) => drop(self.store.put_out_of_band(key, record)),
				None => self.store.del_out_of_band(key),
			}
		}
	}

	/// A script other than the current command finished: a subshell of a
	/// host callout ([`ToolCalls::on_done`]); nothing else submits scripts.
	fn on_done(&mut self, run: RunId, status: i32) {
		let signal = self.shell.exec_signal(run);
		let usage = self.shell.run_usage(run);
		self.tools.on_done(run, status, signal, usage);
	}

	/// Start a host callout ([`crate::bash::Resolved::Tool`]).
	fn on_call(&mut self, id: CallId, call: ToolCall) {
		let mut cx = Cx { host: &mut self.host, store: &mut self.store };
		self.tools.on_call(&mut self.shell, &mut cx, id, call);
	}

	/// Let the host callouts in flight make progress (answering the calls
	/// that finished).
	fn poll_tools(&mut self) {
		let mut cx = Cx { host: &mut self.host, store: &mut self.store };
		self.tools.poll(&mut self.shell, &mut cx);
	}

	fn step(&mut self, budget: Budget) -> Step {
		// The source sessions' jobs end here as they ended there.
		self.source_jobs.retain(|job| {
			let Some(&status) = job.end.get() else {
				return true;
			};
			self
				.shell
				.source_job_ended(&mut self.store, job.vpid, status);
			false
		});
		self
			.shell
			.step(&mut Cx { host: &mut self.host, store: &mut self.store }, budget)
	}

	/// Suspend until the shell may make progress, a job or cancel request
	/// rings the bell, or a host callout's deadline comes.
	///
	/// The future owns what it waits on, so it does not hold the driver.
	fn wait(&self) -> impl Future<Output = ()> + Send + use<> {
		let ctl = self.shell.control();
		let bell = Arc::clone(&self.bell);
		let now = crate::bash::Host::now_ns(&self.host);
		let limit = self
			.tools
			.next_deadline()
			.map_or(MAX_PARK, |at| Duration::from_nanos(at.saturating_sub(now)).min(MAX_PARK));
		let now = Instant::now();
		let limit = self
			.escalations
			.iter()
			.map(|&(_, at)| at.saturating_duration_since(now))
			.fold(limit, Duration::min);
		async move {
			tokio::select! {
				biased;
				() = poll_fn(|cx| ctl.poll_runnable(cx)) => {},
				() = bell.0.notified() => {},
				() = tokio::time::sleep(limit) => {},
			}
		}
	}

	/// Suspend while there is nothing to run: until a job, a tool worker
	/// or the loss-bound timeout rings.
	fn idle(&self) -> impl Future<Output = ()> + Send + use<> {
		let bell = Arc::clone(&self.bell);
		async move {
			tokio::select! {
				biased;
				() = bell.0.notified() => {},
				() = tokio::time::sleep(MAX_PARK) => {},
			}
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::{io::Read, os::unix::ffi::OsStrExt, sync::mpsc, task::Poll, thread, time::Instant};

	use super::*;
	use crate::{
		bash::{ExitStatus, ProcUsage},
		sys::StdFs,
	};

	struct Started(u32);

	impl ExtProc for Started {
		fn pid(&self) -> u32 {
			self.0
		}

		fn poll_wait(&mut self, _cx: &mut Context<'_>) -> Poll<ExitStatus> {
			Poll::Pending
		}

		fn signal(&mut self, _sig: Signal) -> io::Result<()> {
			Ok(())
		}

		fn stop(&mut self) -> io::Result<()> {
			Ok(())
		}

		fn cont(&mut self) -> io::Result<()> {
			Ok(())
		}

		fn usage(&mut self) -> Option<ProcUsage> {
			None
		}
	}

	/// A program runs before its spawn returns, and a terminal interrupt then
	/// asks what is running: an empty answer would end the command it runs in.
	#[test]
	fn a_reader_during_a_launch_sees_the_program_being_started() {
		let children = Children::default();
		children.set_active(true);
		let (answer, answered) = mpsc::channel();
		let reader = children.clone();
		children
			.launch(
				Lineage::default(),
				Box::new(|| {
					thread::spawn(move || answer.send(reader.pids()).unwrap());
					// A reader that does not wait answers within this time.
					assert!(answered.recv_timeout(Duration::from_millis(300)).is_err());
					Ok(Box::new(Started(7)))
				}),
			)
			.unwrap();
		assert_eq!(answered.recv_timeout(Duration::from_secs(10)).unwrap(), [7]);
	}

	fn session() -> Session {
		let env = std::env::vars_os()
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		let cwd = std::env::current_dir().unwrap();
		Session::new(SessionConfig {
			env,
			cwd: BString::from(cwd.as_os_str().as_bytes()),
			fs: Box::new(StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			extras: None,
			output_decoding: None,
		})
		.unwrap()
	}

	/// A command's outcome and its stdout and stderr, read through pipes on
	/// threads (the pipes are drained while the command runs).
	struct Captured {
		outcome: RunOutcome,
		stdout:  String,
		stderr:  String,
	}

	async fn capture(session: &mut Session, options: RunOptions) -> Captured {
		let (out_r, out_w) = io::pipe().unwrap();
		let (err_r, err_w) = io::pipe().unwrap();
		let drain = |mut r: io::PipeReader| {
			std::thread::spawn(move || {
				let mut s = String::new();
				r.read_to_string(&mut s).unwrap();
				s
			})
		};
		let (out, err) = (drain(out_r), drain(err_r));
		let stdout = std::fs::File::from(std::os::fd::OwnedFd::from(out_w));
		let stderr = if options.text_capture {
			drop(err_w);
			stdout.try_clone().unwrap()
		} else {
			std::fs::File::from(std::os::fd::OwnedFd::from(err_w))
		};
		let stdio = RunStdio {
			stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
			stdout: Some(stdout),
			stderr: Some(stderr),
		};
		let outcome = session
			.run_with(options, stdio, CancellationToken::new())
			.await
			.unwrap();
		Captured { outcome, stdout: out.join().unwrap(), stderr: err.join().unwrap() }
	}

	async fn sh(session: &mut Session, command: &str) -> Captured {
		capture(session, RunOptions::new(command)).await
	}

	fn observed(command: impl Into<String>) -> RunOptions {
		RunOptions { observe_units: true, text_capture: true, ..RunOptions::new(command) }
	}

	fn listener(u: &UnitControl) -> flume::Receiver<crate::units::UnitEvent> {
		let (tx, rx) = flume::unbounded();
		u.set_listener(Some(Arc::new(move |event| {
			let _ = tx.send(event);
		})));
		rx
	}

	async fn settled(
		rx: &flume::Receiver<crate::units::UnitEvent>,
	) -> (JobToken, UnitExit, Vec<UnitInfo>) {
		let event = tokio::time::timeout(Duration::from_secs(5), rx.recv_async())
			.await
			.unwrap()
			.unwrap();
		let crate::units::UnitEvent::Settled { token, exit, children } = event else {
			panic!("unexpected output event")
		};
		(token, exit, children)
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn separate_units_report_compound_status_and_keep_output_after_boundary() {
		let dir = tempfile::tempdir().unwrap();
		let gate = dir.path().join("go");
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result = capture(
			&mut s,
			observed(format!(
				"g='{}'; (until [[ -e $g ]]; do sleep 0.01; done; printf 'one\\n'; exit 7) & (until \
				 [[ -e $g ]]; do sleep 0.01; done; sleep 0.01 && /usr/bin/false) &",
				gate.display()
			)),
		)
		.await;
		let [a, b]: [UnitInfo; 2] = result.outcome.units.try_into().unwrap();
		assert_ne!(a.token, b.token);
		assert!(a.pid.is_none() && b.pid.is_none());
		assert_eq!((a.number, b.number), (Some(1), Some(2)));
		std::fs::write(&gate, []).unwrap();
		let mut exits = std::collections::BTreeMap::new();
		for _ in 0..2 {
			let (token, exit, children) = settled(&rx).await;
			assert!(children.is_empty());
			assert_eq!(u.exit(token), Some(exit.clone()));
			exits.insert(token, exit.status);
		}
		assert_eq!((exits[&a.token], exits[&b.token]), (Some(7), Some(1)));
		let streams = u.streams(a.token).unwrap();
		let lines = tokio::time::timeout(Duration::from_secs(3), async {
			loop {
				let lines = streams.read_lines(0, 1, 4, false, 256).unwrap();
				if !lines.open {
					break lines;
				}
				tokio::task::yield_now().await;
			}
		})
		.await
		.unwrap();
		assert_eq!(lines.lines, ["one"]);
		u.release(a.token);
		assert!(u.exit(a.token).is_none());
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cancel_disowned_nohup_during_another_run_leaves_its_sibling() {
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result =
			capture(&mut s, observed("nohup /bin/sleep 15 & x=$!; disown; /bin/sleep 15 & y=$!"))
				.await;
		let [removed, sibling]: [UnitInfo; 2] = result.outcome.units.try_into().unwrap();
		assert!(removed.pid.is_some() && removed.detached);
		assert!(sibling.pid.is_some() && !sibling.detached);
		let ctl = async {
			assert!(u.cancel(removed.token));
			let (token, exit, _) = settled(&rx).await;
			assert_eq!(token, removed.token);
			assert_eq!(exit.kind, crate::units::UnitExitKind::Cancelled);
			assert!(u.exit(sibling.token).is_none());
			assert!(!u.cancel(token));
			assert!(u.cancel(sibling.token));
		};
		// This waits inside the same shell until the controls take effect.
		let (result, ()) = tokio::join!(sh(&mut s, "wait \"$y\""), ctl);
		assert!(result.outcome.status > 128);
	}

	/// `Observed::pgid` feeds `Stopping::term`: a descendant in the program's
	/// own group is left to the program's signal, while one in another group
	/// still gets its own TERM. The spy withholds the group signal on purpose so
	/// only the per-PID pass can deliver TERM to a descendant.
	#[tokio::test(flavor = "multi_thread")]
	async fn stopping_leaves_same_group_descendants_to_group_and_signals_other_groups() {
		use std::{
			io,
			os::unix::fs::PermissionsExt,
			path::Path,
			sync::atomic::{AtomicUsize, Ordering},
			task::Poll,
		};

		use crate::{
			bash::{
				CmdTag, EnvView, ExitStatus, JobId, PgroupSpec, ProcEvent, SigSet, SpawnSpec,
				StdioSpec, Vpid,
			},
			host::{PiHost, SpawnObserver},
		};

		struct NoopObserver;
		impl SpawnObserver for NoopObserver {
			fn spawned(&self, _: u32, _: Lineage) {}

			fn released(&self, _: u32) {}
		}

		struct GroupOnlySpy {
			inner: Box<dyn ExtProc>,
			terms: Arc<AtomicUsize>,
		}
		impl ExtProc for GroupOnlySpy {
			fn pid(&self) -> u32 {
				self.inner.pid()
			}

			fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
				self.inner.poll_wait(cx)
			}

			fn poll_event(&mut self, cx: &mut Context<'_>) -> Poll<ProcEvent> {
				self.inner.poll_event(cx)
			}

			fn pgid(&self) -> Option<u32> {
				self.inner.pgid()
			}

			fn signal(&mut self, sig: Signal) -> io::Result<()> {
				if sig == Signal::Term {
					self.terms.fetch_add(1, Ordering::SeqCst);
					return Ok(());
				}
				self.inner.signal(sig)
			}

			fn stop(&mut self) -> io::Result<()> {
				Ok(())
			}

			fn cont(&mut self) -> io::Result<()> {
				Ok(())
			}
		}

		struct KillOnDrop(Vec<i32>);
		impl Drop for KillOnDrop {
			fn drop(&mut self) {
				for &pid in &self.0 {
					// SAFETY: plain signal syscalls on numeric pids and group ids.
					unsafe {
						libc::killpg(pid, libc::SIGKILL);
						libc::kill(pid, libc::SIGKILL);
					}
				}
			}
		}

		let dir = tempfile::tempdir().unwrap();
		let write_child = |name: &str| {
			let script = dir.path().join(format!("{name}.sh"));
			let term_log = dir.path().join(format!("{name}.term"));
			let pid_file = dir.path().join(format!("{name}.pid"));
			let ready = dir.path().join(format!("{name}.ready"));
			std::fs::write(
				&script,
				format!(
					"#!/bin/sh\ntrap 'echo term > {} ; exit 0' TERM\necho $$ > {}\ntouch {}\nwhile :; \
					 do sleep 0.05; done\n",
					term_log.display(),
					pid_file.display(),
					ready.display(),
				),
			)
			.unwrap();
			std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
			(script.display().to_string(), term_log, pid_file, ready)
		};

		let (same_script, same_term, same_pid_file, same_ready) = write_child("same");
		let (other_script, other_term, other_pid_file, other_ready) = write_child("other");
		let setsid = ["/usr/bin/setsid", "/bin/setsid"]
			.into_iter()
			.find(|p| Path::new(p).exists())
			.unwrap();

		let mut host = PiHost::with_sessions(
			Box::new(StdFs::default()),
			tokio::runtime::Handle::current(),
			Sessions::Detach,
		);
		host.set_spawn_observer(Arc::new(NoopObserver));
		let script = format!("'{same_script}' & '{setsid}' '{other_script}' & wait");
		let argv = vec![BString::from("/bin/sh"), BString::from("-c"), BString::from(script)];
		let env = EnvView::new(Vec::new());
		let spec = SpawnSpec {
			path:        b"/bin/sh".as_bstr(),
			argv:        &argv,
			env:         &env,
			cwd:         b"/".as_bstr(),
			stdio:       [StdioSpec::Null, StdioSpec::Null, StdioSpec::Null],
			extra_fds:   Vec::new(),
			pgroup:      PgroupSpec::New(JobId(1)),
			tag:         CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
			vpid:        Vpid(Vpid::BASE),
			umask:       0o022,
			sigmask_ign: SigSet::EMPTY,
			rlimits:     &[],
			lineage:     Lineage::default(),
			redirs:      None,
			ctty:        None,
		};
		// Spawned through the host's launcher, so the handle is an `Observed`.
		let program = crate::bash::Host::spawn(&mut host, spec).await.unwrap();
		let leader_pid = i32::try_from(program.pid()).unwrap();
		let mut guard = KillOnDrop(vec![leader_pid]);

		tokio::time::timeout(Duration::from_secs(10), async {
			while !same_ready.exists() || !other_ready.exists() {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.unwrap();
		let same_pid: i32 = std::fs::read_to_string(&same_pid_file)
			.unwrap()
			.trim()
			.parse()
			.unwrap();
		let other_pid: i32 = std::fs::read_to_string(&other_pid_file)
			.unwrap()
			.trim()
			.parse()
			.unwrap();
		guard.0.extend([same_pid, other_pid]);
		// SAFETY: getpgid reads process metadata for a numeric pid.
		let same_pgid = unsafe { libc::getpgid(same_pid) };
		// SAFETY: as above.
		let other_pgid = unsafe { libc::getpgid(other_pid) };
		assert_eq!(same_pgid, leader_pid);
		assert_ne!(other_pgid, leader_pid);

		let terms = Arc::new(AtomicUsize::new(0));
		let mut stopping = Stopping::default();
		stopping.term(vec![Box::new(GroupOnlySpy { inner: program, terms: Arc::clone(&terms) })]);
		assert_eq!(terms.load(Ordering::SeqCst), 1);

		tokio::time::timeout(Duration::from_secs(5), async {
			while !other_term.exists() {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.unwrap();
		assert_eq!(std::fs::read_to_string(&other_term).unwrap(), "term\n");

		let deadline = Instant::now() + Duration::from_millis(300);
		while Instant::now() < deadline {
			assert!(
				!same_term.exists(),
				"same-group descendant received a per-PID TERM on top of its group's"
			);
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		assert!(alive(same_pid));

		for pid in [leader_pid, same_pid, other_pid] {
			// SAFETY: plain signal syscalls on numeric pids and group ids.
			unsafe {
				libc::killpg(pid, libc::SIGKILL);
				libc::kill(pid, libc::SIGKILL);
			}
		}
		let mut cx = Context::from_waker(Waker::noop());
		let deadline = Instant::now() + Duration::from_secs(2);
		while !stopping.is_empty() && Instant::now() < deadline {
			stopping.poll(&mut cx);
			if !stopping.is_empty() {
				tokio::time::sleep(Duration::from_millis(10)).await;
			}
		}
		stopping.poll(&mut cx);
		guard.0.clear();
	}

	/// A file-tracked (`PI_TOUCH_ID` + change collector) disowned `nohup` unit
	/// must still die after TERM-to-KILL escalation when it ignores TERM: unit
	/// settlement alone is not enough, because dropping an unreclaimed
	/// `UnixProc` lets the detached OS process run on.
	#[tokio::test(flavor = "multi_thread")]
	async fn cancel_tracked_nohup_ignoring_term_exits_after_escalation() {
		use std::{
			os::unix::fs::PermissionsExt,
			path::{Path, PathBuf},
			sync::atomic::{AtomicUsize, Ordering},
		};

		use crate::vfs::VfsFs;

		struct NoChanges;
		impl omp_vfs::ChangeSink for NoChanges {
			fn wants(&self, _: &Path) -> bool {
				false
			}

			fn changed(&self, _: PathBuf, _: Option<Vec<u8>>, _: Option<Vec<u8>>) {}
		}

		struct KillChild(i32);
		impl Drop for KillChild {
			fn drop(&mut self) {
				// SAFETY: plain signal syscall on a numeric pid.
				unsafe { libc::kill(self.0, libc::SIGKILL) };
			}
		}

		static ROUTES: AtomicUsize = AtomicUsize::new(0);
		let route =
			format!("touch-nohup-{}-{}", std::process::id(), ROUTES.fetch_add(1, Ordering::SeqCst));
		let dir = tempfile::tempdir().unwrap();
		let script = dir.path().join("ignore-term.sh");
		let ready = dir.path().join("ready");
		std::fs::write(
			&script,
			format!("#!/bin/sh\ntrap '' TERM\ntouch {}\nexec /bin/sleep 60\n", ready.display()),
		)
		.unwrap();
		std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

		let fs = omp_vfs::Fs::native().with_change_sink(Arc::new(NoChanges));
		let slot = VfsFs::new(fs.clone(), tokio::runtime::Handle::current());
		let env = std::env::vars_os()
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		let cwd = std::env::current_dir().unwrap();
		let mut s = Session::new(SessionConfig {
			env,
			cwd: BString::from(cwd.as_os_str().as_bytes()),
			fs: Box::new(slot.clone()),
			vfs: Some(slot),
			runtime: tokio::runtime::Handle::current(),
			extras: None,
			output_decoding: None,
		})
		.unwrap();
		let u = s.units();
		let rx = listener(&u);
		let mut options =
			observed(format!("export PI_TOUCH_ID={route}; nohup '{}' & disown", script.display()));
		options.filesystem = Some(fs);
		let result = capture(&mut s, options).await;
		let [removed]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		assert!(removed.detached);
		let pid = i32::try_from(removed.pid.unwrap()).unwrap();
		let guard = KillChild(pid);

		tokio::time::timeout(Duration::from_secs(5), async {
			while !ready.exists() {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.unwrap();

		assert!(u.cancel(removed.token));
		let process = Process::from_pid(pid).unwrap();
		let exited = process
			.wait_for_exit(Some(Duration::from_secs(5)), CancelToken::default())
			.await
			.unwrap();
		assert!(exited, "tracked nohup process ignoring TERM must die after escalation");
		std::mem::forget(guard);
		let (token, exit, _) = settled(&rx).await;
		assert_eq!(token, removed.token);
		assert_eq!(exit.kind, crate::units::UnitExitKind::Cancelled);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cancelled_root_stops_nohup_without_publishing() {
		let mut s = session();
		let rx = listener(&s.units());
		let dir = tempfile::tempdir().unwrap();
		let started = dir.path().join("pid");
		let cancel = CancellationToken::new();
		let options =
			observed(format!("nohup /bin/sleep 15 & echo $! > '{}'; wait", started.display()));
		let stop = async {
			loop {
				if let Ok(text) = std::fs::read_to_string(&started)
					&& let Ok(pid) = text.trim().parse::<i32>()
				{
					cancel.cancel();
					return pid;
				}
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		};
		let (result, pid) = tokio::time::timeout(Duration::from_secs(5), async {
			tokio::join!(s.run_with(options, RunStdio::default(), cancel.clone()), stop)
		})
		.await
		.unwrap();
		let outcome = result.unwrap();
		assert!(outcome.cancelled && outcome.units.is_empty());
		tokio::time::timeout(Duration::from_secs(4), async {
			while alive(pid) {
				tokio::time::sleep(Duration::from_millis(5)).await;
			}
		})
		.await
		.unwrap();
		assert!(rx.try_recv().is_err(), "no unreported unit event escapes the cancelled run");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn only_surviving_units_cross_the_boundary() {
		let mut s = session();
		let rx = listener(&s.units());
		for command in ["(exit 9) & wait $!", "while :; do :; done & kill $!"] {
			let result = capture(&mut s, observed(command)).await;
			assert!(result.outcome.units.is_empty(), "{command}");
		}
		assert!(rx.try_recv().is_err());
	}

	/// Shell functions for jobs that `beat` by writing a file, and to `watch`
	/// whether anything still does.
	const BEATING: &str = r"beat() { while :; do : >beat; sleep 0.01; done; }
watch() {
	local n; rm -f beat
	for ((n = 0; n < $1; n++)); do sleep 0.01; [[ -e beat ]] && return; done
	return 1
}";

	// Failure mode: a signal to a job's pid ends only the shell that waits for
	// a `( … )`, a pipeline or a `$( … )`; that runs on, with no job, unit or
	// process left to name it.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_killed_job_leaves_no_loop_running() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		sh(&mut s, &format!("cd '{}'\n{BEATING}", dir.path().display())).await;
		for job in [
			"true && ( beat )",
			"{ ( beat ); }",
			"( ( beat ); true )",
			"{ yes | while read -r _; do : >beat; sleep 0.01; done; true; }",
			"{ x=$(beat); }",
			"bash -c 'while :; do : >beat; sleep 0.01; done; true'",
			// The shell that started the loop is gone before the job is.
			"{ ( : < <(beat) ); while :; do sleep 0.01; done; }",
		] {
			let result = capture(
				&mut s,
				observed(format!(
					"{job} & p=$!; watch 1000 || echo never ran; kill $p; wait $p; echo st=$?; watch \
					 10 && echo runs on"
				)),
			)
			.await;
			assert_eq!(result.stdout, "st=143\n", "{job}");
			assert!(result.outcome.units.is_empty(), "{job}");
		}
	}

	// Failure mode: a loop that never reads outlives its subshell because it was
	// started as a coprocess or a `>( … )`.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_reader_that_never_reads_leaves_no_loop_running() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		sh(&mut s, &format!("cd '{}'\n{BEATING}", dir.path().display())).await;
		for command in ["( coproc { beat; } )", "( : > >(beat) )"] {
			let result =
				capture(&mut s, observed(format!("{command}; sleep 0.1; watch 10 && echo runs on")))
					.await;
			assert_eq!(result.stdout, "", "{command}");
		}
	}

	// Failure mode: a job the session still lists ends with what the job that
	// started it left behind.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_tracked_job_outlives_the_killed_job_that_started_it() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		sh(&mut s, &format!("cd '{}'\n{BEATING}", dir.path().display())).await;
		let result = capture(
			&mut s,
			observed(
				"true && ( beat & disown; while :; do :; done ) & p=$!; watch 1000 || echo never ran; \
				 kill $p; wait $p; watch 1000 && echo beats",
			),
		)
		.await;
		assert_eq!(result.stdout, "beats\n");
		assert_eq!(result.outcome.units.len(), 1);
	}

	// Failure mode: a trap that is due or running when the job's shell ends is
	// cut short, because its process, or another one beside it, is in a loop.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_killed_jobs_subshell_finishes_its_trap() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		sh(&mut s, &format!("cd '{}'\n{BEATING}", dir.path().display())).await;
		for (job, kill) in [
			("{ ( trap 'sleep 0.05; echo cleaned >log' TERM; beat ); true; }", "kill %1"),
			(
				"{ ( { trap 'sleep 0.3; echo cleaned >log' USR1; kill -USR1 $BASHPID; } | beat ); \
				 true; }",
				"kill $p",
			),
			// The shell waiting for that process goes on after it.
			(
				"{ ( ( trap 'for n in {1..30}; do : >beat; sleep 0.01; done; exit' USR1; kill -USR1 \
				 $BASHPID ); echo cleaned >log ); true; }",
				"kill $p",
			),
		] {
			let result = capture(
				&mut s,
				observed(format!(
					"rm -f log; {job} & p=$!; watch 1000 || echo never ran; {kill}; wait $p; echo \
					 st=$?; for ((n = 0; n < 1000; n++)); do [[ -s log ]] && break; sleep 0.01; done; \
					 cat log; watch 10 && echo runs on"
				)),
			)
			.await;
			assert_eq!(result.stdout, "st=143\ncleaned\n", "{job}");
		}
	}

	// Failure mode: a job that ends takes the readers it started with it, and
	// what they have not read yet is lost.
	#[tokio::test(flavor = "multi_thread")]
	async fn a_finished_jobs_readers_read_on() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		sh(&mut s, &format!("cd '{}'", dir.path().display())).await;
		let reader = "(while read -r l; do sleep 0.02; echo \"got $l\"; done >out; : >done)";
		for job in [
			format!("( exec > >{reader}; echo a; echo b )"),
			format!("{{ coproc {reader}; {{ echo a; echo b; }} >&${{COPROC[1]}}; }}"),
		] {
			let result = capture(
				&mut s,
				observed(format!(
					"rm -f out done; {job} & wait $!; for _ in {{1..1000}}; do [[ -e done ]] && break; \
					 sleep 0.01; done; cat out"
				)),
			)
			.await;
			assert_eq!(result.stdout, "got a\ngot b\n", "{job}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn limit_refuses_before_side_effects_and_preserves_last_pid() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let marker = dir.path().join("refused");
		let result = capture(&mut s, RunOptions {
			unit_limit: Some(1),
			..observed(format!(
				"while :; do sleep 1; done & first=$!; (echo leaked > '{}') & printf '\\n%s %s %s\\n' \
				 \"$?\" \"$first\" \"$!\"",
				marker.display()
			))
		})
		.await;
		let [job]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		assert!(!marker.exists());
		assert!(
			result
				.stdout
				.contains("omp: background job limit reached (1)")
		);
		let fields: Vec<_> = result
			.stdout
			.lines()
			.last()
			.unwrap()
			.split_whitespace()
			.collect();
		assert_eq!(fields[0], "1");
		assert_eq!(fields[1], fields[2]);
		assert!(s.units().cancel(job.token));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipes_and_appends_opened_after_the_run_belong_to_the_unit() {
		let dir = tempfile::tempdir().unwrap();
		std::fs::write(dir.path().join("log"), b"preexisting\n").unwrap();
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let root = Arc::new(PipeTaps::new());
		let result = capture(&mut s, RunOptions {
			cwd: Some(BString::from(dir.path().as_os_str().as_bytes())),
			pipe_tap: Some(root.clone()),
			..observed("(until [[ -e go ]]; do sleep 0.01; done; printf 'new\\n' | cat >> log) &")
		})
		.await;
		let [job]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		std::fs::write(dir.path().join("go"), []).unwrap();
		let (_, exit, _) = settled(&rx).await;
		assert_eq!(exit.status, Some(0));
		assert!(root.list().is_empty());
		let streams = u.streams(job.token).unwrap();
		let snapshot = streams.scan();
		for kind in [crate::taps::StreamKind::Pipe, crate::taps::StreamKind::File] {
			let stream = snapshot.iter().find(|s| s.kind == kind).unwrap();
			let lines = streams.read_lines(stream.id, 1, 10, false, 128).unwrap();
			assert_eq!(lines.lines, ["new"]);
		}
	}

	/// A job that outlives the run that started it has all its output readable
	/// once it settles, including that of a nested job it waited for.
	#[tokio::test(flavor = "multi_thread")]
	async fn settled_job_output_is_complete_after_its_run_ended() {
		let dir = tempfile::tempdir().unwrap();
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let start = Instant::now();
		for round in 0..100 {
			let gate = dir.path().join(round.to_string());
			let wait = format!("until [[ -e '{}' ]]; do sleep 0.001; done", gate.display());
			let result =
				capture(&mut s, observed(format!("({wait}; (seq 1 300) & seq 1 300; wait) &"))).await;
			assert_eq!(result.outcome.units.len(), 1, "round {round}");
			std::fs::write(&gate, []).unwrap();
			let job = result.outcome.units[0].token;
			let (token, ..) = settled(&rx).await;
			assert_eq!(token, job, "round {round}");
			let lines = u
				.streams(job)
				.unwrap()
				.read_lines(0, 1, 1, true, 256)
				.unwrap();
			assert_eq!((lines.total, lines.lines), (600, vec!["300".to_owned()]), "round {round}");
			u.release(job);
		}
		// A flush whose wake is lost waits out `MAX_PARK`, a second each round.
		assert!(start.elapsed() < MAX_PARK * 50, "settling stalled");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn settling_parent_publishes_live_nested_command_once() {
		let dir = tempfile::tempdir().unwrap();
		let gate = dir.path().join("parent");
		let mut s = session();
		let u = s.units();
		let rx = listener(&u);
		let result = capture(
			&mut s,
			observed(format!(
				"(while :; do sleep 1; done & until [[ -e '{}' ]]; do sleep 0.01; done; exit 3) &",
				gate.display()
			)),
		)
		.await;
		let [parent]: [UnitInfo; 1] = result.outcome.units.try_into().unwrap();
		std::fs::write(gate, []).unwrap();
		let (token, exit, children) = settled(&rx).await;
		assert_eq!((token, exit.status), (parent.token, Some(3)));
		let [child]: [UnitInfo; 1] = children.try_into().unwrap();
		assert_eq!(child.parent, Some(parent.token));
		assert!(u.cancel(child.token));
		let (ended, _, more) = settled(&rx).await;
		assert_eq!(ended, child.token);
		assert!(more.is_empty());
	}

	fn alive(pid: i32) -> bool {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	}

	/// Exercise tracing through the real engine, native tools, spawner and
	/// capture pipes, never `FakeHost`'s synthetic command implementations.
	async fn trace_capture(
		session: &mut Session,
		command: &str,
	) -> (Captured, Arc<crate::bash::trace::RunTrace>) {
		let trace = Arc::new(crate::bash::trace::RunTrace::new(command));
		let options =
			RunOptions { events: Some(trace.clone()), text_capture: true, ..RunOptions::new(command) };
		let captured = capture(session, options).await;
		(captured, trace)
	}

	fn trace_output(snapshot: &crate::bash::trace::Snapshot) -> String {
		let mut out = String::new();
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { text, .. } = &entry.data {
				out.push_str(&String::from_utf8_lossy(text));
			}
		}
		out
	}

	fn producer_source<'a>(
		snapshot: &'a crate::bash::trace::Snapshot,
		event: &crate::bash::trace::history::HistoryEvent,
	) -> &'a [u8] {
		let unit = &snapshot.units[event.u.expect("attributed unit") as usize];
		let node = &unit.nodes[event.n.expect("attributed node") as usize];
		let source = match unit.at {
			Some(at) => &snapshot.script[at as usize..],
			None => unit.source.as_ref().expect("unlocated source").as_slice(),
		};
		&source[node.lo as usize..node.hi as usize]
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_descriptor_wrappers_keep_thin_handles_and_shared_identity() {
		use crate::bash::{CmdTag, FdFlags, FdRef, Host, RunId, StdFd, Vpid};
		let mut host = PiHost::new(Box::new(StdFs::default()), tokio::runtime::Handle::current());
		host.set_event_sink(Some(Arc::new(crate::bash::trace::RunTrace::new(""))));
		let (_reader, writer) = io::pipe().unwrap();
		host.streams().install(
			[None, Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))), None],
			false,
		);
		let base = FdRef::from_file(Host::stdio(&mut host, StdFd::Stdout).unwrap());
		let first = CmdTag { run: RunId(1), vpid: Vpid(1), seq: 1 };
		let tagged = base.clone().with_tag(first);
		let retagged = tagged.clone().with_tag(CmdTag { seq: 2, ..first });
		assert!(base.same(&tagged) && tagged.same(&retagged));
		assert!(base.downgrade().is(&retagged) && tagged.downgrade().is(&base));
		base.set_flags(FdFlags::CLOEXEC);
		assert_eq!(tagged.flags(), FdFlags::CLOEXEC);
		retagged.set_flags(FdFlags::FLOCK);
		assert_eq!(base.flags(), FdFlags::FLOCK);
		assert_eq!(tagged.flags(), FdFlags::FLOCK);
		assert_eq!(base.output_key(), retagged.output_key());
		assert!(
			!tagged.dup().unwrap().same(&base),
			"dup retains its preexisting new-object identity"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_visible_output_covers_builtin_native_external_and_loop_iterations() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "for i in one two three; do echo \"$i\"; done; printf 'builtin\\n'; \
		              /usr/bin/printf 'external\\n'; seq 1 2";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "one\ntwo\nthree\nbuiltin\nexternal\n1\n2\n");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		let mut loop_executions = std::collections::HashSet::new();
		for event in &snapshot.history {
			if let HistoryData::Output { .. } = event.data {
				let source = producer_source(&snapshot, event);
				if source == b"echo \"$i\"" {
					loop_executions.insert(event.command.expect("loop execution identity"));
				}
			}
		}
		assert_eq!(loop_executions.len(), 3);
		let owned_json = serde_json::to_value(&snapshot).unwrap();
		let borrowed_json: serde_json::Value = serde_json::from_str(&trace.snapshot_json()).unwrap();
		assert_eq!(
			borrowed_json, owned_json,
			"zero-copy polling preserves the owned snapshot contract"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_pipeline_redirection_substitution_and_merged_stderr_are_real_visible_output() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let dir = tempfile::tempdir().unwrap();
		let path = dir.path().join("hidden");
		let script = format!(
			"echo pipeline | /bin/cat; /bin/sh -c 'printf out; printf err >&2' 2>&1; /usr/bin/printf \
			 hidden >'{}'; value=$(/usr/bin/printf substitution); echo \"$value\"",
			path.display()
		);
		let (captured, trace) = trace_capture(&mut session, &script).await;
		assert_eq!(captured.stdout, "pipeline\nouterrsubstitution\n");
		assert_eq!(captured.stderr, "");
		assert_eq!(std::fs::read_to_string(path).unwrap(), "hidden");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for event in &snapshot.history {
			if let HistoryData::Output { fd, .. } = &event.data {
				assert_eq!(*fd, 1, "stderr merged to stdout names the final capture descriptor");
				let source = producer_source(&snapshot, event);
				assert!(
					source == b"/bin/cat"
						|| source.starts_with(b"/bin/sh -c")
						|| source == b"echo \"$value\"",
					"intermediate pipe/file/substitution bytes must not be terminal output: {:?}",
					String::from_utf8_lossy(source)
				);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_pipeline_and_background_children_keep_their_real_engine_tags() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "echo start; printf 'one\\ntwo\\n' | tr a-z A-Z; (echo background) & wait";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "start\nONE\nTWO\nbackground\n");
		let snapshot = trace.snapshot();
		assert_eq!(
			trace_output(&snapshot),
			captured.stdout,
			"child run queues are empty, not absent output"
		);
		let root = snapshot
			.history
			.iter()
			.find_map(|entry| match &entry.data {
				HistoryData::Output { text, .. } if text.as_slice() == b"start\n" => entry.command,
				_ => None,
			})
			.expect("root execution tag");
		let mut children = std::collections::HashSet::new();
		for entry in &snapshot.history {
			if let HistoryData::Output { text, .. } = &entry.data {
				let command = entry.command.expect("actual writer execution tag");
				producer_source(&snapshot, entry);
				if text.as_slice() != b"start\n" {
					assert_ne!(
						command.vpid, root.vpid,
						"pipeline/background output comes from child vprocs"
					);
					children.insert(command.vpid);
				}
			}
		}
		assert_eq!(children.len(), 2);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_separate_stderr_capture_keeps_descriptor_two() {
		let mut session = session();
		let script = "/bin/sh -c 'printf external >&2'; printf builtin >&2";
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script));
		let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(script) };
		let captured = capture(&mut session, options).await;
		assert_eq!(captured.stdout, "");
		assert_eq!(captured.stderr, "externalbuiltin");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stderr);
		assert!(
			snapshot
				.history
				.iter()
				.filter_map(|entry| match entry.data {
					crate::bash::trace::history::HistoryData::Output { fd, .. } => Some(fd),
					_ => None,
				})
				.all(|fd| fd == 2)
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_shared_capture_preserves_external_stdout_stderr_interleaving() {
		let mut session = session();
		let script =
			"/bin/sh -c 'printf a; printf b >&2; printf c; printf d >&2'; printf builtin >&2";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "abcdbuiltin");
		assert_eq!(captured.stderr, "");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { fd, .. } = entry.data {
				assert_eq!(fd, 1, "one merged capture keeps one stream identity");
				producer_source(&snapshot, entry);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_background_interleaving_preserves_output_order_and_producer() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "{ /usr/bin/printf a1; /bin/sleep 0.03; /usr/bin/printf a2; } & { \
		              /usr/bin/printf b1; /bin/sleep 0.01; /usr/bin/printf b2; } & wait";
		let (captured, trace) = trace_capture(&mut session, script).await;
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for text in ["a1", "a2", "b1", "b2"] {
			assert!(captured.stdout.contains(text));
		}
		for event in &snapshot.history {
			if let HistoryData::Output { text, .. } = &event.data {
				let source = String::from_utf8_lossy(producer_source(&snapshot, event));
				assert_eq!(source, format!("/usr/bin/printf {}", String::from_utf8_lossy(text)));
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_unit_bytes_include_heredoc_but_not_the_next_command() {
		use crate::bash::syntax::{Features, parse_all};

		let mut session = session();
		let script = "cat <<'EOF'\npayload\nEOF\necho next";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "payload\nnext\n");
		let snapshot = trace.snapshot();
		let unit = &snapshot.units[0];
		let start = unit.at.unwrap() as usize;
		let source = &snapshot.script[start..start + unit.bytes as usize];
		assert_eq!(source, b"cat <<'EOF'\npayload\nEOF");
		assert_eq!(parse_all(source, Features::NONE).unwrap().commands.len(), 1);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_assignments_scopes_status_and_replay_order_are_retained() {
		use crate::bash::{event::AssignScope, trace::history::HistoryData};
		let mut session = session();
		let script = "GLOBAL=outer; f() { local LOCAL=inner; ENV=value /usr/bin/printf '%s' \
		              \"$LOCAL\"; }; f; false";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "inner");
		let snapshot = trace.snapshot();
		assert_eq!(snapshot.status, Some(1));
		assert!(matches!(snapshot.history.first().unwrap().data, HistoryData::RunStart));
		assert!(matches!(snapshot.history.last().unwrap().data, HistoryData::RunEnd { status: 1 }));
		assert!(
			snapshot
				.history
				.windows(2)
				.all(|pair| pair[0].seq < pair[1].seq)
		);
		for (name, value, expected_scope) in [
			("GLOBAL", "outer", AssignScope::Global),
			("LOCAL", "inner", AssignScope::Local),
			("ENV", "value", AssignScope::Env),
		] {
			assert!(
				snapshot.history.iter().any(|entry| matches!(&entry.data,
				HistoryData::Assign { name: n, value: v, scope, full_len }
					if n.as_slice() == name.as_bytes() && v.as_slice() == value.as_bytes()
						&& *scope == expected_scope && *full_len == value.len())),
				"{name} assignment scope/value"
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_quiet_external_output_advances_revision_before_command_end() {
		let mut session = session();
		let gates = tempfile::tempdir().unwrap();
		let next = gates.path().join("next");
		let end = gates.path().join("end");
		let script = format!(
			"/bin/sh -c 'printf first; while [ ! -e \"{}\" ]; do sleep 0.01; done; printf second; \
			 while [ ! -e \"{}\" ]; do sleep 0.01; done'",
			next.display(),
			end.display()
		);
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script.as_str()));
		let options = RunOptions {
			events: Some(trace.clone()),
			text_capture: true,
			..RunOptions::new(script.as_str())
		};
		let probe = async {
			let first = loop {
				if trace_output(&trace.snapshot()) == "first" {
					let revision = trace.version();
					std::fs::write(&next, []).unwrap();
					break revision;
				}
				tokio::task::yield_now().await;
			};
			loop {
				let snapshot = trace.snapshot();
				if trace_output(&snapshot) == "firstsecond" {
					assert!(trace.version() > first, "coalescing changes the poll revision");
					assert!(snapshot.status.is_none(), "output is visible before CmdEnd/RunEnd");
					std::fs::write(&end, []).unwrap();
					break;
				}
				tokio::task::yield_now().await;
			}
		};
		let (captured, ()) = tokio::time::timeout(Duration::from_secs(5), async {
			tokio::join!(capture(&mut session, options), probe)
		})
		.await
		.expect("live output callback");
		assert_eq!(captured.stdout, "firstsecond");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_assignment_retains_full_value_length_when_value_is_cut() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let value = "a".repeat(400);
		let script = format!("LONG={value}");
		let (_, trace) = trace_capture(&mut session, &script).await;
		assert!(
			trace
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			HistoryData::Assign { name, value, full_len, .. }
				if name.as_slice() == b"LONG" && value.len() == 256 && *full_len == 400))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_builtin_setters_report_actual_values_scopes_vpids_and_source() {
		use crate::bash::{event::AssignScope, trace::history::HistoryData};
		let mut session = session();
		let script = "x=first\nx=second\nread -r choice <<< deploy\nfor item in build test; do :; \
		              done\nf() { local x=local; read x <<< changed; }; f\nexport \
		              exported=value\ndeclare -i number=1\n((number+=2))\nlet number++\nprintf -v \
		              formatted '%s' rendered\n";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.outcome.status, 0);
		let snapshot = trace.snapshot();
		for (name, value, scope, source) in [
			("x", "first", AssignScope::Global, "x=first"),
			("x", "second", AssignScope::Global, "x=second"),
			("choice", "deploy", AssignScope::Global, "read -r choice"),
			("item", "build", AssignScope::Global, "for item"),
			("item", "test", AssignScope::Global, "for item"),
			("x", "local", AssignScope::Local, "local x=local"),
			("x", "changed", AssignScope::Local, "read x"),
			("exported", "value", AssignScope::Global, "export exported=value"),
			("number", "3", AssignScope::Global, "((number+=2))"),
			("number", "4", AssignScope::Global, "let number++"),
			("formatted", "rendered", AssignScope::Global, "printf -v formatted"),
		] {
			let entry = snapshot
				.history
				.iter()
				.find(|entry| {
					matches!(&entry.data,
				HistoryData::Assign { name: n, value: v, scope: actual_scope, full_len }
				if n.as_slice() == name.as_bytes() && v.as_slice() == value.as_bytes()
					&& *actual_scope == scope && *full_len == value.len())
				})
				.unwrap_or_else(|| panic!("missing setter {name}={value} with scope {scope:?}"));
			assert!(entry.vpid.is_some(), "all real setter events carry their vproc");
			assert!(
				String::from_utf8_lossy(producer_source(&snapshot, entry)).starts_with(source),
				"setter source for {name}={value}"
			);
		}
		let (_, rejected) =
			trace_capture(&mut session, "readonly locked=initial; read locked <<< rejected").await;
		assert!(
			!rejected
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			HistoryData::Assign { value, .. } if value.as_slice() == b"rejected"))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_raw_file_capture_preserves_bytes_and_finalizes_utf8_only_at_eof() {
		use std::io::Seek;
		let mut session = session();
		for (command, expected) in
			[("/usr/bin/printf '\\377'", b"\xff".as_slice()), ("printf '\\303'", b"\xc3".as_slice())]
		{
			let mut output = tempfile::tempfile().unwrap();
			let trace = Arc::new(crate::bash::trace::RunTrace::new(command));
			let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(command) };
			let streams =
				RunStdio { stdout: Some(output.try_clone().unwrap()), ..RunStdio::default() };
			let result = session
				.run_with(options, streams, CancellationToken::new())
				.await
				.unwrap();
			assert_eq!(result.status, 0);
			output.rewind().unwrap();
			let mut bytes = Vec::new();
			output.read_to_end(&mut bytes).unwrap();
			assert_eq!(bytes, expected, "tracing cannot transcode raw caller files");
			let snapshot = trace.snapshot();
			assert_eq!(trace_output(&snapshot), "\u{fffd}");
			assert!(snapshot.history.iter().any(|entry| matches!(
				entry.data,
				crate::bash::trace::history::HistoryData::Output { .. }
			) && entry.u.is_some()
				&& entry.n.is_some()));
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_extra_output_alias_keeps_one_real_kernel_stream() {
		let mut session = session();
		let script = "exec 3>&1; /bin/sh -c 'printf a; printf b >&3; printf c'";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "abc");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { .. } = entry.data {
				assert_eq!(
					producer_source(&snapshot, entry),
					b"/bin/sh -c 'printf a; printf b >&3; printf c'"
				);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_utf8_continues_across_commands_with_exact_fragment_provenance() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let (captured, trace) = trace_capture(&mut session, "printf '\\303'; printf '\\251'").await;
		assert_eq!(captured.stdout, "é");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		let mixed = snapshot
			.history
			.iter()
			.find_map(|entry| match &entry.data {
				HistoryData::Output { text, contributors, .. } if text.as_slice() == "é".as_bytes() => {
					Some((entry, contributors))
				},
				_ => None,
			})
			.expect("one decoded scalar");
		assert!(
			mixed.0.u.is_none() && mixed.0.n.is_none() && mixed.0.command.is_none(),
			"a scalar made by two commands has no invented primary producer"
		);
		assert_eq!(
			mixed
				.1
				.iter()
				.flat_map(|entry| entry.bytes.iter().copied())
				.collect::<Vec<_>>(),
			"é".as_bytes()
		);
		assert_eq!(mixed.1.len(), 2);
		assert!(
			mixed
				.1
				.iter()
				.all(|entry| entry.u.is_some() && entry.n.is_some() && entry.command.is_some())
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_sibling_deferred_functions_keep_each_materialized_setter_span() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let script = "outer() { a() { local x=first; }; b() { local x=second; read x <<< third; }; \
		              a; b; a; }; outer";
		let (_, trace) = trace_capture(&mut session, script).await;
		let snapshot = trace.snapshot();
		for (value, source) in
			[("first", "local x=first"), ("second", "local x=second"), ("third", "read x <<< third")]
		{
			for entry in snapshot.history.iter().filter(|entry| matches!(&entry.data,
				HistoryData::Assign { name, value: actual, .. } if name.as_slice() == b"x" && actual.as_slice() == value.as_bytes()))
			{
				assert_eq!(producer_source(&snapshot, entry), source.as_bytes(), "materializing a sibling must not restore empty word placeholders");
			}
			assert!(snapshot.history.iter().any(|entry| matches!(&entry.data,
				HistoryData::Assign { name, value: actual, .. } if name.as_slice() == b"x" && actual.as_slice() == value.as_bytes())));
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_cached_function_units_are_announced_lazily_to_each_run() {
		let mut session = session();
		let (_, first) = trace_capture(&mut session, "f() { echo hello; }; f").await;
		assert_eq!(trace_output(&first.snapshot()), "hello\n");
		let (captured, trace) = trace_capture(&mut session, "f").await;
		assert_eq!(captured.stdout, "hello\n");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { .. } = entry.data {
				assert_eq!(producer_source(&snapshot, entry), b"echo hello");
			}
		}
		assert!(snapshot.units.iter().any(|unit| {
			unit.at.is_none()
				&& unit
					.source
					.as_ref()
					.is_some_and(|source| source.as_slice().contains_str("echo hello"))
		}));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_tool_child_run_keeps_root_epoch_status_and_producer() {
		use crate::bash::trace::history::HistoryData;
		let mut session = session();
		let gates = tempfile::tempdir().unwrap();
		let gate = gates.path().join("finish");
		let script = format!(
			"timeout 1 /usr/bin/printf hi; /bin/sh -c 'while [ ! -e \"{}\" ]; do sleep 0.01; done'; \
			 /usr/bin/false",
			gate.display()
		);
		let trace = Arc::new(crate::bash::trace::RunTrace::new(script.as_str()));
		let options = RunOptions {
			events: Some(trace.clone()),
			text_capture: true,
			..RunOptions::new(script.as_str())
		};
		let probe = async {
			loop {
				let snapshot = trace.snapshot();
				if snapshot
					.history
					.iter()
					.any(|entry| matches!(entry.data, HistoryData::RunEnd { status: 0 }))
				{
					assert_eq!(snapshot.status, None, "a tool child cannot complete the root snapshot");
					assert_eq!(trace_output(&snapshot), "hi");
					std::fs::write(&gate, []).unwrap();
					break;
				}
				tokio::task::yield_now().await;
			}
		};
		let (captured, ()) = tokio::time::timeout(Duration::from_secs(5), async {
			tokio::join!(capture(&mut session, options), probe)
		})
		.await
		.expect("tool child finishes while the root waits");
		assert_eq!(captured.outcome.status, 1);
		let snapshot = trace.snapshot();
		assert_eq!(snapshot.status, Some(1));
		assert_eq!(snapshot.history.first().unwrap().t_ns, 0);
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in &snapshot.history {
			if let HistoryData::Output { .. } = entry.data {
				let unit = &snapshot.units[entry.u.expect("tool output has an actual unit") as usize];
				let producer =
					&unit.nodes[entry.n.expect("tool output has an actual command") as usize];
				assert_eq!(producer.argv, ["/usr/bin/printf", "hi"]);
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_old_background_tool_runs_cannot_claim_the_next_root() {
		let mut session = session();
		let (_, old) =
			trace_capture(&mut session, "{ /bin/sleep 0.05; timeout 1 /usr/bin/printf old; } &").await;
		let old_version = old.version();
		let (captured, next) = trace_capture(&mut session, "/bin/sleep 0.15; echo next").await;
		assert_eq!(captured.stdout, "next\n");
		assert_eq!(trace_output(&next.snapshot()), captured.stdout);
		assert_eq!(old.version(), old_version);
		assert!(
			!next
				.snapshot()
				.history
				.iter()
				.any(|entry| matches!(&entry.data,
			crate::bash::trace::history::HistoryData::CmdExpanded { argv, .. }
				if argv.iter().any(|arg| arg.as_slice() == b"old")))
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_utf8_split_writes_and_merged_stderr_preserve_text() {
		let mut session = session();
		// Separate real external writes split both an accented character and
		// an emoji across kernel writes; sleep encourages relay/pump boundaries.
		let script = "/bin/sh -c 'printf \"\\303\"; sleep 0.02; printf \"\\251\"; printf \"\\360\" \
		              >&2; sleep 0.02; printf \"\\237\\230\\200\" >&2' 2>&1";
		let (captured, trace) = trace_capture(&mut session, script).await;
		assert_eq!(captured.stdout, "é😀");
		let snapshot = trace.snapshot();
		assert_eq!(trace_output(&snapshot), captured.stdout);
		for entry in snapshot.history {
			if let crate::bash::trace::history::HistoryData::Output { text, .. } = entry.data {
				assert!(std::str::from_utf8(&text).is_ok());
				assert!(entry.u.is_some() && entry.n.is_some());
			}
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_history_and_output_caps_are_explicit_and_bounded() {
		use crate::bash::trace::history::{
			HISTORY_BYTES, HISTORY_EVENTS, HISTORY_OUTPUT_BYTES, HistoryData,
		};
		let mut session = session();
		let (captured, trace) = trace_capture(
			&mut session,
			"for ((i=0; i<4500; i++)); do :; done; /usr/bin/head -c 2200000 /dev/zero | /usr/bin/tr \
			 '\\000' x",
		)
		.await;
		assert_eq!(captured.outcome.status, 0);
		assert_eq!(captured.stdout.len(), 2_200_000);
		let snapshot = trace.snapshot();
		assert!(snapshot.history_truncated);
		assert!(snapshot.history.len() <= HISTORY_EVENTS);
		let bytes: usize = snapshot
			.history
			.iter()
			.map(|entry| match &entry.data {
				HistoryData::Output { text, .. } => text.len(),
				_ => 0,
			})
			.sum();
		assert!(bytes <= HISTORY_OUTPUT_BYTES);
		assert!(trace.snapshot_json().len() <= HISTORY_BYTES * 2);
		assert!(matches!(snapshot.history.last().unwrap().data, HistoryData::RunEnd { status: 0 }));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_grow_with_a_sourced_library() {
		use std::fmt::Write;

		use crate::bash::trace::history::HistoryData;
		let dir = tempfile::tempdir().unwrap();
		let mut sizes = Vec::new();
		for fillers in [4000, 8000] {
			let lib = dir.path().join(format!("lib{fillers}.sh"));
			let mut body = String::from("first() { echo first-body; }\n");
			for i in 0..fillers {
				writeln!(body, "filler_{i}=value_{i}").unwrap();
			}
			body.push_str("last() { echo last-body; }\ntail_var=set\n");
			std::fs::write(&lib, &body).unwrap();
			let script = format!(". '{}'; first; last; echo \"$tail_var\"", lib.display());
			let (captured, trace) = trace_capture(&mut session(), &script).await;
			// Execution is untouched: every library line ran.
			assert_eq!(captured.stdout, "first-body\nlast-body\nset\n");
			let snapshot = trace.snapshot();
			let last = format!("filler_{}", fillers - 1);
			assert!(
				!snapshot.history.iter().any(|event| matches!(
					&event.data,
					HistoryData::Assign { name, .. } if name.as_slice() == last.as_bytes()
				)),
				"events of an elided unit are not journaled"
			);
			// A function the kept part defines is still traced; the output of
			// the rest stays in the journal, unattributed.
			assert!(
				snapshot
					.history
					.iter()
					.filter(|event| matches!(event.data, HistoryData::Output { .. }))
					.any(|event| producer_source(&snapshot, event) == b"echo first-body")
			);
			assert_eq!(trace_output(&snapshot), captured.stdout);
			// A stored copy still draws: the kept library part, not the rest.
			let json = trace.snapshot_json();
			let stored =
				crate::bash::trace::viz::StoredVisualization::from_snapshot_json(&json).unwrap();
			let drawn = stored.presentation_json(&Default::default()).unwrap();
			assert!(drawn.contains("filler_1="), "kept part is drawn");
			assert!(!drawn.contains(&format!("{last}=")), "elided part is not drawn");
			sizes.push(json.len());
		}
		// Twice the library, the same trace (timestamps may gain a digit).
		assert!(sizes[1] < sizes[0] * 11 / 10, "trace sizes {sizes:?}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_keep_a_huge_literal_of_a_sourced_script() {
		let dir = tempfile::tempdir().unwrap();
		let lib = dir.path().join("big.sh");
		let literal = "x".repeat(1024 * 1024);
		std::fs::write(&lib, format!("big='{literal}'\n")).unwrap();
		let script = format!(". '{}'; echo \"${{#big}}\"", lib.display());
		let (captured, trace) = trace_capture(&mut session(), &script).await;
		assert_eq!(captured.stdout, "1048576\n");
		let json = trace.snapshot_json().len();
		assert!(json < 64 * 1024, "trace is {json} bytes for a 1 MiB literal");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_does_not_grow_with_forks_in_a_sourced_library() {
		use std::fmt::Write;
		let dir = tempfile::tempdir().unwrap();
		let mut sizes = Vec::new();
		for lines in [1000, 2000] {
			let lib = dir.path().join(format!("forks{lines}.sh"));
			let mut body = String::new();
			for i in 0..lines {
				writeln!(body, "v_{i}=$(echo {i}); ( : {i} ); echo {i} | cat >/dev/null").unwrap();
			}
			std::fs::write(&lib, &body).unwrap();
			let script = format!(". '{}'; echo \"$v_{}\"", lib.display(), lines - 1);
			let (captured, trace) = trace_capture(&mut session(), &script).await;
			assert_eq!(captured.stdout, format!("{}\n", lines - 1));
			let snapshot = trace.snapshot();
			let units = snapshot.units.len();
			sizes.push((trace.snapshot_json().len(), units));
		}
		// A fork re-announcing an elided unit maps it to the elided unit too.
		assert!(
			sizes[1].1 == sizes[0].1 && sizes[1].0 < sizes[0].0 * 11 / 10,
			"trace sizes {sizes:?}"
		);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_cancelled_run_detaches_its_observer_before_the_next_call() {
		let mut session = session();
		let trace = Arc::new(crate::bash::trace::RunTrace::new("/bin/sleep 30"));
		let cancel = CancellationToken::new();
		let trigger = cancel.clone();
		let children = session.children();
		let cancellation = async move {
			while children.pids().is_empty() {
				tokio::task::yield_now().await;
			}
			trigger.cancel();
		};
		let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new("/bin/sleep 30") };
		let (outcome, ()) =
			tokio::join!(session.run_with(options, RunStdio::default(), cancel), cancellation,);
		assert!(outcome.unwrap().cancelled);
		let old_version = trace.version();
		let (captured, next) = trace_capture(&mut session, "echo after-cancel").await;
		assert_eq!(captured.stdout, "after-cancel\n");
		assert_eq!(trace_output(&next.snapshot()), captured.stdout);
		assert_eq!(trace.version(), old_version);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trace_old_background_work_never_enters_a_successive_run() {
		let mut session = session();
		let (_, first) = trace_capture(&mut session, "(/bin/sleep 0.1; /usr/bin/printf old) &").await;
		let first_version = first.version();
		let (captured, second) = trace_capture(&mut session, "/bin/sleep 0.2; echo new").await;
		assert_eq!(captured.stdout, "new\n");
		assert_eq!(trace_output(&second.snapshot()), "new\n");
		assert_eq!(first.version(), first_version, "closed run streams stop observing late output");
		let snapshot = second.snapshot();
		let runs: std::collections::HashSet<_> = snapshot
			.history
			.iter()
			.filter_map(|entry| entry.command.map(|command| command.run))
			.collect();
		assert_eq!(runs.len(), 1, "events from the old background run are filtered too");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn echo_is_captured_through_a_pipe() {
		let mut s = session();
		let c = sh(&mut s, "echo hi").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "hi\n"));
		assert!(!c.outcome.cancelled);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exec_standard_redirections_end_at_run_boundary() {
		let mut s = session();
		let first = sh(&mut s, "exec >/dev/null; echo hidden").await;
		assert_eq!(first.stdout, "");
		assert_eq!(sh(&mut s, "echo hi").await.stdout, "hi\n");

		sh(&mut s, "exec 2>/dev/null").await;
		let missing = sh(&mut s, "ls /nope").await;
		assert_ne!(missing.outcome.status, 0);
		assert!(missing.stderr.contains("/nope"), "stderr: {:?}", missing.stderr);

		let dir = tempfile::tempdir().unwrap();
		let input = dir.path().join("input");
		std::fs::write(&input, "first\nsecond\n").unwrap();
		let command = format!("exec <'{}'; read -r x; echo \"$x\"", input.display());
		assert_eq!(sh(&mut s, &command).await.stdout, "first\n");
		assert_eq!(sh(&mut s, "read -r x || echo eof").await.stdout, "eof\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exec_higher_fds_persist_across_runs() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let output = dir.path().join("output");
		let command = format!("exec 3>'{}' 4>&1", output.display());
		assert_eq!(sh(&mut s, &command).await.outcome.status, 0);
		let c = sh(&mut s, "echo file >&3; echo captured >&4").await;
		assert_eq!(c.stdout, "captured\n");
		assert_eq!(std::fs::read_to_string(output).unwrap(), "file\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_output_stays_with_starting_run() {
		for command in [
			"(sleep 0.3; echo late) &",
			"(sleep 0.3; /bin/echo late) &",
			"{ sleep 0.3; echo late >&2; } &",
		] {
			let mut s = session();
			s.run(command, RunStdio::default(), CancellationToken::new())
				.await
				.unwrap();
			let next = sh(&mut s, "sleep 1; echo second").await;
			assert_eq!(next.stdout, "second\n", "{command}");
			assert_eq!(next.stderr, "", "{command}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_output_is_captured_when_waited_in_starting_run() {
		let mut s = session();
		let c = sh(&mut s, "(sleep 0.1; echo job; echo error >&2) & wait").await;
		assert_eq!((c.outcome.status, c.stdout.as_str(), c.stderr.as_str()), (0, "job\n", "error\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn observed_job_output_precedes_what_follows_its_wait() {
		let mut s = session();
		for (command, expected) in [
			("( echo n1 ) & wait; echo done", "n1\ndone\n"),
			("( echo n1 ) & wait $!; echo done", "n1\ndone\n"),
			("{ ( echo n1 ) & wait; }; echo done", "n1\ndone\n"),
			("/bin/echo n1 & wait; echo done", "n1\ndone\n"),
			("( sleep 0.1; echo a ) & ( echo b ) & wait; echo all", "b\na\nall\n"),
		] {
			let c = capture(&mut s, observed(command)).await;
			assert_eq!((c.outcome.status, c.stdout.as_str()), (0, expected), "{command}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_external_holding_pipe_does_not_delay_run() {
		let mut s = session();
		let (_reader, writer) = io::pipe().unwrap();
		let stdio = RunStdio {
			stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(writer))),
			..RunStdio::default()
		};
		let outcome = tokio::time::timeout(
			Duration::from_secs(1),
			s.run("/bin/sleep 2 &", stdio, CancellationToken::new()),
		)
		.await
		.expect("a background external holding stdout must not delay the run")
		.unwrap();
		assert_eq!(outcome.status, 0);
		assert_eq!(sh(&mut s, "wait %1").await.outcome.status, 0);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn background_job_remains_waitable_in_later_run() {
		let mut s = session();
		s.run("(sleep 0.1; exit 7) &", RunStdio::default(), CancellationToken::new())
			.await
			.unwrap();
		assert_eq!(sh(&mut s, "sleep 0.3; wait %1").await.outcome.status, 7);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn statuses_follow_bash() {
		let mut s = session();
		assert_eq!(sh(&mut s, "false").await.outcome.status, 1);
		let c = sh(&mut s, "nosuchcmd").await;
		assert_eq!(c.outcome.status, 127);
		assert!(c.stderr.contains("nosuchcmd: command not found"), "stderr: {:?}", c.stderr);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn state_persists_across_runs() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let dir = dir.path().canonicalize().unwrap();
		let cd = format!("x=41; f() {{ echo \"f$((x + 1))\"; }}; cd '{}'", dir.display());
		assert_eq!(sh(&mut s, &cd).await.outcome.status, 0);
		let c = sh(&mut s, "f; pwd").await;
		assert_eq!(c.stdout, format!("f42\n{}\n", dir.display()));
		assert_eq!(c.outcome.cwd, BString::from(dir.as_os_str().as_bytes()));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn per_run_env_is_visible_in_that_run_only() {
		let mut s = session();
		sh(&mut s, "KEEP=old").await;
		let options = RunOptions {
			env: vec![("ONLY".into(), "one".into()), ("KEEP".into(), "new".into())],
			..RunOptions::new("echo \"$ONLY $KEEP\"; env | grep '^ONLY='")
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "one new\nONLY=one\n");
		let c = sh(&mut s, "echo \"${ONLY-unset} $KEEP\"").await;
		assert_eq!(c.stdout, "unset old\n");
	}

	/// The agent's `PYTHONUNBUFFERED` (`host/python.rs`) reaches a Python
	/// launcher and no other program; a command's own value reaches every one.
	#[tokio::test(flavor = "multi_thread")]
	async fn the_agents_pythonunbuffered_reaches_only_python_launchers() {
		if std::process::Command::new("python3")
			.args(["-c", ""])
			.status()
			.is_err()
		{
			return;
		}
		let mut s = session();
		let options = RunOptions {
			env: vec![("PYTHONUNBUFFERED".into(), "2".into())],
			..RunOptions::new(
				"/bin/sh -c 'echo \"${PYTHONUNBUFFERED-unset}\"'; PYTHONUNBUFFERED=1 /bin/sh -c 'echo \
				 \"$PYTHONUNBUFFERED\"'; python3 -c 'import sys; print(sys.stdout.write_through)'",
			)
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "unset\n1\nTrue\n", "stderr: {}", c.stderr);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn cwd_override_applies_and_persists() {
		let mut s = session();
		let dir = tempfile::tempdir().unwrap();
		let dir = dir.path().canonicalize().unwrap();
		let path = BString::from(dir.as_os_str().as_bytes());
		let options = RunOptions { cwd: Some(path.clone()), ..RunOptions::new("/bin/pwd") };
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, format!("{}\n", dir.display()));
		assert_eq!(sh(&mut s, "pwd").await.outcome.cwd, path);
		let err = s
			.run_with(
				RunOptions { cwd: Some("rel".into()), ..RunOptions::new(":") },
				RunStdio::default(),
				CancellationToken::new(),
			)
			.await
			.unwrap_err();
		assert!(matches!(err, SessionError::RelativeCwd(_)));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn exit_ends_the_command_not_the_session() {
		let mut s = session();
		assert_eq!(sh(&mut s, "y=7; exit 3; y=8").await.outcome.status, 3);
		assert_eq!(sh(&mut s, "set -e; false; echo no").await.outcome.status, 1);
		let c = sh(&mut s, "echo $y").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "7\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn outcome_says_whether_exit_ended_the_command() {
		let mut s = session();
		assert!(!sh(&mut s, "false").await.outcome.exited);
		assert!(sh(&mut s, "exit 0").await.outcome.exited);
		assert!(sh(&mut s, "set -e; false; echo no").await.outcome.exited);
		assert!(!sh(&mut s, "set +e; (exit 4)").await.outcome.exited);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn reset_errexit_turns_off_only_errexit_before_the_run() {
		let mut s = session();
		let c = sh(&mut s, "set -eu; false; echo no").await;
		assert_eq!((c.stdout.as_str(), c.outcome.errexit), ("", true));
		// Without the reset a later run keeps it, as a host's next segment must.
		assert!(sh(&mut s, "(exit 4); echo no").await.outcome.exited);
		let fresh = RunOptions {
			reset_errexit: true,
			..RunOptions::new("false; echo \"$-\"; echo \"$SHELLOPTS\"")
		};
		let c = capture(&mut s, fresh).await;
		assert_eq!((c.outcome.status, c.outcome.errexit), (0, false));
		let (flags, shellopts) = c.stdout.trim_end().split_once('\n').unwrap();
		assert!(flags.contains('u') && !flags.contains('e'), "{flags}");
		assert!(shellopts.contains("nounset") && !shellopts.contains("errexit"), "{shellopts}");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn live_external_jobs_counts_background_externals_until_they_end() {
		let mut s = session();
		assert_eq!(s.live_external_jobs().await.unwrap(), 0);
		// The sleep writes elsewhere: holding the captured pipes, as an
		// external started in the background does, it would keep `capture`
		// reading until it exits.
		let started = sh(&mut s, "/bin/sleep 30 >/dev/null 2>&1 & { :; } &").await;
		assert_eq!(started.outcome.status, 0);
		assert_eq!(s.live_external_jobs().await.unwrap(), 1);
		assert_eq!(sh(&mut s, "kill %1; wait %1").await.outcome.status, 143);
		assert_eq!(s.live_external_jobs().await.unwrap(), 0);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipe_taps_and_reported_errors_last_one_run() {
		#[derive(Default)]
		struct Taps(Mutex<Vec<(String, String, Arc<Mirror>)>>);
		#[derive(Default)]
		struct Mirror(Mutex<(Vec<u8>, bool)>);
		impl PipeTap for Taps {
			fn open(
				&self,
				producer: crate::bash::TapSite<'_>,
				consumer: &bstr::BStr,
			) -> Option<Arc<dyn crate::bash::PipeMirror>> {
				let mirror = Arc::new(Mirror::default());
				self.0.lock().push((
					producer.text.to_string(),
					consumer.to_string(),
					Arc::clone(&mirror),
				));
				Some(mirror)
			}
		}
		impl crate::bash::PipeMirror for Mirror {
			fn write(&self, bytes: &[u8]) {
				self.0.lock().0.extend_from_slice(bytes);
			}

			fn close(&self) {
				self.0.lock().1 = true;
			}
		}

		let mut s = session();
		let taps = Arc::new(Taps::default());
		let options = RunOptions {
			pipe_tap: Some(Arc::clone(&taps) as Arc<dyn PipeTap>),
			reported_error: Some(Arc::new(AtomicBool::new(false))),
			..RunOptions::new("printf 'x\\ny\\n' | /usr/bin/sort -r")
		};
		let c = capture(&mut s, options).await;
		assert_eq!(c.stdout, "y\nx\n");
		{
			let taps = taps.0.lock();
			let [(producer, consumer, mirror)] = taps.as_slice() else {
				panic!("one tapped pipe: {}", taps.len());
			};
			assert!(producer.starts_with("printf") && consumer.contains("sort"));
			assert_eq!(*mirror.0.lock(), (b"x\ny\n".to_vec(), true));
		}
		// The next run is untapped.
		sh(&mut s, "printf z | /usr/bin/sort").await;
		assert_eq!(taps.0.lock().len(), 1);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn url_paths_are_absolute_working_directories() {
		let mut s = session();
		// No provider serves the scheme: the directory check fails, the
		// path is not joined onto the current directory.
		let c = sh(&mut s, "cd virtual://nowhere").await;
		assert_ne!(c.outcome.status, 0);
		assert!(c.stderr.contains("virtual://nowhere"), "stderr: {:?}", c.stderr);
		assert!(!c.stderr.contains("/virtual:"), "joined onto the cwd: {:?}", c.stderr);
		let options = RunOptions { cwd: Some("virtual://dir".into()), ..RunOptions::new(":") };
		let outcome = s
			.run_with(options, RunStdio::default(), CancellationToken::new())
			.await
			.unwrap();
		assert_eq!(outcome.cwd, "virtual://dir");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn pipeline_into_an_external() {
		let mut s = session();
		let c = sh(&mut s, "printf 'a\\nb\\n' | /usr/bin/sort -r").await;
		assert_eq!((c.outcome.status, c.stdout.as_str()), (0, "b\na\n"));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn external_runs_in_its_own_session_and_cancel_stops_it() {
		let mut s = session();
		let children = s.children();
		let cancel = CancellationToken::new();
		let probe = {
			let cancel = cancel.clone();
			let children = children.clone();
			async move {
				let pid = loop {
					if let Some(&pid) = children.pids().first() {
						break pid;
					}
					tokio::time::sleep(Duration::from_millis(10)).await;
				};
				// SAFETY: getpgid/getsid/getpgrp only read process ids.
				let ids = unsafe { (libc::getpgid(pid), libc::getsid(pid), libc::getpgrp()) };
				cancel.cancel();
				(pid, ids)
			}
		};
		let started = Instant::now();
		let (outcome, (pid, (pgid, sid, own_group))) =
			tokio::join!(s.run("/bin/sleep 30", RunStdio::default(), cancel.clone()), probe);
		let outcome = outcome.unwrap();
		assert!(outcome.cancelled);
		assert_eq!(outcome.status, 143);
		assert!(started.elapsed() < Duration::from_secs(5), "cancel took {:?}", started.elapsed());
		assert_eq!((pgid, sid), (pid, pid), "the external leads its own session");
		assert_ne!(pgid, own_group);
		assert!(children.pids().is_empty(), "no run in flight");
		let gone = Instant::now();
		while alive(pid) && gone.elapsed() < Duration::from_secs(3) {
			tokio::time::sleep(Duration::from_millis(20)).await;
		}
		assert!(!alive(pid), "sleep {pid} survived the cancel");
		// The session is still usable.
		assert_eq!(sh(&mut s, "echo ok").await.stdout, "ok\n");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn trapped_term_escalates_to_kill() {
		let mut s = session();
		let cancel = CancellationToken::new();
		let trigger = cancel.clone();
		tokio::spawn(async move {
			tokio::time::sleep(Duration::from_millis(200)).await;
			trigger.cancel();
		});
		let started = Instant::now();
		let outcome = s
			.run("trap 'while :; do :; done' TERM; while :; do :; done", RunStdio::default(), cancel)
			.await
			.unwrap();
		assert!(outcome.cancelled);
		assert_eq!(outcome.status, 137);
		assert!(started.elapsed() < Duration::from_secs(4), "took {:?}", started.elapsed());
	}

	#[test]
	fn signals_to_pi_and_its_ancestors_are_refused() {
		use crate::host::check_signal_target;
		let me = i32::try_from(std::process::id()).unwrap();
		// SAFETY: getppid/getpgrp have no preconditions.
		let (parent, group) = unsafe { (libc::getppid(), libc::getpgrp()) };
		for pid in [me, parent, 0, -1, -group] {
			let err = check_signal_target(pid).unwrap_err();
			assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "pid {pid}");
		}
		let mut child = std::process::Command::new("/bin/sleep")
			.arg("5")
			.spawn()
			.unwrap();
		let pid = i32::try_from(child.id()).unwrap();
		assert!(check_signal_target(pid).is_ok());
		child.kill().unwrap();
		child.wait().unwrap();
	}
}
