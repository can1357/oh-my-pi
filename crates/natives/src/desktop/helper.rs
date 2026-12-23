//! The desktop helper: the desktop protocol of `PROTOCOL.md` over stdin and
//! stdout, for a Windows process driven from WSL.
//!
//! One process hosts every session it is asked for. Each session keeps the
//! same [`SessionCore`] the N-API addon uses, a dispatcher thread that runs
//! its requests one at a time, and a poller that reports changing screen,
//! control, Escape and capability state.

use std::{
	collections::HashMap,
	io::{self, BufRead, Write},
	sync::{
		Arc, Mutex,
		atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
	},
	thread,
	time::{Duration, Instant},
};

use flume::Sender;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

use super::{
	ParsedPointerOptions, Request, Response, SessionCore, Takeover,
	applications::ApplicationOpenOptions,
	backend::MouseButton,
	control::{self, OperationToken},
	cursor, hold_duration, keys, menus, read_screen_state, text_range,
	types::{
		AxQuery, AxSelectTextOptions, AxSnapshotOptions, CaptureCaps, CaptureRegion, DesktopCapture,
		DesktopControlState, DesktopDragResult, DesktopPoint, DesktopSessionOptions, DisplaySelector,
		HoldOptions, ScreenState, Target,
	},
};

const PROTOCOL: u32 = 1;
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const STATE_INTERVAL: Duration = Duration::from_millis(250);
const CAPABILITIES_INTERVAL: Duration = Duration::from_secs(1);
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(1);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(30);

/// One newline-delimited JSON message from the client.
#[derive(Deserialize)]
struct Inbound {
	#[serde(default)]
	v:       u32,
	op:      String,
	#[serde(default)]
	id:      Option<u64>,
	#[serde(default)]
	session: Option<u32>,
	#[serde(default)]
	method:  Option<String>,
	#[serde(default)]
	payload: Option<Value>,
	#[serde(default)]
	kind:    Option<String>,
}

/// Serializes every line this process writes.
#[derive(Clone)]
struct Output(Arc<Mutex<io::Stdout>>);

impl Output {
	fn new() -> Self {
		Self(Arc::new(Mutex::new(io::stdout())))
	}

	fn send(&self, message: &Value) {
		let mut out = self.0.lock().unwrap_or_else(|poison| poison.into_inner());
		let _ = serde_json::to_writer(&mut *out, message);
		let _ = out.write_all(b"\n");
		let _ = out.flush();
	}
}

/// Positional request arguments, in N-API order.
struct Args<'a>(&'a [Value]);

impl<'a> Args<'a> {
	fn new(payload: &'a Value) -> Self {
		Self(payload.as_array().map_or(&[], Vec::as_slice))
	}

	fn get(&self, index: usize) -> &'a Value {
		self.0.get(index).unwrap_or(&Value::Null)
	}

	fn arg<T: DeserializeOwned>(&self, index: usize, method: &str) -> CoreResult<T> {
		serde_json::from_value(self.get(index).clone()).map_err(|error| {
			DesktopError::invalid_target(format!("invalid argument {index} for {method}: {error}"))
		})
	}

	fn optional<T: DeserializeOwned>(&self, index: usize, method: &str) -> CoreResult<Option<T>> {
		if self.get(index).is_null() {
			Ok(None)
		} else {
			self.arg(index, method).map(Some)
		}
	}

	fn string(&self, index: usize, method: &str) -> CoreResult<String> {
		self.arg(index, method)
	}

	fn strings(&self, index: usize, method: &str) -> CoreResult<Vec<String>> {
		self.arg(index, method)
	}

	fn f64(&self, index: usize, method: &str) -> CoreResult<f64> {
		self.arg(index, method)
	}

	fn bool(&self, index: usize, method: &str) -> CoreResult<bool> {
		self.arg(index, method)
	}

	fn u32(&self, index: usize, method: &str) -> CoreResult<u32> {
		self.arg(index, method)
	}
}

/// Work the reader hands to a session's dispatcher.
enum Job {
	Create { id: u64, token: OperationToken },
	Request { id: u64, method: String, payload: Value, token: OperationToken },
	Close { id: u64, token: OperationToken },
}

/// State one session's dispatcher and poller share, and the last value each
/// notification kind reported.
struct SessionCache {
	running: AtomicBool,
	ready:   AtomicBool,
	busy:    AtomicBool,
	values:  Mutex<CacheValues>,
}

#[derive(Default)]
struct CacheValues {
	seq:             u64,
	escape_count:    u32,
	escape_epoch:    u64,
	screen:          Option<ScreenState>,
	control:         Option<bool>,
	capabilities:    Option<Value>,
	last_request_at: Option<Instant>,
}

