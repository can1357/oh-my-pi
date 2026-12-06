//! Embedded bash engine shell execution exported via N-API.

mod change_privacy;
mod changes;
pub mod commands;
pub mod speech;
pub mod vfs;

use std::{
	collections::HashMap,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, UNIX_EPOCH},
};

use napi::{
	Env, Result,
	bindgen_prelude::*,
	threadsafe_function::{ThreadsafeFunction, UnknownReturnValue},
};
use napi_derive::napi;
use omp_shell::{
	MinimizerResult as CoreMinimizerResult, PipeTaps, Shell as CoreShell,
	ShellExecuteOptions as CoreShellExecuteOptions, ShellOptions as CoreShellOptions,
	ShellRunOptions as CoreShellRunOptions, ShellRunResult as CoreShellRunResult,
	approval::{
		ApprovalAndClause as CoreApprovalAndClause, ApprovalDialect,
		ApprovalSimpleCommand as CoreApprovalSimpleCommand,
		BashApprovalAnalysis as CoreBashApprovalAnalysis, analyze_approval,
	},
	bash::trace::viz::{self, model},
	execute_shell as core_execute_shell, minimizer,
};

use self::{commands::ShellCommands, speech::ShellSpeech, vfs::ShellFilesystem};
use crate::task;

/// Native non-executing visualization transformations.
#[napi(object)]
pub struct ShellVizLayers {
	pub color:   bool,
	pub inline:  bool,
	pub idioms:  bool,
	pub effects: bool,
	pub unwrap:  bool,
}

/// Native presentation controls. Node identities are opaque engine keys.
#[napi(object)]
pub struct ShellVizOptions {
	#[napi(ts_type = "'raw' | 'pseudo'")]
	pub view:           String,
	pub layers:         ShellVizLayers,
	pub split:          bool,
	pub cursor:         Option<u32>,
	pub cursor_seq:     Option<f64>,
	pub playing:        bool,
	pub speed:          f64,
	pub selected_node:  Option<String>,
	pub expanded_nodes: Vec<String>,
	/// The caller supplies live output separately.
	pub omit_output:    Option<bool>,
	/// The script is a command still streaming in, not yet run: its
	/// unfinished end is drawn as it will most likely continue.
	pub streaming:      Option<bool>,
}

impl TryFrom<ShellVizOptions> for model::Options {
	type Error = Error;

	fn try_from(value: ShellVizOptions) -> Result<Self> {
		let view = match value.view.as_str() {
			"raw" => model::View::Raw,
			"pseudo" => model::View::Pseudo,
			_ => return Err(Error::from_reason("view must be raw or pseudo")),
		};
		let node = |value: String| value.parse::<model::NodeKey>().map_err(Error::from_reason);
		let cursor_seq = value
			.cursor_seq
			.map(|seq| {
				if seq.is_finite() && seq >= 0.0 && seq.fract() == 0.0 && seq <= 9_007_199_254_740_991.0
				{
					Ok(seq as u64)
				} else {
					Err(Error::from_reason("cursorSeq must be a nonnegative safe integer"))
				}
			})
			.transpose()?;
		Ok(Self {
			view,
			layers: model::Layers {
				color:   value.layers.color,
				inline:  value.layers.inline,
				idioms:  value.layers.idioms,
				effects: value.layers.effects,
				unwrap:  value.layers.unwrap,
			},
			split: value.split,
			cursor: value.cursor.map(|cursor| cursor as usize),
			cursor_seq,
			playing: value.playing,
			speed: value.speed,
			selected_node: value.selected_node.map(node).transpose()?,
			expanded_nodes: value
				.expanded_nodes
				.into_iter()
				.map(node)
				.collect::<Result<_>>()?,
			streaming: value.streaming.unwrap_or(false),
			omit_output: value.omit_output.unwrap_or(false),
		})
	}
}

/// Persisted native visualization, restored once rather than reparsed on each
/// frame.
#[napi]
pub struct ShellVisualization {
	inner: Arc<viz::StoredVisualization>,
}

#[napi]
impl ShellVisualization {
	#[napi(constructor)]
	pub fn new(snapshot: String) -> Result<Self> {
		Ok(Self {
			inner: Arc::new(
				viz::StoredVisualization::from_snapshot_json(&snapshot)
					.map_err(|error| Error::from_reason(error.to_string()))?,
			),
		})
	}

	/// Decode a persisted trace without blocking the UI thread.
	#[napi(ts_return_type = "Promise<ShellVisualization>")]
	#[allow(clippy::use_self, reason = "napi's generated wrapper needs the class name")]
	pub fn restore(snapshot: String) -> task::Promise<ShellVisualization> {
		task::blocking("shell.viz.restore", (), move |_| Self::new(snapshot))
	}

	#[napi]
	pub fn present(&self, options: ShellVizOptions) -> Result<String> {
		self
			.inner
			.presentation_json(&options.try_into()?)
			.map_err(|error| Error::from_reason(error.to_string()))
	}

	/// Reduce and render the stored trace off the UI thread.
	#[napi(ts_return_type = "Promise<string>")]
	pub fn present_async(&self, options: ShellVizOptions) -> task::Promise<String> {
		let inner = Arc::clone(&self.inner);
		task::blocking("shell.viz.present_stored", (), move |_| {
			inner
				.presentation_json(&options.try_into()?)
				.map_err(|error| Error::from_reason(error.to_string()))
		})
	}
}

/// Expand Windows 8.3 components without resolving symlinks or junctions.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "windows branch calls non-const path helpers")]
pub fn expand_windows_long_path(path: String) -> String {
	#[cfg(windows)]
	{
		omp_shell::expand_to_long_path(std::path::Path::new(&path))
			.into_string()
			.unwrap_or(path)
	}
	#[cfg(not(windows))]
	{
		path
	}
}

/// Get the existing Windows 8.3 spelling; preserve the input when unavailable.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "windows branch calls non-const path helpers")]
pub fn get_windows_short_path(path: String) -> String {
	#[cfg(windows)]
	{
		omp_shell::get_short_path(std::path::Path::new(&path))
			.into_string()
			.unwrap_or(path)
	}
	#[cfg(not(windows))]
	{
		path
	}
}

/// The commands the embedded shell adds to bash's own builtins, sorted.
///
/// For a session started with `sessionEnv` over this process's environment,
/// whose `PI_DISABLE_*` switches gate them. omp's bash tool lists them to the
/// model.
#[napi(ts_args_type = "sessionEnv?: Record<string, string>")]
pub fn shell_builtins(session_env: Option<Object<'_>>) -> Vec<&'static str> {
	let var = |name: &str| {
		session_env
			.as_ref()
			.and_then(|env| env.get::<String>(name).ok().flatten())
			.or_else(|| std::env::var(name).ok())
	};
	omp_shell::tools::builtins(|name| omp_shell::git::flag_on(var(name).as_deref()))
}

/// Every name the engine resolves before a session command (reserved words,
/// shell builtins, pi shell tools, in-process utilities, bash/sh/zsh).
#[napi]
pub fn shell_reserved_command_names() -> Vec<&'static str> {
	omp_shell::reserved_command_names()
}

