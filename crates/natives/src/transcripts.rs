//! Activity scans over session transcripts (JSONL), exported via N-API.
//!
//! Tool calls with their results and the reasoning before them, regex matches
//! over message text, thinking, call arguments, and results, call counts, and
//! one transcript's records back `archive.calls`, `grep`, `stats`, and
//! `messages`. The caller picks the transcripts (project, time window,
//! subagents); this module reads them in parallel, each line by line: a scan
//! holds the hits it may return and one line per file, never a transcript.
//!
//! A line is classified from its head before any parse: entries other than
//! `session` and `message`, and message roles a scan does not need, are never
//! decoded. Each file is one blocking job on Tokio's pool; the export settles
//! a Promise and never holds the JS thread. Capped scans read files newest
//! first in batches and stop once the next batch is older than every hit they
//! keep.

use std::{
	borrow::Cow,
	collections::{HashMap, VecDeque},
	fmt,
	fs::File,
	io::{self, BufRead, BufReader},
	marker::PhantomData,
	num::NonZero,
	sync::Arc,
};

use grep_matcher::{Match, Matcher};
use jiff::{Timestamp, tz::TimeZone};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use omp_xfs::grep::Engine;
use serde::{
	Deserialize, Deserializer,
	de::{IgnoredAny, MapAccess, SeqAccess, Visitor},
};
use serde_json::{Value, value::RawValue};

use crate::{task, utils::clamp_u32};

/// Characters a long tool result keeps from each end in returned records.
const RESULT_EDGE: usize = 500;
/// Characters a long string argument keeps from each end in returned records.
const ARGUMENT_EDGE: usize = 2000;
/// Characters of reasoning a call keeps, from its end: the part nearest the
/// call.
const REASONING_CHARS: usize = 4000;
/// Characters a match snippet keeps on each side of the match.
const SNIPPET_CHARS: usize = 100;
/// Stands in for the cut middle of a long text.
const CUT_MARK: &str = "\n…\n";
/// Leading bytes of a message line searched for its role before a full parse.
const ROLE_PROBE_BYTES: usize = 1024;
/// Bytes read from a transcript at once. Smaller reads wait noticeably longer
/// for the disk when a large transcript is not in the page cache.
const READ_BYTES: usize = 1024 * 1024;
/// Line buffer kept between lines; a longer line (an inline image) gives its
/// memory back.
const LINE_BYTES: usize = 1024 * 1024;

// ─────────────────────────────────────────────────────────────────────────────
// N-API surface
// ─────────────────────────────────────────────────────────────────────────────

/// A transcript to scan.
#[napi(object)]
pub struct TranscriptFile {
	/// JSONL file.
	pub path:   String,
	/// Unix milliseconds of its newest activity (its mtime): capped scans read
	/// files newest first and skip those older than every hit they keep.
	pub newest: f64,
}

/// Session header of a scanned transcript.
#[napi(object)]
pub struct TranscriptHeader {
	/// Index of the transcript in `files`.
	pub file: u32,
	pub id:   String,
	pub cwd:  String,
}

/// Which tool calls count; omitted fields match every call.
#[napi(object, object_to_js = false)]
pub struct TranscriptCallFilter {
	/// Tool names.
	pub tools:  Option<Vec<String>>,
	/// Regex matching some string inside the arguments.
	pub args:   Option<String>,
	/// Regex matching the whole result text.
	pub result: Option<String>,
	/// `true` keeps failed calls, `false` succeeded ones; a call without a
	/// result matches neither.
	pub error:  Option<bool>,
}

/// Regex dialect of a scan: the grep tool's (Rust `regex`, PCRE2 for
/// look-around and back-references).
#[napi(object, object_to_js = false)]
pub struct TranscriptRegexFlags {
	/// Case-insensitive matching.
	pub ignore_case: Option<bool>,
	/// `.` matches newlines and matches may span lines.
	pub dot_all:     Option<bool>,
}

/// Options for [`transcript_calls`].
#[napi(object, object_to_js = false)]
pub struct TranscriptCallsOptions<'env> {
	pub files:  Vec<TranscriptFile>,
	/// Unix milliseconds; calls made earlier are skipped.
	pub since:  Option<f64>,
	/// Unix milliseconds; calls made at or after it are skipped.
	pub until:  Option<f64>,
	pub filter: TranscriptCallFilter,
	pub flags:  Option<TranscriptRegexFlags>,
	/// Newest calls returned at most.
	pub limit:  u32,
	pub signal: Option<Unknown<'env>>,
}

/// A tool call with its result and the reasoning before it.
#[napi(object)]
pub struct TranscriptCall {
	/// Index of the transcript in `files`.
	pub file:         u32,
	/// Session entry id of the assistant message holding the call.
	pub entry:        Option<String>,
	/// Unix milliseconds; 0 when the line carries no time.
	pub at:           f64,
	pub call_id:      String,
	pub tool:         String,
	/// Arguments as a JSON object; strings longer than 4,003 characters keep
	/// their first and last 2,000.
	pub args:         String,
	/// Result text; longer than 1,003 characters keeps its first and last 500.
	pub result:       Option<String>,
	/// UTF-16 length of the whole result text.
	pub result_chars: Option<u32>,
	pub is_error:     Option<bool>,
	/// The last 4,000 characters of the thinking and reply before the call.
	pub reasoning:    Option<String>,
	pub model:        Option<String>,
	/// omp version that recorded the call.
	pub version:      Option<String>,
}

/// What [`transcript_calls`] found.
#[napi(object)]
pub struct TranscriptCallsResult {
	/// Newest first.
	pub calls:   Vec<TranscriptCall>,
	/// Headers of the transcripts read.
	pub headers: Vec<TranscriptHeader>,
}

/// Text a grep searches.
#[napi(string_enum)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TranscriptSource {
	#[napi(value = "user")]
	User,
	#[napi(value = "assistant")]
	Assistant,
	#[napi(value = "thinking")]
	Thinking,
	#[napi(value = "args")]
	Args,
	#[napi(value = "result")]
	Result,
}