impl Default for SessionCache {
	fn default() -> Self {
		Self {
			running: AtomicBool::new(true),
			ready:   AtomicBool::new(false),
			busy:    AtomicBool::new(false),
			values:  Mutex::new(CacheValues::default()),
		}
	}
}

impl SessionCache {
	fn lock(&self) -> std::sync::MutexGuard<'_, CacheValues> {
		self
			.values
			.lock()
			.unwrap_or_else(|poison| poison.into_inner())
	}

	fn escape_epoch(&self) -> u64 {
		self.lock().escape_epoch
	}

	fn forget_escape(&self, epoch: u64) {
		let mut values = self.lock();
		values.escape_epoch = epoch;
		values.escape_count = 0;
	}

	fn seed(
		&self,
		capabilities: Value,
		screen: ScreenState,
		control: bool,
		escape_count: u32,
		escape_epoch: u64,
	) {
		let mut values = self.lock();
		values.capabilities = Some(capabilities);
		values.screen = Some(screen);
		values.control = Some(control);
		values.escape_count = escape_count;
		values.escape_epoch = escape_epoch;
		values.last_request_at = Some(Instant::now());
		self.ready.store(true, Ordering::Release);
	}

	fn escape_notify(&self, out: &Output, session: u32, key: &str, count: u32, epoch: u64) {
		let payload = {
			let mut values = self.lock();
			if epoch < values.escape_epoch
				|| (epoch == values.escape_epoch && count == values.escape_count)
			{
				return;
			}
			values.escape_epoch = epoch;
			values.escape_count = count;
			values.seq += 1;
			let seq = values.seq;
			json!({"v":1,"op":"notify","kind":"escapeStop","session":session,"seq":seq,
				"payload":{"key":key,"count":count,"epoch":epoch}})
		};
		out.send(&payload);
	}

	fn screen_notify(&self, out: &Output, session: u32, screen: ScreenState) {
		let payload = {
			let mut values = self.lock();
			if values.screen == Some(screen) {
				return;
			}
			values.screen = Some(screen);
			values.seq += 1;
			let seq = values.seq;
			json!({"v":1,"op":"notify","kind":"screenState","session":session,"seq":seq,
				"payload":{"screenLocked":screen.locked,"displayAsleep":screen.display_asleep}})
		};
		out.send(&payload);
	}

	fn control_notify(&self, out: &Output, session: u32, active: bool) {
		let payload = {
			let mut values = self.lock();
			if values.control == Some(active) {
				return;
			}
			values.control = Some(active);
			values.seq += 1;
			let seq = values.seq;
			json!({"v":1,"op":"notify","kind":"controlState","session":session,"seq":seq,
				"payload":{"active":active}})
		};
		out.send(&payload);
	}

	fn capabilities_notify(&self, out: &Output, session: u32, capabilities: Value) {
		let payload = {
			let mut values = self.lock();
			if values.capabilities.as_ref() == Some(&capabilities) {
				return;
			}
			values.capabilities = Some(capabilities.clone());
			values.seq += 1;
			let seq = values.seq;
			json!({"v":1,"op":"notify","kind":"capabilities","session":session,"seq":seq,
				"payload":capabilities})
		};
		out.send(&payload);
	}

	fn note_request(&self) {
		self.lock().last_request_at = Some(Instant::now());
	}

	fn idle_for(&self) -> Duration {
		self
			.lock()
			.last_request_at
			.map_or(Duration::ZERO, |at| at.elapsed())
	}
}

/// A live session as the reader sees it.
#[derive(Clone)]
struct SessionHandle {
	core:           Arc<SessionCore>,
	tx:             Sender<Job>,
	key:            Option<String>,
	escape_counter: Arc<AtomicU32>,
	cache:          Arc<SessionCache>,
}

struct Host {
	sessions:  Mutex<HashMap<u32, SessionHandle>>,
	next:      AtomicU32,
	running:   Arc<AtomicBool>,
	heartbeat: Arc<AtomicU64>,
	started:   Instant,
	output:    Output,
}