/// Repairs `\` continuations after here-document operators in `script`.
///
/// Drops the `\` after each `<<EOF &&` (or `||`, `|`, `|&`) so the
/// here-document body starts on the next line; `null` when nothing needs
/// repair or the result would not parse. omp's bash tool runs commands
/// through it.
#[napi]
pub fn repair_heredoc_continuations(script: String) -> Option<String> {
	let fixed = omp_shell::bash::syntax::repair_heredoc_continuations(script.as_bytes())?;
	String::from_utf8(fixed).ok()
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct ApprovalSimpleCommand {
	pub text:                 String,
	pub without_assigns_text: String,
	pub assign_names:         Vec<String>,
	pub argv:                 Vec<String>,
	pub glob_word_indices:    Vec<u32>,
	pub expansion_free:       bool,
	pub strictly_literal:     bool,
}

impl From<CoreApprovalSimpleCommand> for ApprovalSimpleCommand {
	fn from(v: CoreApprovalSimpleCommand) -> Self {
		Self {
			text:                 v.text,
			without_assigns_text: v.without_assigns_text,
			assign_names:         v.assign_names,
			argv:                 v.argv,
			glob_word_indices:    v.glob_word_indices,
			expansion_free:       v.expansion_free,
			strictly_literal:     v.strictly_literal,
		}
	}
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct ApprovalAndClause {
	pub text:                   String,
	pub simple:                 Option<ApprovalSimpleCommand>,
	pub syntactically_stateful: bool,
	pub stage_commands:         Vec<Vec<String>>,
	pub restriction_segments:   Vec<String>,
}

impl From<CoreApprovalAndClause> for ApprovalAndClause {
	fn from(v: CoreApprovalAndClause) -> Self {
		Self {
			text:                   v.text,
			simple:                 v.simple.map(Into::into),
			syntactically_stateful: v.syntactically_stateful,
			stage_commands:         v.stage_commands,
			restriction_segments:   v.restriction_segments,
		}
	}
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct BashApprovalAnalysis {
	pub valid:                  bool,
	pub has_control_chars:      bool,
	pub has_comment:            bool,
	pub single:                 Option<ApprovalSimpleCommand>,
	pub and_chain:              Option<Vec<ApprovalAndClause>>,
	pub restriction_segments:   Vec<String>,
	pub restriction_incomplete: bool,
}

impl From<CoreBashApprovalAnalysis> for BashApprovalAnalysis {
	fn from(v: CoreBashApprovalAnalysis) -> Self {
		Self {
			valid:                  v.valid,
			has_control_chars:      v.has_control_chars,
			has_comment:            v.has_comment,
			single:                 v.single.map(Into::into),
			and_chain:              v.and_chain.map(|c| c.into_iter().map(Into::into).collect()),
			restriction_segments:   v.restriction_segments,
			restriction_incomplete: v.restriction_incomplete,
		}
	}
}

/// Parses and classifies a bash or zsh command for `bash` tool approval.
#[napi]
pub fn analyze_bash_approval(
	command: String,
	#[napi(ts_arg_type = "'bash' | 'zsh'")] dialect: Option<String>,
) -> BashApprovalAnalysis {
	let d = match dialect.as_deref() {
		Some("zsh") => ApprovalDialect::Zsh,
		_ => ApprovalDialect::Bash,
	};
	analyze_approval(&command, d).into()
}

/// N-API opt-in handle for the minimizer.
#[napi(object)]
#[derive(Debug, Clone, Default)]
pub struct MinimizerOptions {
	/// Master switch. Absent / false = disabled.
	pub enabled:              Option<bool>,
	/// Optional path to a TOML settings file whose values override
	/// field-level defaults. `~` is expanded.
	pub settings_path:        Option<String>,
	/// Optional xxHash64 digest (hex) of the settings file contents. When
	/// supplied, the engine refuses to honor a settings file whose hash does
	/// not match — a lightweight trust gate for agent-controllable paths.
	pub settings_hash:        Option<String>,
	/// Opt-in allowlist of program names (e.g. `"git"`). When empty or
	/// absent, all built-in filters are active.
	pub only:                 Option<Vec<String>>,
	/// Program names explicitly excluded from minimization.
	pub except:               Option<Vec<String>>,
	/// Maximum captured bytes per command before the engine falls back to
	/// the raw, un-minimized output. Default 4 MiB.
	pub max_capture_bytes:    Option<u32>,
	/// Source-outline level for `cat <source-file>` minimization. Accepts
	/// `"default"` (current behavior) or `"aggressive"` (strip function bodies).
	pub source_outline_level: Option<String>,
	/// Kill-switch to fall back to the pre-PR (legacy) filter behavior for
	/// grep / find / pytest. When `Some(true)`, filters that opted into the
	/// always-shrink Tier 1 / Tier 2 behavior skip the new code path. When
	/// `None`, defers to the `OMP_MINIMIZER_LEGACY_FILTERS` env var.
	pub legacy_filters:       Option<bool>,
}

impl From<MinimizerOptions> for minimizer::MinimizerOptions {
	fn from(value: MinimizerOptions) -> Self {
		Self {
			enabled:              value.enabled,
			settings_path:        value.settings_path,
			settings_hash:        value.settings_hash,
			only:                 value.only,
			except:               value.except,
			max_capture_bytes:    value.max_capture_bytes,
			source_outline_level: value.source_outline_level,
			legacy_filters:       value.legacy_filters,
		}
	}
}

/// Options for configuring a persistent shell session.
#[napi(object, object_to_js = false)]
pub struct ShellOptions {
	/// Environment variables to apply once per session.
	pub session_env:   Option<HashMap<String, String>>,
	/// Optional snapshot file to source on session creation.
	pub snapshot_path: Option<String>,
	/// Optional per-command output minimizer configuration.
	pub minimizer:     Option<MinimizerOptions>,
	/// Filesystem backing every run of this session (native when absent).
	pub filesystem:    Option<ShellFilesystem>,
	/// The shell is this process's own: every run reads the process's stdin
	/// and writes its stdout and stderr directly (`run` streams no chunks and
	/// minimizes nothing), and externals stay in the process's session and
	/// process group, sharing its controlling terminal.
	pub process:       Option<bool>,
}

impl From<ShellOptions> for CoreShellOptions {
	fn from(value: ShellOptions) -> Self {
		Self {
			session_env:   value.session_env,
			snapshot_path: value.snapshot_path,
			minimizer:     value.minimizer.map(Into::into),
			filesystem:    value.filesystem.map_or_default(ShellFilesystem::into_fs),
			extras:        Some(task::filesystem_runtime()),
		}
	}
}

/// Options for running a shell command.
#[napi(object, object_to_js = false)]
pub struct ShellRunOptions<'env> {
	/// Command string to execute in the shell.
	pub command:    String,
	/// Working directory for the command.
	pub cwd:        Option<String>,
	/// Environment variables to apply for this command only.
	pub env:        Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling the command.
	pub timeout_ms: Option<u32>,
	/// A deadline the host may pause while the run waits on the user; used in
	/// place of `timeout_ms` when given.
	pub deadline:   Option<ClassInstance<'env, ShellDeadline>>,
	/// Abort signal for cancelling the operation.
	pub signal:     Option<Unknown<'env>>,
	/// Filesystem for this run only, replacing the session's; the session's
	/// filesystem applies again to later runs.
	pub filesystem: Option<ShellFilesystem>,
	/// The application's speech synthesizer, which `say` speaks through when
	/// it has one configured; absent leaves `say` to the system's.
	pub speech:     Option<ShellSpeech>,
	/// Host-provided commands installed for this run only, resolved after
	/// the shell's builtins, pi's shell tools and in-process utilities, and
	/// before shell functions, aliases and `PATH`.
	pub commands:   Option<ShellCommands>,
	/// Receives a copy of every byte crossing the run's pipeline pipes.
	pub streams:    Option<ClassInstance<'env, PipeStreams>>,
	/// Folds the run's engine events into a live model of the command.
	pub trace:      Option<ClassInstance<'env, RunTrace>>,
}

/// A run's deadline the host can suspend while the run waits on the user.
///
/// Paused time (a tool command waiting on a verdict) does not count, and a
/// resume continues with the time that was left. Pass it as
/// [`ShellRunOptions::deadline`]; pauses nest.
#[napi]
pub struct ShellDeadline {
	inner: Arc<omp_shell::cancel::Deadline>,
}

#[napi]
impl ShellDeadline {
	/// A deadline `timeout_ms` from now.
	#[napi(constructor)]
	pub fn new(timeout_ms: u32) -> Self {
		Self {
			inner: Arc::new(omp_shell::cancel::Deadline::new(std::time::Duration::from_millis(
				u64::from(timeout_ms),
			))),
		}
	}

	/// Stop the clock until the matching `resume()`.
	#[napi]
	pub fn pause(&self) {
		self.inner.pause();
	}

	/// End one `pause()`; the last one restarts the clock with the time that was
	/// left.
	#[napi]
	pub fn resume(&self) {
		self.inner.resume();
	}

	/// Milliseconds left before the deadline elapses; `null` while paused.
	#[napi]
	pub fn remaining_ms(&self) -> Option<f64> {
		self
			.inner
			.remaining()
			.map(|left| left.as_secs_f64() * 1000.0)
	}
}

/// Actual command state, source units and bounded history for one shell run,
/// including observed assignments and producer-attributed output.
///
/// Create one over the command text and
/// pass it as [`ShellRunOptions::trace`]; poll [`RunTrace::version`] while the
/// run is in flight and take [`RunTrace::snapshot`] when it changed.
#[napi]
pub struct RunTrace {
	inner: Arc<omp_shell::bash::trace::RunTrace>,
}

#[napi]
impl RunTrace {
	/// A trace of `script`, the exact command text about to run.
	#[napi(constructor)]
	pub fn new(script: String) -> Self {
		Self { inner: Arc::new(omp_shell::bash::trace::RunTrace::new(script)) }
	}

	/// Revision of semantic events, assignments and visible output; unchanged
	/// means `snapshot()` is unchanged, even when adjacent output coalesces.
	#[napi]
	pub fn version(&self) -> f64 {
		self.inner.version() as f64
	}

	/// The `ShellTrace` JSON with byte-offset layout, current node states and
	/// ordered replay `history`. The newest 20,000 records retain at most
	/// 2 MiB visible output and 8 MiB payload; `historyTruncated` explicitly
	/// reports eviction. History timestamps are measured ns since `RunStart`;
	/// output identifies its real producer (`u`, `n`, `command`) when known.
	/// Semantic entries carry their actual `vpid`; `rootVpid` distinguishes
	/// root lifecycle from owned tool children even after journal trimming.
	/// A UTF-8 scalar spanning producers has exact byte `contributors`
	/// instead of an invented primary producer. Decoding ends at capture EOF.
	/// Segmented minimizer submissions share one epoch and final status;
	/// their history carries `segment`, with `logicalEnd`/`logicalStatus`
	/// finalizing the last actual root `RunEnd` after output draining.
	/// Serialization borrows the locked model rather than cloning its history.
	#[napi]
	pub fn snapshot(&self) -> String {
		self.inner.snapshot_json()
	}

	/// Render directly over the borrowed native state; no snapshot or syntax
	/// roundtrip.
	#[napi]
	pub fn present(&self, options: ShellVizOptions) -> Result<String> {
		self
			.inner
			.presentation_json(&options.try_into()?)
			.map_err(|error| Error::from_reason(error.to_string()))
	}

	/// Render a finished run off the UI thread. Callers polling snapshots of a
	/// running command use `present` so a poll never waits behind this work.
	#[napi(ts_return_type = "Promise<string>")]
	pub fn present_async(&self, options: ShellVizOptions) -> task::Promise<String> {
		let inner = Arc::clone(&self.inner);
		task::blocking("shell.viz.present_run", (), move |_| {
			inner
				.presentation_json(&options.try_into()?)
				.map_err(|error| Error::from_reason(error.to_string()))
		})
	}
}

/// The output of one shell run that never reaches its own stdout, during and
/// after the run: the bytes crossing its pipeline pipes, and the files its
/// commands redirect their output into.
///
/// For `cargo build 2>&1 | tail -5`, stream 1 holds what `cargo` has written
/// so far while `tail` still holds it back; for `cargo build > build.log`,
/// stream 1 reads `build.log`. Create one per run and pass it as
/// [`ShellRunOptions::streams`]. Streams are numbered from 1 in the order the
/// run opened them; each keeps (a file: reads) its most recent 1 MiB, and a
/// run keeps its 4 newest finished pipes and its 8 newest files.
#[derive(Default)]
#[napi]
pub struct PipeStreams {
	taps: Arc<PipeTaps>,
}

/// A tapped pipe or redirected file of a run.
#[napi(object)]
pub struct PipeStreamInfo {
	/// Stream number, from 1.
	pub id:       u32,
	/// Source text of the stage writing into the pipe, or of the command whose
	/// redirection opened the file.
	pub producer: String,
	/// Source text of the stage reading from the pipe, or the file's absolute
	/// path.
	pub consumer: String,
	/// Bytes written so far, including those no longer retained; a file's
	/// size now.
	pub total:    f64,
	/// Whether bytes may still arrive; for a file, whether the run goes on.
	pub open:     bool,
	/// The stream is a file a command redirected its output into.
	pub file:     bool,
	/// Run-trace node key (`unit:0:node`) of the stage writing into the pipe,
	/// or of the command whose redirection opened the file. Absent when the
	/// run has no trace or the writer's unit is not in it.
	pub node:     Option<String>,
	/// When it was last written, in ms since the UNIX epoch: a pipe's last
	/// write (its opening before any), a file's modification time (0 when
	/// unreadable).
	pub modified: f64,
}

/// Retained bytes of a stream, as stream offsets `start..end`.
#[napi(object)]
pub struct PipeStreamChunk {
	/// Stream offset of `data`'s first byte; past 0 once older bytes were
	/// dropped.
	pub start: f64,
	/// Stream offset just past `data`: the next read's `from`.
	pub end:   f64,
	/// The bytes `start..end`.
	pub data:  Buffer,
	/// Whether bytes may still arrive.
	pub open:  bool,
}

#[napi]
impl PipeStreams {
	#[napi(constructor)]
	pub fn new() -> Self {
		Self::default()
	}

	/// The run's retained streams, oldest first.
	#[napi]
	pub fn list(&self) -> Vec<PipeStreamInfo> {
		self
			.taps
			.list()
			.into_iter()
			.map(|stream| PipeStreamInfo {
				id:       stream.id,
				producer: stream.producer,
				consumer: stream.consumer,
				total:    stream.total as f64,
				open:     stream.open,
				file:     stream.file,
				node:     stream.node.map(|node| node.to_string()),
				modified: stream
					.modified
					.duration_since(UNIX_EPOCH)
					.map_or(0.0, |since| since.as_millis() as f64),
			})
			.collect()
	}

	/// Retained bytes of stream `id` from stream offset `from` on (all of them
	/// without it), or `null` for a stream the run never opened or no longer
	/// keeps.
	#[napi]
	pub fn read(&self, id: u32, from: Option<f64>) -> Option<PipeStreamChunk> {
		let from = from.map(|from| from.max(0.0) as u64);
		self.taps.read(id, from).map(|read| PipeStreamChunk {
			start: read.start as f64,
			end:   read.end as f64,
			data:  read.data.into(),
			open:  read.open,
		})
	}
}

/// Options for executing a shell command via the embedded bash engine
///.
#[napi(object, object_to_js = false)]
pub struct ShellExecuteOptions<'env> {
	/// Command string to execute in the shell.
	pub command:       String,
	/// Working directory for the command.
	pub cwd:           Option<String>,
	/// Environment variables to apply for this command only.
	pub env:           Option<HashMap<String, String>>,
	/// Environment variables to apply once per session.
	pub session_env:   Option<HashMap<String, String>>,
	/// Timeout in milliseconds before cancelling the command.
	pub timeout_ms:    Option<u32>,
	/// Optional snapshot file to source on session creation.
	pub snapshot_path: Option<String>,
	/// Optional per-command output minimizer configuration.
	pub minimizer:     Option<MinimizerOptions>,
	/// Abort signal for cancelling the operation.
	pub signal:        Option<Unknown<'env>>,
	/// Filesystem backing the command (native when absent).
	pub filesystem:    Option<ShellFilesystem>,
}

/// Telemetry for a single minimization.
///
/// Surfaced when the minimizer actually rewrote the command's output. The
/// session layer is expected to persist `original_text` as a session
/// spill, splice the spill's URL (formatted only on the JS side) into
/// `text`, and replace any previously streamed raw output with the
/// minimized text.
#[napi(object)]
pub struct MinimizerResult {
	/// Dispatch label produced by the minimizer (e.g. `"git"`,
	/// `"pipeline:gradle"`, `"pipeline+builtin"`).
	pub filter:        String,
	/// The minimized replacement text. Callers that streamed raw chunks
	/// during execution should clear and replace their accumulated output
	/// with this text.
	pub text:          String,
	/// The full original capture, before minimization.
	pub original_text: String,
	/// Captured byte length before minimization.
	pub input_bytes:   u32,
	/// Byte length of the minimized text the consumer received.
	pub output_bytes:  u32,
}

impl From<CoreMinimizerResult> for MinimizerResult {
	fn from(value: CoreMinimizerResult) -> Self {
		Self {
			filter:        value.filter,
			text:          value.text,
			original_text: value.original_text,
			input_bytes:   value.input_bytes,
			output_bytes:  value.output_bytes,
		}
	}
}

/// Result of running a shell command.
#[napi(object)]
pub struct ShellRunResult {
	/// Exit code when the command completes normally.
	pub exit_code: Option<i32>,
	/// Whether the command was cancelled via abort.
	pub cancelled: bool,
	/// Whether the command timed out before completion.
	pub timed_out: bool,
	/// The command ended through `exit` or `set -e`: the termination path,
	/// not a claim about what was left; a trailing `exit` sets it too.
	pub exited:    bool,

	/// When the minimizer rewrote the captured output, this carries the
	/// original buffer + telemetry so the session layer can persist it as
	/// a spill and splice the spill's URL into the minimized text shown to
	/// the agent. `None` when nothing was rewritten.
	pub minimized:         Option<MinimizerResult>,
	/// Shell working directory after command completion.
	pub working_dir:       Option<String>,
	/// The command ended in another directory than it started in (a `cd` in
	/// it); a later run that passes `cwd` starts there instead.
	pub moved_cwd:         bool,
	/// The command ended with `errexit` (`set -e`) on; the next run starts
	/// with it off.
	pub errexit:           bool,
	/// The output callback stopped receiving output before the command's
	/// output ended: a forward stalled past the per-chunk deadline or the
	/// callback failed, and later output was discarded so the child could not
	/// wedge. The exit status is still the command's own.
	pub output_incomplete: bool,
}

impl From<CoreShellRunResult> for ShellRunResult {
	fn from(value: CoreShellRunResult) -> Self {
		Self {
			exit_code:         value.exit_code,
			cancelled:         value.cancelled,
			timed_out:         value.timed_out,
			exited:            value.exited,
			minimized:         value.minimized.map(Into::into),
			working_dir:       value.working_dir,
			moved_cwd:         value.moved_cwd,
			errexit:           value.errexit,
			output_incomplete: false,
		}
	}
}

/// Persistent embedded bash engine shell session.
#[napi]
pub struct Shell {
	inner: Arc<CoreShell>,
}

#[napi]
impl Shell {
	/// Create a new shell session from optional configuration.
	///
	/// The options set session-scoped environment variables and a snapshot path.
	#[napi(constructor)]
	pub fn new(options: Option<ShellOptions>) -> Self {
		let inner = match options {
			Some(options) if options.process == Some(true) => CoreShell::for_process(options.into()),
			Some(options) => CoreShell::new(Some(options.into())),
			None => CoreShell::new(Some(CoreShellOptions {
				extras: Some(task::filesystem_runtime()),
				..CoreShellOptions::default()
			})),
		};
		Self { inner: Arc::new(inner) }
	}

	/// A new shell with this one's options whose session starts from this
	/// session's state (variables, functions, aliases, options, working
	/// directory) as of its last command boundary: while a command runs, the
	/// state that command started from. What the fork sets stays in the
	/// fork until `adopt()` carries it back. Never waits for the running
	/// command.
	#[napi]
	pub fn fork(&self) -> Self {
		Self { inner: Arc::new(self.inner.fork()) }
	}

	/// Carry what `fork` (a `fork()` of this shell whose `run` settled)
	/// changed, its variables, functions, aliases, options and traps, into
	/// this shell's session: at the end of the command it runs now, or at
	/// once between commands, and into every fork taken from here on. A name
	/// both changed keeps the value of the command that ended last. Returns
	/// `false` when there is nothing to carry from or into: the fork did not
	/// start from a session's state or lost its session, or this shell has
	/// none.
	#[napi]
	#[allow(clippy::use_self, reason = "napi argument types must name the exported class")]
	pub fn adopt(&self, fork: &Shell) -> bool {
		self.inner.adopt(&fork.inner)
	}

	/// Run a shell command using the provided options.
	///
	/// The `on_chunk` callback receives streamed stdout/stderr output. Returns
	/// the exit code when the command completes, or flags when cancelled or
	/// timed out.
	#[napi]
	pub fn run<'env>(
		&self,
		env: &'env Env,
		options: ShellRunOptions<'env>,
		#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
		on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
	) -> Result<PromiseRaw<'env, ShellRunResult>> {
		let cancel_token = match &options.deadline {
			Some(deadline) => {
				task::CancelToken::with_deadline(Some(Arc::clone(&deadline.inner)), options.signal)
			},
			None => task::CancelToken::new(options.timeout_ms, options.signal),
		};
		let inner = Arc::clone(&self.inner);
		let run_options = CoreShellRunOptions {
			command:    options.command,
			cwd:        options.cwd,
			env:        options.env,
			timeout_ms: options.timeout_ms,
			filesystem: options.filesystem.map(ShellFilesystem::into_fs),
			pipe_taps:  options.streams.map(|streams| Arc::clone(&streams.taps)),
			trace:      options.trace.map(|trace| Arc::clone(&trace.inner)),
			speech:     options.speech.map(ShellSpeech::into_host),
			commands:   options.commands.map(ShellCommands::into_commands),
		};
		task::future(env, "shell.run", async move {
			let (chunk_tx, drain_handle) = bridge_chunks(on_chunk);
			let mut result = inner
				.run(run_options, chunk_tx, cancel_token.into_core())
				.await
				.map(Into::into)
				.map_err(|err| Error::from_reason(err.to_string()));
			await_drain(drain_handle, &mut result).await;
			result
		})
	}

	/// Abort all running commands for this shell session.
	///
	/// Returns `Ok(())` even when no commands are running.
	#[napi]
	pub async fn abort(&self) -> Result<()> {
		self.inner.abort().await;
		Ok(())
	}

	/// Count live background jobs (`&`/`nohup` children still running) on this
	/// session. Completed jobs are reaped first. The host uses this to retain a
	/// per-call shell whose background processes are still running instead of
	/// dropping it (which would SIGKILL them via kill-on-drop).
	#[napi]
	pub async fn live_background_job_count(&self) -> u32 {
		self.inner.live_background_job_count().await
	}

	/// Resolves once every program this shell's commands started has ended
	/// and been reaped, except those a command detached (`nohup`), which run
	/// on. A cancelled `run` resolves before the programs it abandoned end:
	/// they get TERM, then KILL after a grace, in the background of this
	/// process. A process that exits after a cancelled run awaits this first,
	/// or it leaves them running, or unreaped, behind it.
	#[napi]
	pub async fn settled(&self) -> Result<()> {
		self.inner.settled().await;
		Ok(())
	}

	/// Ends the session. The background jobs it still holds end with it,
	/// except those a command detached (`nohup`): their programs get TERM,
	/// then KILL after a grace, in the background of this process, and
	/// `settled` waits for that. A cancel spares the jobs of earlier commands
	/// (the sourced snapshot's included) and those a TERM or EXIT trap of the
	/// cancelled command starts; only this ends them. The next `run` starts a
	/// new session. Waits for a command in flight to end; `abort()` it first
	/// to stop it. `abort()` does nothing to a command that is still setting
	/// up its session (sourcing the snapshot) or waiting for an earlier
	/// command to end.
	#[napi]
	pub async fn close(&self) -> Result<()> {
		self.inner.close().await;
		Ok(())
	}

	/// Every live external this shell session holds, whether a run is in
	/// flight or not: background jobs (`cmd &`, `nohup cmd &`) earlier runs
	/// left running included. Each is unreaped while held, so its pid names
	/// it. Empty once the session is gone.
	#[napi]
	pub fn held_processes(&self) -> Vec<HeldProcess> {
		self
			.inner
			.held_processes()
			.into_iter()
			.map(|(pid, detached)| HeldProcess { pid, detached })
			.collect()
	}

	/// Pids of the still-alive processes spawned by this session's in-flight
	/// `run`, in spawn order: foreground commands, pipeline stages, and `&`
	/// jobs started by that run. Builtins run in-process and never appear.
	/// Empty when no run is executing; children that outlive their run are no
	/// longer reported once it returns. Synchronous and never waits on the
	/// running command.
	#[napi]
	pub fn pids(&self) -> Vec<i32> {
		self.inner.pids()
	}
}

