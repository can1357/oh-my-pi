//! Spawn-to-exit latency of `python3` commands, fresh interpreter against a
//! warm spare (`src/sys/spawn/unix/warm.rs`).
//!
//! - `cold`: every spawn starts the interpreter (`warm_python` off).
//! - `warm`: an untimed [`GAP`] between spawns lets the next spare finish
//!   starting, as the seconds between an agent's tool calls do.
//! - `back_to_back`: no gap; a spawn that finds the next spare still starting
//!   starts the interpreter itself.
//!
//! Workloads: an empty program, the imports a typical one-liner makes (all
//! preloaded by a spare), and a module no spare preloads (`asyncio`), whose
//! import every run still pays. Stdout is pumped into an engine file, as the
//! bash tool captures it. Needs `python3` (3.10+) on `PATH`.
//!
//! Run: `cargo bench -p omp-shell --bench warm_python`.
//! Reports median and p99 after untimed warmup, like the engine benches.

#[cfg(unix)]
#[path = "common/statistics.rs"]
mod statistics;

#[cfg(unix)]
mod unix {
	use std::{
		io,
		os::unix::ffi::OsStringExt as _,
		sync::Arc,
		task::{Context, Poll, Wake, Waker},
		thread,
		time::{Duration, Instant},
	};

	use bstr::{BString, ByteSlice};
	use omp_shell::{
		bash::{
			CmdTag, EnvView, ExitStatus, ExtProc, File, FileKind, JobId, OsHandle, PgroupSpec, RunId,
			SigSet, SpawnSpec, StdioSpec, Vpid,
		},
		sys::{NativeSpawner, SpawnConfig},
	};

	use crate::statistics::quantiles;

	const WARMUP: usize = 3;
	const ITERS: usize = 60;
	/// Long enough for a spare to finish starting.
	const GAP: Duration = Duration::from_millis(250);

	struct Unpark(thread::Thread);

	impl Wake for Unpark {
		fn wake(self: Arc<Self>) {
			self.0.unpark();
		}
	}

	fn wait(mut p: Box<dyn ExtProc>) -> ExitStatus {
		let waker = Waker::from(Arc::new(Unpark(thread::current())));
		let mut cx = Context::from_waker(&waker);
		loop {
			if let Poll::Ready(s) = p.poll_wait(&mut cx) {
				return s;
			}
			thread::park();
		}
	}

	/// Discards writes; no OS handle, so the spawner pumps.
	struct Sink;

	impl File for Sink {
		fn poll_read(&mut self, _: &mut Context<'_>, _: &mut [u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Ok(0))
		}

		fn poll_write(&mut self, _: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
			Poll::Ready(Ok(buf.len()))
		}

		fn poll_flush(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
			Poll::Ready(Ok(()))
		}

		fn seek(&mut self, _: io::SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		fn kind(&self) -> FileKind {
			FileKind::Pipe
		}

		fn os_handle(&self) -> Option<OsHandle> {
			None
		}

		fn dup(&self) -> io::Result<Box<dyn File>> {
			Ok(Box::new(Self))
		}
	}

	/// `python3` from `PATH`.
	fn python() -> Option<BString> {
		let path = std::env::var_os("PATH")?;
		std::env::split_paths(&path)
			.map(|dir| dir.join("python3"))
			.find(|candidate| candidate.is_file())
			.map(|found| found.into_os_string().into_vec().into())
	}

	fn spec<'a>(argv: &'a [BString], env: &'a EnvView) -> SpawnSpec<'a> {
		SpawnSpec {
			path: argv[0].as_bstr(),
			argv,
			env,
			cwd: b"/".as_bstr(),
			stdio: [StdioSpec::Null, StdioSpec::File(Box::new(Sink)), StdioSpec::Null],
			extra_fds: Vec::new(),
			pgroup: PgroupSpec::New(JobId(1)),
			tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
			vpid: Vpid(Vpid::BASE),
			umask: omp_builtins::read_process_umask().expect("read process umask"),
			sigmask_ign: SigSet::EMPTY,
			rlimits: &[],
			lineage: omp_shell::bash::Lineage::default(),
			redirs: None,
			ctty: None,
		}
	}

	/// Time `ITERS` spawns of `argv`, `gap` apart (untimed).
	fn measure(name: &str, spawner: &NativeSpawner, argv: &[BString], env: &EnvView, gap: Duration) {
		let run = || {
			let status = wait(spawner.spawn(spec(argv, env)).unwrap());
			assert_eq!(status, ExitStatus::Exited(0), "{name}");
		};
		for _ in 0..WARMUP {
			run();
			thread::sleep(gap);
		}
		let mut samples = Vec::with_capacity(ITERS);
		for _ in 0..ITERS {
			let start = Instant::now();
			run();
			samples.push(start.elapsed());
			thread::sleep(gap);
		}
		let (median, p99) = quantiles(&mut samples);
		println!("{name}: median {median:?}, p99 {p99:?} over {ITERS} iterations");
	}

	pub fn run() {
		let Some(python) = python() else {
			println!("skipped: no python3 on PATH");
			return;
		};
		let env = EnvView::new(
			["PATH", "HOME"]
				.into_iter()
				.filter_map(|name| Some((name.into(), std::env::var_os(name)?.into_vec().into())))
				.collect(),
		);
		let cold = NativeSpawner::default();
		let warm = NativeSpawner::new(SpawnConfig { warm_python: true, ..SpawnConfig::default() });
		for (workload, code) in [
			("pass", "pass"),
			("stdlib", "import json, re, subprocess, pathlib, argparse, dataclasses, datetime"),
			("asyncio", "import asyncio"),
		] {
			let argv = [python.clone(), "-c".into(), code.into()];
			measure(&format!("cold {workload}"), &cold, &argv, &env, Duration::ZERO);
			measure(&format!("warm {workload}"), &warm, &argv, &env, GAP);
			measure(&format!("back_to_back {workload}"), &warm, &argv, &env, Duration::ZERO);
		}
	}
}

#[cfg(unix)]
fn main() {
	unix::run();
}

#[cfg(not(unix))]
fn main() {}