/// Runs the helper over this process's stdin and stdout, returning its exit
/// code.
pub fn run_stdio() -> i32 {
	let host = Host {
		sessions:  Mutex::new(HashMap::new()),
		next:      AtomicU32::new(1),
		running:   Arc::new(AtomicBool::new(true)),
		heartbeat: Arc::new(AtomicU64::new(0)),
		started:   Instant::now(),
		output:    Output::new(),
	};
	host.output.send(&json!({
		"v":1,
		"op":"hello",
		"helperVersion":env!("CARGO_PKG_VERSION"),
		"protocol":PROTOCOL,
	}));
	let heartbeat = Arc::clone(&host.heartbeat);
	let running = Arc::clone(&host.running);
	let started = host.started;
	let _ = thread::Builder::new()
		.name("omp-desktop-helper-watchdog".to_string())
		.spawn(move || {
			loop {
				thread::sleep(WATCHDOG_INTERVAL);
				let now = started.elapsed().as_millis() as u64;
				let last = heartbeat.load(Ordering::Acquire);
				if !running.load(Ordering::Acquire)
					|| now.saturating_sub(last) > HEARTBEAT_TIMEOUT.as_millis() as u64
				{
					std::process::exit(0);
				}
			}
		});

	let stdin = io::stdin();
	let mut lines = stdin.lock().lines();
	while host.running.load(Ordering::Acquire) {
		let Some(Ok(line)) = lines.next() else { break };
		if line.is_empty() {
			continue;
		}
		host.note_activity();
		if line.len() > 64 * 1024 * 1024 {
			log::warn!("desktop helper ignored a message over 64 MiB");
			continue;
		}
		let message: Inbound = match serde_json::from_str(&line) {
			Ok(message) => message,
			Err(error) => {
				log::warn!("desktop helper ignored an unreadable message: {error}");
				continue;
			},
		};
		if message.v != PROTOCOL {
			log::warn!("desktop helper ignored a message with protocol {}", message.v);
			continue;
		}
		match message.op.as_str() {
			"request" => host.request(&message),
			"control" => host.control(&message),
			other => log::warn!("desktop helper ignored operation '{other}'"),
		}
	}

	host.running.store(false, Ordering::Release);
	0
}

impl Host {
	fn note_activity(&self) {
		self
			.heartbeat
			.store(self.started.elapsed().as_millis() as u64, Ordering::Release);
	}

	fn session(&self, id: Option<u32>) -> Option<SessionHandle> {
		let id = id?;
		self
			.sessions
			.lock()
			.unwrap_or_else(|poison| poison.into_inner())
			.get(&id)
			.cloned()
	}

	fn request(&self, message: &Inbound) {
		let Some(id) = message.id else { return };
		let Some(method) = message.method.as_deref() else {
			send_response(
				&self.output,
				id,
				Err(DesktopError::invalid_target("request names no method")),
			);
			return;
		};
		let payload = message.payload.clone().unwrap_or(Value::Null);
		match method {
			"sessionCreate" => self.create(id, &payload),
			"sessionClose" => {
				let Some(session) = message.session else {
					send_response(
						&self.output,
						id,
						Err(DesktopError::invalid_target("sessionClose names no session")),
					);
					return;
				};
				let handle = self
					.sessions
					.lock()
					.unwrap_or_else(|poison| poison.into_inner())
					.remove(&session);
				let Some(handle) = handle else {
					send_response(&self.output, id, Err(DesktopError::closed()));
					return;
				};
				let token = handle.core.cancellation.token();
				if handle.tx.send(Job::Close { id, token }).is_err() {
					send_response(&self.output, id, Err(DesktopError::closed()));
				}
			},
			_ => {
				let Some(session) = message.session else {
					send_response(
						&self.output,
						id,
						Err(DesktopError::invalid_target("request names no session")),
					);
					return;
				};
				let Some(handle) = self.session(Some(session)) else {
					send_response(&self.output, id, Err(DesktopError::closed()));
					return;
				};
				let token = handle.core.cancellation.token();
				let job = Job::Request { id, method: method.to_string(), payload, token };
				if handle.tx.send(job).is_err() {
					send_response(&self.output, id, Err(DesktopError::closed()));
				}
			},
		}
	}

	fn create(&self, id: u64, payload: &Value) {
		let args = Args::new(payload);
		let options: DesktopSessionOptions = match args.optional(0, "sessionCreate") {
			Ok(options) => options.unwrap_or_default(),
			Err(error) => {
				send_response(&self.output, id, Err(error));
				return;
			},
		};
		let key = options.escape_stop_key.clone();
		let escape_counter = control::escape_stop_counter(key.as_deref());
		let core = SessionCore::new(
			DisplaySelector::parse(options.display.clone()),
			Arc::clone(&escape_counter),
			options.agent_id.as_deref().map(Arc::from),
		);
		core
			.agent_cursor
			.store(options.agent_cursor != Some(false), Ordering::Release);

		let session = self.next.fetch_add(1, Ordering::AcqRel);
		let (tx, rx) = flume::unbounded();
		let cache = Arc::new(SessionCache::default());
		let handle = SessionHandle {
			core: Arc::clone(&core),
			tx: tx.clone(),
			key: key.clone(),
			escape_counter,
			cache: Arc::clone(&cache),
		};
		self
			.sessions
			.lock()
			.unwrap_or_else(|poison| poison.into_inner())
			.insert(session, handle);

		spawn_dispatcher(session, core.clone(), rx, Arc::clone(&cache), self.output.clone());
		spawn_poller(
			session,
			core.clone(),
			Arc::clone(&cache),
			self.output.clone(),
			key.clone().unwrap_or_default(),
		);

		let token = core.cancellation.token();
		if tx.send(Job::Create { id, token }).is_err() {
			send_response(&self.output, id, Err(DesktopError::closed()));
		}
	}

