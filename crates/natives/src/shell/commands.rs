//! Host-provided session commands for one shell run.
//!
//! JavaScript passes the names and one async handler; this module adapts the
//! handler to [`SessionCommandHandler`], which the shell calls for every
//! invocation of one of the names (see `omp_shell::commands`).
//!
//! # Bridge
//! - Every invocation is one handler round trip, awaited without blocking a
//!   thread; several may be in flight at once.
//! - A handler that throws, a promise that rejects, and a response that is not
//!   a [`ShellCommandResult`] fail the command with the reason on stderr.
//! - A call the shell abandons (a cancelled run) stops waiting; the promise's
//!   later settlement is ignored. The request's signal is aborted then, so the
//!   handler can stop the work without stopping a sibling command. A handler
//!   that has already replied is not cancelled when the shell later drops the
//!   finished task.
//! - The callback is held weakly, so an idle session never keeps the event loop
//!   alive: every call happens while a shell run's pending promise holds the
//!   loop open.

use std::{collections::HashMap, sync::Arc};

use napi::{
	Env, Status,
	bindgen_prelude::{Function, JsObjectValue, JsValue, Object, Promise, ToNapiValue, Unknown},
	sys,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use omp_shell::{
	SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
	SessionCommands,
};
use tokio_util::sync::CancellationToken;

/// One invocation of a host-provided session command in the embedded shell.
#[napi(object, object_from_js = false)]
pub struct ShellCommandRequest {
	/// Command name as invoked.
	pub name:           String,
	/// Arguments after the command name.
	pub argv:           Vec<String>,
	/// Shell working directory at invocation time.
	pub cwd:            String,
	/// UTF-8 stdin read to EOF, only when `argv` contains a bare `-`; empty
	/// otherwise.
	pub stdin:          String,
	/// Arguments that are job specs (`%1`, `%%`, `%name`) naming a job of the
	/// invoking shell that runs a program, mapped to that program's OS pid;
	/// absent when no argument is one.
	pub jobs:           Option<HashMap<String, u32>>,
	/// Whether the command runs in a background job (or a process it left):
	/// nobody waits on the call that started the job, so the handler must not
	/// prompt or tie the call to that run.
	pub background_job: bool,
	/// Aborted when this command is cancelled (a job stop, a child deadline,
	/// `timeout`) or abandoned before the handler replies. A reply is not a
	/// cancellation, even though the shell drops the finished task. Sibling
	/// commands keep their own.
	#[napi(ts_type = "AbortSignal")]
	pub signal:         CommandAbortSignal,
}

/// AbortSignal aborted when its command is cancelled before the handler
/// replies. Built on the JS thread as the request is handed to the handler.
pub struct CommandAbortSignal {
	cancel:  CancellationToken,
	/// Cancelled once the handler has replied, so a later task drop does not
	/// abort.
	replied: CancellationToken,
}

impl CommandAbortSignal {
	/// `replied` is cancelled by the bridge once the handler answers.
	fn arm(cancel: CancellationToken) -> (Self, CancellationToken) {
		let replied = CancellationToken::new();
		(Self { cancel, replied: replied.clone() }, replied)
	}
}

impl ToNapiValue for CommandAbortSignal {
	/// # Safety
	///
	/// `env` is the live env of the threadsafe callback converting this request.
	unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
		command_abort_signal(env, val.cancel, val.replied)
	}
}

/// `new AbortController()`, returning its signal. The signal aborts if
/// `cancel` fires before `replied`.
fn command_abort_signal(
	env: sys::napi_env,
	cancel: CancellationToken,
	replied: CancellationToken,
) -> napi::Result<sys::napi_value> {
	// `env` is the live env of the threadsafe callback converting this request.
	let global = Env::from_raw(env).get_global()?;
	let ctor: Function<(), Unknown> = global.get_named_property("AbortController")?;
	// `new AbortController()` returns an object.
	let controller = Object::from_raw(env, ctor.new_instance(())?.raw());
	let signal: Unknown = controller.get_named_property("signal")?;
	let abort: Function<(), Unknown> = controller.get_named_property("abort")?;
	let bound = abort.bind(controller)?;
	if cancel.is_cancelled() && !replied.is_cancelled() {
		bound.call(())?;
		return Ok(signal.raw());
	}
	if replied.is_cancelled() {
		return Ok(signal.raw());
	}
	let abort_later = bound
		.build_threadsafe_function::<()>()
		.weak::<true>()
		.build()?;
	napi::bindgen_prelude::spawn(async move {
		tokio::select! {
			biased;
			() = replied.cancelled() => {},
			() = cancel.cancelled() => {
				let _ = abort_later.call((), ThreadsafeFunctionCallMode::NonBlocking);
			},
		}
	});
	Ok(signal.raw())
}

/// Shell-composable response of a session command.
#[napi(object, object_to_js = false)]
pub struct ShellCommandResult {
	pub stdout:    String,
	pub stderr:    String,
	/// 0..=255
	pub exit_code: f64,
}

/// Weak, as the speech and filesystem handlers are; unhandled by the
/// callee, so the handler takes the request alone.
type ShellCommandHandler = ThreadsafeFunction<
	ShellCommandRequest,
	Promise<ShellCommandResult>,
	ShellCommandRequest,
	Status,
	false,
	true,
>;

/// Host-provided commands installed for one `Shell.run`.
#[napi(object, object_to_js = false)]
pub struct ShellCommands {
	/// Names resolvable as commands during this run.
	pub names:   Vec<String>,
	#[napi(ts_type = "(request: ShellCommandRequest) => Promise<ShellCommandResult>")]
	pub handler: ShellCommandHandler,
}

impl ShellCommands {
	/// The [`SessionCommands`] these names and this handler provide.
	pub fn into_commands(self) -> SessionCommands {
		SessionCommands::new(self.names, Arc::new(JsCommands { handler: Arc::new(self.handler) }))
	}
}

struct JsCommands {
	handler: Arc<ShellCommandHandler>,
}

impl SessionCommandHandler for JsCommands {
	fn call(
		&self,
		request: SessionCommandRequest,
		cancel: CancellationToken,
	) -> SessionCommandFuture {
		let handler = Arc::clone(&self.handler);
		Box::pin(async move {
			let SessionCommandRequest { name, argv, cwd, stdin, jobs, background_job } = request;
			let jobs = (!jobs.is_empty()).then(|| jobs.into_iter().collect());
			let (signal, replied) = CommandAbortSignal::arm(cancel);
			let outcome = async {
				let promise = handler
					.call_async_catch(ShellCommandRequest {
						name,
						argv,
						cwd,
						stdin,
						jobs,
						background_job,
						signal,
					})
					.await
					.map_err(|err| err.reason)?;
				let ShellCommandResult { stdout, stderr, exit_code } =
					promise.await.map_err(|err| err.reason)?;
				if !exit_code.is_finite() {
					return Err(format!("handler returned exit code {exit_code}; expected 0..=255"));
				}
				Ok(SessionCommandResult {
					stdout,
					stderr,
					exit_code: exit_code.clamp(0.0, 255.0) as i32,
				})
			}
			.await;
			// Answered. Dropping the finished task still cancels `cancel`; that
			// must not abort.
			replied.cancel();
			outcome
		})
	}
}
