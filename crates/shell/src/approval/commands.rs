//! The top-level commands of a command line, for rules that judge what a line
//! runs (`tools.guardRules`): each pipeline's simple commands with their words
//! after quote removal and where their redirections lead.
//!
//! Reading stops at the first nested part ([`holds_nested`]). A compound
//! command without one is a stage with no command in it.

use alloc::{
	borrow::Cow,
	collections::BTreeSet,
	string::{String, ToString},
	vec::Vec,
};

use super::{ApprovalDialect, SimpleArg, dialect_features, partition_simple_args};
use crate::bash::{
	decode_zsh_dollar_quote,
	syntax::{
		Assign, AssignValue, Command, CommandKind, Cond, CondExpr, Features, NO_ALIASES, Param,
		Parser, Part, Redir, RedirFd, RedirOp, RedirTarget, Simple, Word, WordPart, ansi_decode_all,
		one_part_text,
		tree::{At, K, NONE},
		zsh::tok,
	},
};

/// One stage of a pipeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandStage {
	Simple(StageCommand),
	/// A compound command, whose commands are not read.
	Compound {
		/// It runs in this shell, whose directory it can change.
		changes_shell: bool,
	},
}

/// A simple command of a command line.
///
/// Words have their quotes removed; expansions stay as written (`$HOME/x`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StageCommand {
	pub words:          Vec<String>,
	/// Targets of `<` and `<>`, on any descriptor.
	pub reads:          Vec<String>,
	/// The one of `reads` that is its standard input once all redirections are
	/// applied.
	pub stdin:          Option<String>,
	/// An input redirection (`<`, `<>`, `<&`) gives it input.
	pub input:          bool,
	/// A redirection of descriptor 0 replaces the input a pipe would give it.
	pub stdin_replaced: bool,
	/// Its standard output or error goes to the pipe after it, were there one.
	pub piped_output:   bool,
	/// Words and redirection targets that start with a `~` which is quoted
	/// wherever they occur in the command, so the shell does not expand it.
	pub literal_tildes: Vec<String>,
	/// The same for words with a `{`: no brace in them is unquoted.
	pub literal_braces: Vec<String>,
}

/// The top-level commands of `command` up to its first nested part, or the
/// first one the shell rejects, by pipeline, in order.
#[must_use]
pub fn read_command_line(command: &str, dialect: ApprovalDialect) -> Vec<Vec<CommandStage>> {
	// A CRLF line end is one: its carriage return is in no word.
	let source = if command.contains("\r\n") {
		Cow::Owned(command.replace("\r\n", "\n"))
	} else {
		Cow::Borrowed(command)
	};
	// Whether `extglob` is on is the shell session's business; with it off, the
	// parser rejects a whole line over a pattern that session accepts.
	let features = match dialect {
		ApprovalDialect::Bash => Features::EXTGLOB,
		ApprovalDialect::Zsh => dialect_features(dialect),
	};
	let mut pipelines = Vec::new();
	let mut parser = Parser::new(source.as_bytes(), features, NO_ALIASES);
	while let Some(parsed) = parser.next_command() {
		let complete = match parsed {
			Ok(complete) => complete,
			Err(error) if error.recovered => continue,
			Err(_) => break,
		};
		for item in complete.list().items() {
			for pipeline in item.and_or().pipelines() {
				let mut stages = Vec::with_capacity(pipeline.stages().len());
				let mut nested = false;
				for command in pipeline.stages() {
					if holds_nested(command.0, false, &source) {
						nested = true;
						break;
					}
					stages.push(CommandStage::read(command, &source));
				}
				if !stages.is_empty() {
					pipelines.push(stages);
				}
				if nested {
					return pipelines;
				}
			}
		}
	}
	pipelines
}

impl CommandStage {
	fn read(command: Command<'_>, src: &str) -> Self {
		match command.kind() {
			CommandKind::Simple(simple) => Self::Simple(StageCommand::read(command, simple, src)),
			kind => Self::Compound {
				changes_shell: !matches!(
					kind,
					CommandKind::Cond(_) | CommandKind::FuncDef(_) | CommandKind::Coproc(_)
				),
			},
		}
	}
}