	fn control(&self, message: &Inbound) {
		let Some(kind) = message.kind.as_deref() else {
			return;
		};
		let payload = message.payload.clone().unwrap_or(Value::Null);
		match kind {
			"cancel" => {
				if let Some(handle) = self.session(message.session) {
					handle.core.viewer_grant.clear();
					handle.core.cancellation.cancel();
				}
			},
			"setDeadline" => {
				let remaining = payload
					.get("remainingMs")
					.and_then(Value::as_f64)
					.unwrap_or(0.0);
				if let Some(handle) = self.session(message.session) {
					handle
						.core
						.cancellation
						.set_deadline(deadline_after(remaining));
				}
			},
			"heartbeat" => {
				self.note_activity();
			},
			"escapeForget" => {
				let key = payload.get("key").and_then(Value::as_str);
				let epoch = payload.get("epoch").and_then(Value::as_u64).unwrap_or(0);
				if let Some(key) = key {
					control::forget_escape_stops(key);
				}
				if let Some(handle) = self.session(message.session)
					&& handle.key.as_deref() == key
				{
					handle.escape_counter.store(0, Ordering::Release);
					handle.cache.forget_escape(epoch);
				}
			},
			"shutdown" => self.running.store(false, Ordering::Release),
			other => log::warn!("desktop helper ignored control '{other}'"),
		}
	}
}

fn deadline_after(remaining_ms: f64) -> Option<Instant> {
	Duration::try_from_secs_f64(remaining_ms.max(0.0) / 1000.0)
		.ok()
		.and_then(|remaining| Instant::now().checked_add(remaining))
}

fn spawn_dispatcher(
	session: u32,
	core: Arc<SessionCore>,
	rx: flume::Receiver<Job>,
	cache: Arc<SessionCache>,
	output: Output,
) {
	let _ = thread::Builder::new()
		.name(format!("omp-desktop-helper-{session}"))
		.spawn(move || {
			while cache.running.load(Ordering::Acquire) {
				let Ok(job) = rx.recv() else { break };
				match job {
					Job::Create { id, token } => {
						cache.busy.store(true, Ordering::Release);
						cache.note_request();
						let result = core
							.call(token, |reply| Request::Capabilities { reply })
							.and_then(|response| match response {
								Response::Capabilities(capabilities) => Ok(capabilities),
								_ => Err(DesktopError::internal("unexpected desktop worker response")),
							});
						match result {
							Ok(capabilities) => {
								let screen = read_screen_state(&core.selector);
								let control = core.cancellation.control_active();
								let escape = core.cancellation.escape_stops();
								let epoch = cache.escape_epoch();
								let encoded = match to_value(&capabilities) {
									Ok(encoded) => encoded,
									Err(error) => {
										cache.busy.store(false, Ordering::Release);
										send_response(&output, id, Err(error));
										continue;
									},
								};
								cache.seed(encoded.clone(), screen, control, escape, epoch);
								cache.busy.store(false, Ordering::Release);
								send_response(
									&output,
									id,
									Ok(json!({
										"sessionId":session,
										"capabilities":encoded,
										"screenState":{"screenLocked":screen.locked,"displayAsleep":screen.display_asleep},
										"controlState":{"active":control},
										"escapeStops":escape,
									})),
								);
							},
							Err(error) => {
								cache.busy.store(false, Ordering::Release);
								send_response(&output, id, Err(error));
							},
						}
					},
					Job::Request { id, method, payload, token } => {
						if let Err(error) = token.check() {
							send_response(&output, id, Err(error));
							continue;
						}
						cache.busy.store(true, Ordering::Release);
						cache.note_request();
						let result = execute(&core, session, id, &method, &payload, token);
						cache.busy.store(false, Ordering::Release);
						send_response(&output, id, result);
						if let Some(capabilities) = core.capabilities.lock().clone()
							&& let Ok(encoded) = to_value(&capabilities)
						{
							cache.capabilities_notify(&output, session, encoded);
						}
					},
					Job::Close { id, token } => {
						drop(token);
						let result = core.close();
						cleanup_captures(session);
						send_response(&output, id, result.map(|()| Value::Null));
						cache.running.store(false, Ordering::Release);
						break;
					},
				}
			}
			cache.running.store(false, Ordering::Release);
		});
}

