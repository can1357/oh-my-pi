//! The embedded shell: pi's commands run on a [`crate::bash`] engine session
//! ([`crate::session::Session`]) over pi's filesystem, with pi's
//! utilities, process builtins and `git` layers as engine commands.

#[cfg(windows)]
use std::collections::HashSet;
use std::{
	collections::HashMap,
	fs,
	io::{self},
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	time::Duration,
};

use anyhow::{Error, Result};
use bstr::{BStr, BString, ByteSlice};
use bytes::Bytes;
use flume::Sender;
use omp_builtins::extras::SpeechHost;
use omp_vfs::Fs;
#[cfg(not(unix))]
use tokio::io::AsyncReadExt as _;
use tokio::{sync::Mutex as TokioMutex, time};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

pub use crate::git::GIT_REPO_LOCATION_ENV_VARS;
use crate::{
	bash::{
		JobToken, PipeMirror, PipeTap, TapSite, exported_function_name,
		fs::url_root_len,
		store::{Attrs, Key, MiscKey, Record, VarValue},
		trace::{RunTrace, SegmentSource, viz::model::NodeKey},
	},
	cancel::{AbortReason, AbortToken, CancelToken},
	commands::{RunLease, SessionCommands},
	git::is_git_repo_location_var,
	minimizer,
	mounts::Mounts,
	output_decode::CaptureDecoder,
	session::{
		Children, EnvCarry, Image, LatestImage, RunOptions, RunOutcome, RunStdio, Session,
		SessionConfig, SessionError, UnitControl,
	},
	taps::PipeTaps,
	units::{UnitExit, UnitFamily, UnitInfo, UnitListener},
	vfs::VfsFs,
};

/// A live engine session and the filesystem it runs on.
struct ShellSessionCore {
	session:    Session,
	/// The engine's filesystem slot (shared with the session's host), which
	/// the host points at each run's filesystem ([`run_filesystem`]) while
	/// that run's code or a job it left runs, and at the session's otherwise.
	slot:       VfsFs,
	/// Session filesystem.
	filesystem: Fs,
	/// The shell's working directory after the last command.
	cwd:        BString,
	/// Survivors of the current public command, moved into its result.
	jobs:       Vec<UnitInfo>,
	/// `errexit` was on when the last run ended.
	errexit:    bool,
}

impl ShellSessionCore {
	/// Record where a finished run left the shell.
	fn track(&mut self, outcome: &mut RunOutcome) {
		self.jobs.append(&mut outcome.units);
		self.cwd.clone_from(&outcome.cwd);
		self.errexit = outcome.errexit;
	}
}

/// The abort token of the run that holds the session, tagged with that run's
/// id: a run's cleanup runs after it released the session, so by then a
/// queued run may have published its own token, which the cleanup must keep.
#[derive(Clone, Default)]
struct ShellAbortState {
	next_run: Arc<AtomicU64>,
	current:  Arc<TokioMutex<Option<(u64, AbortToken)>>>,
}

impl ShellAbortState {
	/// A fresh id to publish and clear a run's token under.
	fn next_run(&self) -> u64 {
		self.next_run.fetch_add(1, Ordering::Relaxed)
	}

	async fn set(&self, run: u64, abort_token: AbortToken) {
		*self.current.lock().await = Some((run, abort_token));
	}

	/// Drop `run`'s token, unless another run's has replaced it.
	async fn clear(&self, run: u64) {
		let mut current = self.current.lock().await;
		if current.as_ref().is_some_and(|(owner, _)| *owner == run) {
			*current = None;
		}
	}

	async fn abort(&self) {
		let abort_token = self
			.current
			.lock()
			.await
			.as_ref()
			.map(|(_, token)| token.clone());
		if let Some(abort_token) = abort_token {
			abort_token.abort(AbortReason::Signal);
		}
	}
}

/// `path` as the engine spells it.
fn path_bytes(path: &Path) -> BString {
	BString::from(path.as_os_str().as_encoded_bytes())
}

/// Whether the shell, now in `current`, is already in `requested`.
fn working_dir_matches(current: &[u8], requested: &str) -> bool {
	let path = Path::new(requested);
	if omp_vfs::is_virtual_path(path) {
		return current == requested.as_bytes();
	}
	if !path.is_absolute() {
		return false;
	}
	// The stored dir is long-form on Windows (every `cd` stores what the
	// request expanded to), so only the requested spelling needs expansion
	// for a short-spelled host cwd to match its long spelling.
	#[cfg(windows)]
	{
		current == path_bytes(&crate::windows::expand_to_long_path(path)).as_slice()
	}
	#[cfg(not(windows))]
	{
		current == requested.as_bytes()
	}
}

/// The directory to move the shell to before a command: `None` when it is
/// there already. Like `cd`, the target must be a directory the run's
/// filesystem knows; a short-spelled Windows path is stored long-form, a URL
/// path verbatim.
async fn requested_cwd(
	core: &ShellSessionCore,
	filesystem: &omp_vfs::Fs,
	cwd: Option<&str>,
) -> Result<Option<BString>> {
	let Some(cwd) = cwd else {
		return Ok(None);
	};
	if working_dir_matches(&core.cwd, cwd) {
		return Ok(None);
	}
	let path = Path::new(cwd);
	let target = if omp_vfs::is_virtual_path(path) {
		path.to_path_buf()
	} else if path.is_absolute() {
		#[cfg(windows)]
		{
			crate::windows::expand_to_long_path(path)
		}
		#[cfg(not(windows))]
		{
			path.to_path_buf()
		}
	} else {
		return Err(Error::msg(format!("Failed to set cwd: {cwd} is not an absolute path")));
	};
	match core.slot.over(filesystem).metadata(&target).await {
		Ok(metadata) if metadata.file_type().is_dir() => Ok(Some(path_bytes(&target))),
		Ok(_) => Err(Error::msg(format!("Failed to set cwd: {cwd}: Not a directory"))),
		Err(err) => Err(Error::msg(format!("Failed to set cwd: {cwd}: {err}"))),
	}
}

#[derive(Clone)]
struct ShellConfig {
	session_env:   Option<HashMap<String, String>>,
	snapshot_path: Option<String>,
	minimizer:     Option<minimizer::MinimizerConfig>,
	filesystem:    Fs,
	/// The state a forked shell's session starts from ([`Shell::fork`]);
	/// it replaces the env fallback and snapshot sourcing of a new session.
	seed:          Option<Image>,
	/// Runtime pi's in-process utilities run on ([`ShellOptions::extras`]).
	extras:        Option<tokio::runtime::Handle>,
}

#[derive(Debug, Clone, Default)]
pub struct ShellOptions {
	pub session_env:   Option<HashMap<String, String>>,
	pub snapshot_path: Option<String>,
	pub minimizer:     Option<minimizer::MinimizerOptions>,
	/// Filesystem backing every run of the session (native by default).
	pub filesystem:    Fs,
	/// Runtime pi's in-process utilities (`fd`, `grep`, `cat`, …) run on,
	/// with every task they spawn; `None` runs them on the runtime polling
	/// the run. A host that shares its runtime with other work gives them
	/// one of their own, so a long walk cannot hold every worker it has.
	pub extras:        Option<tokio::runtime::Handle>,
}

struct ShellRunConfig {
	observe_jobs: bool,
	job_limit:    Option<u32>,
	term_signal:  Option<CancelToken>,
	command:      String,
	cwd:          Option<String>,
	env:          Option<HashMap<String, String>>,
	minimizer:    Option<minimizer::MinimizerConfig>,
	/// Replaces the session filesystem for this run only.
	filesystem:   Option<Fs>,
	/// Mirrors the run's pipeline pipes.
	pipe_taps:    Option<Arc<PipeTaps>>,
	/// Folds the run's engine events.
	trace:        Option<Arc<RunTrace>>,
	/// The speech synthesizer `say` speaks through.
	speech:       Option<Arc<dyn SpeechHost>>,
	/// The run's session commands; they end when the run's config is
	/// dropped.
	commands:     Option<RunLease>,
}