/// Options for [`transcript_grep`].
#[napi(object, object_to_js = false)]
pub struct TranscriptGrepOptions<'env> {
	pub files:   Vec<TranscriptFile>,
	pub since:   Option<f64>,
	pub until:   Option<f64>,
	pub pattern: String,
	pub flags:   Option<TranscriptRegexFlags>,
	pub sources: Vec<TranscriptSource>,
	/// Tools whose arguments and results are searched; all when omitted.
	pub tools:   Option<Vec<String>>,
	pub limit:   u32,
	pub signal:  Option<Unknown<'env>>,
}

/// One place a grep pattern matched.
#[napi(object)]
pub struct TranscriptGrepHit {
	pub file:    u32,
	pub entry:   Option<String>,
	pub at:      f64,
	pub source:  TranscriptSource,
	/// Tool whose arguments or result matched.
	pub tool:    Option<String>,
	pub call_id: Option<String>,
	/// Snippet around the match, whitespace collapsed.
	pub text:    String,
	/// The matched text.
	pub matched: String,
}

/// What [`transcript_grep`] found.
#[napi(object)]
pub struct TranscriptGrepResult {
	/// Newest first.
	pub hits:    Vec<TranscriptGrepHit>,
	pub headers: Vec<TranscriptHeader>,
}

/// Call fact [`transcript_stats`] counts by within each transcript.
#[napi(string_enum)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TranscriptStatsKey {
	#[napi(value = "tool")]
	Tool,
	#[napi(value = "model")]
	Model,
	#[napi(value = "version")]
	Version,
	/// Local calendar day, `YYYY-MM-DD`.
	#[napi(value = "day")]
	Day,
	/// One count per transcript.
	#[napi(value = "none")]
	PerTranscript,
}

/// Options for [`transcript_stats`].
#[napi(object, object_to_js = false)]
pub struct TranscriptStatsOptions<'env> {
	pub files:  Vec<TranscriptFile>,
	pub since:  Option<f64>,
	pub until:  Option<f64>,
	pub filter: TranscriptCallFilter,
	pub flags:  Option<TranscriptRegexFlags>,
	pub by:     TranscriptStatsKey,
	pub signal: Option<Unknown<'env>>,
}

/// Calls of one transcript counted under one key.
#[napi(object)]
pub struct TranscriptStat {
	pub file:   u32,
	/// `null` when the fact is unknown, and for `by: "none"`.
	pub key:    Option<String>,
	pub calls:  u32,
	pub errors: u32,
}

/// What [`transcript_stats`] counted.
#[napi(object)]
pub struct TranscriptStatsResult {
	pub stats:   Vec<TranscriptStat>,
	pub headers: Vec<TranscriptHeader>,
}

/// Kind of a transcript record.
#[napi(string_enum)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TranscriptRecordKind {
	#[napi(value = "user")]
	User,
	#[napi(value = "assistant")]
	Assistant,
	#[napi(value = "thinking")]
	Thinking,
	#[napi(value = "call")]
	Call,
	#[napi(value = "result")]
	Result,
}

/// Options for [`transcript_messages`].
#[napi(object, object_to_js = false)]
pub struct TranscriptMessagesOptions<'env> {
	pub path:   String,
	/// Kinds kept; all when omitted.
	pub kinds:  Option<Vec<TranscriptRecordKind>>,
	pub since:  Option<f64>,
	pub until:  Option<f64>,
	/// Newest records returned at most.
	pub limit:  u32,
	pub signal: Option<Unknown<'env>>,
}

/// One transcript record, whole.
#[napi(object)]
pub struct TranscriptRecord {
	pub entry:    Option<String>,
	pub at:       f64,
	pub kind:     TranscriptRecordKind,
	/// Message or result text; `null` for calls.
	pub text:     Option<String>,
	pub tool:     Option<String>,
	pub call_id:  Option<String>,
	/// Arguments of a call as a JSON object.
	pub args:     Option<String>,
	pub is_error: Option<bool>,
}

/// The newest `limit` tool calls of `files` matching the filter, with their
/// results and reasoning.
///
/// # Errors
/// Rejects when cancelled; a regex that compiles in neither engine falls back
/// to literal text, as in the grep tool.
#[napi]
pub fn transcript_calls<'env>(
	env: &'env Env,
	options: TranscriptCallsOptions<'env>,
) -> Result<PromiseRaw<'env, TranscriptCallsResult>> {
	let TranscriptCallsOptions { files, since, until, filter, flags, limit, signal } = options;
	let matcher = Arc::new(CallMatcher::new(filter, flags, Window::new(since, until))?);
	let ct = task::CancelToken::new(None, signal);
	task::future(env, "transcript_calls", async move {
		let (calls, headers) = scan(
			files,
			Some(limit as usize),
			Roles::ALL,
			ct,
			move |file| CallScan {
				file,
				calls: Calls::new(Arc::clone(&matcher), Some(limit as usize)),
				reasoning: Reasoning::default(),
			},
			|call| call.at,
		)
		.await?;
		Ok(TranscriptCallsResult { calls, headers })
	})
}

/// The newest `limit` matches of `pattern` in `sources` of `files`.
///
/// # Errors
/// Rejects when cancelled.
#[napi]
pub fn transcript_grep<'env>(
	env: &'env Env,
	options: TranscriptGrepOptions<'env>,
) -> Result<PromiseRaw<'env, TranscriptGrepResult>> {
	let TranscriptGrepOptions { files, since, until, pattern, flags, sources, tools, limit, signal } =
		options;
	let engine = Arc::new(compile(&pattern, flags.as_ref())?);
	let window = Window::new(since, until);
	let wants = |source| sources.contains(&source);
	let roles = Roles {
		user:      wants(TranscriptSource::User),
		assistant: wants(TranscriptSource::Assistant)
			|| wants(TranscriptSource::Thinking)
			|| wants(TranscriptSource::Args),
		results:   wants(TranscriptSource::Result),
	};
	let sources: Arc<[TranscriptSource]> = sources.into();
	let tools: Option<Arc<[String]>> = tools.map(Into::into);
	let ct = task::CancelToken::new(None, signal);
	task::future(env, "transcript_grep", async move {
		let (hits, headers) = scan(
			files,
			Some(limit as usize),
			roles,
			ct,
			move |file| GrepScan {
				file,
				engine: Arc::clone(&engine),
				window,
				sources: Arc::clone(&sources),
				tools: tools.clone(),
				hits: Newest::new(Some(limit as usize)),
			},
			|hit| hit.at,
		)
		.await?;
		Ok(TranscriptGrepResult { hits, headers })
	})
}

