//! The directories a recorded command worked in over `ssh HOST`, read from its
//! syntax tree.
//!
//! Nothing is evaluated: a word an expansion or a glob takes part in names no
//! directory, and after a `cd` that cannot be read, or anything else that may
//! have changed it, the directory stays unknown until the next absolute one.
//!
//! A `cd`, and what comes before it in an `&&` list, is taken to have worked,
//! except in what runs only because the `cd` failed: that is read from the
//! directory before it. What follows an `exit` in the same list never runs.
//! After a loop with both a `cd` and a `break` or `continue`, the directory is
//! unknown.
//!
//! What `sudo` or `doas` runs on the host begins where its caller was, but the
//! home of the other account is unknown.

use alloc::{rc::Rc, string::String, vec::Vec};

use crate::{
	bash::{
		syntax::{
			AndOr, AndOrOp, AssignValue, CaseTerm, Command, CommandKind, Features, List, NO_ALIASES,
			Parser, Part, Pipeline, Redir, RedirFd, RedirOp, RedirTarget, Sep, Seq, Simple, TextMode,
			Word, WordPart, ansi_decode_all, parse_text,
			tree::{Case, If, While},
		},
		trace::viz::embedded::{self, ShellScript},
	},
	git::guard::GitCall,
};

/// A directory a command worked in on an SSH host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshDirectory {
	/// SSH destination (`host`, `user@host`, `user@host:port`) as the command
	/// spells it.
	pub host: String,
	/// Absolute, or `~` / `~/…` for the account's home.
	pub dir:  String,
	/// A Git command that needs a repository ran here.
	pub git:  bool,
}

/// Stands in a decoded word for what a shell would expand.
const EXPANSION: &[u8] = b"${_}";
/// `sh -c 'sh -c …'` nesting that is still read.
const MAX_DEPTH: usize = 4;
/// Git commands that also run outside a repository.
const REPOSITORY_FREE: [&str; 7] =
	["clone", "init", "ls-remote", "config", "version", "help", "credential"];
/// Variables that point Git at another repository than the one it runs in.
const REPOSITORY_VARIABLES: [&str; 2] = ["GIT_DIR", "GIT_WORK_TREE"];
/// `ssh` options without a value.
const SSH_SWITCHES: &str = "46AaCfgKkMNnqsTtvXxYy";
/// Those of [`SSH_SWITCHES`] with which no shell there reads the standard
/// input.
const SSH_WITHOUT_STDIN: &str = "fNns";
/// `ssh -o` settings that can do the same, or name a command.
const SSH_STDIN_SETTINGS: [&str; 4] =
	["forkafterauthentication", "remotecommand", "sessiontype", "stdinnull"];
/// `ssh` options whose value does not change which host answers.
const SSH_NEUTRAL_VALUES: &str = "BbcDEeILmRSwi";
/// `sudo` options without a value, with which it runs a command here.
const SUDO_SWITCHES: &str = "ABbEHikNnPSs";
/// Such options with a value.
const SUDO_VALUES: &str = "aCcDgprTtu";
/// The long names of both.
const SUDO_LONG: [(&str, &str); 22] = [
	("askpass", "A"),
	("auth-type", "a"),
	("background", "b"),
	("bell", "B"),
	("chdir", "D"),
	("close-from", "C"),
	("command-timeout", "T"),
	("group", "g"),
	("login", "i"),
	("login-class", "c"),
	("no-update", "N"),
	("non-interactive", "n"),
	("preserve-env", "E"),
	("preserve-groups", "P"),
	("prompt", "p"),
	("reset-timestamp", "k"),
	("role", "r"),
	("set-home", "H"),
	("shell", "s"),
	("stdin", "S"),
	("type", "t"),
	("user", "u"),
];
/// [`SUDO_SWITCHES`] of `doas`, whose `-C` and `-L` run nothing.
const DOAS_SWITCHES: &str = "ns";
/// [`SUDO_VALUES`] of `doas`.
const DOAS_VALUES: &str = "au";

/// Every directory `command` worked in over `ssh`.
pub fn ssh_directories(command: &str) -> Vec<SshDirectory> {
	let mut reader = Reader {
		found:      Vec::new(),
		host:       None,
		foreign:    false,
		redirected: false,
		stdin:      None,
		functions:  Vec::new(),
		body:       None,
		jumps:      None,
	};
	reader.script(command, Dir::Unknown, 0);
	reader.found
}

struct Reader {
	found:      Vec<SshDirectory>,
	/// Where the commands being read run; `None` is this machine.
	host:       Option<String>,
	/// Another account than the one `ssh` reached may run the commands being
	/// read, so a `~` among them names a home that is not known.
	foreign:    bool,
	/// One of [`REPOSITORY_VARIABLES`] is set for the commands being read.
	redirected: bool,
	/// What the commands being read find on their standard input, as far as the
	/// command spells it; the first shell or `ssh` that reads it takes it.
	stdin:      Option<String>,
	/// Those the shell being read has defined so far.
	functions:  Vec<Function>,
	/// The function whose body is being read, outside its subshells.
	body:       Option<Function>,
	/// How many of the loops being read a `break` or `continue` may leave;
	/// `None` outside the loops of this shell.
	jumps:      Option<usize>,
}

/// What a call of a shell function does to the directory of its caller.
#[derive(Default)]
struct Function {
	name:  String,
	/// A command in the body may change the directory.
	moves: bool,
	/// A command in the body may end the shell.
	exits: bool,
	/// What else the body runs: a function among it can be defined later.
	calls: Vec<String>,
}

/// Where the shell is at one point of the script.
#[derive(Clone, PartialEq, Eq)]
enum Dir {
	Known(Rc<str>),
	Unknown,
	/// No run gets to this point.
	Unreached,
}

impl Dir {
	fn known(&self) -> Option<&str> {
		match self {
			Self::Known(dir) => Some(dir),
			Self::Unknown | Self::Unreached => None,
		}
	}

	/// Where the shell is when it got here from either of two points.
	fn or(self, other: Self) -> Self {
		match (self, other) {
			(Self::Unreached, dir) | (dir, Self::Unreached) => dir,
			(dir, other) if dir == other => dir,
			_ => Self::Unknown,
		}
	}
}

impl From<Option<String>> for Dir {
	fn from(dir: Option<String>) -> Self {
		dir.map_or(Self::Unknown, |dir| Self::Known(dir.into()))
	}
}

/// Where a command leaves the shell.
struct Ends {
	/// If it succeeded.
	ok:     Dir,
	/// If it failed.
	failed: Dir,
	/// Whatever its status, each `cd` taken to have worked.
	next:   Dir,
	/// Whether it succeeds when its `cd` works; `None` if no `cd` decides that.
	works:  Option<bool>,
	/// It may have changed the directory.
	moved:  bool,
}

impl Ends {
	/// A command that leaves the shell in `dir`.
	fn at(dir: &Dir) -> Self {
		Self {
			ok:     dir.clone(),
			failed: dir.clone(),
			next:   dir.clone(),
			works:  None,
			moved:  false,
		}
	}

	/// A command that may have moved the shell anywhere, whatever its status.
	fn anywhere() -> Self {
		Self { moved: true, ..Self::at(&Dir::Unknown) }
	}