fn spawn_poller(
	session: u32,
	core: Arc<SessionCore>,
	cache: Arc<SessionCache>,
	output: Output,
	key: String,
) {
	let _ = thread::Builder::new()
		.name(format!("omp-desktop-helper-poll-{session}"))
		.spawn(move || {
			let mut last_state = Instant::now();
			let mut last_capabilities = Instant::now();
			while cache.running.load(Ordering::Acquire) {
				thread::sleep(POLL_INTERVAL);
				if !cache.running.load(Ordering::Acquire) {
					break;
				}
				if !cache.ready.load(Ordering::Acquire) {
					continue;
				}
				let epoch = cache.escape_epoch();
				cache.escape_notify(&output, session, &key, core.cancellation.escape_stops(), epoch);
				let now = Instant::now();
				if now.duration_since(last_state) >= STATE_INTERVAL {
					last_state = now;
					cache.screen_notify(&output, session, read_screen_state(&core.selector));
					cache.control_notify(&output, session, core.cancellation.control_active());
				}
				if now.duration_since(last_capabilities) >= CAPABILITIES_INTERVAL
					&& cache.idle_for() >= CAPABILITIES_INTERVAL
					&& !cache.busy.load(Ordering::Acquire)
					&& let Some(capabilities) = core.capabilities.lock().clone()
					&& let Ok(encoded) = to_value(&capabilities)
				{
					last_capabilities = now;
					cache.capabilities_notify(&output, session, encoded);
				}
			}
		});
}

