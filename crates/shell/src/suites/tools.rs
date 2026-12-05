//! `time`, `timeout`, `nohup` and `kill` through a [`Session`]: the engine,
//! pi's host and the tools' drive loop, with real processes.

#![cfg(unix)]

use std::{
	io::{Read as _, Seek as _},
	os::unix::{ffi::OsStrExt as _, process::ExitStatusExt as _},
	path::Path,
	sync::Arc,
	time::{Duration, Instant},
};

use bstr::BString;
use tokio_util::sync::CancellationToken;

use crate::{
	bash::trace::{RunTrace, history::HistoryData},
	session::{RunOptions, RunStdio, Session, SessionConfig},
	testkit::wait::{FIXTURE_LIFETIME, until_exists, until_some, within},
};

fn session() -> Session {
	session_with(Vec::new())
}

/// A session whose environment is this process's, plus `extra`.
fn session_with(extra: Vec<(BString, BString)>) -> Session {
	let env = std::env::vars_os()
		.filter(|(name, _)| name != "PI_DISABLE_NOHUP_BUILTIN")
		.filter(|(name, _)| name != "PI_DISABLE_TIMEOUT_BUILTIN")
		.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
		.chain(extra)
		.collect();
	let cwd = std::env::current_dir().unwrap();
	Session::new(SessionConfig {
		env,
		cwd: BString::from(cwd.as_os_str().as_bytes()),
		fs: Box::new(crate::sys::StdFs::default()),
		vfs: None,
		runtime: tokio::runtime::Handle::current(),
		extras: None,
		output_decoding: None,
	})
	.unwrap()
}

/// A session whose `timeout` calls expire when `gate` is created rather than
/// after their duration ([`crate::tools::TIMEOUT_GATE_VAR`]).
fn session_gating_timeouts(gate: &Path) -> Session {
	session_with(vec![(
		BString::from(crate::tools::TIMEOUT_GATE_VAR),
		BString::from(gate.as_os_str().as_bytes()),
	)])
}

/// Creates `gate`, firing the deadline of the session's `timeout` calls.
fn fire_timeouts(gate: &Path) {
	std::fs::write(gate, b"").unwrap();
}

struct Ran {
	status: i32,
	stdout: String,
	stderr: String,
}
fn read_back(mut file: std::fs::File) -> String {
	file.rewind().unwrap();
	let mut text = String::new();
	file.read_to_string(&mut text).unwrap();
	text
}

async fn run_with(s: &mut Session, command: &str, cancel: CancellationToken) -> Ran {
	run_options(s, RunOptions::new(command), cancel).await
}

async fn run_options(s: &mut Session, options: RunOptions, cancel: CancellationToken) -> Ran {
	let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
	let stdio = RunStdio {
		stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
		stdout: Some(out.try_clone().unwrap()),
		stderr: Some(err.try_clone().unwrap()),
	};
	let what = format!("run `{}`", options.command);
	let outcome = within(&what, s.run_with(options, stdio, cancel))
		.await
		.unwrap();
	Ran { status: outcome.status, stdout: read_back(out), stderr: read_back(err) }
}

async fn run(s: &mut Session, command: &str) -> Ran {
	run_with(s, command, CancellationToken::new()).await
}

/// Whether `trace` shows a simple command named `name` expanded: it runs.
fn started(trace: &RunTrace, name: &str) -> bool {
	trace.snapshot().history.iter().any(|entry| {
		matches!(&entry.data, HistoryData::CmdExpanded { argv, .. }
			if argv.first().is_some_and(|arg| arg.as_slice() == name.as_bytes()))
	})
}

/// Runs `command` in a session of its own whose `timeout` limit comes once
/// the run's trace shows `operand` started. A gate fired before then expires
/// `timeout` at its first poll, before its command has run at all.
async fn run_limited_once_started(command: &str, operand: &str) -> Ran {
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("gate");
	let mut s = session_gating_timeouts(&gate);
	let trace = Arc::new(RunTrace::new(command));
	let options = RunOptions { events: Some(trace.clone()), ..RunOptions::new(command) };
	let (r, ()) = tokio::join!(run_options(&mut s, options, CancellationToken::new()), async {
		let what = format!("`{operand}` never started in `{command}`");
		until_some(&what, Duration::from_millis(10), || started(&trace, operand).then_some(())).await;
		fire_timeouts(&gate);
	});
	r
}

