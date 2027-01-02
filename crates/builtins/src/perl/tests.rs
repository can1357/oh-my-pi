//! Differential corpus for Perl 5.34 (see perlrun and perldiag).
//!
//! `tests/corpus/<area>.tsv` holds one case per line; lines starting with `#`
//! and blank lines are ignored. Fields are separated by tabs:
//!
//! 1. the case name, also the script's file name (`<name>.pl`) in diagnostics;
//! 2. the script, or empty when `-e`/`-E` arguments carry the program;
//! 3. the expected stdout;
//! 4. then any number of `key=value` fields: inputs `arg=` (one argv entry,
//!    repeatable, in order), `stdin=`, `file:PATH=` (seeded into the fresh cwd
//!    before the run), and expectations `stderr=` (checked only when present),
//!    `status=` (absent means 0), `after:PATH=` (the file's contents after the
//!    run).
//!
//! Every field is UTF-8 with control characters written as their Unicode
//! control pictures, so a case stays on one line: `␊` is a newline, `␉` a tab,
//! `␍` a carriage return, U+2400..=U+241F the other C0 controls and `␡` DEL.
//! The script field omits the file's final newline. Expectations come from
//! `/usr/bin/perl` 5.34 via `tests/corpus/regen.pl`; never edit them by hand.
//! `PERL_CORPUS` selects cases by substring of `area/name`.

use std::{fmt::Write as _, fs, path::Path};

use tokio_util::sync::CancellationToken;

use crate::host::{run_extra_bytes, run_extra_cancellable};

/// One corpus line.
struct Case {
	name:   String,
	script: Option<Vec<u8>>,
	stdout: Vec<u8>,
	args:   Vec<String>,
	stdin:  Vec<u8>,
	files:  Vec<(String, Vec<u8>)>,
	stderr: Option<Vec<u8>>,
	status: i32,
	after:  Vec<(String, Vec<u8>)>,
}

/// Undoes the control-picture encoding of a field.
fn decode(field: &str) -> Vec<u8> {
	let mut out = Vec::with_capacity(field.len());
	for ch in field.chars() {
		match u32::from(ch) {
			// Both ranges are single bytes by construction.
			pic @ 0x2400..=0x241f => out.push((pic - 0x2400) as u8),
			0x2421 => out.push(0x7f),
			_ => out.extend_from_slice(ch.encode_utf8(&mut [0; char::MAX_LEN_UTF8]).as_bytes()),
		}
	}
	out
}

fn parse(line: &str) -> Result<Case, String> {
	let mut fields = line.split('\t');
	let (Some(name), Some(script), Some(stdout)) = (fields.next(), fields.next(), fields.next()) else {
		return Err("expected name, script and stdout fields".into());
	};
	let mut case = Case {
		name:   name.to_owned(),
		script: (!script.is_empty()).then(|| decode(script)),
		stdout: decode(stdout),
		args:   Vec::new(),
		stdin:  Vec::new(),
		files:  Vec::new(),
		stderr: None,
		status: 0,
		after:  Vec::new(),
	};
	for field in fields {
		let (key, value) = field.split_once('=').ok_or_else(|| format!("field without a key: {field:?}"))?;
		match key {
			"arg" => case.args.push(String::from_utf8(decode(value)).map_err(|err| err.to_string())?),
			"stdin" => case.stdin = decode(value),
			"stderr" => case.stderr = Some(decode(value)),
			"status" => case.status = value.parse().map_err(|_| format!("bad status {value:?}"))?,
			_ => match (key.strip_prefix("file:"), key.strip_prefix("after:")) {
				(Some(path), _) => case.files.push((path.to_owned(), decode(value))),
				(_, Some(path)) => case.after.push((path.to_owned(), decode(value))),
				_ => return Err(format!("unknown key {key:?}")),
			},
		}
	}
	Ok(case)
}