#[derive(Debug, Clone, Default)]
pub struct ShellRunOptions {
	pub observe_jobs: bool,
	pub job_limit:    Option<u32>,
	/// A direct TERM for a Unix process shell. The caller owns escalation.
	pub term_signal:  Option<CancelToken>,
	pub command:      String,
	pub cwd:          Option<String>,
	pub env:          Option<HashMap<String, String>>,
	pub timeout_ms:   Option<u32>,
	/// Filesystem for this run and the background jobs it leaves; the
	/// session filesystem when `None`.
	pub filesystem:   Option<Fs>,
	/// Receives a copy of every byte crossing the run's pipeline pipes; with
	/// a `trace` too, each stream names its writer's node in it
	/// ([`PipeStreamInfo::node`](crate::PipeStreamInfo::node)).
	pub pipe_taps:    Option<Arc<PipeTaps>>,
	/// Folds the run's engine events into a live model of `command`
	/// (built over the same command text).
	pub trace:        Option<Arc<RunTrace>>,
	/// The application's speech synthesizer, which `say` speaks through
	/// when it has one configured; `None` leaves `say` to the system's.
	pub speech:       Option<Arc<dyn SpeechHost>>,
	/// Commands the host provides for this run ([`crate::commands`]):
	/// resolved after the shell's builtins, pi's tools and extras, and before
	/// shell functions, aliases and `PATH`; kept by the background jobs the run
	/// leaves, and ended once the run and the last of them ended. Other runs
	/// and their jobs never see them.
	pub commands:     Option<SessionCommands>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MinimizerResult {
	pub filter:        String,
	pub text:          String,
	pub original_text: String,
	pub input_bytes:   u32,
	pub output_bytes:  u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ShellRunResult {
	/// A stream requested from [`Shell::run_streams`] or
	/// [`execute_shell_streams`] was not delivered up to its end of file.
	#[serde(default, skip_serializing_if = "std::ops::Not::not")]
	pub incomplete:  bool,
	pub jobs:        Vec<UnitInfo>,
	pub exit_code:   Option<i32>,
	pub cancelled:   bool,
	pub timed_out:   bool,
	/// The command ended through `exit` or `set -e`: the termination path,
	/// not a claim about what was left; a trailing `exit` sets it too.
	pub exited:      bool,
	pub minimized:   Option<MinimizerResult>,
	pub working_dir: Option<String>,
	/// The command ended in another directory than it started in (a `cd` in
	/// it); a later command that passes `cwd` starts there instead.
	pub moved_cwd:   bool,
	/// The command ended with `errexit` on; the next command starts with it
	/// off.
	pub errexit:     bool,
}

#[derive(Debug, Clone, Default)]
pub struct ShellExecuteOptions {
	pub command:       String,
	pub cwd:           Option<String>,
	pub env:           Option<HashMap<String, String>>,
	pub session_env:   Option<HashMap<String, String>>,
	pub timeout_ms:    Option<u32>,
	pub snapshot_path: Option<String>,
	pub minimizer:     Option<minimizer::MinimizerOptions>,
	/// Filesystem backing the command (native by default).
	pub filesystem:    Fs,
	/// As for [`ShellOptions::extras`].
	pub extras:        Option<tokio::runtime::Handle>,
}

pub type ShellExecuteResult = ShellRunResult;

/// Handles of the live session readable apart from the session mutex (held
/// for the whole command), so [`Shell::pids`] and [`Shell::fork`] never wait
/// for it. Set when a session is created, cleared when it is dropped.
type ActiveSession = Arc<parking_lot::Mutex<Option<SessionHandles>>>;

struct SessionHandles {
	units:    UnitControl,
	/// The live externals of the session's run in flight.
	children: Children,
	/// The session's state at its last command boundary.
	image:    LatestImage,
}

impl SessionHandles {
	fn of(session: &Session) -> Self {
		Self {
			children: session.children(),
			image:    session.latest_image(),
			units:    session.units(),
		}
	}
}

pub struct Shell {
	unit_family: Arc<UnitFamily>,
	session:     Arc<TokioMutex<Option<ShellSessionCore>>>,
	abort_state: ShellAbortState,
	config:      ShellConfig,
	active:      ActiveSession,
	/// The shell is this process's own ([`Shell::for_process`]).
	process:     bool,
	/// The URL mounts of the session (`urlmap`); a fork starts with a copy.
	mounts:      Mounts,
}

impl Shell {
	#[must_use]
	pub fn new(options: Option<ShellOptions>) -> Self {
		let config = match options {
			None => ShellConfig {
				session_env:   None,
				snapshot_path: None,
				minimizer:     None,
				filesystem:    Fs::native(),
				seed:          None,
				extras:        None,
			},
			Some(opt) => {
				let minimizer = opt
					.minimizer
					.as_ref()
					.map(minimizer::MinimizerConfig::from_options);
				ShellConfig {
					session_env: opt.session_env,
					snapshot_path: opt.snapshot_path,
					minimizer,
					filesystem: opt.filesystem,
					seed: None,
					extras: opt.extras,
				}
			},
		};
		Self::with_config(config)
	}

	/// A shell that is this process's own: a process that exists to run its
	/// commands, as a service or on a pseudo-terminal it leads.
	///
	/// Every command reads the process's stdin and writes its stdout and
	/// stderr directly: nothing is captured, streamed or minimized. Externals
	/// stay in the process's session and process group, so they share its
	/// controlling terminal and the signals the terminal sends. Everything
	/// else is [`Shell::new`]'s: pi's utilities and tools resolve first and
	/// `options.filesystem` serves URL paths.
	#[must_use]
	pub fn for_process(options: ShellOptions) -> Self {
		let mut shell = Self::with_config(ShellConfig {
			session_env:   options.session_env,
			snapshot_path: options.snapshot_path,
			minimizer:     None,
			filesystem:    options.filesystem,
			seed:          None,
			extras:        options.extras,
		});
		shell.process = true;
		shell
	}

	fn with_config(config: ShellConfig) -> Self {
		Self {
			session: Arc::new(TokioMutex::new(None)),
			unit_family: Arc::default(),
			abort_state: ShellAbortState::default(),
			config,
			active: ActiveSession::default(),
			process: false,
			mounts: Mounts::default(),
		}
	}

	/// A new shell with this one's options whose session starts from this
	/// session's state (variables, functions, aliases, options, working
	/// directory) as of its last command boundary: while a command runs, the
	/// state that command started from. What the fork sets stays in the
	/// fork until [`Shell::adopt`] carries it back. Never waits for a
	/// running command. Before this shell has a session, the fork starts
	/// from this shell's own seed, or as a new shell.
	#[must_use]
	pub fn fork(&self) -> Self {
		let latest = self.active.lock().as_ref().map(|active| active.image.get());
		let mut fork = Self::with_config(ShellConfig {
			seed: latest.or_else(|| self.config.seed.clone()),
			..self.config.clone()
		});
		fork.mounts = self.mounts.snapshot();
		fork
	}

	/// Carry what `fork`, a [`Shell::fork`] of this shell whose command
	/// ended, changed (variables, functions, aliases, options, traps) into
	/// this shell's session: at the end of the command it runs now, or at
	/// once between commands, and into every fork taken from here on. A key
	/// both changed keeps the value of the command that ended last
	/// ([`LatestImage::adopt`]). `false` when there is nothing to carry from
	/// or into: `fork` did not start from a session's state or lost its
	/// session (a failed run), or this shell has no session.
	pub fn adopt(&self, fork: &Self) -> bool {
		let Some(base) = &fork.config.seed else {
			return false;
		};
		let Some(state) = fork.active.lock().as_ref().map(|active| active.image.get()) else {
			return false;
		};
		let Some(latest) = self
			.active
			.lock()
			.as_ref()
			.map(|active| active.image.clone())
		else {
			return false;
		};
		latest.adopt(base, &state);
		true
	}

	pub async fn run(
		&self,
		options: ShellRunOptions,
		on_chunk: Option<Sender<String>>,
		cancel_token: CancelToken,
	) -> Result<ShellRunResult> {
		self
			.run_with_output(options, SessionOutput::Merged(on_chunk), cancel_token)
			.await
	}

	/// Execute on this session with separate raw byte streams. Redirections
	/// still apply. As in [`execute_shell_streams`], no text minimizer is
	/// applied.
	pub async fn run_streams(
		&self,
		options: ShellRunOptions,
		streams: StreamSinks,
		cancel_token: CancelToken,
	) -> Result<ShellRunResult> {
		if self.process {
			return Err(Error::msg("Cannot capture streams in process stdio mode"));
		}
		self
			.run_with_output(options, SessionOutput::Separate(streams), cancel_token)
			.await
	}

	async fn run_with_output(
		&self,
		options: ShellRunOptions,
		output: SessionOutput,
		mut cancel_token: CancelToken,
	) -> Result<ShellRunResult> {
		let taps = options.pipe_taps.clone();
		let run_config = ShellRunConfig {
			observe_jobs: options.observe_jobs,
			job_limit:    options.job_limit,
			term_signal:  options.term_signal.filter(|_| cfg!(unix) && self.process),
			command:      options.command,
			cwd:          options.cwd,
			env:          options.env,
			minimizer:    self.config.minimizer.clone(),
			filesystem:   options.filesystem,
			pipe_taps:    options.pipe_taps,
			trace:        options.trace,
			speech:       options.speech,
			commands:     options.commands.as_ref().map(RunLease::new),
		};
		let result = run_shell_session(
			self.session.clone(),
			self.abort_state.clone(),
			self.active.clone(),
			self.config.clone(),
			self.unit_family.clone(),
			self.process,
			self.mounts.clone(),
			run_config,
			output,
			&mut cancel_token,
		)
		.await;
		if let Some(taps) = taps {
			taps.end();
		}
		result
	}

	pub async fn abort(&self) {
		self.abort_state.abort().await;
	}

	/// Pids of the processes spawned by the in-flight [`Shell::run`] that are
	/// still alive, in spawn order. Covers every external child the session
	/// started — foreground commands, pipeline stages, and `&` background
	/// jobs — but not builtins, which run in-process. Empty when no run is
	/// executing (including one still waiting for a previous run to release
	/// the session). Waits for a program being started, never for a running
	/// command.
	#[must_use]
	pub fn pids(&self) -> Vec<i32> {
		self
			.children()
			.map_or_else(Vec::new, |children| children.pids())
	}

	/// Every live external the session holds, in or between runs, with
	/// whether it runs in a detached (`nohup`) tree
	/// ([`crate::session::Children::held`]): the background jobs earlier runs
	/// left running included. Empty once the session is gone. Waits for a
	/// program being started, never for a running command.
	#[must_use]
	pub fn held_processes(&self) -> Vec<(i32, bool, Option<JobToken>)> {
		self
			.children()
			.map_or_else(Vec::new, |children| children.held())
	}

	/// A clone, so that a reader waiting out a launch does not hold `active`.
	fn children(&self) -> Option<Children> {
		self
			.active
			.lock()
			.as_ref()
			.map(|active| active.children.clone())
	}

	/// Whether hoisting a leading `cd <target>` out of a script matches the
	/// session's current shell state (`OLDPWD`/`PWD` writable, `cd` not
	/// shadowed or disabled, and no `CDPATH` lookup for a relative target).
	/// Returns `true` when the session has not started yet.
	#[must_use]
	pub fn can_hoist_cd(&self, target: &str) -> bool {
		let Some(snapshot) = self
			.active
			.lock()
			.as_ref()
			.map(|active| active.image.get())
			.or_else(|| self.config.seed.clone())
		else {
			return true;
		};
		let image = snapshot.state();
		for name in [&b"OLDPWD"[..], &b"PWD"[..]] {
			if let Some(var) = image.var(name)
				&& var.attrs.contains(Attrs::READONLY)
			{
				return false;
			}
		}
		if image.get(Key::Func(BStr::new(b"cd"))).is_some()
			|| image.get(Key::Alias(BStr::new(b"cd"))).is_some()
		{
			return false;
		}
		if matches!(
			image.get(Key::Misc(MiscKey::DisabledBuiltins)),
			Some(Record::Words(words)) if words.iter().any(|w| w.as_slice() == b"cd")
		) {
			return false;
		}
		let relative = !(target.starts_with(['/', '.', '~'])
			|| url_root_len(target.as_bytes()).is_some()
			|| (cfg!(windows) && Path::new(target).is_absolute()));
		if relative
			&& let Some(var) = image.var(b"CDPATH")
			&& matches!(&var.value, VarValue::Str(value) if !value.is_empty())
		{
			return false;
		}
		true
	}

	fn units(&self) -> Option<UnitControl> {
		self.active.lock().as_ref().map(|s| s.units.clone())
	}

	pub fn cancel_job(&self, token: JobToken) -> bool {
		self.units().is_some_and(|u| u.cancel(token))
	}

	pub fn release_job(&self, token: JobToken) {
		if let Some(u) = self.units() {
			u.release(token);
		}
	}

	pub fn job_exit(&self, token: JobToken) -> Option<UnitExit> {
		self.units()?.exit(token)
	}

	pub fn job_streams(&self, token: JobToken) -> Option<Arc<PipeTaps>> {
		self.units()?.streams(token)
	}

	pub fn watch_job_output(&self, token: JobToken, on: bool) {
		if let Some(u) = self.units() {
			u.watch_output(token, on);
		}
	}

	pub fn set_job_listener(&self, listener: Option<UnitListener>) {
		self.unit_family.set_listener(listener);
	}

	/// Number of live external background jobs tracked by the persistent
	/// session. The host retains a per-call shell while this is nonzero, since
	/// dropping it would kill its children. Exited children are reaped
	/// without discarding their status, so a later `wait` still sees the exit
	/// code. 0 when the session is gone.
	pub async fn live_background_job_count(&self) -> u32 {
		let guard = self.session.lock().await;
		let Some(core) = guard.as_ref() else {
			return 0;
		};
		core
			.session
			.live_external_jobs()
			.await
			.map_or(0, |count| u32::try_from(count).unwrap_or(u32::MAX))
	}
}

pub async fn execute_shell(
	options: ShellExecuteOptions,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancelToken,
) -> Result<ShellExecuteResult> {
	let minimizer = options
		.minimizer
		.as_ref()
		.map(minimizer::MinimizerConfig::from_options);
	let config = ShellConfig {
		session_env:   options.session_env,
		snapshot_path: options.snapshot_path,
		minimizer:     minimizer.clone(),
		filesystem:    options.filesystem,
		seed:          None,
		extras:        options.extras,
	};
	let run_config = ShellRunConfig {
		observe_jobs: false,
		job_limit: None,
		term_signal: None,
		command: options.command,
		cwd: options.cwd,
		env: options.env,
		minimizer,
		filesystem: None,
		pipe_taps: None,
		trace: None,
		speech: None,
		commands: None,
	};
	run_shell_oneshot(config, run_config, on_chunk, cancel_token).await
}

/// Optional per-stream raw byte sinks for [`execute_shell_streams`].
///
/// When a sink is `Some`, that stream's pipe is drained directly into the
/// channel with no UTF-8 decoding and no merging. When `None`, the
/// corresponding pipe is still drained (to avoid blocking the child) but
/// its bytes are dropped.
#[derive(Default)]
pub struct StreamSinks {
	pub stdout: Option<Sender<Bytes>>,
	pub stderr: Option<Sender<Bytes>>,
}

impl StreamSinks {
	const fn captures_output(&self) -> bool {
		self.stdout.is_some() || self.stderr.is_some()
	}
}

enum SessionOutput {
	Merged(Option<Sender<String>>),
	Separate(StreamSinks),
}

/// One-shot execution that delivers stdout/stderr as raw byte chunks.
///
/// Bytes are delivered on separate channels with no UTF-8 decoding and no
/// merging. Dropping a receiver closes its pipe on the next failed send.
/// The minimizer is intentionally disabled — its
/// `MinimizerResult.text` contract presumes a single merged transcript.
pub async fn execute_shell_streams(
	options: ShellExecuteOptions,
	streams: StreamSinks,
	cancel_token: CancelToken,
) -> Result<ShellExecuteResult> {
	let config = ShellConfig {
		session_env:   options.session_env,
		snapshot_path: options.snapshot_path,
		minimizer:     None,
		filesystem:    options.filesystem,
		seed:          None,
		extras:        options.extras,
	};
	let run_config = ShellRunConfig {
		command:      options.command,
		cwd:          options.cwd,
		env:          options.env,
		observe_jobs: false,
		job_limit:    None,
		term_signal:  None,
		minimizer:    None,
		filesystem:   None,
		pipe_taps:    None,
		trace:        None,
		speech:       None,
		commands:     None,
	};
	run_shell_oneshot_streams(config, run_config, streams, cancel_token).await
}

/// How long a cancelled run waits for its task to wind down before aborting
/// it (discarding any output still queued in the pipe readers, and stopping
/// the command with `KILL`).
///
/// The session's own cancel sends `TERM`, then `KILL` after its 1 s grace;
/// a run that ends within these two seconds reports normally. Windows needs a
/// wider budget: in-process pipeline producers stop on a poll between
/// writes, so producer exit, pipe EOF, the consumer's final flush and the
/// reader's last read each need a separate thread wakeup; under heavy load
/// that chain exceeded 2s (`yes x | tail -5` lost its 5 lines).
#[cfg(windows)]
const CANCEL_RUN_GRACE: Duration = Duration::from_secs(5);
#[cfg(not(windows))]
const CANCEL_RUN_GRACE: Duration = Duration::from_secs(2);

/// Delay between cancellation and cancelling the output readers. Readers stay
/// open so pipeline consumers can flush after their producers die, and so a
/// TERM trap that writes output during the session's TERM grace does not hit
/// EPIPE and die before finishing its cleanup. Windows needs a wider budget
/// for the same reason as `CANCEL_RUN_GRACE`. The delayed fallback still
/// releases readers whose writers never close.
#[cfg(windows)]
const CANCEL_READER_GRACE: Duration = Duration::from_millis(2000);
#[cfg(not(windows))]
const CANCEL_READER_GRACE: Duration = Duration::from_millis(1250);

/// What a run reports when it ends normally.
struct CommandResult {
	incomplete:  bool,
	jobs:        Vec<UnitInfo>,
	status:      i32,
	exited:      bool,
	minimized:   Option<MinimizerResult>,
	working_dir: String,
	moved_cwd:   bool,
	errexit:     bool,
}

impl CommandResult {
	/// How a command that started in `started_in` ended, as `session` now
	/// stands.
	fn ended(
		session: &mut ShellSessionCore,
		started_in: &[u8],
		status: i32,
		exited: bool,
		minimized: Option<MinimizerResult>,
	) -> Self {
		Self {
			incomplete: false,
			jobs: std::mem::take(&mut session.jobs),
			status,
			exited,
			minimized,
			working_dir: session.cwd.to_str_lossy().into_owned(),
			moved_cwd: session.cwd != started_in,
			errexit: session.errexit,
		}
	}

	fn into_run_result(self) -> ShellRunResult {
		ShellRunResult {
			incomplete:  self.incomplete,
			jobs:        self.jobs,
			exit_code:   Some(self.status),
			cancelled:   false,
			timed_out:   false,
			exited:      self.exited,
			minimized:   self.minimized,
			working_dir: Some(self.working_dir),
			moved_cwd:   self.moved_cwd,
			errexit:     self.errexit,
		}
	}
}

/// The result of a run cancelled by `reason`.
const fn cancelled_result(reason: AbortReason, output_incomplete: bool) -> ShellRunResult {
	ShellRunResult {
		incomplete:  output_incomplete,
		jobs:        Vec::new(),
		exit_code:   None,
		cancelled:   matches!(reason, AbortReason::Signal),
		timed_out:   matches!(reason, AbortReason::Timeout),
		exited:      false,
		minimized:   None,
		working_dir: None,
		moved_cwd:   false,
		errexit:     false,
	}
}

async fn run_shell_session(
	session: Arc<TokioMutex<Option<ShellSessionCore>>>,
	abort_state: ShellAbortState,
	active: ActiveSession,
	config: ShellConfig,
	unit_family: Arc<UnitFamily>,
	process: bool,
	mounts: Mounts,
	run_config: ShellRunConfig,
	output: SessionOutput,
	ct: &mut CancelToken,
) -> Result<ShellRunResult> {
	let tokio_cancel = CancellationToken::new();
	let run = abort_state.next_run();
	let captured = matches!(&output, SessionOutput::Separate(sinks) if sinks.captures_output());
	let mut run_task = tokio::spawn({
		let session = session.clone();
		let abort_state = abort_state.clone();
		let active = active.clone();
		let tokio_cancel = tokio_cancel.clone();
		let at = ct.emplace_abort_token();
		async move {
			let mut session_guard = session.lock().await;
			let core = if let Some(core) = &mut *session_guard {
				core
			} else {
				let core =
					create_session_as(&config, Some(&tokio_cancel), process, mounts, unit_family)
						.await?;
				*active.lock() = Some(SessionHandles::of(&core.session));
				session_guard.insert(core)
			};
			abort_state.set(run, at).await;
			if process {
				run_process_command(core, &run_config, tokio_cancel).await
			} else {
				match output {
					SessionOutput::Merged(on_chunk) => {
						run_shell_command(core, &run_config, on_chunk, tokio_cancel).await
					},
					SessionOutput::Separate(streams) => {
						run_shell_command_streams(
							core,
							&run_config,
							streams,
							tokio_cancel,
							OnDisconnect::Drain,
						)
						.await
					},
				}
			}
		}
	});

	let res = tokio::select! {
		res = &mut run_task => res,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(CANCEL_RUN_GRACE, &mut run_task).await;
			// A run that wound down by itself leaves the session usable, with
			// the background jobs earlier commands left running (a cancel
			// spares them). One that had to be dropped, or that failed, leaves
			// the session in an unknown state: end it.
			let usable = matches!(graceful, Ok(Ok(Ok(_))));
			if let Ok(Ok(Ok(result))) = &graceful
				&& let Some(unit) = active.lock().as_ref().map(|a| a.units.clone()) {
				// Cancellation raced the output reader, after native publication
				// but before this result could expose any ids.
				if let Some(job) = result.jobs.first() { unit.discard_job_group(job.token); }
			}
			if graceful.is_err() {
				// Dropping the run stops the command with `KILL`.
				run_task.abort();
				let _ = run_task.await;
			}
			abort_state.clear(run).await;
			// Use try_lock to avoid deadlocking if another task holds the session.
			// If we can't acquire the lock, the session will be cleaned up when the
			// holding task finishes.
			if !usable && let Ok(mut guard) = session.try_lock() {
				*guard = None;
				*active.lock() = None;
			}
			// Only a completed reader can vouch for delivery after cancellation.
			let incomplete = match graceful {
				Ok(Ok(Ok(result))) => result.incomplete,
				_ => captured,
			};
			return Ok(cancelled_result(reason, incomplete));
		}
	};
	let res =
		res.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))));
	abort_state.clear(run).await;

	// `exit`, errexit, or a stray top-level `return`/`break` ends this command,
	// not the session: the next run keeps the variables, functions, and options
	// built so far. Only a failed run leaves the shell in an unknown state.
	if res.is_err() {
		*session.lock().await = None;
		*active.lock() = None;
	}
	Ok(res?.into_run_result())
}