	/// Whether the command, begun in `start`, left the shell there.
	fn stays_at(&self, start: &Dir) -> bool {
		!self.moved || self.next.known().is_some() && self.next == *start
	}

	/// Where the command after a `;` runs.
	fn resume(self) -> Dir {
		match self.next {
			// The run where each `cd` worked has ended: `cd /a && exit; …`.
			Dir::Unreached => self.ok.or(self.failed),
			next => next,
		}
	}

	/// The end of `self` followed by `yes` where it succeeded and by `no` where
	/// it failed. `likely` is its status in the run where each `cd` worked;
	/// `None` if that can be either.
	fn then(self, likely: Option<bool>, yes: Self, no: Self) -> Self {
		let Self { ok, failed, next, moved, .. } = self;
		let yes_stays = yes.stays_at(&ok);
		let no_stays = no.stays_at(&failed);
		let after = |branch: &Self, stays: bool| {
			if stays && branch.next != Dir::Unreached {
				next.clone()
			} else {
				branch.next.clone()
			}
		};
		let after_yes = after(&yes, yes_stays);
		let after_no = after(&no, no_stays);
		let (next, works) = match likely {
			Some(true) if no_stays => (after_yes, yes.works),
			Some(false) if yes_stays => (after_no, no.works),
			Some(true) => (after_yes.or(after_no), yes.works),
			Some(false) => (after_yes.or(after_no), no.works),
			None => (after_yes.or(after_no), None),
		};
		Self {
			ok: yes.ok.or(no.ok),
			failed: yes.failed.or(no.failed),
			next,
			works,
			moved: moved | yes.moved | no.moved,
		}
	}
}

impl Reader {
	fn note(&mut self, dir: &Dir, git: bool) {
		let (Some(dir), Some(host)) = (dir.known(), &self.host) else {
			return;
		};
		if let Some(known) = self
			.found
			.iter_mut()
			.find(|known| known.dir == dir && known.host == *host)
		{
			known.git |= git;
			return;
		}
		self
			.found
			.push(SshDirectory { host: host.clone(), dir: dir.into(), git });
	}

	/// Reads what leaves the directory, the variables and the loops around it
	/// alone.
	fn apart(&mut self, read: impl FnOnce(&mut Self)) {
		let redirected = self.redirected;
		let body = self.body.take();
		let jumps = self.jumps.take();
		read(self);
		self.jumps = jumps;
		self.body = body;
		self.redirected = redirected;
	}

	/// Reads `text` up to its first syntax error, as a shell of its own runs it.
	fn script(&mut self, text: &str, mut dir: Dir, depth: usize) {
		self.apart(|reader| {
			let mut parser = Parser::new(text.as_bytes(), Features::NONE, NO_ALIASES);
			while let Some(Ok(command)) = parser.next_command() {
				dir = reader.list(command.list(), &dir, depth).resume();
			}
		});
	}

	fn subshell(&mut self, list: List<'_>, dir: &Dir, depth: usize) {
		self.apart(|reader| {
			reader.list(list, dir, depth);
		});
	}

	fn list(&mut self, list: List<'_>, dir: &Dir, depth: usize) -> Ends {
		let mut ends = Ends::at(dir);
		for item in list.items() {
			let moved = ends.moved;
			let start = ends.resume();
			if matches!(item.sep(), Sep::Amp | Sep::Disown) {
				self.apart(|reader| {
					reader.and_or(item.and_or(), &start, depth);
				});
				ends = Ends::at(&start);
			} else {
				ends = self.and_or(item.and_or(), &start, depth);
			}
			ends.moved |= moved;
		}
		ends
	}

	fn and_or(&mut self, and_or: AndOr<'_>, dir: &Dir, depth: usize) -> Ends {
		let mut ends = self.pipeline(and_or.first(), dir, depth);
		for (op, pipeline) in and_or.rest() {
			let likely = Some(ends.works.unwrap_or(true));
			ends = if op == AndOrOp::And {
				let yes = self.pipeline(pipeline, &ends.ok, depth);
				let no = Ends { ok: Dir::Unreached, works: Some(false), ..Ends::at(&ends.failed) };
				ends.then(likely, yes, no)
			} else {
				let yes = Ends { failed: Dir::Unreached, works: ends.works, ..Ends::at(&ends.ok) };
				let no = self.pipeline(pipeline, &ends.failed, depth);
				ends.then(likely, yes, no)
			};
		}
		ends
	}

	fn pipeline(&mut self, pipeline: Pipeline<'_>, dir: &Dir, depth: usize) -> Ends {
		let stages = pipeline.stages();
		if let Some(command) = stages.one() {
			let mut ends = self.command(command, dir, depth);
			if pipeline.bang() {
				core::mem::swap(&mut ends.ok, &mut ends.failed);
				ends.works = ends.works.map(|works| !works);
			}
			return ends;
		}
		for (index, command) in stages.iter().enumerate() {
			// Only the first stage reads what the pipeline is given.
			let outer = (index > 0).then(|| self.stdin.take());
			self.apart(|reader| {
				reader.command(command, dir, depth);
			});
			if let Some(outer) = outer {
				self.stdin = outer;
			}
		}
		Ends::at(dir)
	}

	/// Reads the arms of a `case`, of which any may run, or none.
	fn selection(&mut self, case: Case<'_>, dir: &Dir, depth: usize) -> Ends {
		let mut moved = false;
		// Where the patterns of the next arm are tried.
		let mut tried = dir.clone();
		// Where the arm above goes on into the next one.
		let mut through = Dir::Unreached;
		let mut left = Dir::Unreached;
		for arm in case.arms() {
			let above = core::mem::replace(&mut through, Dir::Unreached);
			let start = tried.clone().or(above);
			let ends = self.list(arm.body(), &start, depth);
			moved |= ends.moved;
			let end = ends.resume();
			match arm.term() {
				CaseTerm::Break => left = left.or(end),
				CaseTerm::FallThrough => through = end,
				CaseTerm::Continue => tried = tried.or(end),
			}
		}
		Ends { moved, ..Ends::at(&left.or(through).or(tried)) }
	}

	/// Reads a loop; one that a `break` or `continue` may leave elsewhere leaves
	/// the directory unknown.
	fn looped(&mut self, dir: &Dir, read: impl FnOnce(&mut Self) -> Ends) -> Ends {
		let outer = self.jumps.replace(0);
		let ends = read(self);
		let jumps = core::mem::replace(&mut self.jumps, outer).unwrap_or(0);
		self.jumps = outer.map(|outer| outer.max(jumps.saturating_sub(1)));
		if jumps == 0 {
			ends
		} else if ends.moved {
			Ends::anywhere()
		} else {
			Ends::at(dir)
		}
	}

	/// Reads the body of a loop that may have no round.
	fn rounds(&mut self, body: List<'_>, dir: &Dir, depth: usize) -> Ends {
		self.looped(dir, |reader| {
			let ends = reader.list(body, dir, depth);
			// With a round that ends the shell, only a loop without one goes on.
			let ended = reader.jumps == Some(0) && ends.ok == ends.failed && ends.ok == Dir::Unreached;
			if ended || !ends.stays_at(dir) {
				Ends::anywhere()
			} else {
				Ends { moved: ends.moved, ..Ends::at(dir) }
			}
		})
	}