fn diff(label: &str, expected: &[u8], actual: &[u8], differences: &mut String) {
	if expected == actual {
		return;
	}
	let _ = writeln!(differences, "  {label}: expected {} bytes, got {}", expected.len(), actual.len());
	let mut expected = expected.split_inclusive(|&byte| byte == b'\n');
	let mut actual = actual.split_inclusive(|&byte| byte == b'\n');
	let mut shown = 0;
	for line in 1.. {
		let exp = expected.next();
		let got = actual.next();
		if exp.is_none() && got.is_none() {
			break;
		}
		if exp != got {
			let render = |bytes: Option<&[u8]>| match bytes {
				None => "<missing>".into(),
				Some(bytes) => format!(
					"{:?}{}",
					bytes[..bytes.len().min(160)].escape_ascii().to_string(),
					if bytes.len() > 160 { "…" } else { "" }
				),
			};
			let _ = writeln!(differences, "    line {line}: -{} +{}", render(exp), render(got));
			shown += 1;
			if shown == 10 {
				break;
			}
		}
	}
}

async fn run_case(case: &Case) -> Result<String, Box<dyn std::error::Error>> {
	let cwd = tempfile::tempdir()?;
	for (path, contents) in &case.files {
		let path = cwd.path().join(path);
		fs::create_dir_all(path.parent().unwrap_or(cwd.path()))?;
		fs::write(path, contents)?;
	}
	let script_name = format!("{}.pl", case.name);
	let mut argv = vec!["perl"];
	argv.extend(case.args.iter().map(String::as_str));
	if let Some(script) = &case.script {
		let mut source = script.clone();
		source.push(b'\n');
		fs::write(cwd.path().join(&script_name), source)?;
		argv.push(&script_name);
	}
	// The corpus measures this builtin's own behaviour, never the system perl's.
	let (status, stdout, stderr) =
		run_extra_bytes(&argv, &case.stdin, cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
	let mut differences = String::new();
	if status != case.status {
		let _ = writeln!(differences, "  status: expected {}, got {status}", case.status);
	}
	diff("stdout", &case.stdout, &stdout, &mut differences);
	match &case.stderr {
		Some(expected) => diff("stderr", expected, &stderr, &mut differences),
		None if status != case.status && !stderr.is_empty() => {
			diff("stderr (context)", b"", &stderr, &mut differences);
		},
		None => {},
	}
	for (path, expected) in &case.after {
		match fs::read(cwd.path().join(path)) {
			Ok(actual) => diff(&format!("after {path}"), expected, &actual, &mut differences),
			Err(err) => {
				let _ = writeln!(differences, "  after {path}: {err}");
			},
		}
	}
	Ok(differences)
}

/// A search that reaches a PCRE2 limit, and that the DFA fallback cannot
/// decide because of the back-reference, dies. It used to report "no match",
/// though the subject ends in a match, and a script took the wrong branch.
#[tokio::test]
async fn undecided_regex_search_dies() {
	const SUBJECT: &str = "my $s = ('foo baz ' x 2000) . 'q1';";
	let cwd = tempfile::tempdir().unwrap();
	let run = async |script: &str| {
		let (status, stdout, stderr) =
			run_extra_bytes(&["perl", "-e", script], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
		(status, String::from_utf8_lossy_owned(stdout), String::from_utf8_lossy_owned(stderr))
	};
	for search in [
		"$s =~ PATTERN",
		"$s !~ PATTERN",
		"my @all = $s =~ PATTERNg",
		"$s =~ sPATTERNX/",
		"my $new = $s =~ sPATTERNX/gr",
		"my @parts = split PATTERN, $s",
	] {
		let search = search.replace("PATTERN", r"/(.)oo.*baz.*\1x|q\d/");
		let died = "match limit exceeded in regex match at -e line 1.\n";
		assert_eq!(
			run(&format!("{SUBJECT} {search}; print 'went on';")).await,
			(255, String::new(), died.into()),
			"{search}"
		);
		assert_eq!(
			run(&format!("{SUBJECT} eval {{ {search}; 1 }} or print $@;")).await,
			(0, died.into(), String::new()),
			"{search}"
		);
	}
	// An error of the fallback's own is not hidden behind the limit.
	assert_eq!(
		run("(('a' x 28) . 'b') =~ /^(?:a+)+$|(?<r>(?&r))/;").await,
		(255, String::new(), "nested recursion at the same subject position in regex match at -e line 1.\n".into())
	);
	// The fallback still decides what it can, and an ordinary miss is a miss.
	for (search, found) in [
		("(('a' x 40) . 'b') =~ /^(?:a+)+$|b/", "yes"),
		("(('a' x 40) . 'b') =~ /^(?:a+)+$/", "no"),
		("'abc' =~ /(.)\\1/", "no"),
	] {
		assert_eq!(
			run(&format!("print +({search}) ? 'yes' : 'no';")).await,
			(0, found.into(), String::new()),
			"{search}"
		);
	}
}

/// A signal's default action ends the program where it stands, as the
/// kernel kills perl: status 128 + the signal, and no END block, destructor
/// or buffered output. SIGPIPE stops a print loop into a pipe nobody reads
/// (it used to spin forever), and output still buffered at exit, after END.
/// The corpus cannot hold these cases: its oracle dies of the signal itself.
#[tokio::test]
async fn signal_default_action_ends_the_program() {
	const LEFTOVERS: &str = "END { print STDERR 'END' } sub DESTROY { print STDERR 'DESTROY' } my $o = bless {}; \
	                         open F, '>', 'out' or die; print F 'buffered';";
	let cwd = tempfile::tempdir().unwrap();
	let run = async |script: &str| {
		let (status, _, stderr) =
			run_extra_bytes(&["perl", "-e", script], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
		(status, String::from_utf8_lossy_owned(stderr))
	};
	for (death, status) in [
		("pipe(R, W) or die; close R; select W; $| = 1; print 1 while 1;", 141),
		("kill 'TERM', $$; print STDERR 'survived';", 143),
	] {
		assert_eq!(run(&format!("{LEFTOVERS} {death}")).await, (status, String::new()), "{death}");
		assert_eq!(fs::read(cwd.path().join("out")).unwrap(), b"", "{death}");
	}
	let at_exit = "END { print STDERR 'END' } pipe(R, W) or die; close R; print W 'buffered';";
	assert_eq!(run(at_exit).await, (141, "END".into()));
}

/// As in Perl 5.38, the exit status decides whether an edit that stopped partway through its file is published.
#[tokio::test]
async fn unfinished_in_place_edit_is_published_only_on_success() {
	let original = "one\ntwo\n";
	for (stop, status, file, backup) in [
		("die", 255, original, "old"),
		("exit 3", 3, original, "old"),
		("last", 0, "One\n", original),
		("exec 'true'", 0, original, "old"),
		("END { $? = 3 } last", 3, original, "old"),
	] {
		let cwd = tempfile::tempdir().unwrap();
		fs::write(cwd.path().join("f"), original).unwrap();
		fs::write(cwd.path().join("f.bak"), "old").unwrap();
		let script = format!("s/o/O/; {stop} if $. == 2");
		let env = [("OMP_PERL_FALLBACK", "0")];
		let argv = ["perl", "-i.bak", "-pe", &script, "f"];
		let (code, ..) = run_extra_cancellable(&argv, b"", cwd.path(), &env, None).await;
		assert_eq!(code, status, "{stop}");
		assert_eq!(fs::read_to_string(cwd.path().join("f")).unwrap(), file, "{stop}");
		assert_eq!(fs::read_to_string(cwd.path().join("f.bak")).unwrap(), backup, "{stop}");
	}
}

/// A run the shell cancels ends as perl killed by a signal does: status 130,
/// and no END block, destructor or buffered output.
#[tokio::test]
async fn cancelled_run_skips_end_blocks() {
	let cwd = tempfile::tempdir().unwrap();
	let script = "END { open my $e, '>', 'end' } sub DESTROY { open my $d, '>', 'destroy' } my $o = bless {}; \
	              open F, '>', 'out' or die; print F 'buffered'; sleep 30;";
	let cancel = CancellationToken::new();
	let trigger = cancel.clone();
	std::thread::spawn(move || {
		std::thread::sleep(std::time::Duration::from_secs(1));
		trigger.cancel();
	});
	let env = [("OMP_PERL_FALLBACK", "0")];
	let (status, ..) = run_extra_cancellable(&["perl", "-e", script], b"", cwd.path(), &env, Some(cancel)).await;
	assert_eq!(status, 130);
	assert!(!cwd.path().join("end").exists(), "END ran");
	assert!(!cwd.path().join("destroy").exists(), "DESTROY ran");
	assert_eq!(fs::read(cwd.path().join("out")).unwrap(), b"");
}

#[tokio::test]
async fn env_replacement_preserves_file_bytes() {
	let cwd = tempfile::tempdir().unwrap();
	let path = cwd.path().join("u.txt");
	let env = [("OMP_PERL_FALLBACK", "0"), ("V", "naïve → ok")];
	for flags in [&[][..], &["-CS"][..]] {
		fs::write(&path, "café X").unwrap();
		let mut argv = vec!["perl"];
		argv.extend(flags);
		argv.extend(["-0pi", "-e", "s/X/$ENV{V}/", "u.txt"]);
		let (status, stdout, stderr) = run_extra_bytes(&argv, b"", cwd.path(), &env).await;
		assert_eq!(status, 0);
		assert_eq!(fs::read(&path).unwrap(), "café naïve → ok".as_bytes());
		assert_eq!((stdout, stderr), (Vec::new(), Vec::new()));
	}
}

#[cfg(unix)]
#[tokio::test]
async fn env_keys_and_child_values_keep_native_bytes() {
	let cwd = tempfile::tempdir().unwrap();
	let env = [("OMP_PERL_FALLBACK", "0"), ("OMP_PERL_TÉST", "naïve → ok"), ("OMP_PERL_CHILD", "naïve → ok")];
	let script = r#"
my ($key) = grep /^OMP_PERL_T.*ST$/, keys %ENV;
print join(':', length($key), length($ENV{$key}), length($ENV{"OMP_PERL_T\xc3\x89ST"})), "\n";
my $inherited = qx'printf "%s" "$OMP_PERL_CHILD"';
$ENV{OMP_PERL_CHILD} = "caf\xc3\xa9";
my $assigned = qx'printf "%s" "$OMP_PERL_CHILD"';
print join(':', (map { length($_), unpack("H*", $_) } $inherited, $assigned)), "\n";
"#;
	for flags in [&[][..], &["-CS"][..]] {
		let mut argv = vec!["perl"];
		argv.extend(flags);
		argv.extend(["-e", script]);
		let (status, stdout, stderr) = run_extra_bytes(&argv, b"", cwd.path(), &env).await;
		assert_eq!(status, 0, "{stderr:?}");
		assert_eq!(stdout, b"14:13:13\n13:6e61c3af766520e28692206f6b:5:636166c3a9\n");
		assert!(stderr.is_empty(), "{stderr:?}");
	}
}

#[tokio::test]
async fn perl_source_paths_keep_native_bytes() {
	let cwd = tempfile::tempdir().unwrap();
	fs::create_dir(cwd.path().join("lïb")).unwrap();
	fs::write(cwd.path().join("lïb/Bö.pm"), b"sub source_paths { (__FILE__, (caller)[1]) } 1;\n").unwrap();
	fs::write(cwd.path().join("lïb/Cö.pm"), b"sub from_env { 'env path' } 1;\n").unwrap();
	fs::write(cwd.path().join("café.pl"), r#"
binmode STDOUT;
require "Bö.pm";
my @paths = ($0, __FILE__, source_paths(), $INC{"Bö.pm"});
print join(':', map { length($_), utf8::is_utf8($_) ? 1 : 0 } @paths), "\n";
require "./$ENV{PERL5LIB}/Cö.pm";
print from_env(), "\n";
"#).unwrap();
	let env = [("OMP_PERL_FALLBACK", "0"), ("PERL5LIB", "lïb")];
	for flags in [&[][..], &["-CS"][..]] {
		let mut argv = vec!["perl"];
		argv.extend(flags);
		argv.push("café.pl");
		let (status, stdout, stderr) = run_extra_bytes(&argv, b"", cwd.path(), &env).await;
		assert_eq!(status, 0, "{}", String::from_utf8_lossy(&stderr));
		assert_eq!(stdout, b"8:0:8:0:11:0:8:0:11:0\nenv path\n");
		assert!(stderr.is_empty(), "{stderr:?}");
	}
}

/// The corpus on the evaluator that recursion past the native stack uses; it must agree with the direct one.
#[tokio::test]
async fn corpus_on_the_heap_evaluator() {
	super::interp::direct::HEAP_ONLY.store(true, std::sync::atomic::Ordering::Relaxed);
	run_corpus().await;
}

#[tokio::test]
async fn corpus() { run_corpus().await; }

async fn run_corpus() {
	// Cargo runs tests in the crate; Bazel stages the corpus under the workspace runfiles root.
	let root = Path::new("src/perl/tests/corpus");
	let root = if root.is_dir() { root } else { Path::new("crates/builtins/src/perl/tests/corpus") };
	let filter = std::env::var("PERL_CORPUS").unwrap_or_default();
	let mut areas: Vec<_> = fs::read_dir(root)
		.unwrap()
		.map(|entry| entry.unwrap().path())
		.filter(|path| path.extension().is_some_and(|ext| ext == "tsv"))
		.collect();
	areas.sort_unstable();
	let (mut selected, mut failed) = (0, 0);
	for area in areas {
		let area_name = area.file_stem().unwrap().to_string_lossy().into_owned();
		let text = fs::read_to_string(&area).unwrap();
		let (mut total, mut passed) = (0, 0);
		for (number, line) in text.lines().enumerate() {
			if line.is_empty() || line.starts_with('#') {
				continue;
			}
			let case = parse(line).unwrap_or_else(|err| panic!("{area_name}.tsv:{}: {err}", number + 1));
			let id = format!("{area_name}/{}", case.name);
			if !id.contains(&filter) {
				continue;
			}
			total += 1;
			match run_case(&case).await {
				Ok(diff) if diff.is_empty() => passed += 1,
				Ok(diff) => eprintln!("{id}:\n{diff}"),
				Err(err) => eprintln!("{id}: fixture error: {err}"),
			}
		}
		if total != 0 {
			eprintln!("{area_name}: {passed}/{total} passed");
		}
		selected += total;
		failed += total - passed;
	}
	assert!(selected > 0, "no Perl corpus cases matched {filter:?}");
	assert_eq!(failed, 0, "{failed}/{selected} Perl corpus cases failed");
}

#[tokio::test]
async fn sub_arguments_keep_aliases_context_and_magic() {
	let cwd = tempfile::tempdir().unwrap();
	let script = r#"
sub add { $_[0] += $_[1]; return $_[0] }
my $fn = \&add; my $x = 2; print $fn->($x,3), ':', $x, ':';
eval { $fn->(1,4) }; print $@ =~ /read-only/ ? 'ro:' : 'bad:';
sub context { my $a = shift; my $n = $a+1; wantarray ? ($n,scalar @_) : $n }
print join(',',context(8,7)), ':', scalar(context(2)), ':';
{ package T; sub TIESCALAR { bless [$_[1],0], $_[0] } sub FETCH { ++$_[0][1]; $_[0][0] } }
tie my $t, 'T', 11; sub takeone { my $v = shift; $v }
print takeone($t), ':', tied($t)->[1], ':';
sub forward { shift; goto &takeone } print forward(1,9), ':';
sub fail { local $main::tag='inner'; my $n=shift; die "$n/$main::tag\n" }
$main::tag='outer'; eval { fail(7) }; print "$@$main::tag\n";
our $v = 10; sub global { eval q{$v} } my $v = 3;
my $cb = sub { my $v = $_[0]+$v; (global(),eval q{$v}) }; print join ':', $cb->(4);
my $z = 2; my $hits = 0; sub bump { $hits++; $z+=3; $z }
sub observe { $_[0]=10; print ':', join(':',@_), ":$z:$hits" } observe($z,bump(),$z+1);
"#;
	let (status, stdout, stderr) =
		run_extra_bytes(&["perl", "-e", script], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
	assert_eq!(status, 0, "{}", String::from_utf8_lossy(&stderr));
	assert_eq!(stdout, b"5:5:ro:9,1:3:11:1:9:7/inner\nouter\n10:7:10:5:6:10:1");
}

#[tokio::test]
async fn escaped_call_storage_and_caller_location() {
	let cwd = tempfile::tempdir().unwrap();
	let script = r#"use Scalar::Util qw(weaken);
sub keeper { my $n=shift; \$n }
my $a=keeper(4); my $b=keeper(5); print "$$a:$$b:";
my $w=keeper(6); weaken($w); print defined($w) ? 'bad:' : 'gone:';
sub remaining { my $x=shift; my $p=\@_; @$p=(8); $p }
my $one=remaining(3); my $two=remaining(4); $one->[0]=7; print "$one->[0]:$two->[0]:";
sub who { my $n=shift; my $v=$n+1; my @c=caller(0); print "$c[2]:$c[3]:$v\n" }
who(5);"#;
	let (status, stdout, stderr) =
		run_extra_bytes(&["perl", "-e", script], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
	assert_eq!(status, 0, "{}", String::from_utf8_lossy(&stderr));
	assert_eq!(stdout, b"4:5:gone:7:8:8:main::who:6\n");
}

/// Heap-driven recursion and unwind on an ordinary worker stack: mutual sub
/// recursion far deeper than the native stack, then a `die` caught by `eval`.
#[tokio::test]
	async fn deep_mutual_recursion_and_die_unwind() {
		let cwd = tempfile::tempdir().unwrap();
		let script = "sub even { my $n = shift; return 1 if $n == 0; odd($n - 1) } \
sub odd { my $n = shift; return 0 if $n == 0; even($n - 1) } \
print(even(1500) ? \"even\" : \"odd\", \"\\n\"); \
eval { die \"boom\\n\" }; print($@ =~ /boom/ ? \"caught\" : \"missed\", \"\\n\");";
		let (status, stdout, stderr) =
			run_extra_bytes(&["perl", "-e", script], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
		assert_eq!(status, 0, "stderr: {}", String::from_utf8_lossy(&stderr));
		assert_eq!(stdout, b"even\ncaught\n");

		// Past the depth limit the failure is the clean Perl diagnostic, not a native overflow.
		let over = "sub f { my $n = shift; return 0 if $n == 0; f($n - 1) } f(100000);";
		let (status, _out, stderr) =
			run_extra_bytes(&["perl", "-e", over], b"", cwd.path(), &[("OMP_PERL_FALLBACK", "0")]).await;
		assert_ne!(status, 0);
		assert!(
			String::from_utf8_lossy(&stderr).contains("Deep recursion limit exceeded"),
			"stderr: {}",
			String::from_utf8_lossy(&stderr)
		);
	}