async fn run_shell_oneshot(
	config: ShellConfig,
	run_config: ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	ct: CancelToken,
) -> Result<ShellExecuteResult> {
	let tokio_cancel = CancellationToken::new();
	let mut task = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		async move {
			// The session ends with this task: its background jobs end with it.
			let mut session = create_session_for_run(&config, Some(&tokio_cancel)).await?;
			run_shell_command(&mut session, &run_config, on_chunk, tokio_cancel).await
		}
	});

	let run_result = tokio::select! {
		result = &mut task => result,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(CANCEL_RUN_GRACE, &mut task).await;
			if graceful.is_err() {
				task.abort();
				let _ = task.await;
			}
			return Ok(cancelled_result(reason, false));
		},
	};

	let res = run_result
		.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))));
	Ok(res?.into_run_result())
}

async fn run_shell_oneshot_streams(
	config: ShellConfig,
	run_config: ShellRunConfig,
	streams: StreamSinks,
	ct: CancelToken,
) -> Result<ShellExecuteResult> {
	let captured = streams.captures_output();
	let tokio_cancel = CancellationToken::new();
	let mut task = tokio::spawn({
		let tokio_cancel = tokio_cancel.clone();
		async move {
			let mut session = create_session_for_run(&config, Some(&tokio_cancel)).await?;
			run_shell_command_streams(
				&mut session,
				&run_config,
				streams,
				tokio_cancel,
				OnDisconnect::ClosePipe,
			)
			.await
		}
	});

	let run_result = tokio::select! {
		result = &mut task => result,
		reason = ct.wait() => {
			tokio_cancel.cancel();
			let graceful = time::timeout(CANCEL_RUN_GRACE, &mut task).await;
			if graceful.is_err() {
				task.abort();
				let _ = task.await;
			}
			let incomplete = match graceful {
				Ok(Ok(Ok(result))) => result.incomplete,
				_ => captured,
			};
			return Ok(cancelled_result(reason, incomplete));
		},
	};

	let res = run_result
		.unwrap_or_else(|err| Err(Error::msg(format!("Shell execution task failed: {err}"))));
	Ok(res?.into_run_result())
}

/// The null device, for a stream a command must not see.
fn null_file() -> Result<fs::File> {
	let path = if cfg!(windows) { "NUL" } else { "/dev/null" };
	fs::OpenOptions::new()
		.read(true)
		.write(true)
		.open(path)
		.map_err(|err| Error::msg(format!("Failed to create null file: {err}")))
}

/// Standard streams for a command that reads nothing and writes nowhere.
fn null_stdio() -> Result<RunStdio> {
	Ok(RunStdio {
		stdin:  Some(null_file()?),
		stdout: Some(null_file()?),
		stderr: Some(null_file()?),
	})
}