/// A live external a shell session holds ([`Shell::held_processes`]).
#[napi(object)]
pub struct HeldProcess {
	/// OS process id.
	pub pid:      i32,
	/// It runs in a detached tree: started under the shell's `nohup`, which
	/// does not mask `SIGHUP`, so this is how such a process is told apart.
	pub detached: bool,
}

/// Run the shell engine as a process shell in this process (`omp zsh`,
/// `omp bash`, `omp sh`).
///
/// `argv` is the shell's whole command line,
/// `argv[0]` naming it (`zsh`, `bash` or `sh` pick the dialect), as a real
/// shell gets it. Synchronous: blocks the calling thread until the shell
/// exits and returns the status the process should exit with (0–255; 101
/// after a panic). The shell uses the process's own stdin, stdout, stderr,
/// terminal and inherited descriptors (duplicated, never taken over); the
/// job-control and termination signals the runtime handles are reset to
/// their defaults for the run and restored after it.
#[napi]
pub fn run_shell_main(argv: Vec<String>) -> i32 {
	// On Windows pi's utilities stand in for the Unix tools `PATH` lacks.
	let opts = omp_shell::process::ProcessOptions {
		embedded: true,
		extras:   cfg!(windows).then_some(omp_shell::process::ExtrasOrder::AfterPath),
	};
	std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| omp_shell::process::main(argv, opts)))
		.unwrap_or(101)
}

