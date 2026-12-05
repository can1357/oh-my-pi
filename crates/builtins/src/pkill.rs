//! `pkill` process-signalling builtin moved from `omp-shell`.

use clap::Parser;

use crate::{
	host::{LossyString, ProcContext, Process},
	proc_match,
};

/// Selects processes by name or attributes and sends them a signal.
#[derive(Parser)]
#[command(disable_help_flag = true, disable_version_flag = true)]
pub(crate) struct PkillCommand {
	/// Arguments interpreted by the shared process-matching engine.
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true, value_parser = LossyString)]
	argv: Vec<String>,
}

impl Process for PkillCommand {
	const USES_PATHS: bool = true;

	fn run(&self, context: &ProcContext) -> impl Future<Output = std::io::Result<i32>> + Send {
		proc_match::run(proc_match::ProcMatchMode::Kill, &self.argv, context)
	}
}

#[cfg(test)]
mod tests {
	use super::PkillCommand;
	use crate::host::run_proc;

	const NO_MATCH: &str = "^__pi_pkill_test_no_such_process_6f239a1d__$";

	async fn run(args: &[&str]) -> i32 {
		let argv: Vec<&str> = std::iter::once("pkill").chain(args.iter().copied()).chain([NO_MATCH]).collect();
		run_proc::<PkillCommand>(&argv, None).await.0
	}

	#[tokio::test]
	async fn exits_one_when_no_process_matches() {
		assert_eq!(run(&[]).await, 1);
	}

	#[tokio::test]
	async fn accepts_a_signal_name() {
		assert_eq!(run(&["-TERM"]).await, 1);
	}

