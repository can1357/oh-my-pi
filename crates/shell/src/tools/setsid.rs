//! `setsid [-c] [-f] [-w] PROGRAM [ARG]...`: util-linux's `setsid` on pi's
//! detached trees ([`crate::bash::Lineage::detached`]).
//!
//! Every external pi starts already leads its own session, with no
//! controlling terminal. What a new session means to whoever asks for one is
//! that the program is no longer the shell's to end, so `setsid` runs its
//! command in a detached tree as `nohup` does: the session's cancel spares it
//! and the spawner leaves its externals running at teardown.
//!
//! As util-linux's `setsid` does in a script (not a process group leader, so
//! it `exec`s), it stands for the program and reports its status, and `$!` of
//! `setsid cmd &` is the program's pid. `-f` leaves the program running and
//! returns 0 at once; `-w` waits, which is the default anyway. `-c` fails: no
//! command pi runs has a controlling terminal to take.

use bstr::{BString, ByteSlice as _};

use super::{Child, Out, Placement, Turn};
use crate::bash::{CallOutcome, ShellApi, ToolCall};

/// util-linux's exit status for `setsid`'s own failures.
const EXIT_FAILURE: i32 = 1;

const USAGE_HINT: &str = "Try 'setsid --help' for more information.\n";

const HELP: &str = "\
Usage:
 setsid [options] <program> [arguments ...]

Run a program in a new session, immune to the shell's cancel and teardown.

Options:
 -c, --ctty     set the controlling terminal to the current one
                  (fails: pi runs commands without one)
 -f, --fork     return at once and leave the program running
 -w, --wait     wait for the program and exit with its status (the default)

 -h, --help     display this help
 -V, --version  display version
";

/// What an invocation asks for.
#[derive(Debug, PartialEq, Eq)]
enum Parsed {
	/// Run the command: forked (`-f` without `-w`) or waited for.
	Run { command: Vec<BString>, fork: bool },
	/// Print this on stdout, exit 0.
	Print(String),
	/// Print this on stderr, exit 1.
	Fail(String),
}

/// Long options, for unique-abbreviation matching as `getopt_long` does.
const LONG: [&str; 5] = ["ctty", "fork", "wait", "help", "version"];

/// The long option `spelled` names, or its usage error.
fn long(spelled: &str) -> Result<&'static str, String> {
	if let Some(&name) = LONG.iter().find(|&&name| name == spelled) {
		return Ok(name);
	}
	let mut found = LONG.iter().filter(|name| name.starts_with(spelled));
	match (found.next(), found.next()) {
		(Some(&name), None) => Ok(name),
		(Some(_), Some(_)) => Err(format!("setsid: option '--{spelled}' is ambiguous\n{USAGE_HINT}")),
		_ => Err(format!("setsid: unrecognized option '--{spelled}'\n{USAGE_HINT}")),
	}
}

/// Parse `argv` (with `setsid` itself) as util-linux does (`getopt_long`
/// with `+`): options end at the first operand or after `--`, and `-h` or
/// `-V` answers as soon as it is read.
fn parse(argv: &[BString]) -> Parsed {
	let (mut ctty, mut fork, mut wait) = (false, false, false);
	let mut i = 1;
	while let Some(arg) = argv.get(i) {
		let arg = arg.to_str_lossy();
		if arg == "--" {
			i += 1;
			break;
		}
		let flags: Vec<&str> = if let Some(spelled) = arg.strip_prefix("--") {
			let (spelled, inline) = match spelled.split_once('=') {
				Some((name, _)) => (name, true),
				None => (spelled, false),
			};
			let name = match long(spelled) {
				Ok(name) => name,
				Err(msg) => return Parsed::Fail(msg),
			};
			if inline {
				return Parsed::Fail(format!(
					"setsid: option '--{name}' doesn't allow an argument\n{USAGE_HINT}"
				));
			}
			vec![name]
		} else if arg.len() > 1 && arg.starts_with('-') {
			let mut flags = Vec::new();
			for flag in arg.chars().skip(1) {
				flags.push(match flag {
					'c' => "ctty",
					'f' => "fork",
					'w' => "wait",
					'h' => "help",
					'V' => "version",
					other => {
						return Parsed::Fail(format!(
							"setsid: invalid option -- '{other}'\n{USAGE_HINT}"
						));
					},
				});
			}
			flags
		} else {
			break;
		};
		for flag in flags {
			match flag {
				"ctty" => ctty = true,
				"fork" => fork = true,
				"wait" => wait = true,
				"help" => return Parsed::Print(HELP.to_owned()),
				_ => return Parsed::Print(format!("setsid (pi) {}\n", env!("CARGO_PKG_VERSION"))),
			}
		}
		i += 1;
	}
	let command = argv.get(i..).unwrap_or_default();
	if command.is_empty() {
		return Parsed::Fail(format!("setsid: no command specified\n{USAGE_HINT}"));
	}
	if ctty {
		return Parsed::Fail(String::from(
			"setsid: failed to set the controlling terminal: pi runs commands without one\n",
		));
	}
	Parsed::Run { command: command.to_vec(), fork: fork && !wait }
}

