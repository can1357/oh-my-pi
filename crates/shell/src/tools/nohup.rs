//! `nohup COMMAND [ARG]...`: runs the command in a detached subshell tree
//! ([`crate::bash::Lineage::detached`]) and reports its status.
//!
//! pi's `nohup` exists so a backgrounded server outlives the shell: the
//! session's cancel leaves a detached tree running and the spawner does not
//! end its externals at teardown. A signal aimed at the `nohup` itself
//! (`kill $!` of `nohup cmd &`, `kill %1`) still reaches the command, as it
//! reaches the program a real `nohup` `exec`s. Unlike coreutils, `SIGHUP` is
//! not masked and output is not redirected to `nohup.out`. A command it
//! cannot run is reported as coreutils' `nohup` reports it: `nohup: failed
//! to run command NAME: ERROR`, the name quoted as a shell word (`'NAME'`,
//! `"it's"`, `'a'$'\n''b'`) for the command's locale, as GNU's `nohup` reads
//! it, status 127 when nothing is found and 126 otherwise.

use bstr::{BString, ByteSlice};

use super::{Child, Out, Turn};
use crate::bash::{CallOutcome, ShellApi, ToolCall};

/// coreutils' exit status for `nohup`'s own failures.
const EXIT_FAILURE: i32 = 125;

const HELP: &str = "\
Usage: nohup COMMAND [ARG]...
  or:  nohup OPTION
Run COMMAND immune to the shell's teardown, in a new process group.

      --help     display this help and exit
      --version  output version information and exit
";

/// What an invocation asks for.
#[derive(Debug, PartialEq, Eq)]
enum Parsed {
	Run(Vec<BString>),
	Help,
	Version,
	Missing,
}

/// Parse `argv` (with `nohup` itself) as GNU nohup does: `--help` and
/// `--version` only as the first argument, and one leading `--` ends option
/// processing (`nohup -- --help` runs a command named `--help`).
fn parse(argv: &[BString]) -> Parsed {
	let mut operands = argv.get(1..).unwrap_or_default();
	match operands.first().map(|a| a.as_slice()) {
		Some(b"--help") => return Parsed::Help,
		Some(b"--version") => return Parsed::Version,
		Some(b"--") => operands = &operands[1..],
		_ => {},
	}
	if operands.is_empty() {
		Parsed::Missing
	} else {
		Parsed::Run(operands.to_vec())
	}
}

/// A `nohup` call.
pub(super) struct Nohup {
	pub(super) child: Child,
	call:             ToolCall,
	out:              Out,
	/// The command, until it starts.
	command:          Option<Vec<BString>>,
	/// The command's name, once it started.
	name:             BString,
	/// The answer without running anything.
	exit:             Option<i32>,
}

impl Nohup {
	pub(super) fn new(call: ToolCall) -> Self {
		let mut out = Out::default();
		let (command, exit) = match parse(&call.argv) {
			Parsed::Run(command) => (Some(command), None),
			Parsed::Help => {
				out.push(1, HELP);
				(None, Some(0))
			},
			Parsed::Version => {
				out.push(1, format!("nohup (pi) {}\n", env!("CARGO_PKG_VERSION")));
				(None, Some(0))
			},
			Parsed::Missing => {
				out.push(2, "nohup: missing operand\n");
				(None, Some(EXIT_FAILURE))
			},
		};
		// A program it cannot run is reported as GNU's `nohup` reports it.
		let child = Child { reports: true, ..Child::default() };
		Self { child, call, out, command, name: BString::default(), exit }
	}

	pub(super) fn advance(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
	) -> Option<CallOutcome> {
		if let Some(command) = self.command.take() {
			self.name = command.first().cloned().unwrap_or_default();
			self.child.start(api, turn, &self.call, command, true, "");
		}
		let code = self.exit.or(self.child.status)?;
		// Quoted for the command's locale as GNU's `nohup` reads it after
		// `setlocale(LC_ALL, "")`. A value that is not UTF-8 is set all the
		// same and names no locale that loads, so it leaves GNU's in C: it
		// reads here as U+FFFD, which names none either.
		let env = &self.call.env;
		let var = |name: &str| {
			env.get(name.as_bytes())
				.map(|value| value.to_str().unwrap_or("\u{fffd}"))
		};
		let quoted = || omp_builtins::quote_shell_word(var, &self.name);
		if let Some(msg) = self.child.cannot_run("nohup", quoted) {
			self.out.push(2, msg);
		}
		self.out.flush(api).then_some(CallOutcome::Exit(code))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn parsed(argv: &[&str]) -> Parsed {
		let argv: Vec<BString> = std::iter::once("nohup")
			.chain(argv.iter().copied())
			.map(BString::from)
			.collect();
		parse(&argv)
	}

	fn run(argv: &[&str]) -> Parsed {
		Parsed::Run(argv.iter().copied().map(BString::from).collect())
	}

	#[test]
	fn options_only_lead_and_one_dashdash_ends_them() {
		assert_eq!(parsed(&["--", "sleep", "1"]), run(&["sleep", "1"]));
		assert_eq!(parsed(&["--", "--", "x"]), run(&["--", "x"]));
		assert_eq!(parsed(&["--", "--help"]), run(&["--help"]));
		assert_eq!(parsed(&["echo", "a", "--", "b"]), run(&["echo", "a", "--", "b"]));
		assert_eq!(parsed(&["--help"]), Parsed::Help);
		assert_eq!(parsed(&["--version"]), Parsed::Version);
		assert_eq!(parsed(&[]), Parsed::Missing);
		assert_eq!(parsed(&["--"]), Parsed::Missing);
	}
}
