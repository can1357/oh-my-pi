//! Spawn-to-exit latency of one external (`/usr/bin/true`), the cost behind
//! the `exec` benchmark (target ≤ 1.05× bash).
//!
//! - `std_command`: `std::process::Command` spawn + wait, the baseline.
//! - `posix_spawn`: `NativeSpawner`, umask equal to the process's, nothing
//!   ignored: the `posix_spawn` path.
//! - `fork_exec`: the same with a different umask: the fork + `pre_exec` path.
//! - `posix_spawn_pumped`: `posix_spawn` with stdout pumped into an engine file
//!   (pump thread + completion on drain).
//! - `tracked_<N>GiB` (Linux, where seccomp tracking is available): a spawn
//!   whose file changes are tracked, as every program the bash tool starts,
//!   while the process holds `N` GiB of written memory, rewritten between
//!   starts as a live heap is; beside it an untracked start after the same
//!   rewrite, and the minor faults of rewriting the memory after a tracked
//!   start (a forked spawn leaves every page copy-on-write).
//!   `OMP_SPAWN_BENCH_HELD_GIB` lists the sizes (comma-separated, default `0`).
//!
//! Run: `cango bench -p omp-shell --bench sys_spawn`.
//! Reports median and p99 after untimed warmup, like the engine benches.

#[cfg(unix)]
#[path = "common/statistics.rs"]
mod statistics;

#[cfg(unix)]
mod unix {
	use std::{
		env,
		hint::black_box,
		io, mem,
		path::{Path, PathBuf},
		process::Command,
		sync::Arc,
		task::{Context, Poll, Wake, Waker},
		thread,
		time::Instant,
	};

	use bstr::{BString, ByteSlice};
	use omp_shell::{
		bash::{
			CmdTag, EnvView, ExitStatus, ExtProc, File, FileKind, JobId, OsHandle, PgroupSpec, RunId,
			SigSet, SpawnSpec, StdioSpec, Vpid,
		},
		sys::{NativeSpawner, SpawnChanges, has_seccomp_tracking},
	};
	use omp_vfs::{ChangeSink, Fs};

	use crate::statistics::quantiles;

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

	fn process_umask() -> u32 {
		omp_builtins::read_process_umask().expect("read process umask")
	}

	fn spec<'a>(argv: &'a [BString], env: &'a EnvView, umask: u32, out: StdioSpec) -> SpawnSpec<'a> {
		SpawnSpec {
			path: argv[0].as_bstr(),
			argv,
			env,
			cwd: b"/".as_bstr(),
			stdio: [StdioSpec::Null, out, StdioSpec::Null],
			extra_fds: Vec::new(),
			pgroup: PgroupSpec::New(JobId(1)),
			tag: CmdTag { run: RunId(1), vpid: Vpid(Vpid::BASE), seq: 1 },
			vpid: Vpid(Vpid::BASE),
			umask,
			sigmask_ign: SigSet::EMPTY,
			rlimits: &[],
			lineage: omp_shell::bash::Lineage::default(),
			redirs: None,
			ctty: None,
		}
	}

	/// Wants no change: the spawn is tracked, nothing is recorded.
	struct Unwanted;

	impl ChangeSink for Unwanted {
		fn wants(&self, _: &Path) -> bool {
			false
		}

		fn changed(&self, _: PathBuf, _: Option<Vec<u8>>, _: Option<Vec<u8>>) {}
	}

	const WARMUP: usize = 50;
	const ITERS: usize = 1_000;
	/// Iterations of a tracked case holding memory: each rewrites all of it.
	const HELD_WARMUP: usize = 3;
	const HELD_ITERS: usize = 20;
	const GIB: usize = 1 << 30;

	fn measure<T>(name: &str, mut run: impl FnMut() -> T) {
		for _ in 0..WARMUP {
			black_box(run());
		}
		let mut samples = Vec::with_capacity(ITERS);
		for _ in 0..ITERS {
			let start = Instant::now();
			black_box(run());
			samples.push(start.elapsed());
		}
		let (median, p99) = quantiles(&mut samples);
		println!("{name}: median {median:?}, p99 {p99:?} over {ITERS} iterations");
	}