/// Whether `pid` runs: a zombie, killed but not reaped yet, does not.
fn alive(pid: i32) -> bool {
	crate::sys::proc::info(pid).is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
}

/// Waits within `WAIT_BOUND` for `pid` to end.
async fn wait_gone(what: &str, pid: i32) {
	until_some(what, Duration::from_millis(20), || (!alive(pid)).then_some(())).await;
}

/// The pid an operand wrote to `file`, once it is there.
async fn pid_in(file: &Path) -> i32 {
	until_some(&format!("no pid in {}", file.display()), Duration::from_millis(10), || {
		std::fs::read_to_string(file)
			.ok()
			.and_then(|t| t.trim().parse().ok())
	})
	.await
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_expires_with_124_and_leaves_no_process() {
	let secs = FIXTURE_LIFETIME.as_secs();
	let r = run_limited_once_started(&format!("timeout 100 sleep {secs}"), "sleep").await;
	assert_eq!(r.status, 124, "{}", r.stderr);

	let fresh = tempfile::tempdir().unwrap();
	let (gate, file) = (fresh.path().join("gate"), fresh.path().join("pid"));
	let mut s = session_gating_timeouts(&gate);
	let command =
		format!("timeout 100 /bin/sh -c 'echo $$ > {}; exec sleep {secs}'", file.display());
	let (r, pid) = tokio::join!(run(&mut s, &command), async {
		let pid = pid_in(&file).await;
		fire_timeouts(&gate);
		pid
	});
	assert_eq!(r.status, 124, "{}", r.stderr);
	wait_gone(&format!("sleep {pid} survived the timeout"), pid).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_reports_the_status_of_a_command_that_finishes() {
	let mut s = session();
	assert_eq!(run(&mut s, "timeout 5 true").await.status, 0);
	assert_eq!(run(&mut s, "timeout 5 sh -c 'exit 7'").await.status, 7);
	assert_eq!(run(&mut s, "timeout 0 true").await.status, 0);
	// Not found and not executable, as the shell reports them.
	assert_eq!(run(&mut s, "timeout 5 nosuchcommand-pi").await.status, 127);
	// Operands reach the command as they are: no re-splitting or expansion.
	let r = run(&mut s, "timeout 5 printf '[%s]' 'a b' '$HOME' ''").await;
	assert_eq!(r.stdout, "[a b][$HOME][]");
}

/// Functions and builtins run under `timeout`, as with pi's builtin.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_runs_functions_and_builtins() {
	let secs = FIXTURE_LIFETIME.as_secs();
	let command = format!("f(){{ sleep {secs}; }}; timeout 100 f");
	let r = run_limited_once_started(&command, "sleep").await;
	assert_eq!(r.status, 124);
	let r = run_limited_once_started("timeout 100 eval 'while :; do :; done'", ":").await;
	assert_eq!((r.status, r.stderr.as_str()), (124, ""));
	// A command that finishes first: no deadline is reached.
	let mut s = session();
	let r = run(&mut s, "g(){ echo in-g \"$@\"; return 3; }; timeout 5 g x").await;
	assert_eq!((r.status, r.stdout.as_str()), (3, "in-g x\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_signals_and_statuses_follow_gnu() {
	let secs = FIXTURE_LIFETIME.as_secs();
	let r = run_limited_once_started(&format!("timeout -s KILL 100 sleep {secs}"), "sleep").await;
	assert_eq!(r.status, 137);
	let command = format!("timeout --preserve-status 100 sleep {secs}");
	assert_eq!(run_limited_once_started(&command, "sleep").await.status, 143);
	let r = run_limited_once_started(&format!("timeout -v 100 sleep {secs}"), "sleep").await;
	assert_eq!(r.status, 124);
	assert_eq!(r.stderr, "timeout: sending signal TERM to command 'sleep'\n");
}

/// A command that ignores the signal is killed after `-k`, external
/// grandchildren included.
#[tokio::test(flavor = "multi_thread")]
async fn kill_after_ends_a_command_that_ignores_the_signal() {
	let secs = FIXTURE_LIFETIME.as_secs();
	let dir = tempfile::tempdir().unwrap();
	let gate = dir.path().join("gate");
	let mut s = session_gating_timeouts(&gate);
	let (shell, file) = (dir.path().join("sh"), dir.path().join("pid"));
	let command = format!(
		"timeout -k 0.2 100 /bin/sh -c 'trap \"\" TERM; echo $$ > {}; sleep {secs} & echo $! > {}; \
		 wait'",
		shell.display(),
		file.display()
	);
	let (r, (shell_pid, sleep_pid)) = tokio::join!(run(&mut s, &command), async {
		let pids = (pid_in(&shell).await, pid_in(&file).await);
		fire_timeouts(&gate);
		pids
	});
	assert_eq!(r.status, 137, "{}", r.stderr);
	wait_gone(&format!("shell {shell_pid} survived -k"), shell_pid).await;
	wait_gone(&format!("sleep {sleep_pid} survived -k"), sleep_pid).await;
}

/// After the signal, `timeout` waits for a command whose handler takes its
/// time, as GNU's does: no `KILL` without `-k`, in the foreground or not.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_waits_for_the_signal_handler() {
	let secs = FIXTURE_LIFETIME.as_secs();
	let dir = tempfile::tempdir().unwrap();
	// In the background, `{ …; }` keeps the job compound: a sole background
	// `timeout` is `PATH`'s program where there is one
	// (`crate::extras::prefers_background_program`), which no gate reaches.
	for (i, (open, close)) in [("", ""), ("{ ", "; } & wait")].into_iter().enumerate() {
		let gate = dir.path().join(format!("gate{i}"));
		let trapped = dir.path().join(format!("trapped{i}"));
		let file = dir.path().join(format!("done{i}"));
		let mut s = session_gating_timeouts(&gate);
		// The shell says when it has trapped TERM, and only then does the
		// limit come: a short limit can come before the trap on a loaded host.
		let script = format!(
			"trap \"sleep 1.5; echo done > {}; exit 0\" TERM; : > {}; sleep {secs} & wait",
			file.display(),
			trapped.display()
		);
		let command = format!("{open}timeout 100 /bin/sh -c '{script}'{close}");
		let (r, fired) = tokio::join!(run(&mut s, &command), async {
			until_exists("the command did not trap TERM", &trapped).await;
			let fired = Instant::now();
			fire_timeouts(&gate);
			fired
		});
		// From the limit on, the handler alone takes its 1.5 s.
		let elapsed = fired.elapsed();
		let status = if close.is_empty() { 124 } else { 0 };
		assert_eq!(r.status, status, "{command}: {}", r.stderr);
		assert!(elapsed >= Duration::from_millis(1500), "{command}: took {elapsed:?}");
		assert_eq!(std::fs::read_to_string(&file).unwrap_or_default(), "done\n", "{command}");
	}
}

/// What the command leaves running dies when it ends, unlike under GNU's
/// `timeout`: a background program of an external that exited, one the
/// command still runs itself, and one an inner tool's command left.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_kills_what_its_command_leaves_running() {
	let mut s = session();
	let secs = FIXTURE_LIFETIME.as_secs();
	let dir = tempfile::tempdir().unwrap();
	// Each sleep outlives `WAIT_BOUND`, so only `timeout` ends it.
	for (i, command) in [
		format!("timeout 5 /bin/sh -c '/bin/sleep {secs} & echo $! > PIDFILE'"),
		format!("f(){{ /bin/sleep {secs} & echo $! > PIDFILE; }}; timeout 5 f"),
		format!("timeout 5 env /bin/sh -c '/bin/sleep {secs} & echo $! > PIDFILE'"),
	]
	.into_iter()
	.enumerate()
	{
		let file = dir.path().join(format!("pid{i}"));
		let command = command.replace("PIDFILE", &file.display().to_string());
		let r = run(&mut s, &command).await;
		assert_eq!(r.status, 0, "{command}: {}", r.stderr);
		let pid = pid_in(&file).await;
		let _reap = Reap(pid);
		wait_gone(&format!("{command}: sleep {pid} survived"), pid).await;
	}
}

/// `nohup`'s programs and, with `--foreground`, everything the command
/// leaves outlive `timeout`.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_spares_nohup_and_foreground_leftovers() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	for (i, command) in [
		"timeout 5 sh -c 'nohup /bin/sleep 30 >/dev/null 2>&1 & echo $! > PIDFILE'",
		"timeout --foreground 5 /bin/sh -c '/bin/sleep 30 & echo $! > PIDFILE'",
	]
	.into_iter()
	.enumerate()
	{
		let file = dir.path().join(format!("pid{i}"));
		let command = command.replace("PIDFILE", &file.display().to_string());
		let r = run(&mut s, &command).await;
		assert_eq!(r.status, 0, "{command}: {}", r.stderr);
		let pid = pid_in(&file).await;
		let _reap = Reap(pid);
		tokio::time::sleep(Duration::from_millis(300)).await;
		assert!(alive(pid), "{command}: sleep {pid} was killed");
	}
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_usage_errors_exit_125() {
	let mut s = session();
	let r = run(&mut s, "timeout invalid true").await;
	assert_eq!((r.status, r.stderr.as_str()), (125, "timeout: invalid time interval 'invalid'\n"));
	assert_eq!(run(&mut s, "timeout").await.status, 125);
	assert_eq!(run(&mut s, "timeout -s NOSUCH 1 true").await.status, 125);
	assert_eq!(run(&mut s, "timeout -k bogus 1 true").await.status, 125);
	let r = run(&mut s, "timeout --help").await;
	assert_eq!(r.status, 0);
	assert!(r.stdout.starts_with("Usage: timeout"), "{}", r.stdout);
}