	fn choice(&mut self, choice: If<'_>, dir: &Dir, depth: usize) -> Ends {
		let mut arms: Vec<(Ends, Ends)> = Vec::with_capacity(choice.arms().len());
		for arm in choice.arms() {
			let start = arms.last().map_or(dir, |(cond, _)| &cond.failed);
			let cond = self.list(arm.cond, start, depth);
			let body = self.list(arm.body, &cond.ok, depth);
			arms.push((cond, body));
		}
		let start = arms.last().map_or(dir, |(cond, _)| &cond.failed);
		let rest = match choice.else_body() {
			Some(body) => self.list(body, start, depth),
			// Without a condition that holds, `if` succeeds.
			None => Ends { failed: Dir::Unreached, ..Ends::at(start) },
		};
		arms.into_iter().rev().fold(rest, |rest, (cond, body)| {
			let likely = cond.works;
			cond.then(likely, body, rest)
		})
	}

	fn repetition(&mut self, repetition: While<'_>, dir: &Dir, depth: usize) -> Ends {
		let cond = self.list(repetition.cond(), dir, depth);
		let (enter, leave) = if repetition.until() {
			(cond.failed, cond.ok)
		} else {
			(cond.ok, cond.failed)
		};
		let body = self.list(repetition.body(), &enter, depth);
		// What was read of the condition holds each time it is tried only if a
		// round ends where the loop began.
		let after = if enter == Dir::Unreached || body.stays_at(&enter) && enter == *dir {
			leave
		} else {
			Dir::Unknown
		};
		Ends { moved: cond.moved | body.moved, ..Ends::at(&after) }
	}

	fn command(&mut self, command: Command<'_>, dir: &Dir, depth: usize) -> Ends {
		let given = command.redirs().iter().rfind(|redir| feeds_stdin(*redir));
		let outer = given.map(|redir| core::mem::replace(&mut self.stdin, input_text(redir)));
		let ends = match command.kind() {
			CommandKind::Simple(simple) => self.simple(simple, dir, depth),
			CommandKind::Brace(list) => self.list(list, dir, depth),
			CommandKind::Subshell(list) => {
				self.subshell(list, dir, depth);
				Ends::at(dir)
			},
			CommandKind::If(command) => self.choice(command, dir, depth),
			CommandKind::While(command) => {
				self.looped(dir, |reader| reader.repetition(command, dir, depth))
			},
			CommandKind::For(command) | CommandKind::Select(command) => {
				self.rounds(command.body(), dir, depth)
			},
			CommandKind::ArithFor(command) => self.rounds(command.body(), dir, depth),
			CommandKind::Case(command) => self.selection(command, dir, depth),
			CommandKind::FuncDef(function) => {
				let outer = self.body.replace(Function {
					name: String::from_utf8_lossy(function.name()).into_owned(),
					..Function::default()
				});
				let jumps = self.jumps.take();
				let moves = self.command(function.body(), &Dir::Unknown, depth).moved;
				self.jumps = jumps;
				let read = core::mem::replace(&mut self.body, outer);
				self
					.functions
					.extend(read.map(|read| Function { moves, ..read }));
				Ends::at(dir)
			},
			_ => Ends::at(dir),
		};
		if let Some(outer) = outer {
			self.stdin = outer;
		}
		ends
	}

	/// Reads the command and process substitutions in a word; each is a
	/// subshell.
	fn substitutions(&mut self, parts: Seq<'_, WordPart<'_>>, dir: &Dir, depth: usize) {
		for part in parts {
			match part.get() {
				Part::DQuote(inner) => self.substitutions(inner, dir, depth),
				Part::Comsub(sub) => self.subshell(sub.body(), dir, depth),
				Part::ProcSub(sub) => self.subshell(sub.body(), dir, depth),
				_ => {},
			}
		}
	}

	fn simple(&mut self, simple: Simple<'_>, dir: &Dir, depth: usize) -> Ends {
		for assign in simple.assigns() {
			if let AssignValue::Scalar(word) = assign.value() {
				self.substitutions(word.parts(), dir, depth);
			}
		}
		for word in simple.words() {
			self.substitutions(word.parts(), dir, depth);
		}
		let foreign = self.foreign;
		let home = if foreign { Tilde::Foreign } else { Tilde::Own };
		let words: Vec<String> = simple
			.words()
			.iter()
			.map(|word| decode(word, home))
			.collect();
		let redirected = self.redirected;
		self.redirected |= simple.assigns().iter().any(|assign| {
			REPOSITORY_VARIABLES
				.iter()
				.any(|name| name.as_bytes() == assign.name())
		});
		let Some(first) = words.first() else {
			// Without a command the assignment lasts.
			return Ends::at(dir);
		};
		let ends = self.run(simple, &words, dir, depth);
		self.foreign = foreign;
		self.redirected = redirected
			|| matches!(first.as_str(), "export" | "declare" | "typeset")
				&& words.iter().any(|word| sets_repository(word));
		ends
	}

	/// The command being read ends the shell.
	fn exited(&mut self) -> Ends {
		if let Some(body) = &mut self.body {
			body.exits = true;
		}
		Ends::at(&Dir::Unreached)
	}

	/// Whether `name` is a function that `does` something, itself or through
	/// another one.
	fn calls(&self, name: &str, does: fn(&Function) -> bool) -> bool {
		let mut names = alloc::vec![name];
		let mut at = 0;
		while let Some(&name) = names.get(at) {
			at += 1;
			for function in self
				.functions
				.iter()
				.filter(|function| function.name == name)
			{
				if does(function) {
					return true;
				}
				for call in &function.calls {
					if !names.contains(&call.as_str()) {
						names.push(call);
					}
				}
			}
		}
		false
	}

	/// Reads the command `simple` runs, given its decoded `words`.
	fn run(&mut self, simple: Simple<'_>, words: &[String], dir: &Dir, depth: usize) -> Ends {
		if *dir == Dir::Unreached {
			return Ends::at(dir);
		}
		let mut at = 0;
		let mut elsewhere = false;
		let mut replaced = false;
		// Behind `sudo` only programs run, no builtins or functions.
		let mut elevated = false;
		// `sudo` was given no command, but starts a shell.
		let mut shell = false;
		loop {
			let Some(word) = words.get(at) else {
				if elevated {
					break;
				}
				return Ends::at(dir);
			};
			let name = word.rsplit('/').next().unwrap_or(word);
			// As another account, `ssh` here may reach another one there.
			if matches!(name, "sudo" | "doas") && self.host.is_some() {
				let Some(call) = elevated_call(name, &words[at + 1..]) else {
					return if replaced {
						self.exited()
					} else {
						Ends::at(dir)
					};
				};
				let taken = &words[at + 1..][..call.command];
				self.redirected |= taken.iter().any(|word| sets_repository(word));
				self.foreign = true;
				elevated = true;
				elsewhere |= call.elsewhere;
				at += 1 + call.command;
				shell = call.shell && at == words.len();
				continue;
			}
			if matches!(name, "sudo" | "doas" | "uv" | "ssh")
				|| elevated && matches!(name, "command" | "builtin" | "exec")
			{
				break;
			}
			if matches!(name, "command" | "builtin") {
				at += 1;
				continue;
			}
			let Some((skip, _)) = embedded::launcher(&words[at..]) else {
				break;
			};
			if name == "env" {
				let taken = words.get(at + 1..at + skip).unwrap_or_default();
				self.redirected |= taken.iter().any(|word| sets_repository(word));
				match env_moves(taken) {
					Some(EnvMove::Directory) => elsewhere = true,
					Some(EnvMove::Command) => return Ends::at(dir),
					None => {},
				}
			}
			replaced |= name == "exec";
			at += skip;
		}
		let unknown = Dir::Unknown;
		let start = if elsewhere { &unknown } else { dir };
		let ends = if shell {
			self.shell(ShellScript::Stdin, start, depth);
			Ends::at(dir)
		} else if elevated {
			self.program(words.get(at..).unwrap_or_default(), start, depth);
			Ends::at(dir)
		} else {
			let ends = self.call(simple, words, at, start, depth);
			// With `elsewhere` the shell itself stays where it is.
			if elsewhere { Ends::at(dir) } else { ends }
		};
		// `exec` ends the shell.
		if replaced { self.exited() } else { ends }
	}