	#[tokio::test]
	async fn accepts_a_signal_number() {
		assert_eq!(run(&["-9"]).await, 1);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_patterns_that_match_every_process() {
		let _cap = CAP_SLEEPERS.lock().await;
		// Two processes of ours the patterns match, so the selection is never a
		// lone process however bare the machine. The pattern operands match
		// every process: an empty alternative (macOS's regcomp rejects it,
		// glibc's accepts it), a starred group, and any character.
		let children = [sleeper("31337.5"), sleeper("31337.5")];
		let mut codes = Vec::new();
		for pattern in ["__pi_pkill_test__||__never__", "(__pi_pkill_test__)*", "."] {
			codes.push((pattern, cont(&["-f", pattern]).await));
		}
		let (_, macos_error) = cont(&["-f", "a||b"]).await;
		reap(children);
		for (pattern, (code, stderr)) in codes {
			assert_eq!(code, 2, "{pattern}: {stderr}");
		}
		if cfg!(target_os = "macos") {
			assert!(macos_error.contains("Cannot compile regular expression `a||b' (empty (sub)expression)"), "{macos_error}");
		}
	}

	/// `pkill -CONT -f .` with one zombie (a finished child not yet reaped, so
	/// its `/proc/<pid>/cmdline` is empty) and two live `sleep` children, in a
	/// machine with far fewer than 33 matching processes. `.` selects every
	/// live process with a command line that this shell may signal, so the call
	/// must be refused (exit 2) however `-f` and the guard treat the zombie.
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn refuses_dot_pattern_with_one_zombie_in_view() {
		let (code, report) = dot_beside_a_zombie().await;
		assert_eq!(code, 2, "{report}");
	}

	/// A selection that spares a live process of ours (`sleep 31337.75`) is not
	/// every process this shell may signal, zombie in view or not: `pkill -CONT
	/// -f 'sleep 31337[.]5'` signals its two sleepers (exit 0).
	#[cfg(target_os = "linux")]
	#[tokio::test]
	async fn allows_a_selection_that_spares_a_live_process_beside_a_zombie() {
		let _cap = CAP_SLEEPERS.lock().await;
		let (mut zombie, zombie_state) = zombie();
		let children = [sleeper("31337.5"), sleeper("31337.5"), sleeper("31337.75")];
		let (code, stderr) = cont(&["-f", "sleep 31337[.]5"]).await;
		let after = census();
		reap(children);
		zombie.wait().expect("reap true");
		assert_eq!(code, 0, "{zombie_state}\n  after: {after}\n  stderr: {stderr}");
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_more_processes_than_the_cap() {
		// One process of ours the pattern spares, so only the cap can refuse.
		let _cap = CAP_SLEEPERS.lock().await;
		let mut children = vec![sleeper("31337.75")];
		children.extend(std::iter::repeat_with(|| sleeper("31337.25")).take(32));
		let at_cap = cont(&["-f", "sleep 31337[.]25"]).await;
		children.push(sleeper("31337.25"));
		let over_cap = cont(&["-f", "sleep 31337[.]25"]).await;
		reap(children);
		assert_eq!(at_cap.0, 0, "{}", at_cap.1);
		assert_eq!(over_cap.0, 2, "{}", over_cap.1);
		assert!(over_cap.1.contains("refusing to signal 33 processes"), "{}", over_cap.1);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_an_inverted_selection_but_still_probes() {
		// macOS `pkill` inverts with `-v`; elsewhere, as in procps-ng, only
		// `--inverse` does.
		let inverse = if cfg!(target_os = "macos") { "-v" } else { "--inverse" };
		let (code, stderr) = cont(&[inverse, NO_MATCH]).await;
		// A process the probe may signal even where every other one is an ancestor.
		let child = sleeper("31337.5");
		let probe = run_proc::<PkillCommand>(&["pkill", "-0", inverse, NO_MATCH], None).await.0;
		reap([child]);
		assert_eq!(code, 2, "{stderr}");
		assert!(stderr.contains("refusing -v"), "{stderr}");
		assert_eq!(probe, 0);
		if !cfg!(target_os = "macos") {
			let rejected = cont(&["-v", NO_MATCH]).await;
			assert_eq!(rejected, (2, "pkill: unrecognized option '-v'\n".to_owned()));
		}
	}

	/// Held while `refuses_more_processes_than_the_cap` has its 34 sleepers in
	/// view: they would carry another test's `-f .` past the cap of 32, a
	/// refusal for the wrong reason. The two tests that make a zombie hold it
	/// too, so neither sees the other's zombie. It holds only inside one test
	/// process: under `cargo nextest` each test runs in its own process.
	#[cfg(unix)]
	static CAP_SLEEPERS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

	/// `pkill -CONT ARGS`: the guards skip only `-0` probes, and a regressed
	/// guard must not take the machine down.
	#[cfg(unix)]
	async fn cont(args: &[&str]) -> (i32, String) {
		let argv: Vec<&str> = ["pkill", "-CONT"].into_iter().chain(args.iter().copied()).collect();
		let (code, _, stderr) = run_proc::<PkillCommand>(&argv, None).await;
		(code, stderr)
	}

	#[cfg(unix)]
	fn sleeper(seconds: &str) -> std::process::Child {
		let child = std::process::Command::new("sleep").arg(seconds).spawn().expect("spawn sleep");
		#[cfg(target_os = "linux")]
		let child = with_its_command_line(child, seconds);
		child
	}

	/// `child` once its `/proc/<pid>/cmdline` is `sleep <seconds>`: `spawn`
	/// returns while the child's exec is still under way; for a moment
	/// `/proc/<pid>/cmdline` shows this process's own command line, then
	/// nothing, until the kernel sets the child's, and until then `-f` cannot
	/// match its command line `sleep <seconds>`. Fails the test, the child
	/// killed and reaped, when it shows no such command line within 10 s.
	#[cfg(target_os = "linux")]
	fn with_its_command_line(mut child: std::process::Child, seconds: &str) -> std::process::Child {
		let pid = child.id();
		let path = format!("/proc/{pid}/cmdline");
		let expected = format!("sleep\0{seconds}\0");
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		loop {
			let read = std::fs::read(&path);
			if read.as_ref().is_ok_and(|bytes| bytes.as_slice() == expected.as_bytes()) {
				return child;
			}
			if std::time::Instant::now() >= deadline {
				let shown = read.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
				let killed = child.kill();
				let reaped = child.wait();
				panic!(
					"sleep pid {pid} shows no command line {expected:?} within 10 s; last read: {shown:?}; killed: {killed:?}; reaped: {reaped:?}"
				);
			}
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
	}

	#[cfg(unix)]
	fn reap(children: impl IntoIterator<Item = std::process::Child>) {
		for mut child in children {
			child.kill().expect("kill sleep");
			child.wait().expect("reap sleep");
		}
	}

	/// `pkill -CONT -f .` beside a zombie and two `sleep` children, holding
	/// [`CAP_SLEEPERS`]. Returns the exit code and a report of it with the
	/// `/proc` census before and after the call. Every child is reaped before it
	/// returns, the zombie last.
	#[cfg(target_os = "linux")]
	async fn dot_beside_a_zombie() -> (i32, String) {
		let _cap = CAP_SLEEPERS.lock().await;
		let (mut zombie, zombie_state) = zombie();
		let sleepers = [sleeper("31337.5"), sleeper("31337.5")];
		let before = census();
		let (code, stderr) = cont(&["-f", "."]).await;
		let after = census();
		reap(sleepers);
		zombie.wait().expect("reap true");
		let report = format!(
			"pkill -CONT -f . ({zombie_state}): exit {code}\n  before: {before}\n  after:  {after}\n  stderr: {stderr}"
		);
		eprintln!("{report}");
		(code, report)
	}

	/// A finished `true` child not reaped yet, and a note of its `/proc` state
	/// and command-line length. Fails the test, the child reaped, when it is no
	/// zombie within 10 s.
	#[cfg(target_os = "linux")]
	fn zombie() -> (std::process::Child, String) {
		let mut child = std::process::Command::new("true").spawn().expect("spawn true");
		let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
		while proc_state(child.id()) != Some('Z') && std::time::Instant::now() < deadline {
			std::thread::sleep(std::time::Duration::from_millis(5));
		}
		let state = proc_state(child.id());
		let cmdline = std::fs::read(format!("/proc/{}/cmdline", child.id())).map(|bytes| bytes.len());
		let note = format!("pid {} state {state:?}, cmdline bytes {cmdline:?}", child.id());
		if state != Some('Z') {
			let reaped = child.wait();
			panic!("no zombie within 10 s: {note}; reaped: {reaped:?}");
		}
		(child, note)
	}

	/// The state letter of `/proc/<pid>/stat` (`Z`: a zombie); `None` once the pid is gone.
	#[cfg(target_os = "linux")]
	fn proc_state(pid: u32) -> Option<char> {
		let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
		stat[stat.rfind(')')? + 1..].split_whitespace().next()?.chars().next()
	}

	/// `/proc` as `pkill` sees it now: how many processes, which are zombies,
	/// and how many have a command line.
	#[cfg(target_os = "linux")]
	fn census() -> String {
		let (mut total, mut with_command_line, mut zombies) = (0, 0, Vec::new());
		for entry in std::fs::read_dir("/proc").expect("read /proc").flatten() {
			let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else {
				continue;
			};
			let Some(state) = proc_state(pid) else {
				continue;
			};
			total += 1;
			if state == 'Z' {
				zombies.push(pid);
			}
			if std::fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|bytes| !bytes.is_empty()) {
				with_command_line += 1;
			}
		}
		format!(
			"{total} processes in /proc, {} zombies {zombies:?}, {with_command_line} with a command line",
			zombies.len()
		)
	}

	#[test]
	fn signal_operands_resolve_to_numbers() {
		use crate::proc_match::signal_number;

		assert_eq!(signal_number("TERM"), Some(15));
		assert_eq!(signal_number("SIGKILL"), Some(9));
		assert_eq!(signal_number("sigint"), Some(2));
		assert_eq!(signal_number("hup"), Some(1));
		assert_eq!(signal_number("0"), Some(0));
		assert_eq!(signal_number("EXIT"), Some(0));
		assert_eq!(signal_number("NOPE"), None);
		assert_eq!(signal_number("-1"), None);
	}
}