/// A `setsid` call.
pub(super) struct Setsid {
	pub(super) child: Child,
	call:             ToolCall,
	out:              Out,
	/// The command and where it runs, until it starts.
	command:          Option<(Vec<BString>, Placement)>,
	/// The answer that does not wait for the command.
	exit:             Option<i32>,
}

impl Setsid {
	pub(super) fn new(call: ToolCall) -> Self {
		let mut out = Out::default();
		let (command, exit) = match parse(&call.argv) {
			Parsed::Run { command, fork } => {
				let placement = if fork {
					Placement::Fork
				} else {
					Placement::Exec
				};
				(Some((command, placement)), None)
			},
			Parsed::Print(text) => {
				out.push(1, text);
				(None, Some(0))
			},
			Parsed::Fail(text) => {
				out.push(2, text);
				(None, Some(EXIT_FAILURE))
			},
		};
		Self { child: Child::default(), call, out, command, exit }
	}

	pub(super) fn advance(
		&mut self,
		api: &mut ShellApi<'_, '_>,
		turn: &mut Turn<'_>,
	) -> Option<CallOutcome> {
		if let Some((command, placement)) = self.command.take() {
			self
				.child
				.start(api, turn, &self.call, command, placement, "");
			if placement == Placement::Fork {
				self.exit = Some(0);
			}
		}
		let code = self.exit.or(self.child.status)?;
		self.out.flush(api).then_some(CallOutcome::Exit(code))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn parsed(argv: &[&str]) -> Parsed {
		let argv: Vec<BString> = std::iter::once("setsid")
			.chain(argv.iter().copied())
			.map(BString::from)
			.collect();
		parse(&argv)
	}

	fn run(argv: &[&str], fork: bool) -> Parsed {
		Parsed::Run { command: argv.iter().copied().map(BString::from).collect(), fork }
	}

	fn failure(argv: &[&str]) -> String {
		match parsed(argv) {
			Parsed::Fail(msg) => msg,
			other => panic!("{argv:?} parsed as {other:?}"),
		}
	}

	#[test]
	fn options_lead_and_end_at_the_first_operand() {
		assert_eq!(parsed(&["sleep", "1"]), run(&["sleep", "1"], false));
		assert_eq!(parsed(&["-f", "sleep", "1"]), run(&["sleep", "1"], true));
		assert_eq!(parsed(&["--fork", "sleep", "-f"]), run(&["sleep", "-f"], true));
		assert_eq!(parsed(&["--fo", "x"]), run(&["x"], true));
		assert_eq!(parsed(&["--", "-f", "x"]), run(&["-f", "x"], false));
		assert_eq!(parsed(&["-", "x"]), run(&["-", "x"], false));
		assert!(matches!(parsed(&["-h", "x"]), Parsed::Print(help) if help.starts_with("Usage:")));
		assert!(matches!(parsed(&["--version"]), Parsed::Print(v) if v.starts_with("setsid (pi)")));
	}

	/// `-w` wins over `-f`: the program is waited for, in either order.
	#[test]
	fn wait_overrides_fork() {
		assert_eq!(parsed(&["-fw", "x"]), run(&["x"], false));
		assert_eq!(parsed(&["-w", "-f", "x"]), run(&["x"], false));
		assert_eq!(parsed(&["-w", "x"]), run(&["x"], false));
	}

	#[test]
	fn usage_errors() {
		assert!(failure(&[]).starts_with("setsid: no command specified\n"));
		assert!(failure(&["-f"]).starts_with("setsid: no command specified\n"));
		assert!(failure(&["-x", "cmd"]).starts_with("setsid: invalid option -- 'x'\n"));
		assert!(failure(&["--nope", "cmd"]).starts_with("setsid: unrecognized option '--nope'\n"));
		assert!(failure(&["--fork=1", "cmd"]).starts_with("setsid: option '--fork' doesn't allow"));
		assert!(
			failure(&["-c", "cmd"]).starts_with("setsid: failed to set the controlling terminal")
		);
	}
}