fn execute(
	core: &Arc<SessionCore>,
	session: u32,
	id: u64,
	method: &str,
	payload: &Value,
	token: OperationToken,
) -> CoreResult<Value> {
	use super::backend::ElementInput;

	let args = Args::new(payload);
	let run = |make: Box<dyn FnOnce(super::Reply) -> Request>| -> CoreResult<Value> {
		let response = core.call(token.clone(), |reply| make(reply))?;
		payload_of(response, session, id)
	};

	match method {
		"capabilities" => run(Box::new(|reply| Request::Capabilities { reply })),
		"screenState" => to_value(read_screen_state(&core.selector)),
		"escapeStops" => Ok(json!(core.cancellation.escape_stops())),
		"holdDisplayUntilReleased" => {
			core.display_awake.hold_until_released();
			Ok(Value::Null)
		},
		"releaseDisplayAwake" => {
			core.display_awake.release_turn();
			Ok(Value::Null)
		},
		"acquireControl" => {
			token.check()?;
			if core.lifecycle.lock().closed {
				return Err(DesktopError::closed());
			}
			core.cancellation.acquire_control(&token)?;
			if let Err(error) = token.check() {
				core.cancellation.release_control();
				return Err(error);
			}
			to_value(DesktopControlState { active: core.cancellation.control_active() })
		},
		"releaseControl" => {
			core.viewer_grant.clear();
			core.cancellation.release_control();
			Ok(Value::Null)
		},
		"controlState" => {
			to_value(DesktopControlState { active: core.cancellation.control_active() })
		},
		"retire" => {
			core.viewer_grant.clear();
			core.cancellation.retire();
			Ok(Value::Null)
		},
		"setRunDeadline" => {
			let remaining = args.f64(0, method)?;
			core.cancellation.set_deadline(deadline_after(remaining));
			Ok(Value::Null)
		},
		"setAgentCursorAppearance" => {
			let dark = args.bool(0, method)?;
			let palette = args.u32(1, method)?;
			let appearance = cursor::Appearance::new(dark, palette).ok_or_else(|| {
				DesktopError::invalid_target(format!("unknown agent cursor palette {palette}"))
			})?;
			*core.cursor_state.appearance.lock() = appearance;
			Ok(Value::Null)
		},
		"cancel" => {
			core.viewer_grant.clear();
			core.cancellation.cancel();
			Ok(Value::Null)
		},
		"listDisplays" => run(Box::new(|reply| Request::ListDisplays { reply })),
		"listWindows" => run(Box::new(|reply| Request::ListWindows { reply })),
		"listApplications" => {
			let options = args.optional(0, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::ListApplications { options, reply }))
		},
		"openApplication" => {
			let id = args.string(0, method)?;
			let options: ApplicationOpenOptions = args.optional(1, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::OpenApplication { id, options, reply }))
		},
		"observe" => {
			let target = Target::parse(&args.string(0, method)?);
			let caps: CaptureCaps = args.optional(1, method)?.unwrap_or_default();
			let options: AxSnapshotOptions = args.optional(2, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::Observe { target, caps, options, reply }))
		},
		"menuItems" => {
			let target = Target::parse(&args.string(0, method)?);
			let path: Vec<String> = args.optional(1, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::MenuItems { target, path, tree_limit: None, reply }))
		},
		"menuTree" => {
			let target = Target::parse(&args.string(0, method)?);
			let path = args.strings(1, method)?;
			let limit = args.u32(2, method)?;
			run(Box::new(move |reply| Request::MenuItems {
				target,
				path,
				tree_limit: Some(limit),
				reply,
			}))
		},
		"menuSelect" => {
			let target = Target::parse(&args.string(0, method)?);
			let path = args.strings(1, method)?;
			run(Box::new(move |reply| Request::MenuSelect { target, path, reply }))
		},
		"bringToCurrentSpace" => {
			let id = args.string(0, method)?;
			run(Box::new(move |reply| Request::BringToCurrentSpace { id, reply }))
		},
		"holdKeys" => {
			let target = Target::parse(&args.string(0, method)?);
			let held = keys::parse_keys(&args.strings(1, method)?)?;
			if held.is_empty() {
				return Err(DesktopError::invalid_key("holdKeys requires at least one key"));
			}
			let options: HoldOptions = args.arg(2, method)?;
			let duration = hold_duration(options.duration)?;
			let takeover = Takeover::new(options.takeover, options.return_focus);
			run(Box::new(move |reply| Request::HoldKeys {
				target,
				keys: held,
				duration,
				takeover,
				reply,
			}))
		},
		"holdMouse" => {
			let target = Target::parse(&args.string(0, method)?);
			let x = args.f64(1, method)?;
			let y = args.f64(2, method)?;
			let options: HoldOptions = args.arg(3, method)?;
			let duration = hold_duration(options.duration)?;
			let button = MouseButton::parse(options.button.as_deref())?;
			let held = keys::parse_keys(options.keys.as_deref().unwrap_or_default())?;
			let takeover = Takeover::new(options.takeover, options.return_focus);
			let refuse_menu = options.refuse_menu == Some(true);
			run(Box::new(move |reply| Request::HoldMouse {
				target,
				x,
				y,
				button,
				keys: held,
				duration,
				takeover,
				refuse_menu,
				reply,
			}))
		},
		"capture" => {
			let target = Target::parse(&args.string(0, method)?);
			let caps: CaptureCaps = args.optional(1, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::Capture { target, caps, reply }))
		},
		"captureRegion" => {
			let target = Target::parse(&args.string(0, method)?);
			let region: CaptureRegion = args.arg(1, method)?;
			let caps: CaptureCaps = args.optional(2, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::CaptureRegion { target, region, caps, reply }))
		},
		"click" => {
			let target = Target::parse(&args.string(0, method)?);
			let x = args.f64(1, method)?;
			let y = args.f64(2, method)?;
			let options = ParsedPointerOptions::parse(args.optional(3, method)?)?;
			run(Box::new(move |reply| Request::Click { target, x, y, options, reply }))
		},
		"moveMouse" => {
			let target = Target::parse(&args.string(0, method)?);
			let x = args.f64(1, method)?;
			let y = args.f64(2, method)?;
			let takeover = ParsedPointerOptions::parse(args.optional(3, method)?)?.takeover;
			run(Box::new(move |reply| Request::MoveMouse { target, x, y, takeover, reply }))
		},
		"drag" => {
			let target = Target::parse(&args.string(0, method)?);
			let points: Vec<DesktopPoint> = args.arg(1, method)?;
			let options = ParsedPointerOptions::parse(args.optional(2, method)?)?;
			if options.menu.is_some() {
				return Err(DesktopError::invalid_target(
					"menu chooses an item of the menu a click opens; drags take no menu",
				));
			}
			let path = points.into_iter().map(|point| (point.x, point.y)).collect();
			let response = core.call(token.clone(), move |reply| Request::Drag {
				target,
				path,
				options,
				reply,
			})?;
			match response {
				Response::TextSelection(selection) => to_value(DesktopDragResult {
					selection:    Some(selection),
					focus_return: None,
					note:         None,
				}),
				Response::Dragged { note, focus_return } => {
					to_value(DesktopDragResult { selection: None, focus_return, note })
				},
				_ => Err(DesktopError::internal("unexpected desktop worker response")),
			}
		},
		"scroll" => {
			let target = Target::parse(&args.string(0, method)?);
			let x = args.f64(1, method)?;
			let y = args.f64(2, method)?;
			let dx = args.f64(3, method)?;
			let dy = args.f64(4, method)?;
			let takeover = ParsedPointerOptions::parse(args.optional(5, method)?)?.takeover;
			run(Box::new(move |reply| Request::Scroll { target, x, y, dx, dy, takeover, reply }))
		},
		"typeText" => {
			let target = Target::parse(&args.string(0, method)?);
			let text = args.string(1, method)?;
			let takeover = ParsedPointerOptions::parse(args.optional(2, method)?)?.takeover;
			run(Box::new(move |reply| Request::TypeText { target, text, takeover, reply }))
		},
		"keyChord" => {
			let target = Target::parse(&args.string(0, method)?);
			let chord = keys::parse_keys(&args.strings(1, method)?)?;
			let takeover = ParsedPointerOptions::parse(args.optional(2, method)?)?.takeover;
			run(Box::new(move |reply| Request::KeyChord { target, keys: chord, takeover, reply }))
		},
		"raiseWindow" => {
			let id = args.string(0, method)?;
			run(Box::new(move |reply| Request::RaiseWindow { id, reply }))
		},
		"axSnapshot" => {
			let target = Target::parse(&args.string(0, method)?);
			let options: AxSnapshotOptions = args.optional(1, method)?.unwrap_or_default();
			run(Box::new(move |reply| Request::AxSnapshot { target, options, reply }))
		},
		"axFind" => {
			let target = Target::parse(&args.string(0, method)?);
			let query: AxQuery = args.arg(1, method)?;
			run(Box::new(move |reply| Request::AxQuery { target, query, reply }))
		},
		"axElementAt" => {
			let target = Target::parse(&args.string(0, method)?);
			let x = args.f64(1, method)?;
			let y = args.f64(2, method)?;
			run(Box::new(move |reply| Request::AxElementAt { target, x, y, reply }))
		},
		"axFocused" => run(Box::new(|reply| Request::AxFocused { reply })),
		"axNode" => {
			let reference = args.string(0, method)?;
			run(Box::new(move |reply| Request::AxNode { reference, reply }))
		},
		"axAttributes" => {
			let reference = args.string(0, method)?;
			run(Box::new(move |reply| Request::AxAttributes { reference, reply }))
		},
		"axChildren" => {
			let reference = args.string(0, method)?;
			run(Box::new(move |reply| Request::AxChildren { reference, reply }))
		},
		"axParent" => {
			let reference = args.string(0, method)?;
			run(Box::new(move |reply| Request::AxParent { reference, reply }))
		},
		"axPerform" => {
			let reference = args.string(0, method)?;
			let action = args.string(1, method)?;
			let menu: Option<Vec<String>> = args.optional(2, method)?;
			if let Some(path) = &menu {
				menus::validate_path(path, false)?;
			}
			run(Box::new(move |reply| Request::AxPerform { reference, action, menu, reply }))
		},
		"axSetValue" => {
			let reference = args.string(0, method)?;
			let value = args.string(1, method)?;
			run(Box::new(move |reply| Request::AxSetValue { reference, value, reply }))
		},
		"axSelectText" => {
			let reference = args.string(0, method)?;
			let text = args.string(1, method)?;
			let options: AxSelectTextOptions = args.optional(2, method)?.unwrap_or_default();
			let request = text_range::TextSelectRequest {
				text,
				prefix: options.prefix.unwrap_or_default(),
				suffix: options.suffix.unwrap_or_default(),
				part: text_range::SelectPart::parse(options.select.as_deref())?,
			};
			run(Box::new(move |reply| Request::AxSelectText { reference, request, reply }))
		},
		"axFocus" => {
			let reference = args.string(0, method)?;
			run(Box::new(move |reply| Request::AxFocus { reference, reply }))
		},
		"axClick" => {
			let reference = args.string(0, method)?;
			let options = ParsedPointerOptions::parse(args.optional(1, method)?)?;
			run(Box::new(move |reply| Request::AxClick { reference, options, reply }))
		},
		"axType" => {
			let reference = args.string(0, method)?;
			let text = args.string(1, method)?;
			let takeover = ParsedPointerOptions::parse(args.optional(2, method)?)?.takeover;
			run(Box::new(move |reply| Request::AxInput {
				reference,
				input: ElementInput::Text(text),
				takeover,
				reply,
			}))
		},
		"axKeyChord" => {
			let reference = args.string(0, method)?;
			let chord = keys::parse_keys(&args.strings(1, method)?)?;
			let takeover = ParsedPointerOptions::parse(args.optional(2, method)?)?.takeover;
			run(Box::new(move |reply| Request::AxInput {
				reference,
				input: ElementInput::Chord(chord),
				takeover,
				reply,
			}))
		},
		"close" => {
			core.close()?;
			Ok(Value::Null)
		},
		"features" | "canvasBasis" | "canvas" | "presentCanvas" | "dismissCanvas" | "feedRead"
		| "feedValidate" | "gesture" | "paste" | "viewer" | "systemAudio" | "axDelta" => {
			Err(extension_unsupported(method))
		},
		other => Err(extension_unsupported(other)),
	}
}