impl StageCommand {
	fn read(command: Command<'_>, simple: Simple<'_>, src: &str) -> Self {
		let mut out = Self::default();
		let mut literals = Literals::default();
		let (_, args) = partition_simple_args(simple);
		for arg in args {
			out.words.push(match arg {
				SimpleArg::Word(word) => literals.note(WordText::of(word)),
				SimpleArg::Assign(assign) => assignment_text(assign, src),
			});
		}
		let mut piped = PipedDescriptors(alloc::vec![1]);
		let mut opened = OpenedReads::default();
		for redir in command.redirs() {
			let RedirTarget::Word(word) = redir.target() else {
				continue;
			};
			let target = literals.note(WordText::of(word));
			let gives_input = is_input(redir.op());
			out.input |= gives_input;
			out.stdin_replaced |= match redir.fd() {
				Some(RedirFd::Num(fd)) => fd == 0,
				Some(RedirFd::Var(_)) => false,
				None => gives_input,
			};
			piped.redirect(redir, &target);
			opened.redirect(redir, &target);
			if matches!(redir.op(), RedirOp::In | RedirOp::ReadWrite) {
				out.reads.push(target);
			}
		}
		// `|&` is `2>&1 |`, applied after the command's own redirections.
		if command.pipe_stderr() {
			piped.set(2, piped.has(1));
		}
		out.piped_output = piped.has(1) || piped.has(2);
		out.stdin = opened.take(0);
		out.literal_tildes = literals.tildes.finish();
		out.literal_braces = literals.braces.finish();
		out
	}
}

const fn is_input(op: RedirOp) -> bool {
	matches!(op, RedirOp::In | RedirOp::ReadWrite | RedirOp::DupIn)
}

fn assignment_text(assign: Assign<'_>, src: &str) -> String {
	let mut text = String::from_utf8_lossy(assign.name()).into_owned();
	if let Some(index) = assign.index() {
		text.push('[');
		text.push_str(super::span_text(src, index.span()));
		text.push(']');
	}
	text.push_str(if assign.append() { "+=" } else { "=" });
	if let AssignValue::Scalar(word) = assign.value() {
		text.push_str(&WordText::of(word).text());
	}
	text
}

/// The descriptors that go to the pipe after a command, by its redirections so
/// far.
struct PipedDescriptors(Vec<u32>);

impl PipedDescriptors {
	fn has(&self, fd: u32) -> bool {
		self.0.contains(&fd)
	}

	fn set(&mut self, fd: u32, piped: bool) {
		self.0.retain(|&other| other != fd);
		if piped {
			self.0.push(fd);
		}
	}

	/// Applies `redir`, whose target is `target`. A target with a variable in it
	/// may name any file, so it changes nothing.
	fn redirect(&mut self, redir: Redir<'_>, target: &str) {
		if target.contains('$') {
			return;
		}
		let op = redir.op();
		let mut both = matches!(
			op,
			RedirOp::OutErr | RedirOp::AppendErr | RedirOp::OutErrClobber | RedirOp::AppendErrClobber
		);
		let from = match redir.fd() {
			Some(RedirFd::Num(fd)) => Some(fd),
			Some(RedirFd::Var(_)) => None,
			None => Some(u32::from(!is_input(op))),
		};
		let copied = matches!(op, RedirOp::DupIn | RedirOp::DupOut)
			.then(|| copied_descriptor(target))
			.flatten();
		let piped = if let Some((source, moved)) = copied {
			// `>&3` copies a descriptor, `>&3-` moves it and `>&-` closes this
			// one.
			let piped = source.is_some_and(|fd| self.has(fd));
			if let Some(fd) = source
				&& moved
				&& from != source
			{
				self.set(fd, false);
			}
			piped
		} else {
			// `>& file` is `&> file`.
			both |= op == RedirOp::DupOut && redir.fd().is_none();
			own_descriptor(target).is_some_and(|fd| self.has(fd))
		};
		if both {
			self.set(1, piped);
			self.set(2, piped);
		} else if let Some(fd) = from {
			self.set(fd, piped);
		}
	}
}

/// The descriptors that read a file a redirection opened, each with that
/// file, by the redirections so far.
#[derive(Default)]
struct OpenedReads(Vec<(u32, String)>);

impl OpenedReads {
	fn file(&self, fd: u32) -> Option<&String> {
		self
			.0
			.iter()
			.find_map(|(open, file)| (*open == fd).then_some(file))
	}

	fn take(&mut self, fd: u32) -> Option<String> {
		let at = self.0.iter().position(|(open, _)| *open == fd)?;
		Some(self.0.swap_remove(at).1)
	}