#[cfg(windows)]
const fn normalize_env_key(key: &str) -> &str {
	if key.eq_ignore_ascii_case("PATH") {
		"PATH"
	} else {
		key
	}
}

#[cfg(not(windows))]
const fn normalize_env_key(key: &str) -> &str {
	key
}

/// Canonical spelling for a key inherited from the host environment (the
/// process env or the caller-forwarded session env). Windows env names are
/// case-insensitive, so a host `Temp` must still surface as `$TEMP` in the
/// case-sensitive shell. Per-command env keeps the narrower
/// [`normalize_env_key`]: a lowercase `tmp` there is an ordinary variable.
#[cfg(windows)]
pub(crate) const fn normalize_inherited_env_key(key: &str) -> &str {
	if key.eq_ignore_ascii_case("TEMP") {
		"TEMP"
	} else if key.eq_ignore_ascii_case("TMP") {
		"TMP"
	} else if key.eq_ignore_ascii_case("TMPDIR") {
		"TMPDIR"
	} else {
		normalize_env_key(key)
	}
}

#[cfg(not(windows))]
pub(crate) const fn normalize_inherited_env_key(key: &str) -> &str {
	key
}

/// Value exported for an inherited (already normalized) env key.
///
/// A host `TEMP`/`TMP`/`TMPDIR` may carry an 8.3 profile alias
/// (`C:\Users\ADMINI~1\...`) while `cd` stores the long form in `PWD`, so
/// `cd "$TEMP"` would leave the two spellings disagreeing. Absolute temp paths
/// are expanded with the same `GetLongPathNameW` routine `cd` uses (symlinks
/// and junctions kept); anything else, or a failed expansion, passes through.
#[cfg(windows)]
pub(crate) fn inherited_env_value<'a>(key: &str, value: &'a str) -> std::borrow::Cow<'a, str> {
	let path = Path::new(value);
	if !matches!(key, "TEMP" | "TMP" | "TMPDIR") || !path.is_absolute() {
		return std::borrow::Cow::Borrowed(value);
	}
	match crate::windows::expand_to_long_path(path)
		.into_os_string()
		.into_string()
	{
		Ok(expanded) => std::borrow::Cow::Owned(expanded),
		Err(_) => std::borrow::Cow::Borrowed(value),
	}
}

#[cfg(not(windows))]
pub(crate) const fn inherited_env_value<'a>(
	_key: &str,
	value: &'a str,
) -> std::borrow::Cow<'a, str> {
	std::borrow::Cow::Borrowed(value)
}

#[cfg(windows)]
fn merge_path_values(existing: &str, incoming: &str) -> String {
	let mut merged = Vec::new();
	let mut seen = HashSet::new();
	push_unique_paths(&mut merged, &mut seen, existing);
	push_unique_paths(&mut merged, &mut seen, incoming);

	std::env::join_paths(merged.iter())
		.map_or_else(|_| merged.join(";"), |paths| paths.to_string_lossy().into_owned())
}

#[cfg(windows)]
fn push_unique_paths(merged: &mut Vec<String>, seen: &mut HashSet<String>, value: &str) {
	for segment in std::env::split_paths(value) {
		let segment_str = segment.to_string_lossy().into_owned();
		let normalized = normalize_path_segment(&segment_str);
		if normalized.is_empty() {
			continue;
		}
		if seen.insert(normalized) {
			merged.push(segment_str);
		}
	}
}

#[cfg(windows)]
fn normalize_path_segment(segment: &str) -> String {
	let trimmed = segment.trim().trim_matches('"');
	if trimmed.is_empty() {
		return String::new();
	}

	let mut normalized = std::path::PathBuf::new();
	for component in Path::new(trimmed).components() {
		normalized.push(component.as_os_str());
	}

	normalized.to_string_lossy().to_ascii_lowercase()
}

#[cfg(not(windows))]
fn merge_path_values(_existing: &str, incoming: &str) -> String {
	incoming.to_string()
}

#[cfg(test)]
async fn create_session(config: &ShellConfig) -> Result<ShellSessionCore> {
	create_session_for_run(config, None).await
}

/// Copies the host environment into `vars` (the shell's starting
/// environment, every entry exported), merging duplicate `PATH` values and
/// setting the merged `PATH` last.
///
/// Entries whose key or value is not valid Unicode are skipped: a corrupt
/// entry carries no usable meaning, and `std::env::vars()` — the naive way to
/// read the host environment — panics on the first one before any command can
/// run. `vars_os()` yields the raw entries without panicking, leaving the
/// skip decision here. Shell-owned variables ([`should_skip_env_var`]) and
/// git repository-location overrides are not inherited.
fn copy_env_into(
	vars: &mut HashMap<String, String>,
	env: impl Iterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
) {
	let mut merged_path: Option<String> = None;
	for (key, value) in env {
		// A key or value that cannot be decoded as Unicode is unusable; drop
		// it rather than panicking startup for a corrupt host environment.
		let (Some(key), Some(value)) = (key.to_str(), value.to_str()) else {
			continue;
		};
		let normalized_key = normalize_inherited_env_key(key);
		if should_skip_env_var(normalized_key) || is_git_repo_location_var(normalized_key) {
			continue;
		}
		if normalized_key == "PATH" {
			merged_path = Some(match merged_path {
				Some(existing) => merge_path_values(&existing, value),
				None => value.to_string(),
			});
			continue;
		}
		let value = inherited_env_value(normalized_key, value);
		vars.insert(normalized_key.to_owned(), value.into_owned());
	}

	#[cfg(windows)]
	if merged_path.is_none()
		&& let Some(value) = std::env::var_os("Path").or_else(|| std::env::var_os("PATH"))
	{
		merged_path = Some(value.to_string_lossy().into_owned());
	}

	if let Some(path_value) = merged_path {
		vars.insert("PATH".to_owned(), path_value);
	}
}

/// Apply the caller's session env over the inherited one, with the same skips
/// and temp-path expansion.
fn apply_session_env(vars: &mut HashMap<String, String>, session_env: &HashMap<String, String>) {
	for (key, value) in session_env {
		let normalized_key = normalize_inherited_env_key(key);
		if should_skip_env_var(normalized_key) || is_git_repo_location_var(normalized_key) {
			continue;
		}
		// The agent forwards its whole host env here, so temp paths need the
		// same long-form expansion as the direct host copy.
		let value = inherited_env_value(normalized_key, value);
		vars.insert(normalized_key.to_owned(), value.into_owned());
	}
}

/// The shell's starting environment: the host's, then the session env.
fn session_vars(config: &ShellConfig) -> HashMap<String, String> {
	let mut vars = HashMap::new();
	copy_env_into(&mut vars, std::env::vars_os());
	if let Some(env) = config.session_env.as_ref() {
		apply_session_env(&mut vars, env);
	}
	#[cfg(windows)]
	crate::windows::configure_windows_path(&mut vars);
	vars
}

/// The directory a new shell starts in: the process's, or `HOME` (then `/`)
/// when a long-running host's working directory was deleted.
fn initial_cwd() -> BString {
	if let Ok(cwd) = std::env::current_dir()
		&& cwd.is_dir()
	{
		#[cfg(windows)]
		let cwd = crate::windows::expand_to_long_path(&cwd);
		return path_bytes(&cwd);
	}
	let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
		.map(std::path::PathBuf::from)
		.filter(|home| home.is_dir());
	home.map_or_else(|| BString::from("/"), |home| path_bytes(&home))
}

/// Start a session for `config`, from its seed when it has one. Setup (the
/// `env` fallback, snapshot sourcing) belongs to the creating run, so its
/// processes and provider calls stop with `cancel_token`.
async fn create_session_for_run(
	config: &ShellConfig,
	cancel_token: Option<&CancellationToken>,
) -> Result<ShellSessionCore> {
	create_session_as(config, cancel_token, false, Mounts::default(), Arc::default()).await
}

/// [`create_session_for_run`] with `mounts` in front of its filesystem; with
/// `process`, the session of a process's own shell ([`Shell::for_process`]).
async fn create_session_as(
	config: &ShellConfig,
	cancel_token: Option<&CancellationToken>,
	process: bool,
	mounts: Mounts,
	family: Arc<UnitFamily>,
) -> Result<ShellSessionCore> {
	let cancel = cancel_token.cloned().unwrap_or_default();
	let runtime = tokio::runtime::Handle::current();
	let slot = VfsFs::with_mounts(
		config.filesystem.with_cancellation(cancel.clone()),
		runtime.clone(),
		mounts,
	);
	let vars = session_vars(config);
	let has_env_var = vars.contains_key("env");
	let env = vars
		.into_iter()
		.map(|(key, value)| (BString::from(key), BString::from(value)))
		.collect();
	let cwd = config.seed.as_ref().map_or_else(initial_cwd, Image::cwd);
	// The pi utilities (and their `PI_DISABLE_*` gates), the process
	// builtins, `nohup`, `timeout` and the `git` layers are the session's
	// commands (`crate::tools`), configured from this environment; `exec`
	// and `suspend` never act on this process.
	let session_config = SessionConfig {
		env,
		cwd: cwd.clone(),
		fs: Box::new(slot.clone()),
		vfs: Some(slot.clone()),
		runtime,
		extras: config.extras.clone(),
		output_decoding: None,
	};
	let session = Session::for_shell(session_config, config.seed.as_ref(), process, family)
		.map_err(|err| Error::msg(format!("Failed to initialize shell: {err}")))?;
	let mut core = ShellSessionCore {
		session,
		slot,
		jobs: Vec::new(),
		filesystem: config.filesystem.clone(),
		cwd,
		errexit: false,
	};

	// A seed already holds both.
	if config.seed.is_none() {
		if !has_env_var {
			apply_env_fallback(&mut core, &cancel)
				.await
				.map_err(|err| Error::msg(format!("Failed to set env fallback: {err}")))?;
		}
		if let Some(snapshot_path) = config.snapshot_path.as_ref() {
			let escaped = snapshot_path.replace('\'', "'\\''");
			run_setup(&mut core, format!("source '{escaped}'"), &cancel)
				.await
				.map_err(|err| Error::msg(format!("Failed to source snapshot: {err}")))?;
		}
	}
	// Setup ran on the creation's cancellable view; later runs without a
	// filesystem of their own (and their jobs) see the session's.
	core.slot.set_base(core.filesystem.clone());
	if cancel.is_cancelled() {
		return Err(Error::msg("Shell setup was cancelled"));
	}
	Ok(core)
}

/// This process's standard streams, duplicated for one command; a stream the
/// process does not have reads as the null device.
fn process_stdio() -> RunStdio {
	#[cfg(unix)]
	fn duplicate(stream: &impl std::os::fd::AsFd) -> Option<fs::File> {
		use std::os::fd::AsRawFd as _;
		let file = fs::File::from(stream.as_fd().try_clone_to_owned().ok()?);
		// A runtime hosting this process may have made its streams
		// non-blocking, and the flag belongs to the open file, shared by every
		// duplicate and by the programs that inherit it: a command writing a
		// full pipe would fail with `EAGAIN` instead of waiting. The shell owns
		// the streams now, as blocking ones.
		let fd = file.as_raw_fd();
		// SAFETY: `fd` is owned by `file` and stays valid for both `fcntl` calls,
		// which only read and clear `O_NONBLOCK`.
		unsafe {
			let flags = libc::fcntl(fd, libc::F_GETFL);
			if flags >= 0 && flags & libc::O_NONBLOCK != 0 {
				libc::fcntl(fd, libc::F_SETFL, flags & !libc::O_NONBLOCK);
			}
		}
		Some(file)
	}
	#[cfg(windows)]
	fn duplicate(stream: &impl std::os::windows::io::AsHandle) -> Option<fs::File> {
		stream
			.as_handle()
			.try_clone_to_owned()
			.ok()
			.map(fs::File::from)
	}
	RunStdio {
		stdin:  duplicate(&io::stdin()),
		stdout: duplicate(&io::stdout()),
		stderr: duplicate(&io::stderr()),
	}
}