	/// Reads the command whose name is the word `at`.
	fn call(
		&mut self,
		simple: Simple<'_>,
		words: &[String],
		at: usize,
		dir: &Dir,
		depth: usize,
	) -> Ends {
		let name = words[at].rsplit('/').next().unwrap_or(&words[at]);
		let args = &words[at + 1..];
		if let Some(body) = &mut self.body {
			body.calls.push(words[at].clone());
		}
		let mut ends = Ends::at(dir);
		match name {
			"cd" | "pushd" | "popd" => {
				let target = if name == "popd" {
					Dir::Unknown
				} else {
					change_directory(name, args, dir.known(), !self.foreign).into()
				};
				self.note(&target, false);
				ends = Ends {
					ok:     target.clone(),
					failed: dir.clone(),
					next:   target,
					works:  Some(true),
					moved:  true,
				};
			},
			// What `eval` and `source` run is not read.
			"eval" | "source" | "." => ends = Ends::anywhere(),
			":" | "true" => ends.failed = Dir::Unreached,
			"false" => ends.ok = Dir::Unreached,
			"exit" => ends = self.exited(),
			"return" if self.body.is_some() => ends = Ends::at(&Dir::Unreached),
			"break" | "continue" if let Some(jumps) = &mut self.jumps => {
				let levels = args
					.first()
					.map_or(1, |arg| arg.parse().unwrap_or(usize::MAX));
				*jumps = levels.max(*jumps);
				ends = Ends::at(&Dir::Unreached);
			},
			// Out of place, some shells go on after it and others end.
			"return" | "break" | "continue" => ends = Ends::anywhere(),
			"git" => self.program(&words[at..], dir, depth),
			"ssh" if self.host.is_none() => {
				let Some(call) = ssh_call(args) else {
					return ends;
				};
				let input = if call.stdin { self.stdin.take() } else { None };
				let text = if call.command < args.len() {
					self.stdin = input;
					// `ssh` joins its words with spaces, and the shell there reads
					// the result.
					simple
						.words()
						.iter()
						.skip(at + 1 + call.command)
						.map(|word| decode(word, Tilde::Handed))
						.collect::<Vec<_>>()
						.join(" ")
				} else if let Some(input) = input {
					// The login shell reads its commands from there.
					input
				} else {
					return ends;
				};
				self.host = Some(call.host);
				// The variables here are not set there.
				let redirected = core::mem::take(&mut self.redirected);
				let functions = core::mem::take(&mut self.functions);
				self.script(&text, Dir::Known("~".into()), depth + 1);
				self.functions = functions;
				self.redirected = redirected;
				self.host = None;
				self.stdin = None;
			},
			_ if self.calls(&words[at], |function| function.moves) => ends = Ends::anywhere(),
			// Whether it ends the shell this time is not known.
			_ if self.calls(&words[at], |function| function.exits) => ends.next = Dir::Unreached,
			_ => self.program(&words[at..], dir, depth),
		}
		ends
	}

	/// Reads the program `words` start in `dir`: Git, or a shell with a script.
	fn program(&mut self, words: &[String], dir: &Dir, depth: usize) {
		let [name, args @ ..] = words else {
			return;
		};
		if name.rsplit('/').next() != Some("git") {
			if let Some(script) = embedded::shell_source(words) {
				self.shell(script, dir, depth);
			}
			return;
		}
		let Some(call) = GitCall::parse(args) else {
			return;
		};
		if call.redirected || self.redirected {
			return;
		}
		let target = call
			.dirs
			.iter()
			.fold(dir.clone(), |dir, next| resolve(dir.known(), next).into());
		let git = !call.name.contains('$') && !REPOSITORY_FREE.contains(&call.name);
		self.note(&target, git);
	}

	/// Reads what a shell started in `dir` runs.
	fn shell(&mut self, script: ShellScript<'_>, dir: &Dir, depth: usize) {
		if depth >= MAX_DEPTH {
			return;
		}
		match script {
			ShellScript::Operand(script) => self.script(script, dir.clone(), depth + 1),
			ShellScript::Stdin => {
				if let Some(script) = self.stdin.take() {
					self.script(&script, dir.clone(), depth + 1);
				}
			},
		}
	}
}

/// A `sudo` or `doas` call that runs something on the same file system.
struct ElevatedCall {
	/// Index of the command's first word; past the arguments without one.
	command:   usize,
	/// It may run in another directory than the caller's.
	elsewhere: bool,
	/// A shell is started, which without a command reads the standard input.
	shell:     bool,
}

/// Reads the arguments of `name`, `sudo` or `doas`; `None` when an option keeps
/// it from running a command, or has it run on another host or below another
/// root.
fn elevated_call(name: &str, args: &[String]) -> Option<ElevatedCall> {
	let sudo = name == "sudo";
	let (switches, values) = if sudo {
		(SUDO_SWITCHES, SUDO_VALUES)
	} else {
		(DOAS_SWITCHES, DOAS_VALUES)
	};
	let mut call = ElevatedCall { command: 0, elsewhere: false, shell: false };
	while let Some(arg) = args.get(call.command) {
		if sudo && embedded::assignment(arg) {
			call.command += 1;
			continue;
		}
		let Some(flags) = arg.strip_prefix('-').filter(|flags| !flags.is_empty()) else {
			break;
		};
		call.command += 1;
		if flags == "-" {
			break;
		}
		let (flags, attached) = match flags.strip_prefix('-').filter(|_| sudo) {
			Some(long) => {
				let name = long.split('=').next().unwrap_or(long);
				let (_, flag) = SUDO_LONG.iter().find(|(known, _)| *known == name)?;
				(*flag, name.len() < long.len())
			},
			None => (flags, false),
		};
		for (index, flag) in flags.char_indices() {
			match flag {
				'D' => call.elsewhere = true,
				// The shell of a login starts in the other account's home.
				'i' => (call.elsewhere, call.shell) = (true, true),
				's' => call.shell = true,
				_ => {},
			}
			if values.contains(flag) {
				if !attached && index + 1 == flags.len() {
					args.get(call.command)?;
					call.command += 1;
				}
				break;
			}
			if !switches.contains(flag) {
				return None;
			}
		}
	}
	Some(call)
}