	/// Applies `redir`, whose target is `target`. A copy of a descriptor a
	/// variable names may be of any, so it changes nothing.
	fn redirect(&mut self, redir: Redir<'_>, target: &str) {
		let op = redir.op();
		let fd = match redir.fd() {
			Some(RedirFd::Num(fd)) => fd,
			Some(RedirFd::Var(_)) => return,
			None => u32::from(!is_input(op)),
		};
		let file = match op {
			RedirOp::In | RedirOp::ReadWrite => Some(
				own_descriptor(target)
					.and_then(|own| self.file(own).cloned())
					.unwrap_or_else(|| target.to_string()),
			),
			RedirOp::DupIn | RedirOp::DupOut if target.contains('$') => return,
			RedirOp::DupIn | RedirOp::DupOut => match copied_descriptor(target) {
				Some((Some(source), true)) if source != fd => self.take(source),
				Some((Some(source), _)) => self.file(source).cloned(),
				_ => None,
			},
			_ => None,
		};
		self.take(fd);
		if let Some(file) = file {
			self.0.push((fd, file));
		}
	}
}

/// The target of a `>&` or `<&` that copies a descriptor (`3`, `3-`) or closes
/// one (`-`): the source, and whether a `-` follows it.
fn copied_descriptor(target: &str) -> Option<(Option<u32>, bool)> {
	let (digits, moved) = target
		.strip_suffix('-')
		.map_or((target, false), |digits| (digits, true));
	if digits.is_empty() {
		return Some((None, moved));
	}
	Some((Some(digits.parse().ok()?), moved))
}

/// The descriptor of the command's own that a file name stands for.
fn own_descriptor(target: &str) -> Option<u32> {
	let name = target
		.strip_prefix("/dev/")
		.or_else(|| target.strip_prefix("/proc/self/"))?;
	match name {
		"stdout" => Some(1),
		"stderr" => Some(2),
		_ => name.strip_prefix("fd/")?.parse().ok(),
	}
}

/// Words by text: `literal` where quoted, `bare` where the shell expands them.
#[derive(Default)]
struct LiteralWords {
	literal: BTreeSet<String>,
	bare:    BTreeSet<String>,
}

impl LiteralWords {
	fn note(&mut self, text: &str, bare: bool) {
		let words = if bare {
			&mut self.bare
		} else {
			&mut self.literal
		};
		words.insert(text.to_string());
	}

	fn finish(self) -> Vec<String> {
		self.literal.difference(&self.bare).cloned().collect()
	}
}

#[derive(Default)]
struct Literals {
	tildes: LiteralWords,
	braces: LiteralWords,
}

impl Literals {
	fn note(&mut self, word: WordText) -> String {
		let (bare_tilde, bare_brace) = (word.bare_tilde, word.bare_brace);
		let text = word.text();
		if text.starts_with('~') {
			self.tildes.note(&text, bare_tilde);
		}
		if text.contains('{') {
			self.braces.note(&text, bare_brace);
		}
		text
	}
}

/// A word after quote removal, its expansions as written.
#[derive(Default)]
struct WordText {
	out:        Vec<u8>,
	started:    bool,
	bare_tilde: bool,
	bare_brace: bool,
}

impl WordText {
	fn of(word: Word<'_>) -> Self {
		let mut text = Self::default();
		for part in word.parts() {
			text.part(part, false);
		}
		text
	}

	fn text(self) -> String {
		String::from_utf8(self.out)
			.unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
	}

	fn push(&mut self, bytes: &[u8], quoted: bool) {
		if !quoted {
			self.bare_tilde |= !self.started && bytes.starts_with(b"~");
			self.bare_brace |= bytes.contains(&b'{');
		}
		self.started = true;
		self.out.extend_from_slice(bytes);
	}

	/// Appends the decoded text of a `$'...'` string, which ends at its first
	/// NUL.
	fn push_ansi(&mut self, decoded: &[u8]) {
		let end = decoded
			.iter()
			.position(|&byte| byte == 0)
			.unwrap_or(decoded.len());
		self.push(&decoded[..end], true);
	}

