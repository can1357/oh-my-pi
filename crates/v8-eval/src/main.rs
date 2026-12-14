mod allocator;

#[global_allocator]
static GLOBAL_ALLOCATOR: allocator::BoundedGlobalAllocator =
	allocator::BoundedGlobalAllocator::new();
mod bridge;
mod bridge_web;
mod crypto;
mod format;
mod icu_data;
mod modules;
mod protocol;
mod runtime;
mod sandbox;
mod state;
#[cfg(test)]
mod tests;
mod v8_util;
mod virtual_modules;
mod web_api;

use std::{
	env,
	io::{self, BufWriter},
	process::ExitCode,
	sync::{Arc, mpsc},
};

use crate::{
	protocol::{
		V8_PROTOCOL_VERSION, V8Inbound, V8Outbound, read_inbound_frame, write_outbound_frame,
	},
	runtime::{MAX_HEAP_MB, MIN_HEAP_MB, V8SandboxRuntime},
	state::RunControl,
};
const DEFAULT_MAX_HEAP_MB: u64 = 256;

struct CliArgs {
	max_heap_mb:      u64,
	#[cfg(windows)]
	sandboxed_worker: bool,
}

fn parse_cli_args() -> Result<CliArgs, String> {
	let mut max_heap_mb = DEFAULT_MAX_HEAP_MB;
	#[cfg(windows)]
	let mut sandboxed_worker = false;
	let mut args = env::args().skip(1);
	while let Some(arg) = args.next() {
		match arg.as_str() {
			"--max-heap-mb" => {
				let val = args
					.next()
					.ok_or_else(|| "--max-heap-mb requires an integer argument".to_string())?;
				max_heap_mb = val
					.parse::<u64>()
					.map_err(|_| format!("invalid --max-heap-mb value: {val}"))?;
			},
			#[cfg(windows)]
			"--sandboxed-worker" => {
				sandboxed_worker = true;
			},
			other => {
				return Err(format!("unknown argument: {other}"));
			},
		}
	}
	Ok(CliArgs {
		max_heap_mb: max_heap_mb.clamp(MIN_HEAP_MB, MAX_HEAP_MB),
		#[cfg(windows)]
		sandboxed_worker,
	})
}

/// Spawn the background stdin reader thread that triggers immediate V8
/// interruption on `Cancel`/`Close`/EOF while forwarding inbound frames.
fn spawn_stdin_reader(
	tracker: Arc<RunControl>,
) -> (mpsc::Receiver<V8Inbound>, mpsc::Receiver<String>) {
	let (tx, rx) = mpsc::sync_channel::<V8Inbound>(128);
	let (err_tx, err_rx) = mpsc::channel::<String>();

	std::thread::spawn(move || {
		let stdin = io::stdin();
		let mut reader = stdin.lock();
		let mut buf = Vec::new();
		loop {
			match read_inbound_frame(&mut reader, &mut buf) {
				Ok(Some(msg)) => {
					tracker.handle_async_inbound(&msg);
					let is_close = matches!(msg, V8Inbound::Close);
					let is_control = matches!(msg, V8Inbound::Cancel { .. } | V8Inbound::Close);
					let send_err = if is_control {
						matches!(tx.try_send(msg), Err(mpsc::TrySendError::Disconnected(_)))
					} else {
						tx.send(msg).is_err()
					};
					if send_err || is_close {
						break;
					}
				},
				Ok(None) => {
					tracker.terminate_on_eof();
					break;
				},
				Err(err) => {
					tracker.terminate_on_eof();
					let _ = err_tx.send(err);
					break;
				},
			}
		}
	});

	(rx, err_rx)
}

fn main() -> ExitCode {
	let cli = match parse_cli_args() {
		Ok(v) => v,
		Err(err) => {
			eprintln!("{err}");
			return ExitCode::FAILURE;
		},
	};
	let max_heap_mb = cli.max_heap_mb;

	#[cfg(windows)]
	if !cli.sandboxed_worker {
		return match sandbox::run_windows_appcontainer_broker(max_heap_mb) {
			Ok(0) => ExitCode::SUCCESS,
			Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
			Err(err) => {
				eprintln!("omp-v8-eval: Windows AppContainer broker failed: {err}");
				ExitCode::FAILURE
			},
		};
	}
	sandbox::close_inherited_fds();

	// Apply thread-inherited Linux Landlock + no_new_privs BEFORE initializing
	// the V8 platform so every V8 worker thread and the stdin thread inherit it.
	if let Err(err) = sandbox::apply_pre_init_sandbox() {
		eprintln!("omp-v8-eval: pre-init sandbox failed: {err}");
		return ExitCode::FAILURE;
	}

	let mut out_writer = BufWriter::new(io::stdout());
	let mut out_scratch = Vec::with_capacity(256);
	let mut runtime = match V8SandboxRuntime::new(
		max_heap_mb,
		Box::new(move |msg| write_outbound_frame(&mut out_writer, &mut out_scratch, &msg)),
	) {
		Ok(rt) => rt,
		Err(err) => {
			eprintln!("failed to initialize V8 runtime: {err}");
			return ExitCode::FAILURE;
		},
	};

	// Apply process-wide OS confinement (macOS Seatbelt, Linux seccomp-bpf +
	// rlimits, Windows JobObject/mitigations) before emitting `ready` or running
	// guest code. Fail closed if confinement cannot be established.
	if let Err(err) = sandbox::apply_os_sandbox() {
		eprintln!("omp-v8-eval: OS sandbox failed: {err}");
		return ExitCode::FAILURE;
	}

	let (rx, err_rx) = spawn_stdin_reader(runtime.tracker());
	runtime.emit_outbound(V8Outbound::Ready {
		protocol_version: V8_PROTOCOL_VERSION,
		sandboxed:        true,
	});

	while let Ok(msg) = rx.recv() {
		match msg {
			V8Inbound::Run(req) => {
				if runtime.run_cell(&req, &rx) {
					break;
				}
			},
			V8Inbound::Close => {
				runtime.emit_outbound(V8Outbound::Closed);
				return ExitCode::SUCCESS;
			},
			V8Inbound::ToolReply { .. } | V8Inbound::Cancel { .. } => {},
		}
	}

	if let Ok(err) = err_rx.try_recv() {
		eprintln!("{err}");
		return ExitCode::FAILURE;
	}

	ExitCode::SUCCESS
}
