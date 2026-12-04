//! Control, restore and store-failure behaviour of the shell.

use std::sync::Arc;
#[cfg(unix)]
use std::{
	io,
	sync::atomic::{AtomicUsize, Ordering},
};

use bstr::{BStr, BString};

use crate::{
	bash::{
		Attrs, Budget, CallOutcome, Cx, Engine, EngineConfig, Incompatibility, MemStore,
		RestoreError, RestoreOpts, RunStdio, Script, Shell, ShellApi, SigTarget, Signal, StateStore,
		Step, VarValue, VprocSel, store::BlobSlot,
	},
	testkit::{
		FakeHost, Fault, Rig,
		fault::skeleton_init,
		run::{Stop, advance},
	},
};

fn rig() -> Rig {
	Rig::new(FakeHost::new(), skeleton_init(&[]))
}

#[test]
fn cancel_kill_ends_every_run_and_the_shell_stays_usable() {
	let mut r = rig();
	let busy = r
		.shell()
		.submit(Script::command(&b"while true; do :; done"[..]));
	let small = Budget { max_ops: 50, max_ns: u64::MAX };
	let (shell, host, store) = r.parts();
	assert_eq!(advance(shell, host, store, busy, small), Stop::Yield);
	shell.control().cancel(Signal::Kill);
	assert_eq!(advance(shell, host, store, busy, small), Stop::Done(137));
	assert_eq!(r.run(Script::command(&b"echo after"[..]), Fault::None), 0);
	assert_eq!(r.host.stdout.bytes(), b"after\n");
}

#[test]
fn virtual_term_signal_to_all_kills_like_bash() {
	let mut r = rig();
	let id = r
		.shell()
		.submit(Script::command(&b"while :; do :; done"[..]));
	let small = Budget { max_ops: 10, max_ns: u64::MAX };
	let (shell, host, store) = r.parts();
	assert_eq!(advance(shell, host, store, id, small), Stop::Yield);
	shell.control().signal(SigTarget::All, Signal::Term);
	assert_eq!(advance(shell, host, store, id, small), Stop::Done(143));
}