/// Execute a command in the embedded bash engine.
///
/// Creates a fresh session for each call. The `on_chunk` callback receives
/// streamed stdout/stderr output. Returns the exit code when the command
/// completes, or flags when cancelled or timed out.
#[napi]
pub fn execute_shell<'env>(
	env: &'env Env,
	options: ShellExecuteOptions<'env>,
	#[napi(ts_arg_type = "((error: Error | null, chunk: string) => void) | undefined | null")]
	on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
) -> Result<PromiseRaw<'env, ShellRunResult>> {
	let cancel_token = task::CancelToken::new(options.timeout_ms, options.signal);
	let exec_options = CoreShellExecuteOptions {
		command:       options.command,
		cwd:           options.cwd,
		env:           options.env,
		session_env:   options.session_env,
		timeout_ms:    options.timeout_ms,
		snapshot_path: options.snapshot_path,
		minimizer:     options.minimizer.map(Into::into),
		filesystem:    options.filesystem.map_or_default(ShellFilesystem::into_fs),
		extras:        Some(task::filesystem_runtime()),
	};
	task::future(env, "shell.execute", async move {
		let (chunk_tx, drain_handle) = bridge_chunks(on_chunk);
		let mut result = core_execute_shell(exec_options, chunk_tx, cancel_token.into_core())
			.await
			.map(Into::into)
			.map_err(|err| Error::from_reason(err.to_string()));
		await_drain(drain_handle, &mut result).await;
		result
	})
}