fn extension_unsupported(method: &str) -> DesktopError {
	DesktopError::unsupported(format!("the desktop helper does not support method '{method}'"))
}

/// The JSON value each N-API method returns for `response`.
fn payload_of(response: Response, session: u32, id: u64) -> CoreResult<Value> {
	match response {
		Response::Capabilities(value) => to_value(value),
		Response::Displays(value) => to_value(value),
		Response::Windows(value) => to_value(value),
		Response::Applications(value) => to_value(value),
		Response::OpenedApplication(value) => to_value(value),
		Response::MenuItems(value) => to_value(value),
		Response::Snapshot(value) => to_value(value),
		Response::Input(value) => to_value(value),
		Response::Typed(value) => to_value(value),
		Response::Nodes(value) => to_value(value),
		Response::Found(value) => to_value(value),
		Response::Node(value) => to_value(value),
		Response::Attributes(value) => to_value(value),
		Response::TextSelection(value) => to_value(value),
		Response::Unit => Ok(Value::Null),
		Response::Capture(capture) => capture_payload(capture, session, id),
		Response::Observation(observation) => {
			let capture = capture_payload(observation.capture, session, id)?;
			let accessibility = to_value(observation.accessibility)?;
			Ok(json!({"capture":capture,"accessibility":accessibility}))
		},
		Response::Dragged { note, focus_return } => {
			to_value(DesktopDragResult { selection: None, focus_return, note })
		},
		Response::Features(_)
		| Response::CanvasBasis(_)
		| Response::Canvas(_)
		| Response::RawFrame(_)
		| Response::Gesture(_)
		| Response::AxDelta(_)
		| Response::Paste(_)
		| Response::ViewerBinding(_) => Err(DesktopError::internal("unexpected desktop worker response")),
	}
}