#[test]
fn pause_holds_until_resume() {
	let mut r = rig();
	let id = r.shell().submit(Script::command(&b"echo a; echo b"[..]));
	let (shell, host, store) = r.parts();
	shell.control().pause();
	for _ in 0..3 {
		let step = shell.step(&mut Cx { host: &mut *host, store: &mut *store }, Budget::default());
		assert!(matches!(step, Step::Paused));
	}
	assert!(host.stdout.bytes().is_empty(), "nothing runs while paused");
	shell.control().resume();
	assert_eq!(advance(shell, host, store, id, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"a\nb\n");
}

#[test]
fn root_state_persists_across_runs_and_snapshots() {
	let mut r = rig();
	r.run(Script::command(&b"x=1; y=keep"[..]), Fault::None);
	r.snapshot();
	r.run(Script::command(&b"x+=2; echo $x $y; false"[..]), Fault::None);
	r.snapshot();
	r.run(Script::command(&b"echo $?"[..]), Fault::None);
	assert_eq!(r.host.stdout.bytes(), b"12 keep\n1\n");
}

#[test]
fn subshell_runs_do_not_leak_into_the_root() {
	let mut r = rig();
	r.run(Script::command(&b"x=root"[..]), Fault::None);
	let sub = Script {
		vproc: crate::bash::VprocSel::NewSubshell,
		env: vec![("E".into(), "env".into())],
		args: Some(vec!["p1".into()]),
		..Script::command(&b"x=sub; echo $x $E $1"[..])
	};
	r.run(sub, Fault::Snapshot { every: 2 });
	r.run(Script::command(&b"echo $x $E $1"[..]), Fault::None);
	assert_eq!(r.host.stdout.bytes(), b"sub env p1\nroot\n");
}

#[test]
fn submitted_subshells_keep_state_before_queued_root_changes() {
	for vproc in [
		VprocSel::NewSubshell,
		VprocSel::NewSubshellWithStdio([RunStdio::Inherit, RunStdio::Inherit, RunStdio::Inherit]),
	] {
		let mut r = rig();
		assert_eq!(
			r.run(Script::command(&b"kept=before; f() { echo old; }; set +f"[..]), Fault::None),
			0
		);
		let child = r.shell().submit(Script {
			vproc,
			..Script::command(
				&b"echo \"$kept:${later-absent}\"; f; type -t added; case $- in *f*) echo noglob;; \
				 *) echo glob;; esac"[..],
			)
		});
		let root = r.shell().submit(Script::command(
			&b"kept=after; later=after; f() { echo new; }; added() { :; }; set -f"[..],
		));
		let (shell, host, store) = r.parts();
		assert_eq!(advance(shell, host, store, root, Budget::default()), Stop::Done(0));
		assert_eq!(advance(shell, host, store, child, Budget::default()), Stop::Done(0));
		assert_eq!(host.stdout.bytes(), b"before:absent\nold\nglob\n");
		assert!(host.stderr.bytes().is_empty());
	}
}

#[test]
fn api_subshells_keep_state_before_caller_changes() {
	let mut r = rig();
	r.host.tool(
		"fork",
		Arc::new(|_: &mut ShellApi<'_, '_>, _: &[BString]| -> CallOutcome {
			unreachable!("the test driver answers `fork`")
		}),
	);
	assert_eq!(
		r.run(Script::command(&b"kept=before; f() { echo old; }; set +f"[..]), Fault::None),
		0
	);
	let (shell, host, store) = r.parts();
	let root =
		shell.submit(Script::command(&b"fork; f() { echo new; }; added() { :; }; set -f"[..]));
	let mut cx = Cx { host: &mut *host, store: &mut *store };
	let Step::Call { id, .. } = shell.step(&mut cx, Budget::default()) else {
		panic!("root must reach the fork callout");
	};
	let mut api = shell.api(&mut cx, id).expect("call is outstanding");
	let child = api.run_subshell(Script::command(
		&b"echo \"$kept:${later-absent}\"; f; type -t added; case $- in *f*) echo noglob;; \
		 *) echo glob;; esac"[..],
	));
	api.set_var(BStr::new("kept"), VarValue::Str("after".into()), Attrs::NONE)
		.unwrap();
	api.set_var(BStr::new("later"), VarValue::Str("after".into()), Attrs::NONE)
		.unwrap();
	shell.complete(id, CallOutcome::Exit(0));
	assert_eq!(advance(shell, host, store, root, Budget::default()), Stop::Done(0));
	assert_eq!(advance(shell, host, store, child, Budget::default()), Stop::Done(0));
	assert_eq!(host.stdout.bytes(), b"before:absent\nold\nglob\n");
	assert!(host.stderr.bytes().is_empty());
}

#[test]
fn restore_rejects_corrupt_and_foreign_frames_and_can_drop_them() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut shell =
		Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
			.unwrap();
	let id = shell.submit(Script::command(&b"for i in 1 2 3; do echo $i; done"[..]));
	assert_eq!(
		advance(&mut shell, &mut host, &mut store, id, Budget { max_ops: 4, max_ns: u64::MAX }),
		Stop::Yield
	);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.unwrap();
	drop(shell);
	let mut blob = store.get_blob(BlobSlot::Frames).unwrap().unwrap();

	blob[0] ^= 0xff;
	store.put_blob(BlobSlot::Frames, &blob).unwrap();
	let err = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.err();
	assert!(
		matches!(err, Some(RestoreError::Incompatible { why: Incompatibility::Magic })),
		"a foreign blob is refused: {err:?}"
	);

	blob[0] ^= 0xff;
	blob.truncate(blob.len() - 3);
	store.put_blob(BlobSlot::Frames, &blob).unwrap();
	let err = Shell::restore(
		&engine,
		&mut Cx { host: &mut host, store: &mut store },
		RestoreOpts::default(),
	)
	.err();
	assert!(matches!(err, Some(RestoreError::Corrupt(_))), "a truncated blob is corrupt: {err:?}");

	let (mut shell, report) =
		Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
			drop_frames: true,
			..RestoreOpts::default()
		})
		.unwrap();
	assert_eq!(report.abandoned, [id], "the header still names the abandoned run");
	assert!(store.get_blob(BlobSlot::Frames).unwrap().is_none(), "restore consumes the blob");
	let next = shell.submit(Script::command(&b"echo fresh"[..]));
	assert_eq!(advance(&mut shell, &mut host, &mut store, id, Budget::default()), Stop::Done(255));
	assert_eq!(advance(&mut shell, &mut host, &mut store, next, Budget::default()), Stop::Done(0));
	assert!(host.stdout.bytes().ends_with(b"fresh\n"));
}