	fn part(&mut self, part: WordPart<'_>, quoted: bool) {
		match part.get() {
			Part::Lit(bytes) => self.push(bytes, quoted),
			Part::Escaped(bytes) | Part::SQuote(bytes) => self.push(bytes, true),
			Part::AnsiC(bytes) => self.push_ansi(&ansi_decode_all(bytes)),
			Part::DQuote(inner) | Part::Locale(inner) => {
				self.started = true;
				for part in inner {
					self.part(part, true);
				}
			},
			Part::Zsh(bytes) => self.zsh(bytes),
			Part::DroppedQuote => {},
			Part::Param(_)
			| Part::Arith(_)
			| Part::Comsub(_)
			| Part::ProcSub(_)
			| Part::Compound(_)
			| Part::BadSubst(_)
			| Part::BadComsub(_) => self.push(&source_text(part), quoted),
		}
	}

	fn zsh(&mut self, bytes: &[u8]) {
		let (mut single, mut double, mut escaped) = (false, false, false);
		let mut i = 0;
		while let Some(&byte) = bytes.get(i) {
			i += 1;
			let quoted = single || double || escaped;
			escaped = false;
			match byte {
				tok::META => {
					if let Some(&meta) = bytes.get(i) {
						self.push(&[meta ^ 32], quoted);
						i += 1;
					}
				},
				tok::STRING if bytes.get(i) == Some(&tok::SNULL) => {
					let (text, consumed) = decode_zsh_dollar_quote(&bytes[i + 1..]);
					self.push_ansi(&tok::unmetafy(&text));
					i += 1 + consumed;
				},
				tok::SNULL => {
					single = !single;
					self.started = true;
				},
				tok::DNULL => {
					double = !double;
					self.started = true;
				},
				tok::BNULL => escaped = true,
				tok::NULARG | tok::MARKER => {},
				_ => self.push(&[tok::tok_char(byte).unwrap_or(byte)], quoted),
			}
		}
	}
}

fn source_text(part: WordPart<'_>) -> Vec<u8> {
	let mut text = Vec::new();
	one_part_text(part, &mut text);
	text
}

/// Whether the syntax under `at` has a nested part, where reading stops: a
/// command substitution, a `${ }` that is not one plain word
/// ([`is_plain_parameter`]), a here-document or here-string, or, outside
/// quotes, a `(`: a subshell, process substitution, arithmetic, array,
/// function definition or pattern group. `quoted` inside double quotes.
fn holds_nested(at: At<'_>, quoted: bool, src: &str) -> bool {
	let mut quoted = quoted;
	match at.n().kind {
		K::HereDoc => return true,
		K::Assign if matches!(Assign(at).value(), AssignValue::Array(_)) => return true,
		K::Redir if Redir(at).op() == RedirOp::HereString => return true,
		K::Cond if matches!(CondExpr(at).get(), Cond::Group(_)) => return true,
		K::Command => match Command(at).kind() {
			CommandKind::Subshell(_)
			| CommandKind::Arith(_)
			| CommandKind::ArithFor(_)
			| CommandKind::AnonFunc(_) => return true,
			CommandKind::FuncDef(func) => {
				// `function name { ...; }` is the form without parentheses.
				let head = src
					.as_bytes()
					.get(at.span().lo as usize..func.body().span().lo as usize);
				if !func.keyword() || head.is_none_or(|head| head.contains(&b'(')) {
					return true;
				}
			},
			_ => {},
		},
		K::Part => match WordPart(at).get() {
			Part::Comsub(_)
			| Part::ProcSub(_)
			| Part::Compound(_)
			| Part::BadSubst(_)
			| Part::BadComsub(_) => return true,
			Part::Arith(arith) => {
				// The old `$[ ]` form has no parenthesis of its own.
				return !arith.bracket() || arith.src().iter().any(|byte| b"(`".contains(byte));
			},
			Part::Param(param) => return !is_plain_parameter(param, WordPart(at)),
			Part::Lit(bytes) => return !quoted && bytes.contains(&b'('),
			Part::Zsh(bytes) => return zsh_holds_nested(bytes),
			Part::DQuote(_) | Part::Locale(_) => quoted = true,
			Part::Escaped(_) | Part::SQuote(_) | Part::AnsiC(_) | Part::DroppedQuote => return false,
		},
		_ => {},
	}
	at.kids()
		.iter()
		.any(|&kid| kid != NONE && holds_nested(At::new(at.t, kid), quoted, src))
}

/// Whether a parameter expansion is a name, or a `${ }` of one plain word: no
/// quote, escape, blank, operator, `$` or brace inside (`${HOME}`,
/// `${name:-x}`).
fn is_plain_parameter(param: Param<'_>, part: WordPart<'_>) -> bool {
	if !param.braced() {
		return true;
	}
	let text = source_text(part);
	text
		.strip_prefix(b"${")
		.and_then(|inner| inner.strip_suffix(b"}"))
		.is_some_and(is_plain_expansion)
}

