//! The `pgrep` process-matching command, moved from `omp-shell`.

use clap::Parser;

use crate::{
	host::{LossyString, ProcContext, Process},
	proc_match,
};

/// Finds processes matching the supplied selection criteria.
#[derive(Parser)]
#[command(disable_help_flag = true, disable_version_flag = true)]
pub(crate) struct PgrepCommand {
	#[arg(num_args = 0.., trailing_var_arg = true, allow_hyphen_values = true, value_parser = LossyString)]
	argv: Vec<String>,
}

impl Process for PgrepCommand {
	const USES_PATHS: bool = true;

	fn run(&self, context: &ProcContext) -> impl Future<Output = std::io::Result<i32>> + Send {
		proc_match::run(proc_match::ProcMatchMode::Grep, &self.argv, context)
	}
}

#[cfg(test)]
mod tests {
	use super::PgrepCommand;
	use crate::host::run_proc;

	#[cfg(unix)]
	fn matching_process() -> std::process::Child {
		std::process::Command::new("sleep")
			.arg("30")
			.spawn()
			.expect("spawn matching process")
	}

	/// The shell now hands process builtins raw operand bytes: a non-UTF-8
	/// pattern parses lossily instead of failing as a usage error.
	#[test]
	fn a_non_utf8_operand_parses_lossily() {
		use clap::Parser as _;

		#[cfg(unix)]
		let pattern = <std::ffi::OsString as std::os::unix::ffi::OsStringExt>::from_vec(b"caf\xe9".to_vec());
		#[cfg(windows)]
		let pattern = <std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x63, 0xD800]);
		let parsed = PgrepCommand::try_parse_from([std::ffi::OsString::from("pgrep"), pattern])
			.expect("a non-UTF-8 operand is not a usage error");
		assert!(parsed.argv[0].ends_with('\u{FFFD}'), "{:?}", parsed.argv);
	}

	async fn execute(argv: &[&str]) -> (i32, String) {
		let argv: Vec<&str> = std::iter::once("pgrep").chain(argv.iter().copied()).collect();
		let (code, out, _) = run_proc::<PgrepCommand>(&argv, None).await;
		(code, out)
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn exact_requires_the_longest_match_to_span_the_name() {
		let mut child = matching_process();
		let pid = child.id().to_string();
		let (whole, output) = execute(&["-x", "-p", &pid, "sl|sleep"]).await;
		let (prefix, _) = execute(&["-x", "-p", &pid, "slee"]).await;
		child.kill().expect("kill matching process");
		child.wait().expect("reap matching process");
		assert_eq!((whole, output), (0, format!("{pid}\n")));
		assert_eq!(prefix, 1);
	}

	/// `pkill -f bun test` must mean `'bun test'`: read as the alternatives
	/// `bun` or `test`, it signals every process mentioning either word.
	#[cfg(unix)]
	#[tokio::test]
	async fn operands_join_into_one_pattern() {
		let mut child = matching_process();
		let pid = child.id().to_string();
		let (phrase, output) = execute(&["-f", "-p", &pid, "sleep", "30"]).await;
		let (one_word, _) = execute(&["-f", "-p", &pid, "sleep", "31"]).await;
		child.kill().expect("kill matching process");
		child.wait().expect("reap matching process");
		assert_eq!((phrase, output), (0, format!("{pid}\n")));
		assert_eq!(one_word, 1);
	}

	#[tokio::test]
	async fn exits_one_when_no_process_matches() {
		let (code, output) = execute(&["-p", &i32::MAX.to_string()]).await;
		assert_eq!(code, 1);
		assert!(output.is_empty());
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn exits_zero_and_prints_matching_pid() {
		let mut child = matching_process();
		let pid = child.id();
		let (code, output) = execute(&["-p", &pid.to_string()]).await;
		child.kill().expect("kill matching process");
		child.wait().expect("reap matching process");
		assert_eq!(code, 0);
		assert_eq!(output, format!("{pid}\n"));
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn count_prints_number_of_matches() {
		let mut child = matching_process();
		let pid = child.id();
		let (code, output) = execute(&["-c", "-p", &pid.to_string()]).await;
		child.kill().expect("kill matching process");
		child.wait().expect("reap matching process");
		assert_eq!(code, 0);
		assert_eq!(output, "1\n");
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn quiet_suppresses_matching_output() {
		let mut child = matching_process();
		let pid = child.id();
		let (code, output) = execute(&["-q", "-p", &pid.to_string()]).await;
		child.kill().expect("kill matching process");
		child.wait().expect("reap matching process");
		assert_eq!(code, 0);
		assert!(output.is_empty());
	}
}