/// Capacity (in chunks) of the queue between the output readers (pipe or PTY)
/// and the JS forwarding pump. One queued chunk is at most one read (≤64 KiB),
/// so the Rust side of the bridge holds ~4 MiB worst case before the readers'
/// sends park — which in turn parks the child on its stdout/stderr pipe or PTY
/// (ordinary backpressure) instead of buffering the surplus in process memory
/// (#4078).
pub(crate) const BRIDGE_QUEUE_CHUNKS: usize = 64;

/// Maximum time a single chunk-forwarding `call_async` may take before the
/// pump treats the JS consumer as wedged and disconnects the bridge.
///
/// A healthy consumer runs each callback in microseconds; a slow-but-alive one
/// still returns per chunk, resetting this deadline, so output is never dropped
/// from a consumer that is merely behind. This bound only fires when a single
/// napi callback never returns — the wedge that otherwise leaves the bridge
/// queue full, the pipe reader parked on `send_async`, and the child blocked in
/// `write(2)` so it never exits and the run never settles (#12657). 30s is far
/// beyond any legitimate per-callback latency while still recovering a stranded
/// background job in bounded time.
pub(crate) const FORWARD_STALL_TIMEOUT: Duration = Duration::from_secs(30);

fn bridge_chunks(
	on_chunk: Option<ThreadsafeFunction<String, UnknownReturnValue>>,
) -> (Option<flume::Sender<String>>, Option<napi::tokio::task::JoinHandle<bool>>) {
	let Some(on_chunk) = on_chunk else {
		return (None, None);
	};
	let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
	let handle = napi::tokio::spawn(pump_chunks(
		rx,
		FORWARD_STALL_TIMEOUT,
		None,
		async move |payload: String| {
			// `call_async` resolves only after the JS callback ran, so at most
			// one batch sits in the napi queue at a time and the JS event loop's
			// actual consumption rate backpressures the whole pipeline. An error
			// means the JS side is gone (env teardown) — stop forwarding.
			on_chunk.call_async(Ok(payload)).await.is_ok()
		},
	));
	(Some(tx), Some(handle))
}