/// Run one command of a process's own shell ([`Shell::for_process`]) over
/// the process's standard streams.
async fn run_process_command(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	cancel_token: CancellationToken,
) -> Result<CommandResult> {
	let filesystem = run_filesystem(session, options, &cancel_token);
	async {
		let cwd = requested_cwd(session, &filesystem, options.cwd.as_deref()).await?;
		let started_in = cwd.clone().unwrap_or_else(|| session.cwd.clone());
		let scope = CommandScope::new(options, cancel_token.clone(), filesystem.clone());
		let mut command = options.command.clone();
		ensure_trailing_newline_for_heredoc(&mut command);
		let run = scope.run_options(command, cwd, None);
		let mut result = session
			.session
			.run_in_group(
				run,
				process_stdio(),
				cancel_token.clone(),
				None,
				options.term_signal.as_ref(),
			)
			.await;
		if let Ok(outcome) = &mut result {
			session.track(outcome);
		}
		if let Err(err) = drain_dropped_files(&filesystem, &cancel_token).await
			&& let Some(mut stderr) = process_stdio().stderr
		{
			report_close_failure(&mut stderr, &err, &mut result);
		}
		let outcome = result.map_err(|err| Error::msg(format!("Shell execution failed: {err}")))?;
		Ok(CommandResult::ended(session, &started_in, outcome.status, outcome.exited, None))
	}
	.await
}

/// Run a setup command of a new session with null stdio.
async fn run_setup(
	core: &mut ShellSessionCore,
	command: String,
	cancel: &CancellationToken,
) -> Result<()> {
	let mut outcome = core
		.session
		.run_with(RunOptions::new(command), null_stdio()?, cancel.clone())
		.await?;
	core.track(&mut outcome);
	Ok(())
}

/// Define `env` as a shell variable expanding to the literal `$env` so that
/// POSIX parameter expansion preserves PowerShell-style `$env:NAME`
/// references when commands are dispatched to a PowerShell (or any)
/// subprocess. The variable is not exported, so it only influences the
/// shell's own expansion; the child process environment is unaffected.
///
/// User-driven assignments (`env=prod; echo "$env:8080"`) replace this
/// default, preserving the bash POSIX contract for callers that genuinely use
/// a variable named `env`.
async fn apply_env_fallback(core: &mut ShellSessionCore, cancel: &CancellationToken) -> Result<()> {
	run_setup(core, "env='$env'".to_owned(), cancel).await
}

fn is_macos_malloc_stack_logging_var(key: &str) -> bool {
	matches!(key, "MallocStackLogging" | "MallocStackLoggingNoCompact")
}

fn should_skip_env_var(key: &str) -> bool {
	if exported_function_name(key.as_bytes()).is_some() {
		return true;
	}
	if is_macos_malloc_stack_logging_var(key) {
		return true;
	}

	matches!(
		key,
		"BASH_ENV"
			| "ENV"
			| "HISTFILE"
			| "HISTTIMEFORMAT"
			| "HISTCMD"
			| "PS0"
			| "PS1"
			| "PS2"
			| "PS4"
			| "READLINE_LINE"
			| "READLINE_POINT"
			| "BASH"
			| "BASHOPTS"
			| "BASH_ALIASES"
			| "BASH_ARGV0"
			| "BASH_CMDS"
			| "BASH_SOURCE"
			| "BASH_SUBSHELL"
			| "BASH_VERSINFO"
			| "BASH_VERSION"
			| "SHELLOPTS"
			| "SHLVL"
			| "SHELL"
			| "COMP_WORDBREAKS"
			| "DIRSTACK"
			| "EPOCHREALTIME"
			| "EPOCHSECONDS"
			| "FUNCNAME"
			| "GROUPS"
			| "IFS"
			| "LINENO"
			| "MACHTYPE"
			| "OSTYPE"
			| "OPTERR"
			| "OPTIND"
			| "PIPESTATUS"
			| "PPID"
			| "PWD"
			| "OLDPWD"
			| "RANDOM"
			| "SRANDOM"
			| "SECONDS"
			| "UID"
			| "EUID"
			| "HOSTNAME"
			| "HOSTTYPE"
	)
}

/// The per-command environment: exported to this command only, each name
/// back to its previous value afterwards.
fn command_env(env: Option<&HashMap<String, String>>) -> Vec<(BString, BString)> {
	env.into_iter()
		.flatten()
		.filter_map(|(key, value)| {
			let key = normalize_env_key(key);
			(!should_skip_env_var(key)).then(|| (BString::from(key), BString::from(value.as_str())))
		})
		.collect()
}

#[derive(Clone, Copy)]
enum CommandCaptureMode {
	Streaming,
	Buffered { max_capture_bytes: usize },
}

/// How one session run of a command ended.
struct CommandRunOutput {
	outcome:        RunOutcome,
	buffered:       Option<BufferedOutput>,
	/// A command reported an error yet went on, so the exit status hides it.
	reported_error: bool,
}

/// What every session run of one command shares.
struct CommandScope<'a> {
	options:    &'a ShellRunConfig,
	env:        Vec<(BString, BString)>,
	/// What a minimizer's internal scripts change in `env`, for the next one.
	env_carry:  Option<EnvCarry>,
	cancel:     CancellationToken,
	/// The command's filesystem ([`run_filesystem`]); its session runs and
	/// the jobs they leave run on it.
	filesystem: omp_vfs::Fs,
	/// One publication/admission group across a minimizer's internal scripts.
	group:      Option<SegmentGroup>,
	/// No run of the command has started yet: the first turns `errexit`
	/// off, so an earlier command's `set -e` never stops this one.
	first_run:  AtomicBool,
}

struct SegmentGroup {
	id:        Arc<std::sync::OnceLock<crate::bash::RunId>>,
	published: bool,
	units:     UnitControl,
}

impl Drop for SegmentGroup {
	fn drop(&mut self) {
		if !self.published
			&& let Some(id) = self.id.get()
		{
			self.units.discard_group(*id);
		}
	}
}

impl<'a> CommandScope<'a> {
	fn new(options: &'a ShellRunConfig, cancel: CancellationToken, filesystem: omp_vfs::Fs) -> Self {
		Self {
			options,
			env: command_env(options.env.as_ref()),
			env_carry: None,
			cancel,
			filesystem,
			first_run: AtomicBool::new(true),
			group: None,
		}
	}

	/// The session run of `command`; `cwd` moves the shell first.
	fn run_options(
		&self,
		command: String,
		cwd: Option<BString>,
		reported_error: Option<Arc<AtomicBool>>,
	) -> RunOptions {
		RunOptions {
			observe_units: self.options.observe_jobs,
			unit_limit: self.options.job_limit,
			command,
			env: self.env.clone(),
			env_carry: self.env_carry.clone(),
			cwd,
			pipe_tap: self.options.pipe_taps.as_ref().map(|taps| {
				let taps = Arc::clone(taps);
				match &self.options.trace {
					Some(trace) => {
						Arc::new(TracedTaps { taps, trace: Arc::clone(trace) }) as Arc<dyn PipeTap>
					},
					None => taps as Arc<dyn PipeTap>,
				}
			}),
			reported_error,
			speech: self.options.speech.clone(),
			commands: self.options.commands.as_ref().map(RunLease::commands),
			filesystem: Some(self.filesystem.clone()),
			text_capture: false,
			events: self
				.options
				.trace
				.as_ref()
				.map(|trace| Arc::clone(trace) as Arc<dyn crate::bash::EventSink>),
			reset_errexit: self.first_run.swap(false, Ordering::Relaxed),
		}
	}
}

/// The pipe tap of a run with both [`PipeTaps`] and a [`RunTrace`]: each
/// stream's writer ([`TapSite`]) is resolved to its trace node
/// ([`RunTrace::node_key`]) as the stream opens, while the trace has just
/// folded the writer unit's announcement for the current segment.
struct TracedTaps {
	taps:  Arc<PipeTaps>,
	trace: Arc<RunTrace>,
}

impl TracedTaps {
	fn node(&self, site: TapSite<'_>) -> Option<NodeKey> {
		self.trace.node_key(site.vpid, site.node?)
	}
}

impl PipeTap for TracedTaps {
	fn open(&self, producer: TapSite<'_>, consumer: &BStr) -> Option<Arc<dyn PipeMirror>> {
		self
			.taps
			.open_pipe(producer.text, consumer, self.node(producer))
	}

	fn file(&self, command: TapSite<'_>, path: &BStr, append: bool) {
		self
			.taps
			.add_file(command.text, path, append, self.node(command));
	}
}

struct ChainCapture {
	original_text: String,
	text:          String,
	input_bytes:   usize,
	changed:       bool,
}

impl ChainCapture {
	const fn new() -> Self {
		Self {
			original_text: String::new(),
			text:          String::new(),
			input_bytes:   0,
			changed:       false,
		}
	}

	fn push(&mut self, original: &str, original_input_bytes: usize, minimized: &str, changed: bool) {
		self.original_text.push_str(original);
		self.text.push_str(minimized);
		self.input_bytes = self.input_bytes.saturating_add(original_input_bytes);
		self.changed |= changed;
	}
}

/// The run's filesystem — its override, else the session's — scoped to the
/// run's cancellation, so an aborted run stops waiting on provider calls. The
/// session binds it to the run and the background jobs the run leaves
/// ([`crate::host::PiHost::bind_run`]); other runs never see it.
fn run_filesystem(
	session: &ShellSessionCore,
	options: &ShellRunConfig,
	cancel_token: &CancellationToken,
) -> omp_vfs::Fs {
	options
		.filesystem
		.as_ref()
		.unwrap_or(&session.filesystem)
		.with_cancellation(cancel_token.clone())
}

/// Wait for the closes of virtual files the command dropped, so its writes
/// have settled before the run reports. Cancellation ends the wait, never the
/// closes themselves.
async fn drain_dropped_files(
	filesystem: &omp_vfs::Fs,
	cancel_token: &CancellationToken,
) -> io::Result<()> {
	tokio::select! {
		drained = filesystem.drain_closes() => drained,
		() = cancel_token.cancelled() => Ok(()),
	}
}

/// A failed close lost data the command believed written: say so on the
/// command's stderr and fail a command that otherwise succeeded.
fn report_close_failure(
	stderr: &mut fs::File,
	err: &io::Error,
	result: &mut std::result::Result<RunOutcome, SessionError>,
) {
	use std::io::Write as _;
	let _ = writeln!(stderr, "omp-shell: closing a file failed: {err}");
	if let Ok(outcome) = result
		&& outcome.status == 0
	{
		outcome.status = 1;
	}
}