/// Calls of `files` matching the filter, counted per transcript by `by`.
///
/// # Errors
/// Rejects when cancelled.
#[napi]
pub fn transcript_stats<'env>(
	env: &'env Env,
	options: TranscriptStatsOptions<'env>,
) -> Result<PromiseRaw<'env, TranscriptStatsResult>> {
	let TranscriptStatsOptions { files, since, until, filter, flags, by, signal } = options;
	let matcher = Arc::new(CallMatcher::new(filter, flags, Window::new(since, until))?);
	let ct = task::CancelToken::new(None, signal);
	let zone = TimeZone::system();
	task::future(env, "transcript_stats", async move {
		let roles = Roles { user: false, assistant: true, results: true };
		let (stats, headers) = scan(
			files,
			None,
			roles,
			ct,
			move |file| StatsScan {
				file,
				by,
				zone: zone.clone(),
				calls: Calls::new(Arc::clone(&matcher), None),
			},
			|_| 0.0,
		)
		.await?;
		Ok(TranscriptStatsResult { stats, headers })
	})
}

/// The newest `limit` records of `kinds` in one transcript, whole, oldest
/// first.
///
/// # Errors
/// Rejects when the file cannot be read or the scan is cancelled.
#[napi]
pub fn transcript_messages(
	options: TranscriptMessagesOptions<'_>,
) -> Result<task::Promise<Vec<TranscriptRecord>>> {
	let TranscriptMessagesOptions { path, kinds, since, until, limit, signal } = options;
	let window = Window::new(since, until);
	let ct = task::CancelToken::new(None, signal);
	Ok(task::blocking("transcript_messages", ct, move |ct| {
		let wants = |kind| kinds.as_ref().is_none_or(|kinds| kinds.contains(&kind));
		let roles = Roles {
			user:      wants(TranscriptRecordKind::User),
			assistant: wants(TranscriptRecordKind::Assistant)
				|| wants(TranscriptRecordKind::Thinking)
				|| wants(TranscriptRecordKind::Call),
			results:   wants(TranscriptRecordKind::Result),
		};
		let mut kept = Newest::new(Some(limit as usize));
		read_transcript(&path, roles, &ct, |record| {
			if wants(record.kind()) && window.contains(record.at()) {
				kept.push(record_output(&record));
			}
		})?;
		Ok(kept.items.into())
	}))
}

// ─────────────────────────────────────────────────────────────────────────────
// Scanning
// ─────────────────────────────────────────────────────────────────────────────

/// A half-open `[since, until)` span of Unix milliseconds.
#[derive(Clone, Copy)]
struct Window {
	since: Option<i64>,
	until: Option<i64>,
}

impl Window {
	fn new(since: Option<f64>, until: Option<f64>) -> Self {
		Self { since: since.map(|at| at as i64), until: until.map(|at| at as i64) }
	}

	fn contains(self, at: i64) -> bool {
		self.since.is_none_or(|since| at >= since) && self.until.is_none_or(|until| at < until)
	}
}

/// Message roles a scan parses.
#[derive(Clone, Copy)]
struct Roles {
	user:      bool,
	assistant: bool,
	results:   bool,
}

impl Roles {
	const ALL: Self = Self { user: true, assistant: true, results: true };

	fn wants(self, role: &str) -> bool {
		match role {
			"user" => self.user,
			"assistant" => self.assistant,
			"toolResult" => self.results,
			_ => false,
		}
	}
}

/// What a scan gathers from one transcript, whose records it sees once, in
/// order.
trait Scan {
	type Hit;

	fn record(&mut self, record: Record<'_>);

	/// The hits, newest first.
	fn hits(self) -> Vec<Self::Hit>;
}

/// The newest `limit` items pushed (every one without a limit), oldest first.
struct Newest<T> {
	items:   VecDeque<T>,
	limit:   Option<usize>,
	/// Items pushed out: the position of `items[0]` among all pushed.
	dropped: usize,
}

impl<T> Newest<T> {
	const fn new(limit: Option<usize>) -> Self {
		Self { items: VecDeque::new(), limit, dropped: 0 }
	}

	/// Adds `item`, returning its position among all pushed.
	fn push(&mut self, item: T) -> usize {
		self.items.push_back(item);
		if self.limit.is_some_and(|limit| self.items.len() > limit) {
			self.items.pop_front();
			self.dropped += 1;
		}
		self.dropped + self.items.len() - 1
	}