/// One item on a reader→JS bridge queue.
pub(crate) trait BridgeItem {
	/// The output text, or `None` for an explicit end-of-output marker. The
	/// marker ends the pump even while a sender clone is still alive (the PTY
	/// keeps one to inspect queue depth).
	fn into_text(self) -> Option<String>;
}

impl BridgeItem for String {
	fn into_text(self) -> Option<String> {
		Some(self)
	}
}

/// Drain `rx`, greedily coalescing queued chunks into ≤64 KiB batches, and
/// feed each batch to `forward`, awaiting its completion before pulling more.
/// Returns when `rx` disconnects (all senders dropped), on an end-of-output
/// item, when `forward` reports the consumer is gone, or when a single
/// `forward` stalls past `stall_timeout` (a wedged JS consumer). In every case
/// dropping `rx` disconnects the channel so parked/future senders fail fast and
/// the readers keep draining the child instead of wedging it (#12657).
///
/// `busy` is held from the moment a chunk is taken until its batch has been
/// forwarded, so an empty queue with `busy` clear really means no output is
/// in transit (the PTY's stuck-open-slave check).
///
/// Returns `true` when the output ended (disconnect or end marker) with every
/// batch forwarded, `false` when the pump stopped early and later output was
/// discarded.
pub(crate) async fn pump_chunks<T: BridgeItem + Send>(
	rx: flume::Receiver<T>,
	stall_timeout: Duration,
	busy: Option<&AtomicBool>,
	mut forward: impl AsyncFnMut(String) -> bool,
) -> bool {
	// Hard cap on one coalesced batch so the JS main thread never sees a
	// multi-MB napi callback (a giant single string would stall sanitize +
	// tail-buffer maintenance for the whole copy).
	const MAX_BATCH_BYTES: usize = 64 * 1024;
	// Initial capacity sized for typical bursty pipe output. Re-allocated
	// each batch because `String` ownership is moved into the napi call.
	const INITIAL_BATCH_CAP: usize = 8 * 1024;
	let set_busy = |value: bool| {
		if let Some(busy) = busy {
			busy.store(value, Ordering::Release);
		}
	};
	let mut batch = String::with_capacity(INITIAL_BATCH_CAP);
	let mut ended = false;
	while !ended
		&& let Ok(first) = rx.recv_async().await
		&& let Some(first) = first.into_text()
	{
		set_busy(true);
		batch.push_str(&first);
		// Greedily drain everything already queued. Child processes that
		// write byte-at-a-time (printf-style progress, llama-cli token
		// streams) otherwise produce one napi callback per `write(2)`,
		// saturating the JS main thread (~200% CPU observed) and leaving
		// the queue draining long after the child exits.
		while batch.len() < MAX_BATCH_BYTES {
			match rx.try_recv().map(BridgeItem::into_text) {
				Ok(Some(more)) => batch.push_str(&more),
				Ok(None) => {
					ended = true;
					break;
				},
				Err(_) => break,
			}
		}
		let payload = std::mem::replace(&mut batch, String::with_capacity(INITIAL_BATCH_CAP));
		// A single napi `call_async` that never returns (a wedged JS consumer)
		// must not park the pump forever: that keeps the bridge queue full, the
		// reader parked on its send, and the child blocked in `write(2)` so it
		// never exits and the run never settles (#12657). Bound each forward;
		// on a stall, return so `rx` drops and the bridge disconnects,
		// unblocking the reader and child. The deadline resets per forward, so a
		// slow-but-progressing consumer still drains losslessly.
		let forwarded = napi::tokio::time::timeout(stall_timeout, forward(payload)).await;
		set_busy(false);
		if !matches!(forwarded, Ok(true)) {
			return false;
		}
	}
	true
}

/// Upper bound on how long to wait for the chunk-forwarding pump after an
/// interrupted run resolves. Native cancellation may detach a pipe reader whose
/// sender never closes when a grandchild inherited stdout; waiting for channel
/// disconnect would then wedge the run promise past its requested timeout
/// (#10308). Successful and failed runs remain unbounded so every chunk already
/// accepted by the bridge reaches JavaScript before the result resolves.
const INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Finish forwarding accepted output after a native shell run resolves.
///
/// Normal completion and errors drain without a deadline to preserve every
/// accepted chunk. Cancellation and timeout are bounded because an orphaned
/// pipe reader can otherwise keep a sender alive forever; aborting the pump
/// drops its `flume::Receiver`, disconnecting that reader.
///
/// Marks `result` `output_incomplete` when the pump stopped before the output
/// ended, so a run whose tail was discarded never reads as lossless.
async fn await_drain(
	handle: Option<napi::tokio::task::JoinHandle<bool>>,
	result: &mut Result<ShellRunResult>,
) {
	let Some(mut handle) = handle else {
		return;
	};
	let complete = if matches!(result, Ok(result) if result.cancelled || result.timed_out) {
		if let Ok(joined) =
			napi::tokio::time::timeout(INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT, &mut handle).await
		{
			joined.unwrap_or(false)
		} else {
			handle.abort();
			let _ = handle.await;
			false
		}
	} else {
		handle.await.unwrap_or(false)
	};
	if let Ok(result) = result {
		result.output_incomplete = !complete;
	}
}

#[cfg(test)]
mod tests {
	use std::{
		sync::{
			Arc,
			atomic::{AtomicBool, Ordering},
		},
		time::Duration,
	};

	use flume;
	use omp_shell::{
		ShellRunOptions as CoreShellRunOptions,
		cancel::{AbortReason, CancelToken},
	};
	use tokio::time;

	use super::{
		BRIDGE_QUEUE_CHUNKS, CoreShell, FORWARD_STALL_TIMEOUT, INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT,
		ShellRunResult, await_drain, pump_chunks,
	};