/// Whether `word` assigns one of [`REPOSITORY_VARIABLES`].
fn sets_repository(word: &str) -> bool {
	word
		.split_once('=')
		.is_some_and(|(name, _)| REPOSITORY_VARIABLES.contains(&name))
}

/// What an option of `env` changes besides the environment.
enum EnvMove {
	/// `-C`: the command runs in another directory.
	Directory,
	/// `-S`: the command is in the option's text.
	Command,
}

/// Reads the `options` before the command `env` runs.
fn env_moves(options: &[String]) -> Option<EnvMove> {
	let moves = |option: &String, long: &str, short: char| {
		option.starts_with(long)
			|| option.strip_prefix('-').is_some_and(|flags| {
				!flags.starts_with('-')
					// `-u` and `-P` take the rest of the word as their value.
					&& flags.chars().take_while(|c| !"uP".contains(*c)).any(|c| c == short)
			})
	};
	if options.iter().any(|option| moves(option, "--split", 'S')) {
		return Some(EnvMove::Command);
	}
	options
		.iter()
		.any(|option| moves(option, "--chdir", 'C'))
		.then_some(EnvMove::Directory)
}

/// Whether `redir` replaces the standard input.
fn feeds_stdin(redir: Redir<'_>) -> bool {
	matches!(redir.fd(), None | Some(RedirFd::Num(0)))
		&& matches!(
			redir.op(),
			RedirOp::In
				| RedirOp::ReadWrite
				| RedirOp::DupIn
				| RedirOp::HereDoc { .. }
				| RedirOp::HereString
		)
}

/// The text a here-document or here-string gives, [`EXPANSION`] for each
/// expansion; `None` for input the command does not spell.
fn input_text(redir: Redir<'_>) -> Option<String> {
	let mut out = Vec::new();
	match redir.target() {
		RedirTarget::HereDoc(doc) if doc.quoted() => out.extend_from_slice(doc.text()),
		RedirTarget::HereDoc(doc) => {
			let (tree, root) = parse_text(doc.text(), Features::NONE, TextMode::HereDoc).ok()?;
			append_literal(Word::at(&tree, root).parts(), &mut out);
		},
		RedirTarget::Word(word) if redir.op() == RedirOp::HereString => {
			append_literal(word.parts(), &mut out);
		},
		RedirTarget::Word(_) => return None,
	}
	Some(String::from_utf8_lossy_owned(out))
}

/// Appends `parts` without their quotes, [`EXPANSION`] for each expansion.
fn append_literal(parts: Seq<'_, WordPart<'_>>, out: &mut Vec<u8>) {
	for part in parts {
		match part.get() {
			Part::Lit(bytes) | Part::Escaped(bytes) | Part::SQuote(bytes) => {
				out.extend_from_slice(bytes);
			},
			Part::DQuote(inner) => append_literal(inner, out),
			Part::AnsiC(bytes) => {
				let decoded = ansi_decode_all(bytes);
				out.extend_from_slice(decoded.split(|&b| b == 0).next().unwrap_or_default());
			},
			_ => out.extend_from_slice(EXPANSION),
		}
	}
}

/// What a leading `~` names to the shell that reads a word.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Tilde {
	/// The home of the account the directories are listed for.
	Own,
	/// The home of an account that is not known.
	Foreign,
	/// The home here, while the word goes to a shell on the host, for which a
	/// quoted `~` names the home there.
	Handed,
}

/// `word` without its quotes, [`EXPANSION`] for each expansion. A leading `~`
/// stays only where it names the home of the account that reads the result.
fn decode(word: Word<'_>, home: Tilde) -> String {
	let mut out = Vec::new();
	append_literal(word.parts(), &mut out);
	if out.first() == Some(&b'~') {
		let tilde = word.parts().first().and_then(|part| match part.get() {
			Part::Lit(bytes) if bytes.starts_with(b"~") => Some(bytes),
			_ => None,
		});
		match tilde {
			// `~/x` or a lone `~`; `~user` and `~+` name another directory.
			Some(bytes) if home == Tilde::Own && (bytes.starts_with(b"~/") || out.len() == 1) => {},
			Some(_) => {
				out.splice(..1, EXPANSION.iter().copied());
			},
			None if home == Tilde::Handed => {},
			// A quoted tilde is a file name.
			None => {
				out.splice(..0, *b"./");
			},
		}
	}
	String::from_utf8_lossy_owned(out)
}

/// `target` from `cwd`, or `None` when a shell, here or an outer one, may have
/// expanded it or `cwd` is needed and unknown.
fn resolve(cwd: Option<&str>, target: &str) -> Option<String> {
	if target.is_empty() || target.contains(|c: char| "$`*?[]{}".contains(c) || c.is_ascii_control())
	{
		return None;
	}
	let absolute = |path: &str| path.starts_with('/') || path == "~" || path.starts_with("~/");
	let (base, rest) = if absolute(target) {
		(target, "")
	} else {
		(cwd.filter(|cwd| absolute(cwd))?, target)
	};
	let home = base.starts_with('~');
	let mut names: Vec<&str> = Vec::new();
	for name in base[usize::from(home)..].split('/').chain(rest.split('/')) {
		match name {
			"" | "." => {},
			".." if names.pop().is_none() && home => return None,
			".." => {},
			_ => names.push(name),
		}
	}
	let path = names.join("/");
	Some(match (home, path.is_empty()) {
		(true, true) => "~".into(),
		(true, false) => alloc::format!("~/{path}"),
		(false, _) => alloc::format!("/{path}"),
	})
}

/// Where `cd` or `pushd` with `args` leads from `dir`; `home` says that the
/// shell's home is the one `~` stands for.
fn change_directory(name: &str, args: &[String], dir: Option<&str>, home: bool) -> Option<String> {
	let options = args
		.iter()
		.take_while(|arg| {
			name == "cd"
				&& arg
					.strip_prefix('-')
					.is_some_and(|flags| !flags.is_empty() && flags.chars().all(|c| "LPe@".contains(c)))
		})
		.count();
	match &args[options..] {
		[] if name == "cd" => home.then(|| "~".into()),
		[end, target] if end == "--" => resolve(dir, target),
		// `-` and `pushd +1` depend on where the shell was before.
		[target] if !target.starts_with(['-', '+']) => resolve(dir, target),
		_ => None,
	}
}

/// An `ssh` call that can only lead to the host it names.
struct SshCall {
	host:    String,
	/// Index of the command's first word; past the arguments without one.
	command: usize,
	/// The command, or without one the login shell, reads the call's standard
	/// input.
	stdin:   bool,
}