	/// The item at `position` among all pushed, unless pushed out.
	fn get_mut(&mut self, position: usize) -> Option<&mut T> {
		self.items.get_mut(position.checked_sub(self.dropped)?)
	}
}

/// Runs a scan `per_file` over every readable transcript of `files`, one
/// blocking job per file on Tokio's pool, and merges the hits newest first.
/// With a `limit`, files are read newest first in batches, and reading stops
/// once the next batch is older than the `limit`-th hit kept.
async fn scan<S, F, A>(
	files: Vec<TranscriptFile>,
	limit: Option<usize>,
	roles: Roles,
	ct: task::CancelToken,
	per_file: F,
	at: A,
) -> Result<(Vec<S::Hit>, Vec<TranscriptHeader>)>
where
	S: Scan<Hit: Send + 'static>,
	F: Fn(u32) -> S + Send + Sync + 'static,
	A: Fn(&S::Hit) -> f64 + Send,
{
	let mut order: Vec<usize> = (0..files.len()).collect();
	order.sort_by(|&a, &b| files[b].newest.total_cmp(&files[a].newest));
	let files: Arc<[TranscriptFile]> = files.into();
	let per_file = Arc::new(per_file);
	let batch = std::thread::available_parallelism().map_or(1, NonZero::get) * 2;
	let mut hits: Vec<S::Hit> = Vec::new();
	let mut headers = Vec::new();
	for indices in order.chunks(batch) {
		ct.heartbeat()?;
		if let Some(limit) = limit
			&& hits.len() >= limit
			&& files[indices[0]].newest < at(&hits[limit - 1])
		{
			break;
		}
		let reads: Vec<_> = indices
			.iter()
			.map(|&index| {
				let files = Arc::clone(&files);
				let per_file = Arc::clone(&per_file);
				let ct = ct.clone();
				task::spawn_blocking("transcript_scan", move || {
					read_file(&files[index].path, index, roles, &ct, &*per_file)
				})
			})
			.collect();
		for read in reads {
			let (header, found) = read.await??;
			headers.extend(header);
			hits.extend(found);
		}
		if let Some(limit) = limit {
			hits.sort_by(|a, b| at(b).total_cmp(&at(a)));
			hits.truncate(limit);
		}
	}
	Ok((hits, headers))
}

/// The header and hits of transcript `index`; an unreadable file has neither.
fn read_file<S: Scan>(
	path: &str,
	index: usize,
	roles: Roles,
	ct: &task::CancelToken,
	per_file: &impl Fn(u32) -> S,
) -> Result<(Option<TranscriptHeader>, Vec<S::Hit>)> {
	let file = clamp_u32(index as u64);
	let mut scan = per_file(file);
	let Ok(header) = read_transcript(path, roles, ct, |record| scan.record(record)) else {
		ct.heartbeat()?;
		return Ok((None, Vec::new()));
	};
	Ok((header.map(|(id, cwd)| TranscriptHeader { file, id, cwd }), scan.hits()))
}

/// Calls matching a [`TranscriptCallFilter`] within a window.
struct CallMatcher {
	tools:  Option<Vec<String>>,
	args:   Option<Engine>,
	result: Option<Engine>,
	error:  Option<bool>,
	window: Window,
}

impl CallMatcher {
	fn new(
		filter: TranscriptCallFilter,
		flags: Option<TranscriptRegexFlags>,
		window: Window,
	) -> Result<Self> {
		let compiled =
			|pattern: Option<String>| pattern.map(|p| compile(&p, flags.as_ref())).transpose();
		Ok(Self {
			tools: filter.tools,
			args: compiled(filter.args)?,
			result: compiled(filter.result)?,
			error: filter.error,
			window,
		})
	}

	/// Whether the call itself passes; its result may still rule it out.
	fn matches_call(&self, call: &ToolCall<'_>) -> bool {
		if !self.window.contains(call.at)
			|| self
				.tools
				.as_ref()
				.is_some_and(|tools| !tools.iter().any(|t| *t == call.tool))
		{
			return false;
		}
		if let Some(engine) = &self.args {
			let Some(args) = call
				.args
				.and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
			else {
				return false;
			};
			return find_in_value(&args, engine).is_some();
		}
		true
	}

	fn matches_outcome(&self, outcome: &Outcome<'_>) -> bool {
		self.error.is_none_or(|want| outcome.is_error == want)
			&& self
				.result
				.as_ref()
				.is_none_or(|engine| find(engine, &outcome.text).is_some())
	}

	/// Whether a call without a result matches, so that none can rule it out.
	const fn ignores_outcomes(&self) -> bool {
		self.error.is_none() && self.result.is_none()
	}
}

/// Pairs the calls a [`CallMatcher`] keeps with their results, each held as a
/// `T` built from the call.
struct Calls<T> {
	matcher: Arc<CallMatcher>,
	/// The calls, and whether each matches with the result it has so far.
	held:    Newest<(T, bool)>,
	limit:   Option<usize>,
	/// Position in `held` of the newest call of each id.
	by_id:   HashMap<String, usize>,
}

impl<T> Calls<T> {
	fn new(matcher: Arc<CallMatcher>, limit: Option<usize>) -> Self {
		// A result can still rule out a newer call, so older ones only make room
		// when the filter reads none.
		let held = Newest::new(limit.filter(|_| matcher.ignores_outcomes()));
		Self { matcher, held, limit, by_id: HashMap::new() }
	}

	fn call(&mut self, call: &ToolCall<'_>, build: impl FnOnce() -> T) {
		if self.matcher.matches_call(call) {
			let position = self.held.push((build(), self.matcher.ignores_outcomes()));
			self.by_id.insert(call.call_id.to_string(), position);
		} else {
			// Its result must not land on an older call of the same id.
			self.by_id.remove(call.call_id.as_ref());
		}
	}

	fn outcome(&mut self, outcome: &Outcome<'_>, apply: impl FnOnce(&mut T)) {
		if let Some(&position) = self.by_id.get(outcome.call_id.as_ref())
			&& let Some((call, matches)) = self.held.get_mut(position)
		{
			*matches = self.matcher.matches_outcome(outcome);
			if *matches {
				apply(call);
			}
		}
	}

	/// The newest `limit` matches, newest first.
	fn matches(self) -> impl Iterator<Item = T> {
		self
			.held
			.items
			.into_iter()
			.rev()
			.filter_map(|(call, matches)| matches.then_some(call))
			.take(self.limit.unwrap_or(usize::MAX))
	}
}

/// The thinking and reply texts a call follows: those of one message, or the
/// newest text when it carries no entry id.
#[derive(Default)]
struct Reasoning {
	entry:   Option<String>,
	texts:   Vec<String>,
	/// Their last [`REASONING_CHARS`] characters, shared by the calls that
	/// follow them.
	excerpt: Option<Arc<str>>,
}

impl Reasoning {
	/// Takes in the next text; a user message starts over.
	fn text(&mut self, text: Utterance<'_>) {
		let entry = text.entry.map(Cow::into_owned);
		if text.role == TextRole::User || entry.is_none() || entry != self.entry {
			self.texts.clear();
		}
		self.entry = entry;
		self.excerpt = None;
		if text.role != TextRole::User {
			self.texts.push(text.text.into_owned());
		}
	}

	fn excerpt(&mut self) -> Option<Arc<str>> {
		if self.excerpt.is_none() && !self.texts.is_empty() {
			self.excerpt = Some(tail(&self.texts.join("\n\n"), REASONING_CHARS).into());
		}
		self.excerpt.clone()
	}
}

/// Gathers [`transcript_calls`]' hits.
struct CallScan {
	file:      u32,
	/// Each call without its reasoning, and that.
	calls:     Calls<(TranscriptCall, Option<Arc<str>>)>,
	reasoning: Reasoning,
}

impl Scan for CallScan {
	type Hit = TranscriptCall;