async fn run_shell_command(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
) -> Result<CommandResult> {
	let filesystem = run_filesystem(session, options, &cancel_token);
	let cwd = requested_cwd(session, &filesystem, options.cwd.as_deref()).await?;
	let started_in = cwd.clone().unwrap_or_else(|| session.cwd.clone());
	let mut scope = CommandScope::new(options, cancel_token, filesystem);

	let minimizer_mode = if let Some(config) = options.minimizer.as_ref() {
		minimizer::engine::mode_for(&options.command, config)
	} else {
		minimizer::engine::MinimizerMode::None
	};

	if matches!(minimizer_mode, minimizer::engine::MinimizerMode::SegmentedChain) {
		scope.env_carry = Some(EnvCarry::default());
		if options.observe_jobs {
			scope.group = Some(SegmentGroup {
				id:        Arc::default(),
				units:     session.session.units(),
				published: false,
			});
		}
	}

	let (status, exited, minimized) = match minimizer_mode {
		minimizer::engine::MinimizerMode::SegmentedChain => {
			run_shell_command_segmented_chain(session, &scope, cwd, on_chunk).await?
		},
		minimizer::engine::MinimizerMode::WholeCommand | minimizer::engine::MinimizerMode::None => {
			run_shell_command_single(session, &scope, cwd, on_chunk, minimizer_mode).await?
		},
	};

	if let Some(mut group) = scope.group.take()
		&& !scope.cancel.is_cancelled()
	{
		if let Some(id) = group.id.get() {
			session.jobs.extend(group.units.publish_group(*id));
		}
		// All submissions have ended; disarm the error/abort guard.
		group.published = true;
	}

	Ok(CommandResult::ended(session, &started_in, status, exited, minimized))
}

async fn run_shell_command_single(
	session: &mut ShellSessionCore,
	scope: &CommandScope<'_>,
	cwd: Option<BString>,
	on_chunk: Option<Sender<String>>,
	minimizer_mode: minimizer::engine::MinimizerMode,
) -> Result<(i32, bool, Option<MinimizerResult>)> {
	debug_assert!(!matches!(minimizer_mode, minimizer::engine::MinimizerMode::SegmentedChain));
	let options = scope.options;

	let capture_mode = match minimizer_mode {
		minimizer::engine::MinimizerMode::WholeCommand => {
			let Some(config) = options.minimizer.as_ref() else {
				return Err(Error::msg("Missing minimizer config for whole-command mode"));
			};
			CommandCaptureMode::Buffered { max_capture_bytes: config.max_capture_bytes as usize }
		},
		minimizer::engine::MinimizerMode::None => CommandCaptureMode::Streaming,
		minimizer::engine::MinimizerMode::SegmentedChain => CommandCaptureMode::Streaming,
	};

	let command_run = run_shell_command_once(
		session,
		scope,
		options.command.clone(),
		cwd,
		on_chunk,
		capture_mode,
		None,
	)
	.await?;
	let status = command_run.outcome.status;
	let exited = command_run.outcome.exited;

	let mut minimized_out = None;
	if let Some(buffered) = command_run.buffered
		&& let Some(config) = options.minimizer.as_ref()
	{
		// When the capture cap is exceeded the output was streamed raw and never
		// buffered, so nothing was minimized — leave `minimized` absent, matching
		// every other passthrough path and `apply_shell_minimizer`.
		// A command that reported an error yet exited 0 (jq after an input that
		// fails) is left whole: a filter may cut the error, and its exit-code
		// gate cannot see it.
		if !buffered.exceeded && !command_run.reported_error {
			let minimized = match minimizer_mode {
				minimizer::engine::MinimizerMode::WholeCommand => {
					minimizer::apply(&options.command, &buffered.text, status, config)
				},
				minimizer::engine::MinimizerMode::None => {
					minimizer::MinimizerOutput::passthrough(&buffered.text)
				},
				minimizer::engine::MinimizerMode::SegmentedChain => {
					minimizer::MinimizerOutput::passthrough(&buffered.text)
				},
			};
			// Surface telemetry only when the filter actually rewrote the output
			// and kept the original buffer — same contract as
			// `apply_shell_minimizer` in `omp-natives`. A supported filter that
			// runs but leaves the output unchanged reports `changed: false` with
			// no `original_text` and must NOT set `minimized`.
			if minimized.changed
				&& let Some(original_text) = minimized.original_text
			{
				let output_bytes = u32::try_from(minimized.text.len()).unwrap_or(u32::MAX);
				minimized_out = Some(MinimizerResult {
					filter: minimized.filter.to_string(),
					text: minimized.text,
					original_text,
					input_bytes: u32::try_from(minimized.input_bytes).unwrap_or(u32::MAX),
					output_bytes,
				});
			}
		}
	}

	Ok((status, exited, minimized_out))
}

/// The source of a chain segment whose failure must not trip `set -e`: the
/// left side of `&&`, where bash ignores errexit. `&& ((1))` puts the segment
/// in that position without changing its status or `$_` (`:` is a simple
/// command and would set it), and the braces keep a trailing comment from
/// swallowing it.
fn errexit_suppressed(command: &str) -> String {
	format!("{{ {command}\n}} && ((1))")
}

async fn run_shell_command_segmented_chain(
	session: &mut ShellSessionCore,
	scope: &CommandScope<'_>,
	cwd: Option<BString>,
	on_chunk: Option<Sender<String>>,
) -> Result<(i32, bool, Option<MinimizerResult>)> {
	let options = scope.options;
	let unsegmented = minimizer::engine::MinimizerMode::None;
	let Some(config) = options.minimizer.as_ref() else {
		return run_shell_command_single(session, scope, cwd, on_chunk, unsegmented).await;
	};

	// When minimizer is disabled, don't segment — stream the original single
	// path.
	if !config.enabled {
		return run_shell_command_single(session, scope, cwd, on_chunk, unsegmented).await;
	}

	let minimizer::plan::CommandPlan::Chain { segments } =
		minimizer::plan::analyze(&options.command)
	else {
		return run_shell_command_single(session, scope, cwd, on_chunk, unsegmented).await;
	};

	let mut cwd = cwd;
	let mut aggregate = Some(ChainCapture::new());
	let mut previous_succeeded = true;
	let mut last_status = None;
	let mut ended_early = false;
	let max_capture_bytes = config.max_capture_bytes as usize;
	for segment in segments {
		if segment.run_if_previous_succeeded && !previous_succeeded {
			continue;
		}

		let capture_mode = if aggregate.is_some() {
			CommandCaptureMode::Buffered { max_capture_bytes }
		} else {
			CommandCaptureMode::Streaming
		};
		let source = if segment.suppress_errexit {
			errexit_suppressed(&segment.command)
		} else {
			segment.command.clone()
		};

		// Only the first segment moves the shell; later ones start wherever
		// the earlier ones left it.
		let events = options.trace.as_ref().map(|trace| {
			trace.segment(SegmentSource {
				at:     segment.source_at,
				len:    segment.source_len,
				prefix: if segment.suppress_errexit { 2 } else { 0 },
			})
		});
		let command_run = run_shell_command_once(
			session,
			scope,
			source,
			cwd.take(),
			on_chunk.clone(),
			capture_mode,
			events,
		)
		.await?;

		let exit = command_run.outcome.status;
		let exited = command_run.outcome.exited;
		previous_succeeded = exit == 0;

		if let Some(buffered) = command_run.buffered {
			if buffered.exceeded {
				// Cap exceeded mid-chain: output streamed raw, drop the buffered
				// aggregate so the remaining segments stream too. No minimization
				// happened, so we emit no `minimized` telemetry (see below).
				aggregate = None;
			} else if let Some(capture) = aggregate.as_mut() {
				let next_input_bytes = capture.input_bytes.saturating_add(buffered.input_bytes);
				if next_input_bytes > max_capture_bytes {
					aggregate = None;
				} else {
					let minimized = if command_run.reported_error {
						minimizer::MinimizerOutput::passthrough(&buffered.text)
					} else {
						minimizer::apply(&segment.command, &buffered.text, exit, config)
					};
					capture.push(
						&buffered.text,
						buffered.input_bytes,
						&minimized.text,
						minimized.changed,
					);
				}
			}
		} else if aggregate.is_some() {
			aggregate = None;
		}

		// `exit` and errexit end the command (the session itself stays usable).
		let keep_running = !exited && !scope.cancel.is_cancelled();
		last_status = Some(exit);
		if exited {
			ended_early = true;
		}
		if !keep_running {
			break;
		}
	}

	let Some(status) = last_status else {
		return Err(Error::msg("Segmented chain executed no segments"));
	};

	if let Some(trace) = options.trace.as_ref() {
		trace.finish_segments(status);
	}

	let minimized_out = aggregate
		// Only surface telemetry when the segmented chain actually rewrote the
		// output; a `chain-noop` capture (`changed == false`) must yield `None`,
		// matching the public `ShellRunResult.minimized` contract.
		.filter(|capture| capture.changed)
		.map(|capture| {
			let minimized = minimizer::chain_output(
				capture.text,
				capture.original_text,
				capture.input_bytes,
				capture.changed,
			);
			MinimizerResult {
				filter:        minimized.filter.to_string(),
				text:          minimized.text,
				original_text: minimized.original_text.unwrap_or_default(),
				input_bytes:   u32::try_from(minimized.input_bytes).unwrap_or(u32::MAX),
				output_bytes:  u32::try_from(minimized.output_bytes).unwrap_or(u32::MAX),
			}
		});
	// A chain that overflowed the aggregate cap streamed its output raw and was
	// not minimized — `minimized_out` stays `None`, matching the whole-command
	// path and `apply_shell_minimizer`.

	Ok((status, ended_early, minimized_out))
}