/// Reads the arguments of `ssh`; `None` when an option may lead to another
/// host.
fn ssh_call(args: &[String]) -> Option<SshCall> {
	let mut destination: Option<&str> = None;
	let mut stdin = true;
	let (mut user, mut port): (Option<&str>, Option<&str>) = (None, None);
	let mut options = true;
	let mut at = 0;
	while let Some(arg) = args.get(at) {
		at += 1;
		if options && arg == "--" {
			options = false;
			continue;
		}
		let Some(flags) = arg.strip_prefix('-').filter(|_| options) else {
			if destination.is_some() {
				at -= 1;
				break;
			}
			// `ssh` itself takes no `host:port`.
			if arg.contains(':') {
				return None;
			}
			let host = match arg.rsplit_once('@') {
				Some(("", _)) => return None,
				Some((account, host)) => {
					user = user.or(Some(account));
					host
				},
				None => arg,
			};
			destination = Some(host);
			continue;
		};
		for (index, flag) in flags.char_indices() {
			if SSH_SWITCHES.contains(flag) {
				stdin &= !SSH_WITHOUT_STDIN.contains(flag);
				continue;
			}
			let attached = &flags[index + flag.len_utf8()..];
			let value = if attached.is_empty() {
				at += 1;
				args.get(at - 1)?
			} else {
				attached
			};
			match flag {
				// The first account and port count, wherever they stand.
				'p' => port = port.or(Some(value)),
				'l' => user = user.or(Some(value)),
				'o' => {
					let name = setting_name(value);
					if redirects(&name) {
						return None;
					}
					stdin &= !SSH_STDIN_SETTINGS.contains(&name.as_str());
				},
				_ if SSH_NEUTRAL_VALUES.contains(flag) => {},
				_ => return None,
			}
			break;
		}
	}
	let destination = destination?;
	let mut host = String::new();
	if let Some(user) = user {
		host.push_str(user);
		host.push('@');
	}
	host.push_str(destination);
	if let Some(port) = port {
		host.push(':');
		host.push_str(port);
	}
	Some(SshCall { host, command: at, stdin })
}

/// Name of an `ssh -o` setting, in lower case.
fn setting_name(setting: &str) -> String {
	setting
		.trim_start()
		.split(|c: char| !c.is_ascii_alphanumeric())
		.next()
		.unwrap_or_default()
		.to_ascii_lowercase()
}

/// Whether the `ssh -o` setting `name` can lead to another host or account.
fn redirects(name: &str) -> bool {
	name.is_empty()
		|| name.starts_with("proxy")
		|| matches!(name, "hostname" | "user" | "port" | "match" | "include" | "hostkeyalias")
}

#[cfg(test)]
mod tests {
	use super::*;

	/// `HOST:DIR`, with `!` where Git needed a repository.
	fn read(command: &str) -> Vec<String> {
		ssh_directories(command)
			.into_iter()
			.map(|found| {
				alloc::format!("{}:{}{}", found.host, found.dir, if found.git { "!" } else { "" })
			})
			.collect()
	}