	fn record(&mut self, record: Record<'_>) {
		match record {
			Record::Text(text) => self.reasoning.text(text),
			Record::Call(call) => self
				.calls
				.call(&call, || (call_output(self.file, &call), self.reasoning.excerpt())),
			Record::Outcome(outcome) => self.calls.outcome(&outcome, |(call, _)| {
				call.result = Some(excerpt(&outcome.text, RESULT_EDGE).into_owned());
				call.result_chars = Some(clamp_u32(outcome.text.encode_utf16().count() as u64));
				call.is_error = Some(outcome.is_error);
			}),
		}
	}

	fn hits(self) -> Vec<TranscriptCall> {
		self
			.calls
			.matches()
			.map(|(call, reasoning)| TranscriptCall {
				reasoning: reasoning.as_deref().map(str::to_owned),
				..call
			})
			.collect()
	}
}

/// Gathers [`transcript_stats`]' counts.
struct StatsScan {
	file:  u32,
	by:    TranscriptStatsKey,
	zone:  TimeZone,
	/// Each call's key, and whether it failed.
	calls: Calls<(Option<String>, bool)>,
}

impl Scan for StatsScan {
	type Hit = TranscriptStat;

	fn record(&mut self, record: Record<'_>) {
		match record {
			Record::Text(_) => {},
			Record::Call(call) => self.calls.call(&call, || {
				let key = match self.by {
					TranscriptStatsKey::Tool => Some(call.tool.to_string()),
					TranscriptStatsKey::Model => call.model.as_deref().map(str::to_owned),
					TranscriptStatsKey::Version => call.version.as_deref().map(str::to_owned),
					TranscriptStatsKey::Day => Timestamp::from_millisecond(call.at)
						.ok()
						.filter(|_| call.at > 0)
						.map(|at| at.to_zoned(self.zone.clone()).date().to_string()),
					TranscriptStatsKey::PerTranscript => None,
				};
				(key, false)
			}),
			Record::Outcome(outcome) => self
				.calls
				.outcome(&outcome, |(_, failed)| *failed = outcome.is_error),
		}
	}

	fn hits(self) -> Vec<TranscriptStat> {
		let mut buckets: HashMap<Option<String>, (u32, u32)> = HashMap::new();
		for (key, failed) in self.calls.matches() {
			let bucket = buckets.entry(key).or_default();
			bucket.0 += 1;
			bucket.1 += u32::from(failed);
		}
		buckets
			.into_iter()
			.map(|(key, (calls, errors))| TranscriptStat { file: self.file, key, calls, errors })
			.collect()
	}
}

/// Gathers [`transcript_grep`]'s hits.
struct GrepScan {
	file:    u32,
	engine:  Arc<Engine>,
	window:  Window,
	sources: Arc<[TranscriptSource]>,
	tools:   Option<Arc<[String]>>,
	hits:    Newest<TranscriptGrepHit>,
}

impl GrepScan {
	/// Whether text of `source` at `at` is searched.
	fn searches(&self, source: TranscriptSource, at: i64) -> bool {
		self.sources.contains(&source) && self.window.contains(at)
	}

	fn tool_ok(&self, tool: Option<&str>) -> bool {
		self
			.tools
			.as_ref()
			.is_none_or(|tools| tool.is_some_and(|tool| tools.iter().any(|t| t == tool)))
	}

	fn hit(&self, record: &Record<'_>) -> Option<TranscriptGrepHit> {
		match record {
			Record::Text(text) => {
				let source = match text.role {
					TextRole::User => TranscriptSource::User,
					TextRole::Assistant => TranscriptSource::Assistant,
					TextRole::Thinking => TranscriptSource::Thinking,
				};
				if !self.searches(source, text.at) {
					return None;
				}
				let found = find(&self.engine, &text.text)?;
				let entry = text.entry.as_deref();
				Some(grep_hit(self.file, entry, text.at, source, None, None, &text.text, found))
			},
			Record::Call(call) => {
				if !self.searches(TranscriptSource::Args, call.at) || !self.tool_ok(Some(&call.tool)) {
					return None;
				}
				let args = serde_json::from_str::<Value>(call.args?.get()).ok()?;
				let (text, found) = find_in_value(&args, &self.engine)?;
				Some(grep_hit(
					self.file,
					call.entry.as_deref(),
					call.at,
					TranscriptSource::Args,
					Some(&call.tool),
					Some(&call.call_id),
					text,
					found,
				))
			},
			Record::Outcome(outcome) => {
				if !self.searches(TranscriptSource::Result, outcome.at)
					|| !self.tool_ok(outcome.tool.as_deref())
				{
					return None;
				}
				let found = find(&self.engine, &outcome.text)?;
				Some(grep_hit(
					self.file,
					None,
					outcome.at,
					TranscriptSource::Result,
					outcome.tool.as_deref(),
					Some(&outcome.call_id),
					&outcome.text,
					found,
				))
			},
		}
	}
}

impl Scan for GrepScan {
	type Hit = TranscriptGrepHit;

	fn record(&mut self, record: Record<'_>) {
		if let Some(hit) = self.hit(&record) {
			self.hits.push(hit);
		}
	}

	fn hits(self) -> Vec<TranscriptGrepHit> {
		self.hits.items.into_iter().rev().collect()
	}
}

/// The grep tool's dialect: `dot_all` lets `.` and matches cross newlines.
fn compile(pattern: &str, flags: Option<&TranscriptRegexFlags>) -> Result<Engine> {
	let ignore_case = flags.and_then(|flags| flags.ignore_case).unwrap_or(false);
	let dot_all = flags.and_then(|flags| flags.dot_all).unwrap_or(false);
	let pattern = if dot_all {
		Cow::Owned(format!("(?s){pattern}"))
	} else {
		Cow::Borrowed(pattern)
	};
	Engine::compile(&pattern, ignore_case, dot_all).map_err(Error::from_reason)
}

/// The first match of `engine` in `text`; an engine error (a PCRE2 match
/// limit) reads as no match.
fn find(engine: &Engine, text: &str) -> Option<Match> {
	engine.find(text.as_bytes()).ok().flatten()
}

/// The first string inside `value`, depth first, that `engine` matches.
fn find_in_value<'v>(value: &'v Value, engine: &Engine) -> Option<(&'v str, Match)> {
	match value {
		Value::String(text) => find(engine, text).map(|found| (text.as_str(), found)),
		Value::Array(items) => items.iter().find_map(|item| find_in_value(item, engine)),
		Value::Object(fields) => fields.values().find_map(|item| find_in_value(item, engine)),
		_ => None,
	}
}