/// Run `command` once on the session, its stdout and stderr merged into one
/// pipe that is decoded into `on_chunk`.
async fn run_shell_command_once(
	session: &mut ShellSessionCore,
	scope: &CommandScope<'_>,
	mut command: String,
	cwd: Option<BString>,
	on_chunk: Option<Sender<String>>,
	capture_mode: CommandCaptureMode,
	events: Option<Arc<dyn crate::bash::EventSink>>,
) -> Result<CommandRunOutput> {
	let cancel_token = scope.cancel.clone();
	let (reader_file, writer_file) = pipe_to_files("output")?;

	let stdout_file = writer_file
		.try_clone()
		.map_err(|err| Error::msg(format!("Failed to clone pipe: {err}")))?;
	let mut diagnostics = writer_file
		.try_clone()
		.map_err(|err| Error::msg(format!("Failed to clone pipe: {err}")))?;
	let stdio =
		RunStdio { stdin: Some(null_file()?), stdout: Some(stdout_file), stderr: Some(writer_file) };
	// Only a buffered capture can be minimized, so only it asks for the report.
	let reported_error = matches!(capture_mode, CommandCaptureMode::Buffered { .. })
		.then(|| Arc::new(AtomicBool::new(false)));
	let reader_cancel = CancellationToken::new();
	let (activity_tx, activity_rx) = flume::bounded::<()>(1);
	let reader_callback = on_chunk;
	let mut reader_handle = tokio::spawn({
		let reader_cancel = reader_cancel.clone();
		async move {
			match capture_mode {
				CommandCaptureMode::Buffered { max_capture_bytes } => {
					let output = read_output_buffered(
						reader_file,
						reader_callback,
						reader_cancel,
						activity_tx,
						max_capture_bytes,
					)
					.await;
					Result::<OutputRead>::Ok(OutputRead::Buffered(output))
				},
				CommandCaptureMode::Streaming => {
					Box::pin(read_output(reader_file, reader_callback, reader_cancel, activity_tx))
						.await;
					Result::<OutputRead>::Ok(OutputRead::Streaming)
				},
			}
		}
	});
	let cancel_bridge = tokio::spawn({
		let cancel_token = cancel_token.clone();
		let reader_cancel = reader_cancel.clone();
		async move {
			cancel_token.cancelled().await;
			time::sleep(CANCEL_READER_GRACE).await;
			reader_cancel.cancel();
		}
	});
	ensure_trailing_newline_for_heredoc(&mut command);
	let mut run = scope.run_options(command, cwd, reported_error.clone());
	if let Some(events) = events {
		run.events = Some(events);
	}
	// Stdout and stderr are one pipe read as text: externals' output is
	// decoded per program before it joins what the builtins wrote.
	run.text_capture = true;
	let mut result = session
		.session
		.run_in_group(
			run,
			stdio,
			cancel_token.clone(),
			scope.group.as_ref().map(|g| g.id.clone()),
			None,
		)
		.await;
	if let Ok(outcome) = &mut result {
		session.track(outcome);
	}

	if let Err(err) = drain_dropped_files(&scope.filesystem, &cancel_token).await {
		report_close_failure(&mut diagnostics, &err, &mut result);
	}
	// Release the extra writer so the reader can reach EOF.
	drop(diagnostics);

	// The foreground command can complete while background jobs keep the
	// stdout/stderr pipe open. Don't hang forever waiting for EOF: once the
	// pipe has been quiet for a short period, stop waiting for more. That
	// cancel ends the wait, not the read of what the command wrote: on Unix the
	// reader then takes what the pipe holds and ends (`next_read`), so output
	// written before the end is kept even when the reader runs late. A reader
	// parked on a consumer that stopped taking chunks never sees the cancel, so
	// it is aborted once `READER_SHUTDOWN_TIMEOUT` has passed. A cancelled run
	// is the exception: the processes its cancel signalled may still be running
	// their TERM traps, so the reader stays open until they close the pipe or
	// the cancel bridge releases it (`CANCEL_READER_GRACE`).
	const POST_EXIT_IDLE: Duration = Duration::from_millis(250);
	const POST_EXIT_MAX: Duration = Duration::from_secs(2);
	// Sized for a stuck consumer, not for the read, which the cancel already
	// caps. Shorter than `CANCEL_RUN_GRACE`, so a run cancelled while it waits
	// here still ends within that grace and keeps its session.
	const READER_SHUTDOWN_TIMEOUT: Duration = CANCEL_READER_GRACE;

	let cancelled = cancel_token.is_cancelled();
	let mut reader_finished = false;
	let mut reader_output = None;
	let mut idle_timer = Box::pin(time::sleep(POST_EXIT_IDLE));
	let mut max_timer = Box::pin(time::sleep(POST_EXIT_MAX));

	loop {
		tokio::select! {
			res = &mut reader_handle => {
				if let Ok(Ok(output)) = res {
					reader_output = Some(output);
				}
				reader_finished = true;
				break;
			}
			msg = activity_rx.recv_async() => {
				if msg.is_err() {
					break;
				}
				idle_timer.as_mut().reset(time::Instant::now() + POST_EXIT_IDLE);
			}
			() = &mut idle_timer, if !cancelled => break,
			() = &mut max_timer, if !cancelled => break,
		}
	}

	if !reader_finished {
		reader_cancel.cancel();
		match time::timeout(READER_SHUTDOWN_TIMEOUT, &mut reader_handle).await {
			Ok(Ok(Ok(output))) => reader_output = Some(output),
			Ok(_) => {},
			Err(_) => {
				reader_handle.abort();
				let _ = reader_handle.await;
			},
		}
	}
	cancel_bridge.abort();
	let _ = cancel_bridge.await;

	let outcome = result.map_err(|err| Error::msg(format!("Shell execution failed: {err}")))?;
	let buffered = match reader_output {
		Some(OutputRead::Buffered(output)) => Some(output),
		Some(OutputRead::Streaming) | None => None,
	};
	let reported_error = reported_error.is_some_and(|flag| flag.load(Ordering::Relaxed));
	Ok(CommandRunOutput { outcome, buffered, reported_error })
}

#[derive(Clone, Copy)]
enum OnDisconnect {
	/// One-shot callers rely on a broken pipe to stop continuous producers.
	ClosePipe,
	/// A persistent session still needs the command's own exit status.
	Drain,
}

async fn run_shell_command_streams(
	session: &mut ShellSessionCore,
	options: &ShellRunConfig,
	streams: StreamSinks,
	cancel_token: CancellationToken,
	on_disconnect: OnDisconnect,
) -> Result<CommandResult> {
	let filesystem = run_filesystem(session, options, &cancel_token);
	let cwd = requested_cwd(session, &filesystem, options.cwd.as_deref()).await?;
	let started_in = cwd.clone().unwrap_or_else(|| session.cwd.clone());
	let scope = CommandScope::new(options, cancel_token.clone(), filesystem);

	let (stdout_reader, stdout_writer) = pipe_to_files("stdout")?;
	let (stderr_reader, stderr_writer) = pipe_to_files("stderr")?;

	let mut diagnostics = stderr_writer
		.try_clone()
		.map_err(|err| Error::msg(format!("Failed to clone pipe: {err}")))?;
	let stdio = RunStdio {
		stdin:  Some(null_file()?),
		stdout: Some(stdout_writer),
		stderr: Some(stderr_writer),
	};
	let reader_cancel = CancellationToken::new();
	let (activity_tx, activity_rx) = flume::bounded::<()>(1);

	// One task for both pipes: true once every requested stream was delivered.
	let mut readers = AbortOnDropHandle::new(tokio::spawn({
		let stdout = read_output_bytes(
			stdout_reader,
			streams.stdout,
			reader_cancel.clone(),
			activity_tx.clone(),
			on_disconnect,
		);
		let stderr = read_output_bytes(
			stderr_reader,
			streams.stderr,
			reader_cancel.clone(),
			activity_tx,
			on_disconnect,
		);
		async move {
			let (stdout, stderr) = tokio::join!(stdout, stderr);
			stdout && stderr
		}
	}));

	let cancel_bridge = AbortOnDropHandle::new(tokio::spawn({
		let cancel_token = cancel_token.clone();
		let reader_cancel = reader_cancel.clone();
		async move {
			cancel_token.cancelled().await;
			time::sleep(CANCEL_READER_GRACE).await;
			reader_cancel.cancel();
		}
	}));
	let mut command = options.command.clone();
	ensure_trailing_newline_for_heredoc(&mut command);
	let run = scope.run_options(command, cwd, None);
	let mut result = session
		.session
		.run_in_group(
			run,
			stdio,
			cancel_token.clone(),
			scope.group.as_ref().map(|g| g.id.clone()),
			None,
		)
		.await;
	if let Ok(outcome) = &mut result {
		session.track(outcome);
	}

	if let Err(err) = drain_dropped_files(&scope.filesystem, &cancel_token).await {
		report_close_failure(&mut diagnostics, &err, &mut result);
	}
	// Release the extra writer so the stderr reader can reach EOF.
	drop(diagnostics);

	// As in `run_shell_command_once`: a short wait for more after the run
	// (250 ms of quiet, and at most 2 s), then the readers take what the pipes
	// hold and stop. A cancelled run's readers stay open for its TERM traps
	// until the cancel bridge releases them. Readers parked on a full sink never
	// see the cancel, so they are aborted at the shutdown deadline.
	const POST_EXIT_IDLE: Duration = Duration::from_millis(250);
	const POST_EXIT_MAX: Duration = Duration::from_secs(2);
	const READER_SHUTDOWN_TIMEOUT: Duration = CANCEL_READER_GRACE;
	// A cancelled run may have spent `CANCEL_READER_GRACE` already; end within
	// `CANCEL_RUN_GRACE`, or the session is dropped.
	const CANCELLED_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(250);

	let mut delivered = None;
	let mut idle_timer = Box::pin(time::sleep(POST_EXIT_IDLE));
	let mut max_timer = Box::pin(time::sleep(POST_EXIT_MAX));
	loop {
		tokio::select! {
			res = &mut readers => {
				delivered = Some(res.unwrap_or(false));
				break;
			}
			Ok(()) = activity_rx.recv_async() => {
				idle_timer.as_mut().reset(time::Instant::now() + POST_EXIT_IDLE);
			}
			() = reader_cancel.cancelled() => break,
			() = &mut idle_timer, if !cancel_token.is_cancelled() => break,
			() = &mut max_timer, if !cancel_token.is_cancelled() => break,
		}
	}
	let delivered = if let Some(delivered) = delivered {
		delivered
	} else {
		reader_cancel.cancel();
		let timeout = if cancel_token.is_cancelled() {
			CANCELLED_SHUTDOWN_TIMEOUT
		} else {
			READER_SHUTDOWN_TIMEOUT
		};
		if let Ok(res) = time::timeout(timeout, &mut readers).await {
			res.unwrap_or(false)
		} else {
			readers.abort();
			let _ = readers.await;
			false
		}
	};
	cancel_bridge.abort();
	let _ = cancel_bridge.await;

	let outcome = result.map_err(|err| Error::msg(format!("Shell execution failed: {err}")))?;
	let mut result =
		CommandResult::ended(session, &started_in, outcome.status, outcome.exited, None);
	result.incomplete = !delivered;
	Ok(result)
}

/// Copies an output pipe to `sink`. Returns whether the sink, if there is one,
/// got everything up to end of file.
async fn read_output_bytes(
	reader: fs::File,
	mut sink: Option<Sender<Bytes>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
	on_disconnect: OnDisconnect,
) -> bool {
	const BUF: usize = 65536;
	let captured = sink.is_some();

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return !captured;
	};
	#[cfg(not(unix))]
	let mut reader = tokio::fs::File::from_std(reader);

	#[cfg(unix)]
	let mut drain = None;
	// Time left to wait on reads after a cancel, in place of the Unix snapshot:
	// enough to take what the pipe holds, while a writer that keeps writing or
	// stays silent uses it up. A slow sink is not charged.
	#[cfg(not(unix))]
	let mut cancelled_grace = Duration::from_millis(100);
	let mut buf = vec![0u8; BUF];
	loop {
		#[cfg(unix)]
		let read = next_read(&reader, &mut buf, &cancel_token, &mut drain).await;
		#[cfg(not(unix))]
		let read = {
			let cancelled = cancel_token.is_cancelled();
			let started = time::Instant::now();
			let read = tokio::select! {
				res = reader.read(&mut buf) => res.ok(),
				() = async {
					cancel_token.cancelled().await;
					time::sleep(cancelled_grace).await;
				} => None,
			};
			if cancelled {
				cancelled_grace = cancelled_grace.saturating_sub(started.elapsed());
			}
			read
		};
		let Some(n) = read else {
			return !captured;
		};
		if n == 0 {
			return sink.is_some() == captured;
		}
		let _ = activity.try_send(());
		let Some(tx) = &sink else {
			continue;
		};
		// Exactly sized either way: a full read hands its buffer over.
		let chunk = if n == BUF {
			Bytes::from(std::mem::replace(&mut buf, vec![0u8; BUF]))
		} else {
			Bytes::copy_from_slice(&buf[..n])
		};
		// Awaited, as in `emit_chunk`: a full bounded sink parks this task, which
		// the post-exit wait can abort, not the runtime thread under it.
		if tx.send_async(chunk).await.is_err() {
			match on_disconnect {
				OnDisconnect::ClosePipe => return false,
				OnDisconnect::Drain => sink = None,
			}
		}
	}
}