#[test]
fn restore_drop_frames_abandons_the_running_script_with_255() {
	let engine = Engine::new(EngineConfig::default());
	let mut host = FakeHost::new();
	let mut store = MemStore::new();
	let mut shell =
		Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
			.unwrap();
	let id = shell.submit(Script::command(&b"while :; do :; done"[..]));
	assert_eq!(
		advance(&mut shell, &mut host, &mut store, id, Budget { max_ops: 9, max_ns: u64::MAX }),
		Stop::Yield
	);
	shell
		.externalize(&mut Cx { host: &mut host, store: &mut store })
		.unwrap();
	drop(shell);
	let (mut shell, report) =
		Shell::restore(&engine, &mut Cx { host: &mut host, store: &mut store }, RestoreOpts {
			drop_frames: true,
			..RestoreOpts::default()
		})
		.unwrap();
	assert_eq!(report.abandoned, [id]);
	assert!(matches!(
		shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default()),
		Step::Done { run, status: 255 } if run == id
	));
}

#[cfg(unix)]
#[test]
fn refusal_handoff_survives_frame_restore() {
	fn suspend_and_restore(
		engine: &Arc<Engine>,
		mut shell: Shell,
		host: &mut FakeHost,
		store: &mut MemStore,
	) -> Shell {
		shell.control().request_suspend();
		let step = shell.step(&mut Cx { host, store }, Budget::default());
		assert!(matches!(step, Step::SuspendReady), "expected SuspendReady, got {step:?}");
		shell.externalize(&mut Cx { host, store }).unwrap();
		drop(shell);
		let (shell, _) =
			Shell::restore(engine, &mut Cx { host, store }, RestoreOpts::default()).unwrap();
		shell
	}

	let wrap: Arc<dyn Fn(&mut ShellApi<'_, '_>, &[BString]) -> CallOutcome + Send + Sync> =
		Arc::new(|_, _| unreachable!("the test driver answers the callout"));

	// 1. Suspended after a callout submits its child, before the child runs.
	{
		let engine = Engine::new(EngineConfig::default());
		let mut host = FakeHost::new()
			.with_spawner(Box::new(|_| Err(io::Error::from_raw_os_error(libc::ENOENT))));
		host.fs.add_file("/mi", b"#!/nonexistent/interp\n", 0o755);
		host.tool("wrap", Arc::clone(&wrap));
		let mut store = MemStore::new();
		let mut shell =
			Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
				.unwrap();
		let root = shell.submit(Script::command(&b"wrap"[..]));
		let Step::Call { id, .. } =
			shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default())
		else {
			panic!("root must reach the wrap callout");
		};
		let mut script = Script::command(&b"\\builtin exec -- /mi"[..]);
		script.refusal_to_host = true;
		let child = shell
			.api(&mut Cx { host: &mut host, store: &mut store }, id)
			.expect("call is outstanding")
			.run_subshell(script);
		shell = suspend_and_restore(&engine, shell, &mut host, &mut store);
		let step = shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default());
		assert!(
			matches!(step, Step::Done { run, status: 127 } if run == child),
			"expected Done(127) for child, got {step:?}, stderr={:?}",
			String::from_utf8_lossy(&host.stderr.bytes())
		);
		assert_eq!(shell.exec_refusal(child), Some(libc::ENOENT));
		assert!(host.stderr.bytes().is_empty(), "{}", String::from_utf8_lossy(&host.stderr.bytes()));
		shell.complete(id, CallOutcome::Exit(127));
		assert_eq!(
			advance(&mut shell, &mut host, &mut store, root, Budget::default()),
			Stop::Done(127)
		);
	}

	// 2. Suspended while an async spawn future is pending.
	{
		let engine = Engine::new(EngineConfig::default());
		let attempts = Arc::new(AtomicUsize::new(0));
		let count = Arc::clone(&attempts);
		let mut host = FakeHost::new().with_spawn_future(Box::new(move |_| {
			if count.fetch_add(1, Ordering::SeqCst) == 0 {
				Box::pin(std::future::pending())
			} else {
				Box::pin(std::future::ready(Err(io::Error::from_raw_os_error(libc::ENOENT))))
			}
		}));
		host.fs.add_file("/mi", b"#!/nonexistent/interp\n", 0o755);
		host.tool("wrap", Arc::clone(&wrap));
		let mut store = MemStore::new();
		let mut shell =
			Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
				.unwrap();
		let root = shell.submit(Script::command(&b"wrap"[..]));
		let Step::Call { id, .. } =
			shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default())
		else {
			panic!("root must reach the wrap callout");
		};
		let mut script = Script::command(&b"\\builtin exec -- /mi"[..]);
		script.refusal_to_host = true;
		let child = shell
			.api(&mut Cx { host: &mut host, store: &mut store }, id)
			.expect("call is outstanding")
			.run_subshell(script);
		let step = shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default());
		assert!(matches!(step, Step::Blocked), "expected Blocked on pending spawn, got {step:?}");
		assert_eq!(attempts.load(Ordering::SeqCst), 1);
		shell = suspend_and_restore(&engine, shell, &mut host, &mut store);
		let step = shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default());
		assert!(
			matches!(step, Step::Done { run, status: 127 } if run == child),
			"expected Done(127) after re-issued spawn, got {step:?}, stderr={:?}",
			String::from_utf8_lossy(&host.stderr.bytes())
		);
		assert_eq!(attempts.load(Ordering::SeqCst), 2);
		assert_eq!(shell.exec_refusal(child), Some(libc::ENOENT));
		assert!(host.stderr.bytes().is_empty(), "{}", String::from_utf8_lossy(&host.stderr.bytes()));
		shell.complete(id, CallOutcome::Exit(127));
		assert_eq!(
			advance(&mut shell, &mut host, &mut store, root, Budget::default()),
			Stop::Done(127)
		);
	}

	// 3. Suspended after `exec` already recorded the refusal in
	// `Kernel::exec_refusals`, before the child run reports `Step::Done`.
	{
		let engine = Engine::new(EngineConfig::default());
		let mut host = FakeHost::new()
			.with_spawner(Box::new(|_| Err(io::Error::from_raw_os_error(libc::ENOENT))));
		host.fs.add_file("/mi", b"#!/nonexistent/interp\n", 0o755);
		host.tool("wrap", Arc::clone(&wrap));
		host.tool("pause", Arc::clone(&wrap));
		let mut store = MemStore::new();
		let mut shell =
			Shell::create(&engine, &mut Cx { host: &mut host, store: &mut store }, skeleton_init(&[]))
				.unwrap();
		let root = shell.submit(Script::command(&b"wrap"[..]));
		let Step::Call { id: wrap_id, .. } =
			shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default())
		else {
			panic!("root must reach the wrap callout");
		};
		let mut script = Script::command(&b"trap 'pause' EXIT; \\builtin exec -- /mi"[..]);
		script.refusal_to_host = true;
		let child = shell
			.api(&mut Cx { host: &mut host, store: &mut store }, wrap_id)
			.expect("call is outstanding")
			.run_subshell(script);
		let Step::Call { id: pause_id, .. } =
			shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default())
		else {
			panic!("child EXIT trap must reach the pause callout");
		};
		shell = suspend_and_restore(&engine, shell, &mut host, &mut store);
		shell.complete(pause_id, CallOutcome::Exit(0));
		let step = shell.step(&mut Cx { host: &mut host, store: &mut store }, Budget::default());
		assert!(
			matches!(step, Step::Done { run, status: 127 } if run == child),
			"expected Done(127) after EXIT trap, got {step:?}, stderr={:?}",
			String::from_utf8_lossy(&host.stderr.bytes())
		);
		assert_eq!(shell.exec_refusal(child), Some(libc::ENOENT));
		assert!(host.stderr.bytes().is_empty(), "{}", String::from_utf8_lossy(&host.stderr.bytes()));
		shell.complete(wrap_id, CallOutcome::Exit(127));
		assert_eq!(
			advance(&mut shell, &mut host, &mut store, root, Budget::default()),
			Stop::Done(127)
		);
	}
}