#[expect(clippy::too_many_arguments, reason = "one hit's fields")]
fn grep_hit(
	file: u32,
	entry: Option<&str>,
	at: i64,
	source: TranscriptSource,
	tool: Option<&str>,
	call_id: Option<&str>,
	text: &str,
	found: Match,
) -> TranscriptGrepHit {
	TranscriptGrepHit {
		file,
		entry: entry.map(str::to_owned),
		at: at as f64,
		source,
		tool: tool.map(str::to_owned),
		call_id: call_id.map(str::to_owned),
		text: snippet(text, found.start(), found.end()),
		matched: text[found.start()..found.end()].to_owned(),
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Records
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum TextRole {
	User,
	Assistant,
	Thinking,
}

/// A user prompt, an assistant reply, or the assistant's thinking before it.
struct Utterance<'a> {
	role:  TextRole,
	at:    i64,
	entry: Option<Cow<'a, str>>,
	text:  Cow<'a, str>,
}

/// A tool call the assistant made.
struct ToolCall<'a> {
	call_id: Cow<'a, str>,
	entry:   Option<Cow<'a, str>>,
	at:      i64,
	tool:    Cow<'a, str>,
	args:    Option<&'a RawValue>,
	model:   Option<Cow<'a, str>>,
	version: Option<Cow<'a, str>>,
}

/// The result of a tool call.
struct Outcome<'a> {
	call_id:  Cow<'a, str>,
	tool:     Option<Cow<'a, str>>,
	at:       i64,
	text:     Cow<'a, str>,
	is_error: bool,
}