	/// The minor page faults of the calling thread so far.
	fn thread_faults() -> i64 {
		// SAFETY: all-zero bytes are a valid `rusage`.
		let mut usage: libc::rusage = unsafe { mem::zeroed() };
		// SAFETY: `usage` is a writable `rusage`.
		unsafe { libc::getrusage(libc::RUSAGE_THREAD, &raw mut usage) };
		usage.ru_minflt
	}

	/// Write one byte into every page of `held`, as a live heap does.
	fn rewrite(held: &mut [Vec<u8>], page: usize, value: u8) {
		for chunk in held.iter_mut() {
			for at in (0..chunk.len()).step_by(page) {
				chunk[at] = value;
			}
		}
		black_box(&*held);
	}

	/// Tracked spawns of `argv` while the process holds each size of
	/// `OMP_SPAWN_BENCH_HELD_GIB` in written memory: per start, and the
	/// faults of rewriting the memory after it.
	fn tracked(s: &NativeSpawner, argv: &[BString], env: &EnvView, umask: u32) {
		let sizes: Vec<usize> = env::var("OMP_SPAWN_BENCH_HELD_GIB")
			.unwrap_or_else(|_| "0".to_owned())
			.split(',')
			.map(|size| {
				size
					.trim()
					.parse()
					.expect("OMP_SPAWN_BENCH_HELD_GIB: sizes in GiB")
			})
			.collect();
		let collector = Fs::native()
			.with_change_sink(Arc::new(Unwanted))
			.change_collector()
			.expect("a change collector");
		// SAFETY: sysconf takes no pointer.
		let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).expect("page size");
		let mut held: Vec<Vec<u8>> = Vec::new();
		for size in sizes {
			while held.len() < size {
				held.push(vec![1u8; GIB]);
			}
			held.truncate(size);
			let (warmup, iters) = if size == 0 {
				(WARMUP, ITERS)
			} else {
				(HELD_WARMUP, HELD_ITERS)
			};
			let mut starts = Vec::with_capacity(iters);
			let mut plain = Vec::with_capacity(iters);
			let mut faults = Vec::with_capacity(iters);
			for i in 0..warmup + iters {
				// The reference: an untracked start right after the same rewrite,
				// which leaves the caches as a tracked start finds them.
				let start = Instant::now();
				let p = s.spawn(spec(argv, env, umask, StdioSpec::Null)).unwrap();
				let untracked = start.elapsed();
				wait(p);
				rewrite(&mut held, page, i as u8);
				let start = Instant::now();
				let changes = Some(SpawnChanges::Shared(collector.clone()));
				let p = s
					.spawn_tracked(spec(argv, env, umask, StdioSpec::Null), changes)
					.unwrap();
				let elapsed = start.elapsed();
				wait(p);
				let before = thread_faults();
				rewrite(&mut held, page, i as u8);
				let after = thread_faults();
				if i >= warmup {
					starts.push(elapsed);
					plain.push(untracked);
					faults.push(after - before);
				}
			}
			let (median, p99) = quantiles(&mut starts);
			let (plain_median, _) = quantiles(&mut plain);
			faults.sort_unstable();
			println!(
				"tracked_{size}GiB: median {median:?}, p99 {p99:?} per start over {iters} iterations \
				 (untracked, after the same rewrite: median {plain_median:?}); median {} minor faults \
				 rewriting the held memory after a start",
				faults[faults.len() / 2]
			);
		}
	}

	/// Measure the four external-process spawn paths with the engine bench
	/// reporter, then the tracked spawn.
	pub fn run() {
		let argv = vec![BString::from("/usr/bin/true")];
		let env = EnvView::default();
		let host = process_umask();
		let s = NativeSpawner::default();
		measure("std_command", || Command::new("/usr/bin/true").status().unwrap());
		measure("posix_spawn", || wait(s.spawn(spec(&argv, &env, host, StdioSpec::Null)).unwrap()));
		measure("fork_exec", || {
			wait(
				s.spawn(spec(&argv, &env, host ^ 0o002, StdioSpec::Null))
					.unwrap(),
			)
		});
		measure("posix_spawn_pumped", || {
			let out = StdioSpec::File(Box::new(Sink));
			wait(s.spawn(spec(&argv, &env, host, out)).unwrap())
		});
		if has_seccomp_tracking() {
			tracked(&s, &argv, &env, host);
		} else {
			println!("tracked: no seccomp tracking here, skipped");
		}
	}
}

#[cfg(unix)]
fn main() {
	unix::run();
}

#[cfg(not(unix))]
fn main() {}
