//! A subshell's background jobs once the subshell exits. bash leaves them
//! running as orphans, and so does the engine by default; with
//! `EngineConfig::end_orphan_jobs` (a host's policy) the in-engine work of
//! an orphaned job (a native task, a shell loop, even one waiting on an
//! external) ends as a `TERM` would end it, while a job that is just an
//! external (`(server &)`) and a detached tree (`nohup`) run on.

use std::{
	io,
	sync::Arc,
	task::{Context, Poll, Waker},
};

use bstr::BString;
use parking_lot::Mutex;

use crate::{
	bash::{
		Budget, CallOutcome, Cx, EngineConfig, ExitStatus, ExtProc, Lineage, Script, ShellApi,
		Signal, SpawnSpec, Step,
	},
	testkit::{
		FakeHost, Rig,
		fault::skeleton_init,
		run::{Stop, advance},
	},
};

/// Label of the tree `detach` starts.
const LABEL: u32 = 7;

/// Signals the externals were sent, in order.
type Signals = Arc<Mutex<Vec<Signal>>>;

/// An external that runs until a signal ends it; records the signals.
struct Sleeper {
	signals: Signals,
	killed:  Option<Signal>,
	waker:   Option<Waker>,
}

impl ExtProc for Sleeper {
	fn pid(&self) -> u32 {
		77
	}

	fn poll_wait(&mut self, cx: &mut Context<'_>) -> Poll<ExitStatus> {
		if let Some(sig) = self.killed {
			Poll::Ready(ExitStatus::Signaled(sig))
		} else {
			self.waker = Some(cx.waker().clone());
			Poll::Pending
		}
	}

	fn signal(&mut self, sig: Signal) -> io::Result<()> {
		self.signals.lock().push(sig);
		self.killed = Some(sig);
		if let Some(waker) = self.waker.take() {
			waker.wake();
		}
		Ok(())
	}

	fn stop(&mut self) -> io::Result<()> {
		Ok(())
	}

	fn cont(&mut self) -> io::Result<()> {
		Ok(())
	}
}

/// A rig with `end_orphan_jobs` as given. Every external is a [`Sleeper`]
/// recording into `signals`; the native `hold` runs until a signal ends it,
/// `delay` for a few turns; the callout `detach` starts its operands (`"$@"`)
/// in a detached subshell labeled [`LABEL`] and returns at once, as `nohup cmd
/// &` leaves `cmd`.
fn rig(end_orphan_jobs: bool, signals: &Signals) -> Rig {
	let seen = Arc::clone(signals);
	let mut host = FakeHost::new().with_spawner(Box::new(move |_: SpawnSpec<'_>| {
		let sleeper = Sleeper { signals: Arc::clone(&seen), killed: None, waker: None };
		Ok(Box::new(sleeper) as Box<dyn ExtProc>)
	}));
	host.countdown("hold", u32::MAX, 0);
	host.countdown("delay", 20, 0);
	host.tool(
		"detach",
		Arc::new(|api: &mut ShellApi<'_, '_>, argv: &[BString]| -> CallOutcome {
			let mut script = Script::command(&b"\"$@\""[..]);
			script.args = Some(argv[1..].to_vec());
			api.run_subshell_in(script, Lineage { label: LABEL, detached: true, unit: None });
			CallOutcome::Exit(0)
		}),
	);
	let cfg = EngineConfig { end_orphan_jobs, ..EngineConfig::default() };
	Rig::with_config(host, skeleton_init(&[]), cfg)
}

/// Runs `src` as a root script; its status.
fn run(r: &mut Rig, src: &str) -> i32 {
	let (shell, host, store) = r.parts();
	let id = shell.submit(Script::command(src.as_bytes()));
	loop {
		match advance(shell, host, store, id, Budget::default()) {
			Stop::Done(status) => return status,
			Stop::Yield => {},
			Stop::Paused | Stop::Blocked => panic!("`{src}` stopped unexpectedly"),
		}
	}
}

/// Where the shell is after a run.
#[derive(Debug, PartialEq, Eq)]
enum Settled {
	/// Nothing left to run.
	Idle,
	/// Every vproc waits (on an external).
	Blocked,
	/// Work stayed runnable.
	Busy,
}

/// Steps the shell up to `steps` times (answering callouts): `Idle` or
/// `Blocked` as soon as it is, else `Busy`.
fn settle(r: &mut Rig, steps: u32) -> Settled {
	let (shell, host, store) = r.parts();
	for _ in 0..steps {
		match shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default()) {
			Step::Idle => return Settled::Idle,
			Step::Blocked => return Settled::Blocked,
			Step::Done { .. } | Step::Yield => {},
			Step::Call { id, call } => {
				let tool = host
					.tool_fn(call.tool)
					.expect("callout registered with the host");
				let mut cx = Cx { host: &mut *host, store: &mut *store };
				let outcome = {
					let mut api = shell.api(&mut cx, id).expect("call is outstanding");
					tool(&mut api, &call.argv)
				};
				shell.complete(id, outcome);
			},
			other => panic!("{other:?} after the run"),
		}
	}
	Settled::Busy
}