fn is_plain_expansion(inner: &[u8]) -> bool {
	!inner
		.iter()
		.any(|byte| byte.is_ascii_whitespace() || b"'\"`\\$&|;<>(){}".contains(byte))
}

/// [`holds_nested`] for a zsh word, whose expansions are tokens in its text.
fn zsh_holds_nested(bytes: &[u8]) -> bool {
	let mut i = 0;
	while let Some(&byte) = bytes.get(i) {
		i += 1;
		match byte {
			tok::META => i += 1,
			tok::TICK | tok::QTICK | tok::INPAR | tok::INPARMATH => return true,
			tok::STRING if bytes.get(i) == Some(&tok::SNULL) => {
				i += 1 + decode_zsh_dollar_quote(&bytes[i + 1..]).1;
			},
			tok::STRING | tok::QSTRING if bytes.get(i) == Some(&tok::INBRACE) => {
				let rest = &bytes[i + 1..];
				let Some(len) = rest.iter().position(|&byte| byte == tok::OUTBRACE) else {
					return true;
				};
				let mut inner = rest[..len].to_vec();
				tok::untokenize(&mut inner);
				if !is_plain_expansion(&inner) {
					return true;
				}
				i += len + 2;
			},
			_ => {},
		}
	}
	false
}

#[cfg(test)]
mod tests {
	use super::*;

	const DIALECTS: [ApprovalDialect; 2] = [ApprovalDialect::Bash, ApprovalDialect::Zsh];

	/// The words of each stage by pipeline, `<compound>` for a compound one.
	fn words(pipelines: &[Vec<CommandStage>]) -> Vec<Vec<String>> {
		pipelines
			.iter()
			.map(|pipeline| {
				pipeline
					.iter()
					.map(|stage| match stage {
						CommandStage::Simple(command) => command.words.join(" "),
						CommandStage::Compound { .. } => "<compound>".into(),
					})
					.collect()
			})
			.collect()
	}

	fn only(command: &str, dialect: ApprovalDialect) -> StageCommand {
		let line = read_command_line(command, dialect);
		match &line[0][0] {
			CommandStage::Simple(simple) => simple.clone(),
			CommandStage::Compound { .. } => panic!("{command}: compound"),
		}
	}

	#[test]
	fn removes_quotes_and_keeps_expansions_as_written() {
		for dialect in DIALECTS {
			for (command, expected) in [
				("cat '~/.ssh/a b' \"$HOME/x\" ${HOME}/y", [
					"cat",
					"~/.ssh/a b",
					"$HOME/x",
					"${HOME}/y",
				]),
				("ca\\t a\"b\"'c' $'d\\x41\\n' \"q\\\"(\"", ["cat", "abc", "dA\n", "q\"("]),
				("cat a#b '' $1 # note; rm x", ["cat", "a#b", "", "$1"]),
				("cat \\\n  a \"b\\\nc\" d;", ["cat", "a", "bc", "d"]),
			] {
				assert_eq!(only(command, dialect).words, expected, "{dialect:?} {command}");
			}
		}
	}

	#[test]
	fn tells_quoted_tildes_and_braces_from_bare_ones() {
		for dialect in DIALECTS {
			let command = only("cat '~/a' ~/b \\~/c \"~/d\" ~/d '{x,y}' {x,z} < \"~/e\"", dialect);
			assert_eq!(command.literal_tildes, ["~/a", "~/c", "~/e"], "{dialect:?}");
			assert_eq!(command.literal_braces, ["{x,y}"], "{dialect:?}");
		}
	}

	#[test]
	fn splits_pipelines() {
		for dialect in DIALECTS {
			let line = read_command_line(
				"a | b |& c && ! d ||\n e & f; time g\r\nA=1 B+=2 h '|' x=3",
				dialect,
			);
			assert_eq!(
				words(&line),
				[
					Vec::from(["a", "b", "c"]),
					["d"].into(),
					["e"].into(),
					["f"].into(),
					["g"].into(),
					["h | x=3"].into(),
				],
				"{dialect:?}"
			);
		}
	}