/// Cancelling the run that waits in `timeout` ends the command too.
#[tokio::test(flavor = "multi_thread")]
async fn cancel_reaches_the_timed_command() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let cancel = CancellationToken::new();
	let secs = FIXTURE_LIFETIME.as_secs();
	let command =
		format!("timeout {secs} /bin/sh -c 'echo $$ > {}; exec sleep {secs}'", file.display());
	let trigger = cancel.clone();
	let probe = async {
		let pid = pid_in(&file).await;
		trigger.cancel();
		pid
	};
	let (r, pid) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert_eq!(r.status, 143);
	wait_gone(&format!("sleep {pid} survived the cancel"), pid).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn nohup_reports_its_command_status() {
	let mut s = session();
	assert_eq!(run(&mut s, "nohup false").await.status, 1);
	assert_eq!(run(&mut s, "nohup sh -c 'exit 7'").await.status, 7);
	let r = run(&mut s, "nohup").await;
	assert_eq!((r.status, r.stderr.as_str()), (125, "nohup: missing operand\n"));
	let r = run(&mut s, "nohup --help").await;
	assert!(r.status == 0 && r.stdout.starts_with("Usage: nohup"), "{}", r.stdout);
	let r = run(&mut s, "nohup -- echo --help").await;
	assert_eq!(r.stdout, "--help\n");
}