/// One record in transcript order; a message's thinking precedes its reply,
/// which precedes its calls.
enum Record<'a> {
	Text(Utterance<'a>),
	Call(ToolCall<'a>),
	Outcome(Outcome<'a>),
}

impl Record<'_> {
	const fn kind(&self) -> TranscriptRecordKind {
		match self {
			Self::Text(text) => match text.role {
				TextRole::User => TranscriptRecordKind::User,
				TextRole::Assistant => TranscriptRecordKind::Assistant,
				TextRole::Thinking => TranscriptRecordKind::Thinking,
			},
			Self::Call(_) => TranscriptRecordKind::Call,
			Self::Outcome(_) => TranscriptRecordKind::Result,
		}
	}

	const fn at(&self) -> i64 {
		match self {
			Self::Text(text) => text.at,
			Self::Call(call) => call.at,
			Self::Outcome(outcome) => outcome.at,
		}
	}
}

#[derive(Clone, Copy)]
enum LineKind {
	Session,
	Message,
}

/// Entry type at the head of a line, spaced JSON (`{"type": "message"`)
/// included.
fn line_kind(line: &[u8]) -> Option<LineKind> {
	let rest = line.strip_prefix(b"{")?.trim_ascii_start();
	let rest = rest.strip_prefix(b"\"type\"")?.trim_ascii_start();
	let rest = rest.strip_prefix(b":")?.trim_ascii_start();
	if rest.starts_with(b"\"message\"") {
		Some(LineKind::Message)
	} else if rest.starts_with(b"\"session\"") {
		Some(LineKind::Session)
	} else {
		None
	}
}

/// Role of a compact message line, read from its head; `None` sends the line
/// to a full parse.
fn probe_role(line: &[u8]) -> Option<&str> {
	const KEY: &[u8] = b"\"message\":{\"role\":\"";
	let head = &line[..line.len().min(ROLE_PROBE_BYTES)];
	let start = memchr::memmem::find(head, KEY)? + KEY.len();
	let rest = &head[start..];
	let end = memchr::memchr(b'"', rest)?;
	std::str::from_utf8(&rest[..end]).ok()
}

/// Hands `out` the records of `roles` in the transcript at `path`, in order,
/// and returns its session id and working directory. An unparseable line, such
/// as a half-written last one, is skipped. Fails once `ct` is cancelled.
fn read_transcript(
	path: &str,
	roles: Roles,
	ct: &task::CancelToken,
	mut out: impl FnMut(Record<'_>),
) -> Result<Option<(String, String)>> {
	let unreadable = |err: io::Error| Error::from_reason(format!("{path}: {err}"));
	let mut reader = BufReader::with_capacity(READ_BYTES, File::open(path).map_err(unreadable)?);
	let mut header = None;
	let mut line = Vec::new();
	loop {
		ct.heartbeat()?;
		line.clear();
		line.shrink_to(LINE_BYTES);
		if reader.read_until(b'\n', &mut line).map_err(unreadable)? == 0 {
			return Ok(header);
		}
		match line_kind(&line) {
			Some(LineKind::Message) => {
				if probe_role(&line).is_some_and(|role| !roles.wants(role)) {
					continue;
				}
				if let Ok(text) = std::str::from_utf8(&line)
					&& let Ok(entry) = serde_json::from_str::<Line<'_>>(text)
				{
					push_message(entry, roles, &mut out);
				}
			},
			Some(LineKind::Session) if header.is_none() => {
				if let Ok(text) = std::str::from_utf8(&line)
					&& let Ok(Line { id: Str(Some(id)), cwd: Str(Some(cwd)), .. }) =
						serde_json::from_str(text)
				{
					header = Some((id.into_owned(), cwd.into_owned()));
				}
			},
			_ => {},
		}
	}
}

fn push_message<'a>(line: Line<'a>, roles: Roles, out: &mut impl FnMut(Record<'a>)) {
	let Some(message) = line.message else { return };
	let Some(role) = message.role.0.as_deref() else {
		return;
	};
	if !roles.wants(role) {
		return;
	}
	let at = line.timestamp.0.as_deref().map_or(0, parse_time);
	let entry = line.id.0;
	match role {
		"user" => {
			let text = trimmed(join_text(message.content));
			if !text.is_empty() {
				out(Record::Text(Utterance { role: TextRole::User, at, entry, text }));
			}
		},
		"assistant" => {
			let Content::Blocks(blocks) = message.content else {
				if let Content::Text(text) = message.content {
					let text = trimmed(text);
					if !text.is_empty() {
						out(Record::Text(Utterance { role: TextRole::Assistant, at, entry, text }));
					}
				}
				return;
			};
			let version = line.runtime.and_then(|runtime| runtime.version.0);
			let mut thinking = Vec::new();
			let mut replies = Vec::new();
			let mut calls = Vec::new();
			for block in blocks {
				match block.kind.0.as_deref() {
					Some("text") => replies.extend(block.text.0),
					Some("thinking") => thinking.extend(block.thinking.0),
					Some("toolCall") => {
						if let (Some(call_id), Some(tool)) = (block.id.0, block.name.0) {
							calls.push(ToolCall {
								call_id,
								entry: entry.clone(),
								at,
								tool,
								args: block.arguments,
								model: message.model.0.clone(),
								version: version.clone(),
							});
						}
					},
					_ => {},
				}
			}
			let thinking = trimmed(join(thinking, "\n\n"));
			if !thinking.is_empty() {
				out(Record::Text(Utterance {
					role: TextRole::Thinking,
					at,
					entry: entry.clone(),
					text: thinking,
				}));
			}
			let reply = trimmed(join(replies, "\n"));
			if !reply.is_empty() {
				out(Record::Text(Utterance { role: TextRole::Assistant, at, entry, text: reply }));
			}
			for call in calls {
				out(Record::Call(call));
			}
		},
		"toolResult" => {
			let Some(call_id) = message.tool_call_id.0 else {
				return;
			};
			out(Record::Outcome(Outcome {
				call_id,
				tool: message.tool_name.0,
				at,
				text: join_text(message.content),
				is_error: message.is_error == Some(true),
			}));
		},
		_ => {},
	}
}

/// `call` alone, without its result and the reasoning before it.
fn call_output(file: u32, call: &ToolCall<'_>) -> TranscriptCall {
	let mut args = call
		.args
		.and_then(|raw| serde_json::from_str::<Value>(raw.get()).ok())
		.unwrap_or_else(|| Value::Object(serde_json::Map::new()));
	cut_strings(&mut args);
	let mut args = args.to_string();
	args.shrink_to_fit();
	TranscriptCall {
		file,
		entry: call.entry.as_deref().map(str::to_owned),
		at: call.at as f64,
		call_id: call.call_id.to_string(),
		tool: call.tool.to_string(),
		args,
		result: None,
		result_chars: None,
		is_error: None,
		reasoning: None,
		model: call.model.as_deref().map(str::to_owned),
		version: call.version.as_deref().map(str::to_owned),
	}
}

fn record_output(record: &Record<'_>) -> TranscriptRecord {
	match record {
		Record::Text(text) => TranscriptRecord {
			entry:    text.entry.as_deref().map(str::to_owned),
			at:       text.at as f64,
			kind:     record.kind(),
			text:     Some(text.text.to_string()),
			tool:     None,
			call_id:  None,
			args:     None,
			is_error: None,
		},
		Record::Call(call) => TranscriptRecord {
			entry:    call.entry.as_deref().map(str::to_owned),
			at:       call.at as f64,
			kind:     record.kind(),
			text:     None,
			tool:     Some(call.tool.to_string()),
			call_id:  Some(call.call_id.to_string()),
			args:     Some(
				call
					.args
					.map_or_else(|| "{}".to_owned(), |raw| raw.get().to_owned()),
			),
			is_error: None,
		},
		Record::Outcome(outcome) => TranscriptRecord {
			entry:    None,
			at:       outcome.at as f64,
			kind:     record.kind(),
			text:     Some(outcome.text.to_string()),
			tool:     outcome.tool.as_deref().map(str::to_owned),
			call_id:  Some(outcome.call_id.to_string()),
			args:     None,
			is_error: Some(outcome.is_error),
		},
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Text helpers
// ─────────────────────────────────────────────────────────────────────────────

/// Unix milliseconds of an RFC 3339 timestamp; 0 when unparseable.
fn parse_time(text: &str) -> i64 {
	text
		.parse::<Timestamp>()
		.map_or(0, |at| at.as_millisecond())
}

/// `parts` joined by `separator`, borrowing a lone part.
fn join<'a>(mut parts: Vec<Cow<'a, str>>, separator: &str) -> Cow<'a, str> {
	match parts.len() {
		0 => Cow::Borrowed(""),
		1 => parts.pop().unwrap_or_default(),
		_ => Cow::Owned(parts.join(separator)),
	}
}

/// The text blocks of a message's content, joined by newlines; string content
/// is one block.
fn join_text(content: Content<'_>) -> Cow<'_, str> {
	match content {
		Content::Absent => Cow::Borrowed(""),
		Content::Text(text) => text,
		Content::Blocks(blocks) => join(
			blocks
				.into_iter()
				.filter(|block| block.kind.0.as_deref() == Some("text"))
				.filter_map(|block| block.text.0)
				.collect(),
			"\n",
		),
	}
}

fn trimmed(text: Cow<'_, str>) -> Cow<'_, str> {
	match text {
		Cow::Borrowed(text) => Cow::Borrowed(text.trim()),
		Cow::Owned(text) if text.trim().len() == text.len() => Cow::Owned(text),
		Cow::Owned(text) => Cow::Owned(text.trim().to_owned()),
	}
}

/// `text` with its middle cut when it holds more than `edge` characters at
/// each end plus the cut mark.
fn excerpt(text: &str, edge: usize) -> Cow<'_, str> {
	let cut_chars = CUT_MARK.chars().count();
	if text.len() <= edge * 2 + cut_chars {
		return Cow::Borrowed(text);
	}
	let (Some((head, _)), Some((tail, _))) =
		(text.char_indices().nth(edge), text.char_indices().nth_back(edge - 1))
	else {
		return Cow::Borrowed(text);
	};
	if tail <= head || text[head..tail].chars().nth(cut_chars).is_none() {
		return Cow::Borrowed(text);
	}
	Cow::Owned(format!("{}{CUT_MARK}{}", &text[..head], &text[tail..]))
}

/// The last `chars` characters of `text`, `…` marking a cut.
fn tail(text: &str, chars: usize) -> Cow<'_, str> {
	match text.char_indices().nth_back(chars - 1) {
		Some((start, _)) if start > 0 => Cow::Owned(format!("…{}", &text[start..])),
		_ => Cow::Borrowed(text),
	}
}

/// `value` with every string inside cut by [`excerpt`] at [`ARGUMENT_EDGE`].
fn cut_strings(value: &mut Value) {
	match value {
		Value::String(text) => {
			if let Cow::Owned(cut) = excerpt(text, ARGUMENT_EDGE) {
				*text = cut;
			}
		},
		Value::Array(items) => items.iter_mut().for_each(cut_strings),
		Value::Object(fields) => fields.values_mut().for_each(cut_strings),
		_ => {},
	}
}

/// `text` cut to [`SNIPPET_CHARS`] characters around `[start, end)`,
/// whitespace collapsed, `…` marking each cut.
fn snippet(text: &str, start: usize, end: usize) -> String {
	let from = text[..start]
		.char_indices()
		.nth_back(SNIPPET_CHARS - 1)
		.map_or(0, |(at, _)| at);
	let to = text[end..]
		.char_indices()
		.nth(SNIPPET_CHARS)
		.map_or(text.len(), |(at, _)| end + at);
	let body = text[from..to]
		.split_whitespace()
		.collect::<Vec<_>>()
		.join(" ");
	let lead = if from > 0 { "…" } else { "" };
	let trail = if to < text.len() { "…" } else { "" };
	format!("{lead}{body}{trail}")
}

// ─────────────────────────────────────────────────────────────────────────────
// Line shapes
// ─────────────────────────────────────────────────────────────────────────────

/// The fields of a `session` or `message` line scans read.
#[derive(Deserialize)]
struct Line<'a> {
	#[serde(default, borrow)]
	id:        Str<'a>,
	#[serde(default, borrow)]
	timestamp: Str<'a>,
	#[serde(default, borrow)]
	cwd:       Str<'a>,
	#[serde(default, borrow)]
	runtime:   Option<Runtime<'a>>,
	#[serde(default, borrow)]
	message:   Option<Message<'a>>,
}

#[derive(Deserialize)]
struct Runtime<'a> {
	#[serde(default, borrow)]
	version: Str<'a>,
}

