//! `time`, `timeout`, `nohup`, `setsid` and `kill` through a [`Session`]: the
//! engine, pi's host and the tools' drive loop, with real processes.

#![cfg(unix)]

use std::{
	io::{Read as _, Seek as _},
	os::unix::{ffi::OsStrExt as _, process::ExitStatusExt as _},
	path::Path,
	time::{Duration, Instant},
};

use bstr::BString;
use tokio_util::sync::CancellationToken;

use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

fn session() -> Session {
	let env = std::env::vars_os()
		.filter(|(name, _)| name != "PI_DISABLE_NOHUP_BUILTIN")
		.filter(|(name, _)| name != "PI_DISABLE_SETSID_BUILTIN")
		.filter(|(name, _)| name != "PI_DISABLE_TIMEOUT_BUILTIN")
		.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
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

struct Ran {
	status:  i32,
	stdout:  String,
	stderr:  String,
	elapsed: Duration,
}

fn read_back(mut file: std::fs::File) -> String {
	file.rewind().unwrap();
	let mut text = String::new();
	file.read_to_string(&mut text).unwrap();
	text
}

async fn run_with(s: &mut Session, command: &str, cancel: CancellationToken) -> Ran {
	let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
	let stdio = RunStdio {
		stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
		stdout: Some(out.try_clone().unwrap()),
		stderr: Some(err.try_clone().unwrap()),
	};
	let started = Instant::now();
	let outcome = s
		.run_with(RunOptions::new(command), stdio, cancel)
		.await
		.unwrap();
	Ran {
		status:  outcome.status,
		stdout:  read_back(out),
		stderr:  read_back(err),
		elapsed: started.elapsed(),
	}
}

async fn run(s: &mut Session, command: &str) -> Ran {
	run_with(s, command, CancellationToken::new()).await
}

/// Whether `pid` runs: a zombie, killed but not reaped yet, does not.
fn alive(pid: i32) -> bool {
	crate::sys::proc::info(pid).is_some_and(|p| p.state != crate::sys::proc::ProcState::Zombie)
}

/// Waits (bounded) for `pid` to be gone; whether it is.
async fn gone(pid: i32, within: Duration) -> bool {
	let start = Instant::now();
	while alive(pid) && start.elapsed() < within {
		tokio::time::sleep(Duration::from_millis(20)).await;
	}
	!alive(pid)
}

/// The pid an operand wrote to `file`, once it is there.
async fn pid_in(file: &Path) -> i32 {
	let start = Instant::now();
	loop {
		if let Some(pid) = std::fs::read_to_string(file)
			.ok()
			.and_then(|t| t.trim().parse().ok())
		{
			return pid;
		}
		assert!(start.elapsed() < Duration::from_secs(10), "no pid in {}", file.display());
		tokio::time::sleep(Duration::from_millis(10)).await;
	}
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_expires_with_124_and_leaves_no_process() {
	let mut s = session();
	let r = run(&mut s, "timeout 0.2 sleep 5").await;
	assert_eq!(r.status, 124, "{}", r.stderr);
	assert!(r.elapsed < Duration::from_secs(2), "took {:?}", r.elapsed);

	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let command = format!("timeout 0.2 /bin/sh -c 'echo $$ > {}; exec sleep 5'", file.display());
	let r = run(&mut s, &command).await;
	assert_eq!(r.status, 124, "{}", r.stderr);
	let pid = pid_in(&file).await;
	assert!(gone(pid, Duration::from_millis(500)).await, "sleep {pid} survived the timeout");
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
	let mut s = session();
	let r = run(&mut s, "f(){ sleep 5; }; timeout 0.2 f").await;
	assert_eq!(r.status, 124);
	assert!(r.elapsed < Duration::from_secs(2), "took {:?}", r.elapsed);
	let r = run(&mut s, "g(){ echo in-g \"$@\"; return 3; }; timeout 5 g x").await;
	assert_eq!((r.status, r.stdout.as_str()), (3, "in-g x\n"));
	let r = run(&mut s, "timeout 0.2 eval 'while :; do :; done'").await;
	assert_eq!((r.status, r.stderr.as_str()), (124, ""));
}

#[tokio::test(flavor = "multi_thread")]
async fn timeout_signals_and_statuses_follow_gnu() {
	let mut s = session();
	assert_eq!(run(&mut s, "timeout -s KILL 0.2 sleep 5").await.status, 137);
	assert_eq!(
		run(&mut s, "timeout --preserve-status 0.1 sleep 5")
			.await
			.status,
		143
	);
	let r = run(&mut s, "timeout -v 0.1 sleep 5").await;
	assert_eq!(r.status, 124);
	assert_eq!(r.stderr, "timeout: sending signal TERM to command 'sleep'\n");
}

/// A command that ignores the signal is killed after `-k`, external
/// grandchildren included.
#[tokio::test(flavor = "multi_thread")]
async fn kill_after_ends_a_command_that_ignores_the_signal() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let command = format!(
		"timeout -k 0.2 0.1 /bin/sh -c 'trap \"\" TERM; sleep 5 & echo $! > {}; wait'",
		file.display()
	);
	let r = run(&mut s, &command).await;
	assert_eq!(r.status, 137, "{}", r.stderr);
	assert!(r.elapsed < Duration::from_secs(2), "took {:?}", r.elapsed);
	let pid = pid_in(&file).await;
	assert!(gone(pid, Duration::from_millis(500)).await, "sleep {pid} survived -k");
}

/// After the signal, `timeout` waits for a command whose handler takes its
/// time, as GNU's does: no `KILL` without `-k`, in the foreground or not.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_waits_for_the_signal_handler() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	for (i, suffix) in ["", " & wait"].into_iter().enumerate() {
		let file = dir.path().join(format!("done{i}"));
		let command = format!(
			"timeout 0.2 /bin/sh -c 'trap \"sleep 1.5; echo done > {}; exit 0\" TERM; sleep 30 & \
			 wait'{suffix}",
			file.display()
		);
		let r = run(&mut s, &command).await;
		let status = if suffix.is_empty() { 124 } else { 0 };
		assert_eq!(r.status, status, "{command}: {}", r.stderr);
		assert!(r.elapsed >= Duration::from_millis(1600), "{command}: took {:?}", r.elapsed);
		assert_eq!(std::fs::read_to_string(&file).unwrap_or_default(), "done\n", "{command}");
	}
}