/// pi's `nohup_background_captures_operand_pid`: `$!` of `nohup cmd &` is
/// usable, and a signal to it reaches the command.
#[tokio::test(flavor = "multi_thread")]
async fn nohup_in_the_background_has_a_usable_pid() {
	let mut s = session();
	let r = run(
		&mut s,
		"nohup sh -c 'exit 0' >/dev/null 2>&1 & pid=$!; printf 'pid=%s\\n' \"$pid\"; test -n \
		 \"$pid\"",
	)
	.await;
	assert_eq!(r.status, 0);
	let pid = r.stdout.trim().strip_prefix("pid=").expect("pid= line");
	assert!(pid.parse::<i32>().is_ok_and(|pid| pid > 0), "{}", r.stdout);
	let secs = FIXTURE_LIFETIME.as_secs();
	let r = run(&mut s, &format!("nohup sleep {secs} & kill $!; wait $!; echo st=$?")).await;
	assert_eq!(r.stdout, "st=143\n");
}

/// `nohup cmd &` outlives the cancel of the run that started it and the
/// session itself.
#[tokio::test(flavor = "multi_thread")]
async fn nohup_operand_survives_cancel_and_teardown() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let cancel = CancellationToken::new();
	let secs = FIXTURE_LIFETIME.as_secs();
	let command = format!(
		"nohup sh -c 'echo $$ > {}; exec sleep {secs}' >/dev/null 2>&1 & wait",
		file.display()
	);
	let trigger = cancel.clone();
	// The guard is armed before the cancel, so the detached operand dies with
	// the test even when the run never ends.
	let probe = async {
		let reap = Reap(pid_in(&file).await);
		trigger.cancel();
		reap
	};
	let (r, reap) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	let pid = reap.0;
	assert_ne!(r.status, 0, "the run was cancelled");
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the nohup operand died with the cancel");
	assert_eq!(run(&mut s, "echo ok").await.stdout, "ok\n");
	drop(s);
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the nohup operand died with the session");
}

