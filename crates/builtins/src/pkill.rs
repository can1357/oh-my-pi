//! `pkill` process-signalling builtin moved from `omp-shell`.

use clap::Parser;

use crate::{
	host::{ProcContext, Process},
	proc_match,
};

/// Selects processes by name or attributes and sends them a signal.
#[derive(Parser)]
#[command(disable_help_flag = true, disable_version_flag = true)]
pub(crate) struct PkillCommand {
	/// Arguments interpreted by the shared process-matching engine.
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true)]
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

	#[cfg(unix)]
	#[tokio::test]
	async fn refuses_more_processes_than_the_cap() {
		// One process of ours the pattern spares, so only the cap can refuse.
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
		let (code, stderr) = cont(&["-v", NO_MATCH]).await;
		assert_eq!(code, 2, "{stderr}");
		assert_eq!(run_proc::<PkillCommand>(&["pkill", "-0", "-v", NO_MATCH], None).await.0, 0);
	}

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
		std::process::Command::new("sleep").arg(seconds).spawn().expect("spawn sleep")
	}

	#[cfg(unix)]
	fn reap(children: impl IntoIterator<Item = std::process::Child>) {
		for mut child in children {
			child.kill().expect("kill sleep");
			child.wait().expect("reap sleep");
		}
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

	#[cfg(any(target_os = "android", target_os = "linux"))]
	#[tokio::test]
	async fn realtime_signal_bounds_reach_the_builtin_without_signalling() {
		let max = libc::SIGRTMAX();
		assert_eq!(u8::from(run(&format!("-{max}")).await.exit_code), 1);
		assert_eq!(u8::from(run(&format!("-{}", max + 1)).await.exit_code), 2);
	}
}