fn capture_payload(capture: DesktopCapture, session: u32, id: u64) -> CoreResult<Value> {
	let directory = std::env::temp_dir().join("omp-desktop-helper");
	std::fs::create_dir_all(&directory).map_err(|error| {
		DesktopError::internal(format!("failed to create the desktop helper temp directory: {error}"))
	})?;
	let path = directory.join(format!("{session}-{id}.png"));
	std::fs::write(&path, capture.data.as_ref()).map_err(|error| {
		DesktopError::internal(format!("failed to write a desktop capture: {error}"))
	})?;
	let mut value = to_value(capture)?;
	if let Value::Object(object) = &mut value {
		object.insert("dataPath".to_string(), Value::String(path.to_string_lossy().into_owned()));
	}
	Ok(value)
}

fn cleanup_captures(session: u32) {
	let directory = std::env::temp_dir().join("omp-desktop-helper");
	let Ok(entries) = std::fs::read_dir(&directory) else {
		return;
	};
	let prefix = format!("{session}-");
	for entry in entries.flatten() {
		let name = entry.file_name();
		let Some(name) = name.to_str() else {
			continue;
		};
		if !name.starts_with(&prefix) || !name.ends_with(".png") {
			continue;
		}
		let _ = std::fs::remove_file(entry.path());
	}
}

fn to_value<T: serde::Serialize>(value: T) -> CoreResult<Value> {
	serde_json::to_value(value).map_err(|error| {
		DesktopError::internal(format!("failed to encode a desktop helper value: {error}"))
	})
}

fn send_response(output: &Output, id: u64, result: CoreResult<Value>) {
	let message = match result {
		Ok(payload) => json!({"v":1,"id":id,"op":"response","ok":true,"payload":payload}),
		Err(error) => json!({
			"v":1,
			"id":id,
			"op":"response",
			"ok":false,
			"error":{"code":error.code.as_str(),"message":error.message},
		}),
	};
	output.send(&message);
}

use super::error::{CoreResult, DesktopError};