/// Kills a process when dropped (a test's cleanup, even when it fails).
struct Reap(i32);

impl Drop for Reap {
	fn drop(&mut self) {
		// SAFETY: plain syscall; the test's own child tree.
		unsafe { libc::kill(self.0, libc::SIGKILL) };
	}
}

/// The engine's `kill` takes job specs; `%1` ends the job, whose status
/// `wait` then reports.
#[tokio::test(flavor = "multi_thread")]
async fn kill_of_a_job_spec_ends_the_job() {
	let mut s = session();
	let secs = FIXTURE_LIFETIME.as_secs();
	let r = run(&mut s, &format!("sleep {secs} & kill %1; wait %1; echo st=$?")).await;
	assert_eq!(r.stdout, "st=143\n", "{}", r.stderr);
}

/// The peak resident set size of `dd` reading one 64 MiB block, as `time
/// -l` reports it after `command` on the pipe.
async fn dd_rss(s: &mut Session, command: &str) -> u64 {
	let probe = format!("{command} 2>&1 | awk '/maximum resident set size/ {{ print $1 }}'");
	let r = run(s, &probe).await;
	assert_eq!(r.status, 0, "{command}: {}", r.stderr);
	r.stdout
		.trim()
		.parse()
		.unwrap_or_else(|_| panic!("{command}: {:?}", r.stdout))
}

/// `time -l` is the utility, not the keyword timing a command named `-l`:
/// it reports the program's own peak memory, on its stderr, so a pipe
/// reads it; a program run inside a nested shell's pipeline counts too.
/// The peak is the program's, not this process's (Linux exec keeps the
/// spawner's high-water mark).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn time_reports_a_programs_peak_memory() {
	let mut s = session();
	let dd = "/bin/dd if=/dev/zero of=/dev/null bs=67108864 count=1";
	for command in [format!("time -l {dd}"), format!("time -l sh -c '{dd} 2>/dev/null | cat; true'")]
	{
		let rss = dd_rss(&mut s, &command).await;
		assert!((64 << 20..1 << 30).contains(&rss), "{command}: {rss}");
	}
}

/// The report follows the command's output; `time` exits with its status.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn time_reports_after_the_command_with_its_status() {
	let mut s = session();
	let r = run(&mut s, "time -v sh -c 'echo out; exit 3'").await;
	assert_eq!((r.status, r.stdout.as_str()), (3, "out\n"));
	assert!(
		r.stderr.starts_with(
			"Command exited with non-zero status 3\n\tCommand being timed: \"sh -c echo out; exit \
			 3\"\n"
		),
		"{}",
		r.stderr
	);
	assert!(r.stderr.ends_with("\tExit status: 3\n"), "{}", r.stderr);
}

/// pi's `kill_builtin_refuses_*`: no signal reaches pi's own process group or
/// an ancestor; probes and unrelated processes still work.
#[tokio::test(flavor = "multi_thread")]
async fn kill_refuses_pi_and_its_ancestors() {
	let mut s = session();
	let r = run(
		&mut s,
		"kill -CONT $PPID; echo ancestor=$?; kill -CONT -- 0; echo group=$?; kill -0 $PPID; echo \
		 probe=$?",
	)
	.await;
	assert!(r.stdout.contains("ancestor=1"), "{}", r.stdout);
	assert!(r.stdout.contains("group=1"), "{}", r.stdout);
	assert!(r.stdout.contains("probe=0"), "{}", r.stdout);
	assert!(r.stderr.contains("refusing to signal the shell process"), "{}", r.stderr);

	let mut child = std::process::Command::new("/bin/sleep")
		.arg("30")
		.spawn()
		.unwrap();
	let r = run(&mut s, &format!("kill -TERM {}; echo child=$?", child.id())).await;
	assert_eq!(r.stdout, "child=0\n", "{}", r.stderr);
	assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGTERM));
}