	#[test]
	fn a_directory_there_lasts_as_long_as_its_shell() {
		for (script, expected) in [
			("(cd /a && git log); git -C b log", &["box:/a!", "box:~/b!"][..]),
			("cd /a | cat; git -C b log", &["box:/a", "box:~/b!"]),
			("cd /a & git -C b log", &["box:/a", "box:~/b!"]),
			("{ cd /a; }; git log", &["box:/a!"]),
			("x=$(cd /a && git log); git -C b log", &["box:/a!", "box:~/b!"]),
			("bash -euo pipefail -c \"cd /a; git log\"; git -C b log", &["box:/a!", "box:~/b!"]),
			("env X=1 timeout -k 1 5 git -C /a log", &["box:/a!"]),
			("cat <<EOF > n\ncd /text\nEOF\ngit -C /a log", &["box:/a!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
	}

	#[test]
	fn a_directory_there_that_depends_on_the_run_is_unknown() {
		for (script, expected) in [
			("cd /a || exit 1; git log", &["box:/a!"][..]),
			("cd /a || cd /b; git log", &["box:/a", "box:/b"]),
			("if test -d x; then cd /a; fi; git log", &["box:/a"]),
			("if ! cd /a; then exit 1; fi; git log", &["box:/a!"]),
			("for d in 1 2; do cd /a; done; git log", &["box:/a"]),
			("pushd /a; popd; git log", &["box:/a"]),
			("cd -; git log", &[]),
			("cd -x /a; git log", &[]),
			("cd $D; git log; cd sub; git log; cd /a; git log", &["box:/a!"]),
			("cd \"~/a\"; git log", &["box:~/~/a!"]),
			("cd ~ann/a; git log", &[]),
			("cd ~/a/../..; git log", &[]),
			("if test -d x; then make; elif cd /a; then make; fi; git log", &["box:/a"]),
			("while cd a; do git pull; done; git log", &["box:~/a!"]),
			("! cd /a && cd /b; git log", &["box:/a", "box:/b"]),
			// Either `cd` or what follows it failed.
			("cd /a && make || git log", &["box:/a"]),
			("if cd /a && make; then git pull; else git log; fi", &["box:/a!"]),
			("cd /a && make || cd sub; git log", &["box:/a"]),
			("cd /a && make || eval \"$X\"; git log", &["box:/a"]),
			("cd /a || make && git log", &["box:/a"]),
			("if eval \"$X\"; then make; else git log; fi", &[]),
			("for d in 1; do cd /a; break; done; git log", &["box:/a"]),
			("cd /a || true; git log", &["box:/a!"]),
			("false && cd /a; git log", &["box:~!"]),
			// Each command before the last one is taken to have worked.
			("make && cd /a; git log", &["box:/a!"]),
			("cd /a || mkdir /a && cd /a; git log", &["box:/a!"]),
			("if cd /a && make; then ls; else ls; fi; git log", &["box:/a!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
	}

	#[test]
	fn what_runs_only_after_a_failed_cd_there_runs_where_the_shell_was() {
		for (script, expected) in [
			(
				"if cd app; then git pull; elif cd web; then git pull; fi",
				&["box:~/app!", "box:~/web!"][..],
			),
			("if cd /a; then git pull; else git status; fi", &["box:/a!", "box:~!"]),
			("if cd /a; then make; elif test -d x; then git pull; fi", &["box:/a", "box:~!"]),
			("if ! cd /a; then git status; else git -C b pull; fi", &[
				"box:/a",
				"box:~!",
				"box:/a/b!",
			]),
			("cd app || cd web && git -C /b log", &["box:~/app", "box:~/web", "box:/b!"]),
			("! cd /a && git status", &["box:/a", "box:~!"]),
			("! cd /a || git status", &["box:/a!"]),
			("{ ! cd /a; } && git status", &["box:/a", "box:~!"]),
			("until cd /a; do git status; done; git -C b log", &["box:/a", "box:~!", "box:/a/b!"]),
			("while ! cd /a; do git status; done; git -C b log", &["box:/a", "box:~!", "box:/a/b!"]),
			("cd /a; exit; cd /b; git -C /c log", &["box:/a"]),
			// The run where it worked has ended.
			("cd /a && exit; git status", &["box:/a", "box:~!"]),
			("cd /a && exec make; git status", &["box:/a", "box:~!"]),
			("if cd /a; then git pull; exit; fi; git status", &["box:/a!", "box:~!"]),
			("for d in 1; do if cd /a; then break; fi; git status; done", &["box:/a", "box:~!"]),
			// The run where it failed has ended.
			("cd /a || exit 1 && git log", &["box:/a!"]),
			("! cd /a && exit 1; git log", &["box:/a!"]),
			("if ! cd /a; then echo no; exit 1; fi && git log", &["box:/a!"]),
			("until cd /a || exit; do make; done; git log", &["box:/a!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
	}

	#[test]
	fn a_directory_there_after_a_loop_that_a_jump_may_leave_elsewhere_is_unknown() {
		for (script, expected) in [
			("while :; do cd /a && break; sleep 2; done; git pull", &["box:/a"][..]),
			("until make; do cd /a && break; sleep 2; done; git pull", &["box:/a"]),
			("for i in 1 2; do cd /a && break; sleep 2; done; git pull", &["box:/a"]),
			("for i in 1 2; do if cd /a; then break; fi; sleep 2; done; git pull", &["box:/a"]),
			("while make; do cd /a && continue; sleep 2; done; git pull", &["box:/a"]),
			("for i in 1 2; do cd /a && continue; sleep 2; done; git pull", &["box:/a"]),
			("for i in 1 2; do while :; do cd /a && break; ls; done; ls; done; git pull", &["box:/a"]),
			("for i in 1 2; do for j in 1; do cd /a && break 2; ls; done; cd ~; done; git pull", &[
				"box:/a", "box:~",
			]),
			("(while :; do cd /a && break; ls; done; git pull); git log", &["box:/a", "box:~!"]),
			("go() { while :; do cd /a && break; ls; done; git pull; }; go; git log", &["box:/a"]),
			("cd /b; go() { for i in 1; do cd /a && break; ls; done; }; go; git log", &[
				"box:/b", "box:/a",
			]),
			("for i in 1 2; do cd /a || continue; make; cd ~; done; git log", &["box:/a", "box:~"]),
			// Out of place, where shells differ.
			("for i in 1; do (cd /a && break; git log); done", &["box:/a"]),
			("cd /a && return; git log", &["box:/a"]),
			// Nothing in the loop moves the shell and goes on after it.
			("cd /a; for i in 1 2; do git pull && break; sleep 2; done; git log", &["box:/a!"]),
			("cd /a; while :; do (cd /b && make) && break; sleep 2; done; git log", &[
				"box:/a!", "box:/b",
			]),
			("for i in 1 2; do cd /a && exit; sleep 2; done; git log", &["box:/a", "box:~!"]),
			("while true; do git -C /a pull && break; sleep 2; done; git log", &["box:/a!", "box:~!"]),
			// Such a loop never ends, or ends the shell.
			("while :; do make; done; git log", &[]),
			("while :; do for i in 1; do break; done; done; git log", &[]),
			("until false; do make || exit; done; git log", &[]),
			("for i in 1 2; do exit; done; git log", &[]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
	}

	#[test]
	fn an_arm_of_a_case_there_runs_where_the_case_began() {
		for (script, expected) in [
			(
				"cd /srv/app; case $T in web) cd web && git pull;; all) git pull;; esac",
				&["box:/srv/app!", "box:/srv/app/web!"][..],
			),
			("case $T in a) eval \"$X\";; b) git pull;; esac", &["box:~!"]),
			("case $T in a) cd a; make; cd ..;; esac; git log", &["box:~/a", "box:~!"]),
			("case $T in a) cd /a; exit;; esac; git log", &["box:/a", "box:~!"]),
			// Any arm may have run, or none.
			("case $T in a) cd /a;; b) make;; esac; git log", &["box:/a"]),
			("case $T in a) make;; b) cd /a;; esac; git log", &["box:/a"]),
			// `;&` goes on into the next arm only.
			("case $T in a) cd a;& b) git pull;; c) git -C c pull;; esac", &["box:~/a", "box:~/c!"]),
			("case $T in a) cd /a;& esac; git log", &["box:/a"]),
			("case $T in a) make;& b) git pull;; esac", &["box:~!"]),
			// `;;&` tries the patterns of every later arm.
			("case $T in a) cd a;;& b) make;; c) git pull;; esac", &["box:~/a"]),
			("case $T in a) cd a;; b) make;;& c) git pull;; esac", &["box:~/a", "box:~!"]),
			("for i in 1 2; do case $i in 1) cd /a; break;; esac; done; git log", &["box:/a"]),
			("go() { case $1 in a) cd /a;; esac; }; go a; git log", &["box:/a"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
	}

	#[test]
	fn a_directory_there_that_a_call_may_have_changed_is_unknown() {
		for (script, expected) in [
			("build() { cd ~/proj && make; }; build; git log", &["box:~/proj"][..]),
			("eval \"cd /a\"; git log; cd /b; git log", &["box:/b!"]),
			("cd /a; build() { cd /b; }; build; git status", &["box:/a", "box:/b"]),
			("cd /a; . ./env; git log", &["box:/a"]),
			("cd /a; source env && git log", &["box:/a"]),
			("function go { cd \"$1\"; }; go /a; git log", &[]),
			("command cd /a; git log; builtin cd /b; git log", &["box:/a!", "box:/b!"]),
			("command -v cd /a; git log", &["box:~!"]),
			("go() { popd; }; cd /a; go; git log", &["box:/a"]),
			("a() { b; }; b() { eval \"$1\"; }; a; git log", &[]),
			("a() { b; }; b() { a; }; a; git log", &["box:~!"]),
			("go() { cd /a; }; if test -d x; then go; fi; git log", &["box:/a"]),
			("go() { cd /a; }; go || exit; git log", &["box:/a"]),
			("for ((;;)); do cd /a; done; git log", &["box:/a"]),
			("select d in 1; do cd /a; done; git log", &["box:/a"]),
			("die() { exit 1; }; cd /a && die; git log", &["box:/a"]),
			("die() { exit 1; }; cd /a || die; git log", &["box:/a!"]),
			// These leave the directory of the shell alone.
			("build() { make; }; build; git log", &["box:~!"]),
			("build() { (cd /a && make); }; build; git log", &["box:/a", "box:~!"]),
			("build() ( cd /a; ); build; git log", &["box:/a", "box:~!"]),
			("build() { cd /a | cat; x=$(cd /b); cd /c & }; build; git log", &[
				"box:/a", "box:/b", "box:/c", "box:~!",
			]),
			("build() { sh -c \"cd /a\"; }; build; git log", &["box:/a", "box:~!"]),
			("go() { cd /a; }; (go); go | cat; go & git log", &["box:/a", "box:~!"]),
			("go() { cd /a; }; ./go; git log", &["box:/a", "box:~!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
		// A function of this shell does not exist there.
		assert_eq!(read("go() { cd /a; }; ssh box 'go; git log'"), ["box:~!"]);
	}

	#[test]
	fn a_repository_named_by_the_environment_is_not_the_directory_git_ran_in() {
		for (script, expected) in [
			("env -C /a git log", &[][..]),
			("env -iC /a/git log", &[]),
			("env --chdir=/a git log", &[]),
			("env -S \"git log\"", &[]),
			("timeout 5 env --chdir /a sh -c \"git log\"", &[]),
			("env -C /a git -C /b log", &["box:/b!"]),
			("cd /a; env -C /b git --version; git log", &["box:/a!"]),
			("cd /a; env -C /b git --git-dir=/c log; git log", &["box:/a!"]),
			("cd /a; GIT_DIR=/c env -C /b git log; git log", &["box:/a!"]),
			("exec git --version; git log", &[]),
			("env -uCDPATH X=1 git log", &["box:~!"]),
			("(export GIT_DIR=/a/.git; git log); git log", &["box:~!"]),
			("GIT_DIR=/a/.git git log; git -C b log", &["box:~/b!"]),
			("GIT_WORK_TREE=/a git status", &[]),
			("env GIT_DIR=/a/.git git log", &[]),
			("GIT_DIR=/a/.git sh -c \"git log\"; git -C b log", &["box:~/b!"]),
			("export GIT_DIR=/a/.git; git log; cd /b && git log", &["box:/b"]),
			("GIT_DIR=/a/.git; export GIT_DIR; git log", &[]),
			("GIT_PAGER=cat env -u GIT_DIR git log", &["box:~!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
		// `ssh` does not hand the environment over.
		for command in
			["export GIT_DIR=/a/.git; ssh box 'git -C /b log'", "env -C /a ssh box 'git -C /b log'"]
		{
			assert_eq!(read(command), ["box:/b!"], "{command}");
		}
	}

	#[test]
	fn a_command_there_behind_sudo_runs_where_its_caller_was() {
		for (script, expected) in [
			("sudo git -C /srv/app pull", &["box:/srv/app!"][..]),
			("sudo sh -c \"cd /srv/app && git pull\"", &["box:/srv/app!"]),
			("cd /a && sudo -u git -H git pull; git -C b log", &["box:/a!", "box:/a/b!"]),
			("cd /a && /usr/bin/sudo -nHu git git pull", &["box:/a!"]),
			("sudo --user=ann --group ops -- env X=1 git -C /a pull", &["box:/a!"]),
			("timeout 5 sudo X=1 -uann timeout 5 git -C /a pull", &["box:/a!"]),
			("doas -u ann git -C /a pull", &["box:/a!"]),
			// The shell that calls `sudo` expands this `~`, and its directory is
			// kept.
			("sudo git -C ~/a pull", &["box:~/a!"]),
			("cd ~/a; sudo sh -c \"git pull\"", &["box:~/a!"]),
			// The shell behind it has another home.
			("sudo sh -c \"cd ~/a; git pull; cd; git pull; cd /b; git pull\"; cd ~/c", &[
				"box:/b!", "box:~/c",
			]),
			("sudo -i git pull; sudo -i git -C /a pull", &["box:/a!"]),
			("sudo -D /a git pull; sudo --chdir=/a git -C /b pull", &["box:/b!"]),
			// Nothing runs, or not in these directories.
			("sudo -l git -C /a pull; sudo --list git -C /a pull", &[]),
			("sudo -R /jail git -C /a pull", &[]),
			("doas -C /etc/doas.conf git -C /a pull", &[]),
			("sudo GIT_DIR=/a/.git git pull; git -C b log", &["box:~/b!"]),
			// Only programs run behind it.
			("sudo cd /a; git log", &["box:~!"]),
			("go() { cd /a; }; sudo go; git log", &["box:/a", "box:~!"]),
			("exec sudo git -C /a pull; git log", &["box:/a!"]),
			("exec sudo -v; git log", &[]),
			("sudo timeout; git log", &["box:~!"]),
		] {
			assert_eq!(read(&alloc::format!("ssh box '{script}'")), expected, "{script}");
		}
		for (command, expected) in [
			("ssh box sudo bash <<'EOF'\ncd /a\ngit pull\nEOF", &["box:/a!"][..]),
			("ssh box sudo -i <<'EOF'\ngit pull\ncd /a\ngit pull\nEOF", &["box:/a!"]),
			("ssh box sudo -s <<'EOF'\ngit pull\nEOF", &["box:~!"]),
			// Another account here may reach another one there.
			("sudo ssh box 'cd /a'", &[]),
			("sudo sh -c \"ssh box 'cd /a'\"", &[]),
		] {
			assert_eq!(read(command), expected, "{command}");
		}
	}

	#[test]
	fn a_script_on_the_input_of_ssh_is_read_by_the_shell_that_gets_it() {
		for (command, expected) in [
			("ssh box <<'EOF'\ncd /a\ngit log\nEOF", &["box:/a!"][..]),
			("ssh -T box bash -s -- x <<'EOF' 2>&1 | tail\ncd /a && git log\nEOF", &["box:/a!"]),
			("ssh box 'cd /a && bash -eu' <<-'EOF'\n\tgit log\n\tEOF", &["box:/a!"]),
			("ssh box sh - <<< 'cd /a && git log'", &["box:/a!"]),
			("ssh box 'bash <<X\ncd /a\nX'", &["box:/a"]),
			("bash <<'EOF'\nssh box 'cd /a'\nEOF", &["box:/a"]),
			// This shell expands the text first.
			("ssh box <<EOF\ncd /a/$D; git log; cd /b; cd \\$D; git log\nEOF", &["box:/b"]),
			// Something else reads it, or nothing does.
			("ssh box 'cat > run.sh' <<'EOF'\ncd /a\nEOF", &[]),
			("ssh box bash run.sh <<'EOF'\ncd /a\nEOF", &[]),
			("ssh box 'gen | bash' <<'EOF'\ncd /a\nEOF", &[]),
			("ssh box 'bash < run.sh' <<'EOF'\ncd /a\nEOF", &[]),
			("ssh box bash <<'EOF' < run.sh\ncd /a\nEOF", &[]),
			("ssh box bash 3<<'EOF'\ncd /a\nEOF", &[]),
			("ssh -n box bash <<'EOF'\ncd /a\nEOF", &[]),
			("ssh -N box <<'EOF'\ncd /a\nEOF", &[]),
			("ssh -o RemoteCommand=cat box <<'EOF'\ncd /a\nEOF", &[]),
			("ssh -J jump box <<'EOF'\ncd /a\nEOF", &[]),
		] {
			assert_eq!(read(command), expected, "{command}");
		}
	}

	#[test]
	fn ssh_text_is_read_by_the_shell_there() {
		for (command, expected) in [
			("ssh -vp 22 -l ann box -- git -C '~/a' log", &["ann@box:22:~/a!"][..]),
			// `ssh` keeps the first account and port it reads.
			("ssh -p 1 -p 2 box 'cd /a'", &["box:1:/a"]),
			("ssh -p 1 box -p 2 'cd /a'", &["box:1:/a"]),
			("ssh -l ann -l bob box 'cd /a'", &["ann@box:/a"]),
			("ssh -l ann bob@box 'cd /a'", &["ann@box:/a"]),
			("ssh bob@box -l ann 'cd /a'", &["bob@box:/a"]),
			("ssh box -l ann 'cd /a'", &["ann@box:/a"]),
			("ssh -l ann @box 'cd /a'", &[]),
			("ssh box \"cd '$D' && git log\"", &[]),
			("cd /w && timeout 9 ssh box 'cd /a' && git -C b log", &["box:/a"]),
			("x=$(ssh box 'cd /a && ssh other \"cd /b\"')", &["box:/a"]),
			("ssh -J jump box 'cd /a'", &[]),
			("ssh -o 'HostName other' box 'cd /a'", &[]),
			("ssh box", &[]),
		] {
			assert_eq!(read(command), expected, "{command}");
		}
	}
}