fn ensure_trailing_newline_for_heredoc(command: &mut String) {
	if command.ends_with('\n')
		|| !command
			.as_bytes()
			.array_windows()
			.any(|window| window == b"<<")
	{
		return;
	}
	command.push('\n');
}

enum OutputRead {
	Streaming,
	Buffered(BufferedOutput),
}

struct BufferedOutput {
	text:        String,
	input_bytes: usize,
	exceeded:    bool,
}

/// How long the capture reader waits for the rest of a held line before
/// judging what it has (a prompt or progress text without a newline).
#[cfg(not(unix))]
const CAPTURE_LINE_IDLE: Duration = Duration::from_millis(50);

/// Completes after [`CAPTURE_LINE_IDLE`] when `holds_line`, never otherwise.
#[cfg(not(unix))]
async fn capture_line_idle(holds_line: bool) {
	if holds_line {
		time::sleep(CAPTURE_LINE_IDLE).await;
	} else {
		std::future::pending::<()>().await;
	}
}

async fn read_output(
	reader: fs::File,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
) {
	const BUF: usize = 65536;
	let mut buf = vec![0u8; BUF];
	let mut decoder = CaptureDecoder::new();

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return;
	};
	#[cfg(not(unix))]
	let reader = tokio::fs::File::from_std(reader);
	#[cfg(not(unix))]
	tokio::pin!(reader);

	#[cfg(unix)]
	let mut drain = None;
	loop {
		#[cfg(unix)]
		let Some(n @ 1..) = next_read(&reader, &mut buf, &cancel_token, &mut drain).await else {
			break;
		};
		#[cfg(not(unix))]
		let n = {
			let read_future = reader.read(&mut buf);
			tokio::pin!(read_future);
			let res = loop {
				tokio::select! {
					res = &mut read_future => break Some(res),
					() = cancel_token.cancelled() => break None,
					() = capture_line_idle(decoder.holds_line()) => {
						emit_chunk(decoder.flush_line(), on_chunk.as_ref()).await;
					}
				}
			};
			let Some(res) = res else {
				break;
			};
			match res {
				Ok(0) => break, // EOF
				Ok(n) => n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(_) => break,
			}
		};
		if n > 0 {
			let _ = activity.try_send(());
			let text = decoder.push(&buf[..n]);
			if !text.is_empty() {
				emit_chunk(text, on_chunk.as_ref()).await;
			}
		}
	}

	let rest = decoder.finish();
	if !rest.is_empty() {
		emit_chunk(rest, on_chunk.as_ref()).await;
	}
}

async fn read_output_buffered(
	reader: fs::File,
	on_chunk: Option<Sender<String>>,
	cancel_token: CancellationToken,
	activity: Sender<()>,
	max_capture_bytes: usize,
) -> BufferedOutput {
	const BUF: usize = 65536;
	let mut buf = vec![0u8; BUF];
	let mut input_bytes = 0usize;
	// The decoded capture, built from the same decoder output that streams,
	// so the bytes are decoded once rather than again at the end.
	let mut captured = String::new();
	let mut captured_bytes = 0usize;
	let mut exceeded = false;
	let mut decoder = CaptureDecoder::new();

	#[cfg(unix)]
	let Ok(reader) = register_nonblocking_pipe(reader) else {
		return BufferedOutput { text: String::new(), input_bytes: 0, exceeded: true };
	};
	#[cfg(not(unix))]
	let reader = tokio::fs::File::from_std(reader);
	#[cfg(not(unix))]
	tokio::pin!(reader);

	#[cfg(unix)]
	let mut drain = None;
	loop {
		#[cfg(unix)]
		let Some(n @ 1..) = next_read(&reader, &mut buf, &cancel_token, &mut drain).await else {
			break;
		};
		#[cfg(not(unix))]
		let n = {
			let read_future = reader.read(&mut buf);
			tokio::pin!(read_future);
			let res = loop {
				tokio::select! {
					res = &mut read_future => break Some(res),
					() = cancel_token.cancelled() => break None,
					() = capture_line_idle(decoder.holds_line()) => {
						let text = decoder.flush_line();
						if !exceeded {
							captured.push_str(&text);
						}
						emit_chunk(text, on_chunk.as_ref()).await;
					}
				}
			};
			let Some(res) = res else {
				break;
			};
			match res {
				Ok(0) => break,
				Ok(n) => n,
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				Err(_) => break,
			}
		};
		if n > 0 {
			let _ = activity.try_send(());
			input_bytes = input_bytes.saturating_add(n);
		}
		// Once `exceeded`, the post-process minimizer is bypassed (see the
		// `!output.exceeded` gate at the call site), so the capture serves no
		// purpose. Drop it to bound peak memory on commands that produce very
		// large output.
		if !exceeded && captured_bytes.saturating_add(n) > max_capture_bytes {
			exceeded = true;
			captured.clear();
			captured.shrink_to_fit();
		}
		captured_bytes = captured_bytes.saturating_add(n);

		let text = decoder.push(&buf[..n]);
		if !text.is_empty() {
			if !exceeded {
				captured.push_str(&text);
			}
			emit_chunk(text, on_chunk.as_ref()).await;
		}
	}

	let rest = decoder.finish();
	if !rest.is_empty() {
		if !exceeded {
			captured.push_str(&rest);
		}
		emit_chunk(rest, on_chunk.as_ref()).await;
	}

	BufferedOutput { text: captured, input_bytes, exceeded }
}

#[cfg(unix)]
fn register_nonblocking_pipe(reader: fs::File) -> io::Result<tokio::io::unix::AsyncFd<fs::File>> {
	set_nonblocking(&reader)?;
	// SAFETY: the `File` keeps its descriptor open and unchanged for the
	// `AsyncFd`'s lifetime.
	Ok(unsafe { tokio::io::unix::AsyncFd::register(reader) }?)
}

#[cfg(unix)]
fn set_nonblocking<T: std::os::fd::AsRawFd>(file: &T) -> io::Result<()> {
	let fd = file.as_raw_fd();
	// SAFETY: `fd` is owned by `file` and remains valid for the duration of
	// these `fcntl` calls.
	let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
	if flags < 0 {
		return Err(io::Error::last_os_error());
	}
	if flags & libc::O_NONBLOCK != 0 {
		return Ok(());
	}

	// SAFETY: `fd` remains valid here and we are only toggling `O_NONBLOCK`.
	let result = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
	(result >= 0).ok_or_else(io::Error::last_os_error)
}

#[cfg(all(unix, test))]
tokio::task_local! {
	static INJECT_PIPE_EIO: ();
}

#[cfg(unix)]
fn read_nonblocking<T: std::os::fd::AsRawFd>(file: &T, buf: &mut [u8]) -> io::Result<usize> {
	#[cfg(test)]
	if INJECT_PIPE_EIO.try_with(|()| ()).is_ok() {
		return Err(io::Error::from_raw_os_error(libc::EIO));
	}
	// SAFETY: `buf` is writable for `buf.len()` bytes, and the raw fd obtained
	// from `file` stays valid for the duration of the syscall.
	let read = unsafe { libc::read(file.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
	if read < 0 {
		Err(io::Error::last_os_error())
	} else {
		Ok(read as usize)
	}
}

/// The next read of an output pipe: `Some(n)` bytes read, `Some(0)` at end of
/// file, or `None` when reading stopped short of it: on an error, or once a
/// cancelled reader has read what a still open pipe held.
///
/// A cancel (the run's post-exit wait, or the cancel bridge) ends the wait for
/// more output, never the read of output already written: on it the reader
/// takes the bytes the pipe holds at that moment (`FIONREAD`) without waiting,
/// then stops. So output the command wrote before it ended is kept when the
/// reader runs late (on a loaded machine, after the post-exit wait's 250 ms),
/// and a background job that keeps writing does not keep the reader reading.
#[cfg(unix)]
async fn next_read(
	reader: &tokio::io::unix::AsyncFd<fs::File>,
	buf: &mut [u8],
	cancel_token: &CancellationToken,
	drain: &mut Option<usize>,
) -> Option<usize> {
	loop {
		if let Some(left) = drain {
			// Past the snapshot, one more byte tells a closed pipe from an open
			// one.
			let want = (*left).clamp(1, buf.len());
			return match read_nonblocking(reader.get_ref(), &mut buf[..want]) {
				Ok(n) if n > *left => None,
				Ok(n) => {
					*left -= n;
					Some(n)
				},
				Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
				// `WouldBlock` included: the pipe is empty but open.
				Err(_) => None,
			};
		}
		// The cancel first, so the snapshot is taken on it and no normal read
		// comes between.
		let mut readiness = tokio::select! {
			biased;
			() = cancel_token.cancelled() => {
				*drain = Some(queued_bytes(reader.get_ref()));
				continue;
			}
			ready = reader.readable() => ready.ok()?,
		};
		match readiness.try_io(|inner| read_nonblocking(inner.get_ref(), buf)) {
			Ok(Ok(n)) => return Some(n),
			Ok(Err(e)) if e.kind() == io::ErrorKind::Interrupted => {},
			Ok(Err(_)) => return None,
			Err(_would_block) => {},
		}
	}
}

/// How many bytes `file`, a pipe's read end, holds (`FIONREAD`); 0 if that
/// cannot be read.
#[cfg(unix)]
fn queued_bytes<T: std::os::fd::AsRawFd>(file: &T) -> usize {
	let mut queued: libc::c_int = 0;
	// SAFETY: `FIONREAD` writes one `c_int` through the pointer, which is valid
	// for that write; the fd stays open for the call.
	let rc = unsafe { libc::ioctl(file.as_raw_fd(), libc::FIONREAD, &raw mut queued) };
	if rc < 0 {
		0
	} else {
		usize::try_from(queued).unwrap_or(0)
	}
}

/// Forward one decoded chunk to the streaming callback, honouring channel
/// backpressure: on a bounded channel (the omp-natives JS bridge) the send
/// parks until the consumer frees a slot — which parks the pipe reader and,
/// transitively, the child on its stdout/stderr pipe — so a fast producer
/// can never buffer unbounded output in memory (#4078). A disconnected
/// receiver (consumer gone) fails immediately, so the pipe keeps draining
/// and the child never wedges on a full pipe.
async fn emit_chunk(text: String, callback: Option<&Sender<String>>) {
	if let Some(callback) = callback {
		let _ = callback.send_async(text).await;
	}
}

fn pipe_to_files(label: &str) -> Result<(fs::File, fs::File)> {
	let (r, w) =
		std::io::pipe().map_err(|err| Error::msg(format!("Failed to create {label} pipe: {err}")))?;

	#[cfg(unix)]
	use std::os::fd::OwnedFd as Owned;
	#[cfg(windows)]
	use std::os::windows::io::OwnedHandle as Owned;

	Ok((fs::File::from(Owned::from(r)), fs::File::from(Owned::from(w))))
}

#[cfg(test)]
mod tests;