// Failure mode: a native task backgrounded in a subshell keeps running
// after the subshell (pi's `(yes > f &)`): no process for `pkill`, no job
// for `kill %N`.
#[test]
fn a_subshell_exit_ends_its_background_native_task() {
	let mut r = rig(true, &Signals::default());
	assert_eq!(run(&mut r, "(hold &)"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
	assert_eq!(r.host.live_tasks(), 0);
}

// Failure mode: a backgrounded loop outlives its subshell and spins between
// commands for the life of the host.
#[test]
fn a_subshell_exit_ends_its_background_shell_loop() {
	let mut r = rig(true, &Signals::default());
	assert_eq!(run(&mut r, "(while :; do :; done &)"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
}

// Failure mode: a loop that is waiting on an external when it is judged
// counts as the external's job and runs on, or ends without signalling the
// external.
#[test]
fn a_subshell_exit_ends_a_background_loop_waiting_on_an_external() {
	let signals = Signals::default();
	let mut r = rig(true, &signals);
	assert_eq!(run(&mut r, "(while :; do /fake/sleeper; done &)"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
	assert_eq!(r.host.live_externals(), 0);
	assert_eq!(*signals.lock(), [Signal::Term]);
}

// Failure mode: a job that is just its program (`(server >log 2>&1 &)`),
// or that runs builtins on the way to it, is ended with the subshell,
// where bash leaves the program running.
#[test]
fn a_background_job_that_is_just_an_external_outlives_its_subshell() {
	let signals = Signals::default();
	let mut r = rig(true, &signals);
	assert_eq!(run(&mut r, "(/fake/sleeper &); (cd / && /fake/sleeper &)"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Blocked);
	assert_eq!(r.host.live_externals(), 2);
	assert!(signals.lock().is_empty(), "an external was signalled");
}

// Failure mode: ending an orphaned job also ends the jobs it started (a
// lone external among them), or leaves them unjudged once it is gone.
#[test]
fn a_nested_job_is_judged_on_its_own_when_its_parent_job_ends() {
	let signals = Signals::default();
	let mut r = rig(true, &signals);
	assert_eq!(run(&mut r, "( { /fake/sleeper & while :; do :; done; } & )"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Blocked);
	assert_eq!(r.host.live_externals(), 1);
	assert!(signals.lock().is_empty(), "an external was signalled");
}

// Failure mode: the tree a `nohup`-like callout detached is ended with the
// subshell that backgrounded the callout.
#[test]
fn a_detached_tree_outlives_its_subshell() {
	let mut r = rig(true, &Signals::default());
	assert_eq!(run(&mut r, "spin() { while :; do :; done; }; (detach spin &)"), 0);
	assert_eq!(settle(&mut r, 50), Settled::Busy);
	assert!(r.shell().label_live(LABEL), "the detached tree was ended");
}

// Failure mode: a restored shell no longer knows which jobs are orphans,
// and one that reaches a loop after the restore spins on.
#[test]
fn orphans_are_found_again_after_a_restore() {
	let mut r = rig(true, &Signals::default());
	assert_eq!(run(&mut r, "( { /fake/sleeper; while :; do :; done; } & )"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Blocked);
	// The external is lost: the job goes on to its loop.
	r.snapshot();
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
}

// Failure mode: the reader of a `>( … )`, or a coprocess, is ended with the
// shell that started it, and what it has not read yet is lost (`(make > >(tee
// log))`, a script that starts with `exec > >(tee log)`).
#[test]
fn a_reader_reads_on_after_its_shell_exits() {
	const READER: &str = ">(while read -r l; do delay; echo \"got $l\"; done >/out)";
	for shell in [
		format!("( coproc {}; {{ echo a; echo b; }} >&${{COPROC[1]}} )", &READER[1..]),
		format!("( {{ echo a; echo b; }} > {READER} )"),
		format!("( exec > {READER}; echo a; echo b )"),
		format!("bash -c 'exec > {READER}; echo a; echo b'"),
		format!("x=$( {{ echo a; echo b; }} > {READER} )"),
		format!("emulate zsh\n( {{ echo a; echo b; }} > {READER} )"),
	] {
		for restored in [false, true] {
			let mut r = rig(true, &Signals::default());
			assert_eq!(run(&mut r, &shell), 0, "{shell}");
			if restored {
				r.snapshot();
			}
			assert_eq!(settle(&mut r, 1_000), Settled::Idle, "{shell}");
			let read = run(&mut r, "[[ $(</out) == $'got a\\ngot b' ]]");
			assert_eq!(read, 0, "{shell}, restored: {restored}");
		}
	}
}

// Failure mode: a loop that never reads runs on, with nothing left to name it,
// because it was started as a reader.
#[test]
fn a_reader_that_never_reads_ends_with_its_shell() {
	for shell in [
		"( coproc { while :; do :; done; } )",
		"( : > >(while :; do :; done) )",
		"emulate zsh\n( : > >(while :; do :; done) )",
	] {
		for restored in [false, true] {
			let mut r = rig(true, &Signals::default());
			assert_eq!(run(&mut r, shell), 0, "{shell}");
			if restored {
				r.snapshot();
			}
			assert_eq!(settle(&mut r, 1_000), Settled::Idle, "{shell}, restored: {restored}");
		}
	}
}

// Failure mode: a reader that got nothing or already took the last line, also
// one whose loop reads something else meanwhile, counts as one that never
// reads and is cut short.
#[test]
fn a_reader_with_no_input_left_finishes() {
	for (writer, reader, expected) in [
		(
			"delay",
			"while read -r l; do :; done; for n in 1 2 3; do delay; done; echo end >/out",
			"end",
		),
		(
			"echo one",
			"while read -r l; do { delay; read -r m; } </two; echo $l$m; done >/out",
			"onetwo",
		),
	] {
		for steps in 0..60 {
			let mut r = rig(true, &Signals::default());
			assert_eq!(run(&mut r, "echo two >/two"), 0);
			assert_eq!(run(&mut r, &format!("( {writer} > >({reader}) )")), 0, "{reader}");
			settle(&mut r, steps);
			r.snapshot();
			assert_eq!(settle(&mut r, 1_000), Settled::Idle, "{reader}");
			let read = run(&mut r, &format!("[[ $(</out) == {expected} ]]"));
			assert_eq!(read, 0, "{reader}, restored after {steps} steps");
		}
	}
}

// Failure mode: a program that writes to a `>( … )` (`(server > >(tee log) &)`)
// is ended with its subshell, because the reader counts as its in-engine work.
#[test]
fn a_program_with_a_reader_outlives_its_subshell() {
	let signals = Signals::default();
	let mut r = rig(true, &signals);
	assert_eq!(run(&mut r, "(/fake/sleeper > >(while read -r l; do :; done) &)"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Blocked);
	assert_eq!(r.host.live_externals(), 1);
	assert!(signals.lock().is_empty(), "the program was signalled");
}

// Failure mode: a `<( … )` nobody reads any more loops on.
#[test]
fn a_process_substitution_that_writes_ends_with_its_shell() {
	let mut r = rig(true, &Signals::default());
	assert_eq!(run(&mut r, "( read -r x < <(echo a; while :; do :; done); [[ $x == a ]] )"), 0);
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
}

// Failure mode: what a shell in a tracked job left running ends before that
// job, or is forgotten and outlives it.
#[test]
fn an_orphan_in_a_tracked_job_ends_with_the_job() {
	let signals = Signals::default();
	let mut r = rig(true, &signals);
	r.host.tracks = true;
	let job = "{ ( delay < <(while :; do /fake/sleeper; done) ); hold; } &";
	assert_eq!(run(&mut r, job), 0);
	assert_eq!(settle(&mut r, 500), Settled::Busy);
	assert_eq!(r.host.live_externals(), 1);
	assert!(signals.lock().is_empty(), "the loop ended before the job");
	assert_eq!(run(&mut r, "kill $!"), 0);
	// At once, not when the next event wakes the loop.
	assert_eq!(*signals.lock(), [Signal::Term]);
	assert_eq!(settle(&mut r, 1_000), Settled::Idle);
}

// Failure mode: the foreground work a trap runs (a subshell, a nested shell)
// is ended with the shell that trapped, so a partial log is left behind when
// that shell is orphaned mid-trap. A loop the trap backgrounds is still ended
// once the trap is done.
#[test]
fn a_running_traps_foreground_work_outlives_its_shell() {
	for arm in ["trap cl EXIT", "trap cl TERM; kill -TERM $BASHPID"] {
		for body in [
			"( for i in 1 2; do delay; echo \"$i\" >>/out; done )",
			"bash -c 'for i in 1 2; do delay; echo \"$i\" >>/out; done'",
		] {
			let src = format!(
				"cl() {{ echo start >>/out; while :; do :; done & {body}; echo end >>/out; }}; ( ( \
				 {arm} ) & while [[ ! -s /out ]]; do delay; done )"
			);
			let mut r = rig(true, &Signals::default());
			assert_eq!(run(&mut r, &src), 0, "{src}");
			assert_eq!(settle(&mut r, 1_000), Settled::Idle, "{src}");
			let read = run(&mut r, "[[ $(</out) == $'start\\n1\\n2\\nend' ]]");
			assert_eq!(read, 0, "{src}");
		}
	}
}

// Failure mode: the default engine (bash's behavior, obash) ends orphaned
// jobs.
#[test]
fn without_the_knob_orphaned_jobs_run_on() {
	let mut r = rig(false, &Signals::default());
	assert_eq!(run(&mut r, "(hold &)"), 0);
	assert_eq!(settle(&mut r, 50), Settled::Busy);
	assert_eq!(r.host.live_tasks(), 1);
	let mut r = rig(false, &Signals::default());
	assert_eq!(run(&mut r, "(while :; do :; done &)"), 0);
	assert_eq!(settle(&mut r, 50), Settled::Busy);
}