/// What the command leaves running dies when it ends, unlike under GNU's
/// `timeout`: a background program of an external that exited, one the
/// command still runs itself, and one an inner tool's command left.
#[tokio::test(flavor = "multi_thread")]
async fn timeout_kills_what_its_command_leaves_running() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	for (i, command) in [
		"timeout 5 /bin/sh -c '/bin/sleep 30 & echo $! > PIDFILE'",
		"f(){ /bin/sleep 30 & echo $! > PIDFILE; }; timeout 5 f",
		"timeout 5 env /bin/sh -c '/bin/sleep 30 & echo $! > PIDFILE'",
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
		assert!(gone(pid, Duration::from_secs(2)).await, "{command}: sleep {pid} survived");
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
	let command = format!("timeout 30 /bin/sh -c 'echo $$ > {}; exec sleep 30'", file.display());
	let trigger = cancel.clone();
	let probe = async {
		let pid = pid_in(&file).await;
		trigger.cancel();
		pid
	};
	let (r, pid) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert_eq!(r.status, 143);
	assert!(gone(pid, Duration::from_secs(3)).await, "sleep {pid} survived the cancel");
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
	let r = run(&mut s, "nohup sleep 30 & kill $!; wait $!; echo st=$?").await;
	assert_eq!(r.stdout, "st=143\n");
	assert!(r.elapsed < Duration::from_secs(5), "took {:?}", r.elapsed);
}

/// `nohup cmd &` outlives the cancel of the run that started it and the
/// session itself.
#[tokio::test(flavor = "multi_thread")]
async fn nohup_operand_survives_cancel_and_teardown() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let cancel = CancellationToken::new();
	let command =
		format!("nohup sh -c 'echo $$ > {}; exec sleep 30' >/dev/null 2>&1 & wait", file.display());
	let trigger = cancel.clone();
	let probe = async {
		let pid = pid_in(&file).await;
		trigger.cancel();
		pid
	};
	let (r, pid) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	let _reap = Reap(pid);
	assert_ne!(r.status, 0, "the run was cancelled");
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the nohup operand died with the cancel");
	assert_eq!(run(&mut s, "echo ok").await.stdout, "ok\n");
	drop(s);
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the nohup operand died with the session");
}

#[tokio::test(flavor = "multi_thread")]
async fn setsid_reports_its_command_status() {
	let mut s = session();
	assert_eq!(run(&mut s, "setsid false").await.status, 1);
	assert_eq!(run(&mut s, "setsid -w sh -c 'exit 7'").await.status, 7);
	let r = run(&mut s, "setsid").await;
	assert_eq!(r.status, 1);
	assert!(r.stderr.starts_with("setsid: no command specified\n"), "{}", r.stderr);
	let r = run(&mut s, "setsid -c true").await;
	assert_eq!(r.status, 1, "{}", r.stderr);
	let r = run(&mut s, "setsid -- echo -f").await;
	assert_eq!(r.stdout, "-f\n");
}

/// `setsid -f` answers 0 at once, and its program outlives the cancel of the
/// run that started it and the session itself.
#[tokio::test(flavor = "multi_thread")]
async fn setsid_fork_returns_at_once_and_survives_cancel_and_teardown() {
	let mut s = session();
	let dir = tempfile::tempdir().unwrap();
	let file = dir.path().join("pid");
	let cancel = CancellationToken::new();
	// The program writes its pid only after `setsid` answered and `echo` ran.
	let command = format!(
		"setsid -f sh -c 'sleep 0.2; echo $$ > {}; exec sleep 30' >/dev/null 2>&1; echo st=$?; \
		 sleep 30",
		file.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let pid = pid_in(&file).await;
		trigger.cancel();
		pid
	};
	let (r, pid) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	let _reap = Reap(pid);
	assert_eq!(r.stdout, "st=0\n", "setsid -f waited for its program");
	assert_ne!(r.status, 0, "the run was cancelled");
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the setsid -f program died with the cancel");
	drop(s);
	tokio::time::sleep(Duration::from_millis(1500)).await;
	assert!(alive(pid), "the setsid -f program died with the session");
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
	let r = run(&mut s, "sleep 30 & kill %1; wait %1; echo st=$?").await;
	assert_eq!(r.stdout, "st=143\n", "{}", r.stderr);
	assert!(r.elapsed < Duration::from_secs(5), "took {:?}", r.elapsed);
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