	/// Regression for #4078: the reader→JS bridge queue must stay bounded when
	/// the JS side (here: a deliberately slow `forward`) cannot keep up with a
	/// fast producer, and backpressure must never drop or reorder chunks. On
	/// the pre-fix bridge (`flume::unbounded` + fire-and-forget
	/// `ThreadsafeFunctionCallMode::NonBlocking`) the same harness accumulates
	/// the producer's entire surplus in the queue (measured: a 32 MiB stream
	/// queued all `33_554_432` bytes while the consumer stalled).
	#[tokio::test(flavor = "multi_thread")]
	async fn bridge_pump_bounds_queue_and_delivers_all_bytes() {
		const CHUNKS: usize = 512;
		const CHUNK_BYTES: usize = 4096;
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let producer = tokio::spawn(async move {
			let mut expected = String::with_capacity(CHUNKS * CHUNK_BYTES);
			let mut max_queued = 0usize;
			for i in 0..CHUNKS {
				let chunk = format!("[{i:06}]{}", "x".repeat(CHUNK_BYTES - 8));
				expected.push_str(&chunk);
				tx.send_async(chunk)
					.await
					.expect("pump should outlive the producer");
				max_queued = max_queued.max(tx.len());
			}
			(expected, max_queued)
		});

		let mut received = String::with_capacity(CHUNKS * CHUNK_BYTES);
		time::timeout(
			Duration::from_secs(30),
			pump_chunks(rx, FORWARD_STALL_TIMEOUT, None, async |payload: String| {
				received.push_str(&payload);
				// Emulate a busy JS event loop: each napi callback takes a while.
				time::sleep(Duration::from_micros(500)).await;
				true
			}),
		)
		.await
		.expect("pump should finish once the producer hangs up");

		let (expected, max_queued) = producer.await.expect("producer task");
		assert!(
			max_queued <= BRIDGE_QUEUE_CHUNKS,
			"bridge queue grew past its bound: {max_queued} chunks",
		);
		assert_eq!(received.len(), expected.len(), "bytes were dropped or duplicated");
		assert_eq!(received, expected, "chunks must arrive losslessly and in order");
	}

	/// When the JS side dies (`forward` fails: threadsafe function aborted on
	/// env teardown), the pump must drop its receiver so parked and future
	/// sends fail fast — the pipe readers keep draining the child instead of
	/// wedging it on a full bridge queue.
	#[tokio::test(flavor = "multi_thread")]
	async fn bridge_pump_death_disconnects_channel_without_blocking_senders() {
		let (tx, rx) = flume::bounded::<String>(4);
		let pump =
			tokio::spawn(pump_chunks(rx, FORWARD_STALL_TIMEOUT, None, async |_payload: String| false));
		let producer = tokio::spawn(async move {
			let mut disconnected = 0usize;
			for _ in 0..64 {
				if tx.send_async("x".repeat(1024)).await.is_err() {
					disconnected += 1;
				}
			}
			disconnected
		});
		let disconnected = time::timeout(Duration::from_secs(5), producer)
			.await
			.expect("sends must not park once the consumer died")
			.expect("producer task");
		assert!(disconnected > 0, "channel should disconnect after the pump stops");
		time::timeout(Duration::from_secs(5), pump)
			.await
			.expect("pump should exit after forward fails")
			.expect("pump task");
	}

	/// A successful run must wait for every accepted bridge chunk even when a
	/// slow JavaScript consumer takes longer than the interrupted-run bound.
	/// Bounding this path reports success while silently dropping queued output.
	#[tokio::test(flavor = "multi_thread")]
	async fn await_drain_preserves_slow_output_after_success() {
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let forwarded = Arc::new(AtomicBool::new(false));
		let observed = Arc::clone(&forwarded);
		let handle = napi::tokio::spawn(pump_chunks(
			rx,
			FORWARD_STALL_TIMEOUT,
			None,
			async move |_payload: String| {
				time::sleep(INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_millis(100)).await;
				observed.store(true, Ordering::Release);
				true
			},
		));
		tx.send("accepted".to_string())
			.expect("pump should be connected");
		drop(tx);
		let mut result = Ok(run_result(Some(0), false));

		time::timeout(
			INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_secs(2),
			await_drain(Some(handle), &mut result),
		)
		.await
		.expect("successful completion must drain slow accepted output");
		assert!(
			forwarded.load(Ordering::Acquire),
			"accepted output was dropped before success returned"
		);
		assert!(
			!result.expect("run result").output_incomplete,
			"a fully drained run must not be marked incomplete"
		);
	}

	/// Regression for #18250: when the pump stops forwarding before the output
	/// ends (a stalled consumer), a successful run keeps its exit status but is
	/// marked `output_incomplete` instead of reading as lossless.
	#[tokio::test(flavor = "multi_thread")]
	async fn await_drain_marks_success_incomplete_when_the_pump_stalls() {
		const STALL: Duration = Duration::from_millis(100);
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		tx.send("first".to_string()).expect("send primes the pump");
		let handle = napi::tokio::spawn(pump_chunks(rx, STALL, None, async |_payload: String| {
			std::future::pending::<bool>().await
		}));
		let mut result = Ok(run_result(Some(0), false));
		time::timeout(STALL + Duration::from_secs(5), async {
			// The tail the stalled consumer never sees.
			let _ = tx.send_async("last".to_string()).await;
			drop(tx);
			await_drain(Some(handle), &mut result).await;
		})
		.await
		.expect("await_drain must return once the stalled pump gave up");
		let result = result.expect("run result");
		assert_eq!(result.exit_code, Some(0));
		assert!(result.output_incomplete, "a dropped tail must mark the run incomplete");
	}

	fn run_result(exit_code: Option<i32>, timed_out: bool) -> ShellRunResult {
		ShellRunResult {
			exit_code,
			cancelled: false,
			timed_out,
			exited: false,
			minimized: None,
			working_dir: None,
			moved_cwd: false,
			errexit: false,
			output_incomplete: false,
		}
	}

	/// Regression for #10308: a grandchild that inherits the stdout pipe keeps a
	/// pipe-reader task alive after an interrupted run resolves, so one
	/// bridge-queue sender is never dropped and `pump_chunks` never sees channel
	/// disconnect. `await_drain` must return after the interrupted-run bound and
	/// abort the pump instead of wedging the native promise forever.
	#[tokio::test(flavor = "multi_thread")]
	async fn await_drain_returns_when_a_reader_orphans_a_sender_after_timeout() {
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		let orphan = tx.clone();
		let handle = napi::tokio::spawn(pump_chunks(
			rx,
			FORWARD_STALL_TIMEOUT,
			None,
			async |_payload: String| true,
		));
		drop(tx);
		let mut result = Ok(run_result(None, true));
		let started = time::Instant::now();
		time::timeout(
			INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT + Duration::from_secs(2),
			await_drain(Some(handle), &mut result),
		)
		.await
		.expect("await_drain must return when an interrupted reader orphans a sender");
		assert!(
			started.elapsed() >= INTERRUPTED_DRAIN_SHUTDOWN_TIMEOUT,
			"await_drain returned before its bound; the drain was not actually blocked",
		);
		// The pump was aborted, so its receiver is dropped: the orphaned sender
		// now observes a disconnected channel instead of parking forever.
		assert!(
			orphan.send("late".to_string()).is_err(),
			"aborting the pump must disconnect the channel"
		);
	}