#[derive(Deserialize)]
struct Message<'a> {
	#[serde(default, borrow)]
	role:         Str<'a>,
	#[serde(default, borrow)]
	content:      Content<'a>,
	#[serde(default, borrow)]
	model:        Str<'a>,
	#[serde(default, borrow, rename = "toolCallId")]
	tool_call_id: Str<'a>,
	#[serde(default, borrow, rename = "toolName")]
	tool_name:    Str<'a>,
	#[serde(default, rename = "isError")]
	is_error:     Option<bool>,
}

#[derive(Deserialize)]
struct Block<'a> {
	#[serde(default, borrow, rename = "type")]
	kind:      Str<'a>,
	#[serde(default, borrow)]
	text:      Str<'a>,
	#[serde(default, borrow)]
	thinking:  Str<'a>,
	#[serde(default, borrow)]
	id:        Str<'a>,
	#[serde(default, borrow)]
	name:      Str<'a>,
	#[serde(default, borrow)]
	arguments: Option<&'a RawValue>,
}

/// Message content: a string, or blocks.
#[derive(Default)]
enum Content<'a> {
	#[default]
	Absent,
	Text(Cow<'a, str>),
	Blocks(Vec<Block<'a>>),
}

impl<'de: 'a, 'a> Deserialize<'de> for Content<'a> {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
		struct ContentVisitor<'a>(PhantomData<&'a ()>);

		impl<'de: 'a, 'a> Visitor<'de> for ContentVisitor<'a> {
			type Value = Content<'a>;

			fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
				f.write_str("message content")
			}

			fn visit_borrowed_str<E>(self, text: &'de str) -> std::result::Result<Self::Value, E> {
				Ok(Content::Text(Cow::Borrowed(text)))
			}

			fn visit_str<E>(self, text: &str) -> std::result::Result<Self::Value, E> {
				Ok(Content::Text(Cow::Owned(text.to_owned())))
			}

			fn visit_string<E>(self, text: String) -> std::result::Result<Self::Value, E> {
				Ok(Content::Text(Cow::Owned(text)))
			}

			fn visit_seq<S: SeqAccess<'de>>(
				self,
				mut seq: S,
			) -> std::result::Result<Self::Value, S::Error> {
				let mut blocks = Vec::new();
				while let Some(block) = seq.next_element()? {
					blocks.push(block);
				}
				Ok(Content::Blocks(blocks))
			}

			fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
				Ok(Content::Absent)
			}

			fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
				Ok(Content::Absent)
			}
		}

		deserializer.deserialize_any(ContentVisitor(PhantomData))
	}
}

/// A string field read leniently: any other JSON value reads as absent, so one
/// odd field never drops its line.
#[derive(Default)]
struct Str<'a>(Option<Cow<'a, str>>);

impl<'de: 'a, 'a> Deserialize<'de> for Str<'a> {
	fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
		struct StrVisitor<'a>(PhantomData<&'a ()>);

		impl<'de: 'a, 'a> Visitor<'de> for StrVisitor<'a> {
			type Value = Str<'a>;

			fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
				f.write_str("any JSON value")
			}

			fn visit_borrowed_str<E>(self, text: &'de str) -> std::result::Result<Self::Value, E> {
				Ok(Str(Some(Cow::Borrowed(text))))
			}

			fn visit_str<E>(self, text: &str) -> std::result::Result<Self::Value, E> {
				Ok(Str(Some(Cow::Owned(text.to_owned()))))
			}

			fn visit_string<E>(self, text: String) -> std::result::Result<Self::Value, E> {
				Ok(Str(Some(Cow::Owned(text))))
			}

			fn visit_bool<E>(self, _: bool) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_i64<E>(self, _: i64) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_u64<E>(self, _: u64) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_f64<E>(self, _: f64) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
				Ok(Str(None))
			}

			fn visit_seq<S: SeqAccess<'de>>(
				self,
				mut seq: S,
			) -> std::result::Result<Self::Value, S::Error> {
				while seq.next_element::<IgnoredAny>()?.is_some() {}
				Ok(Str(None))
			}

			fn visit_map<M: MapAccess<'de>>(
				self,
				mut map: M,
			) -> std::result::Result<Self::Value, M::Error> {
				while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
				Ok(Str(None))
			}
		}

		deserializer.deserialize_any(StrVisitor(PhantomData))
	}
}