	#[test]
	fn stops_at_the_first_nested_part() {
		for dialect in DIALECTS {
			for nested in [
				"echo $(date)",
				"echo \"$(date)\"",
				"echo `date`",
				"echo \"${x:-a b}\"",
				"echo $((1 + 1))",
				"(cat y)",
				"diff <(a) y",
				"a=(1 2)",
				"f() { a; }",
				"cat <<EOF\ncat y\nEOF",
				"cat <<'EOF'\ncat y\nEOF",
				"cat <<< y",
				"if true; then echo $(date); fi",
				"[[ a =~ (a|b) ]]",
			] {
				let line = read_command_line(&alloc::format!("cat x; {nested}\ncat z"), dialect);
				assert_eq!(words(&line), [["cat x"]], "{dialect:?} {nested}");
			}
			// The stages before it are read, the one it is in is not.
			let line = read_command_line("cat x | sort | grep $(y) | wc", dialect);
			assert_eq!(words(&line), [["cat x", "sort"]], "{dialect:?}");
		}
	}

	#[test]
	fn passes_over_compound_commands() {
		for dialect in DIALECTS {
			for (compound, changes) in [
				("{ cat y; }", true),
				("if a; then b; else c; fi", true),
				("for i in 1 2; do cat $i; done", true),
				("while a; do b; done < f", true),
				("case a in b) c;; (d) e;; esac", true),
				("[[ -f a && b == c ]]", false),
				("function f { cat y; }", false),
			] {
				let line = read_command_line(&alloc::format!("cat x; {compound}; cat z"), dialect);
				assert_eq!(words(&line), [["cat x"], ["<compound>"], ["cat z"]], "{compound}");
				assert_eq!(line[1], [CommandStage::Compound { changes_shell: changes }]);
			}
		}
	}

	#[test]
	fn follows_redirections_to_the_pipe() {
		for dialect in DIALECTS {
			for (command, piped) in [
				("a", true),
				("a > f", false),
				("a &> f", false),
				("a >& f", false),
				("a 2>&1 > f", true),
				("a > f 2>&1", false),
				("a >&2", false),
				("a 3>&1 > f >&3", true),
				("a 3>&1 >&3-", true),
				("a > /dev/stdout", true),
				("a > \"$f\"", true),
				("a >&-", false),
				("a 2> f", true),
			] {
				assert_eq!(only(command, dialect).piped_output, piped, "{dialect:?} {command}");
			}
			let line = read_command_line("a > f |& b", dialect);
			assert_eq!(line[0].len(), 2);
			let CommandStage::Simple(first) = &line[0][0] else {
				panic!("compound");
			};
			assert!(!first.piped_output);
		}
	}

	#[test]
	fn reads_input_redirections() {
		for dialect in DIALECTS {
			for (command, reads, input, replaced) in [
				("a < f", &["f"][..], true, true),
				("a <> f", &["f"], true, true),
				("a 3< f", &["f"], true, false),
				("a 0<&3", &[], true, true),
				("a 0> f", &[], false, true),
				("a > f", &[], false, false),
			] {
				let read = only(command, dialect);
				assert_eq!(read.reads, reads, "{dialect:?} {command}");
				assert_eq!(
					(read.input, read.stdin_replaced),
					(input, replaced),
					"{dialect:?} {command}"
				);
			}
		}
	}

	#[test]
	fn follows_the_file_that_is_standard_input() {
		for dialect in DIALECTS {
			for (command, stdin) in [
				("a < f", Some("f")),
				("a <> f", Some("f")),
				("a 0< f", Some("f")),
				("a < f < g", Some("g")),
				("a 3< f", None),
				("a 3< f <&3", Some("f")),
				("a 3< f <&3-", Some("f")),
				("a 3< f < /dev/fd/3", Some("f")),
				("a < f 3< g", Some("f")),
				("a < f <&-", None),
				("a < f 0<&3", None),
				("a > f", None),
			] {
				assert_eq!(only(command, dialect).stdin.as_deref(), stdin, "{dialect:?} {command}");
			}
		}
	}

	#[test]
	fn reads_the_lines_before_one_the_shell_rejects() {
		for dialect in DIALECTS {
			let line = read_command_line("cat x\ncat y 'open", dialect);
			assert_eq!(words(&line), [["cat x"]], "{dialect:?}");
		}
		// Extended patterns parse whether or not the session has `extglob` on.
		let line = read_command_line("cat x; ls !(y); cat z", ApprovalDialect::Bash);
		assert_eq!(words(&line), [["cat x"]]);
	}
}