	/// Regression for #12657: a single chunk-forward that never returns (a
	/// wedged JS `call_async` while the child still has megabytes buffered) must
	/// not park the pump forever. The pump abandons the stalled forward after
	/// `stall_timeout` and returns, dropping `rx` so the pipe reader parked on a
	/// full bridge disconnects, the child unblocks and exits, and the run
	/// settles instead of stranding as `running`.
	#[tokio::test(flavor = "multi_thread")]
	async fn pump_disconnects_when_a_single_forward_wedges() {
		const STALL: Duration = Duration::from_millis(100);
		let (tx, rx) = flume::bounded::<String>(BRIDGE_QUEUE_CHUNKS);
		// Prime one chunk so the pump enters `forward`, which then wedges.
		tx.send("first".to_string()).expect("send primes the pump");
		let started = time::Instant::now();
		let pump = napi::tokio::spawn(pump_chunks(rx, STALL, None, async |_payload: String| {
			std::future::pending::<bool>().await
		}));
		time::timeout(STALL + Duration::from_secs(5), pump)
			.await
			.expect("pump must return after the per-forward stall deadline")
			.expect("pump task");
		assert!(
			started.elapsed() >= STALL,
			"pump returned before its stall deadline; the forward was not actually blocked",
		);
		// The pump dropped `rx`, so a pipe reader's send now fails fast instead
		// of parking forever — the deadlock breaker.
		assert!(
			tx.send_async("late".to_string()).await.is_err(),
			"the wedged pump must disconnect the bridge so the pipe reader unblocks",
		);
	}

	mod child_session_action_tests {
		use omp_shell::{ChildSessionAction, child_session_action};

		#[test]
		fn interactive_with_terminal_stdin_takes_foreground() {
			assert_eq!(child_session_action(true, true, false), ChildSessionAction::TakeForeground);
			assert_eq!(child_session_action(true, true, true), ChildSessionAction::TakeForeground);
		}

		#[test]
		fn non_terminal_stdin_detaches_regardless_of_pipeline() {
			assert_eq!(child_session_action(true, false, false), ChildSessionAction::DetachSession);
			// A leading-new-pgroup stage of a pipeline still detaches: setsid
			// keeps it off the host's controlling tty.
			assert_eq!(child_session_action(true, false, true), ChildSessionAction::DetachSession);
		}

		#[test]
		fn non_interactive_with_terminal_stdin_does_nothing() {
			assert_eq!(child_session_action(false, true, false), ChildSessionAction::None);
		}

		#[test]
		fn non_interactive_terminal_stdin_in_pipeline_does_nothing() {
			assert_eq!(child_session_action(false, true, true), ChildSessionAction::None);
		}

		#[test]
		fn embedded_host_with_non_terminal_stdin_detaches() {
			assert_eq!(child_session_action(false, false, false), ChildSessionAction::DetachSession);
		}

		#[test]
		fn pipeline_stage_with_non_terminal_stdin_detaches() {
			// Regression: an interactive child inside a pipeline (`zsh -i | awk`)
			// must not stay in the host session and seize its tty. Pre-fix this
			// returned `None`, leaving the stage attached and able to SIGTTIN the
			// host.
			assert_eq!(child_session_action(false, false, true), ChildSessionAction::DetachSession);
		}
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn embedded_external_command_runs_in_its_own_session() {
		let shell = CoreShell::new(None);
		let (tx, rx) = flume::unbounded::<String>();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						command:    "/bin/sh -c 'printf \"%d\\n\" \"$$\"; sleep 0.5'".to_string(),
						cwd:        None,
						env:        None,
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
						speech:     None,
						commands:   None,
					},
					Some(tx),
					CancelToken::default(),
				)
				.await
		});
		let child_pid = time::timeout(Duration::from_secs(5), rx.recv_async())
			.await
			.expect("timed out waiting for child pid")
			.expect("missing child pid chunk")
			.trim()
			.parse::<i32>()
			.expect("child pid parses");
		// SAFETY: `getsid(0)` only queries the current process session; the
		// return value is checked below. Inside a PID namespace (e.g. the
		// containerized CI runner) the host's session leader can live outside
		// the namespace, so `getsid(0)` legitimately reports 0 — only -1 is a
		// real failure. The meaningful invariant is that the child detached
		// into its own session (`child_sid == child_pid`, distinct from host).
		let host_sid = unsafe { libc::getsid(0) };
		assert!(host_sid >= 0, "getsid(0) failed: {}", std::io::Error::last_os_error());
		// SAFETY: `child_pid` is a live positive PID reported by the child; the
		// return value is checked below.
		let child_sid = unsafe { libc::getsid(child_pid) };
		assert!(child_sid > 0, "getsid({child_pid}) failed: {}", std::io::Error::last_os_error());
		let result = handle
			.await
			.expect("shell task panicked")
			.expect("shell run");
		assert_eq!(result.exit_code, Some(0));
		assert_ne!(child_sid, host_sid);
		assert_eq!(child_sid, child_pid);
	}

	#[tokio::test]
	async fn read_output_stops_when_cancelled_before_pipe_eof() {
		let shell = CoreShell::new(None);
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						command:    "/bin/sh -c 'sleep 30 & wait'".to_string(),
						cwd:        None,
						env:        None,
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
						speech:     None,
						commands:   None,
					},
					None,
					cancel,
				)
				.await
		});

		time::sleep(Duration::from_millis(10)).await;
		abort.abort(AbortReason::Signal);
		let result = time::timeout(Duration::from_secs(3), handle)
			.await
			.expect("shell run should stop after cancellation")
			.expect("shell task should not panic")
			.expect("shell run should return");
		assert!(result.cancelled);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn timeout_drains_pipeline_output_before_stopping_reader() {
		let shell = CoreShell::new(None);
		let (tx, rx) = flume::unbounded::<String>();
		// The downstream stage reads and writes exactly five complete lines
		// before it emits READY, then blocks in a sixth read. READY therefore
		// proves the reader, rather than merely the producer or pipe, consumed
		// the asserted output. Cancellation makes the sixth read return EOF.
		let mut cancel = CancelToken::default();
		let abort = cancel.emplace_abort_token();
		let handle = tokio::spawn(async move {
			shell
				.run(
					CoreShellRunOptions {
						command:    "{ printf 'x\\nx\\nx\\nx\\nx\\n'; sleep 30; } | { for _ in 1 2 3 4 \
						             5; do IFS= read -r line; printf '%s\\n' \"$line\"; done; printf \
						             'READY\\n' >&2; read -r; }"
							.to_string(),
						cwd:        None,
						env:        None,
						timeout_ms: None,
						filesystem: None,
						pipe_taps:  None,
						trace:      None,
						speech:     None,
						commands:   None,
					},
					Some(tx),
					cancel,
				)
				.await
		});
		let mut output = String::new();
		time::timeout(Duration::from_secs(30), async {
			while !output.contains("READY") {
				output.push_str(
					&rx.recv_async()
						.await
						.expect("shell output closed before readiness"),
				);
			}
		})
		.await
		.expect("producer did not become ready");
		abort.abort(AbortReason::Timeout);
		let result = time::timeout(Duration::from_secs(10), handle)
			.await
			.expect("shell run did not stop after timeout")
			.expect("shell task panicked")
			.expect("shell run");
		while let Ok(chunk) = rx.recv_async().await {
			output.push_str(&chunk);
		}

		assert!(result.timed_out);
		assert_eq!(output.lines().filter(|line| *line == "x").count(), 5);
	}
}
