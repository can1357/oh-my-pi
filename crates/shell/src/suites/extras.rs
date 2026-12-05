//! pi's extras through a [`Session`]: utilities and process builtins as engine
//! tasks, the command-running extras as tool calls, pi's gates, and the
//! withheld `suspend`, with real processes.

#![cfg(unix)]

use std::{
	io::{self, Read as _, Seek as _},
	os::unix::ffi::OsStrExt as _,
	path::Path,
	sync::Arc,
	time::{Duration, Instant},
};

use async_trait::async_trait;
use bstr::BString;
use omp_vfs::{FileHandle, FileSystem, FileType, Metadata, OpenOptions, Permissions, ReadDir};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
	session::{RunStdio, Session, SessionConfig},
	vfs::VfsFs,
};

/// The process environment without pi's switches, plus `extra`.
fn env_with(extra: &[(&str, &str)]) -> Vec<(BString, BString)> {
	std::env::vars_os()
		.filter(|(name, _)| !name.as_bytes().starts_with(b"PI_"))
		.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
		.chain(
			extra
				.iter()
				.map(|&(k, v)| (BString::from(k), BString::from(v))),
		)
		.collect()
}

fn session_in(dir: &Path, extra: &[(&str, &str)]) -> Session {
	Session::new(SessionConfig {
		env:             env_with(extra),
		cwd:             BString::from(dir.as_os_str().as_bytes()),
		fs:              Box::new(crate::sys::StdFs::default()),
		vfs:             None,
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
	})
	.unwrap()
}

fn session() -> Session {
	session_in(&std::env::current_dir().unwrap(), &[])
}

struct Ran {
	status:    i32,
	cancelled: bool,
	stdout:    String,
	stderr:    String,
	elapsed:   Duration,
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
	let outcome = s.run(command, stdio, cancel).await.unwrap();
	Ran {
		status:    outcome.status,
		cancelled: outcome.cancelled,
		stdout:    read_back(out),
		stderr:    read_back(err),
		elapsed:   started.elapsed(),
	}
}

async fn run(s: &mut Session, command: &str) -> Ran {
	run_with(s, command, CancellationToken::new()).await
}

/// stdout of `command`, which must succeed.
async fn out(s: &mut Session, command: &str) -> String {
	let ran = run(s, command).await;
	assert_eq!(ran.status, 0, "{command}: stderr {:?}", ran.stderr);
	ran.stdout
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sort_is_pis_extra() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut s, "type sort").await, "sort is a shell builtin\n");
	assert_eq!(out(&mut s, "command -v sort").await, "sort\n");
	// No PATH needed: the extra is not a program.
	assert_eq!(out(&mut s, "(PATH=/nonexistent; printf 'b\\na\\n' | sort)").await, "a\nb\n");
	// Process builtins are extras too.
	assert_eq!(out(&mut s, "type -t sleep ps").await, "builtin\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_compose_with_builtins_and_each_other() {
	let mut s = session();
	assert_eq!(out(&mut s, "echo x | cat | head -n1").await, "x\n");
	assert_eq!(out(&mut s, "printf '1\\n2\\n3\\n' | cat | head -n1").await, "1\n");
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | sort | while read -r l; do echo \"<$l>\"; done").await,
		"<a>\n<b>\n"
	);
	assert_eq!(out(&mut s, "x=$(printf 'b\\na\\n' | sort); echo \"[$x]\"").await, "[a\nb]\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | sort | tr a-z A-Z").await, "A\nB\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_extra_reads_no_input_it_does_not_use() {
	let mut s = session();
	// `basename` never reads fd 0: the loop keeps every line.
	assert_eq!(
		out(&mut s, "printf 'a\\nb\\nc\\n' | while read -r l; do basename \"/x/$l\"; done").await,
		"a\nb\nc\n"
	);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn failures_keep_their_status() {
	let mut s = session();
	let ran = run(&mut s, "sort < /definitely/missing").await;
	assert_eq!(ran.status, 1, "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("/definitely/missing"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "sort /definitely/missing").await;
	assert_ne!(ran.status, 0);
	assert!(ran.stderr.starts_with("sort: "), "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("No such file or directory"), "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn background_extras_are_jobs() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = run(
		&mut s,
		"printf 'b\\na\\n' > in.txt; sort < in.txt > out.txt & wait $!; echo \"status $?\"; cat \
		 out.txt",
	)
	.await;
	assert_eq!(
		(ran.status, ran.stdout.as_str()),
		(0, "status 0\na\nb\n"),
		"stderr: {:?}",
		ran.stderr
	);
	assert_eq!(out(&mut s, "sleep 0.1 & sleep 0.1 & wait; echo done").await, "done\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_ends_an_extra_promptly() {
	let mut s = session();
	let cancel = CancellationToken::new();
	let trigger = cancel.clone();
	tokio::spawn(async move {
		tokio::time::sleep(Duration::from_millis(200)).await;
		trigger.cancel();
	});
	let ran = run_with(&mut s, "sleep 30", cancel).await;
	assert!(ran.cancelled);
	assert!(ran.elapsed < Duration::from_secs(5), "took {:?}", ran.elapsed);
	// The session stays usable.
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pis_switches_hand_utilities_to_path() {
	let dir = std::env::current_dir().unwrap();
	let mut off = session_in(&dir, &[("PI_DISABLE_UUTILS_BUILTINS", "1")]);
	assert_eq!(out(&mut off, "type -t sort").await, "file\n");
	assert_eq!(out(&mut off, "printf 'b\\na\\n' | sort").await, "a\nb\n");
	assert_eq!(out(&mut off, "type -t sleep").await, "builtin\n", "process builtins stay");
	let mut rm_off = session_in(&dir, &[("PI_DISABLE_RM_BUILTIN", "1")]);
	assert_eq!(out(&mut rm_off, "type -t rm mv").await, "file\nbuiltin\n");
	let mut destructive = session_in(&dir, &[("PI_DISABLE_UUTILS_DESTRUCTIVE", "true")]);
	assert_eq!(out(&mut destructive, "type -t cp cat").await, "file\nbuiltin\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_runs_its_command_through_the_shell() {
	let mut s = session();
	assert_eq!(out(&mut s, "type -t env xargs find").await, "builtin\nbuiltin\nbuiltin\n");
	assert_eq!(out(&mut s, "env FOO=1 sh -c 'echo $FOO'").await, "1\n");
	assert_eq!(out(&mut s, "HOME=/h; env -u HOME sh -c 'echo ${HOME-unset}'").await, "unset\n");
	assert_eq!(out(&mut s, "env -i FOO=2 sh -c 'echo \"$FOO-${HOME-none}\"'").await, "2-none\n");
	assert_eq!(out(&mut s, "env -i FOO=2 printenv FOO").await, "2\n");
	// The change stays in the command's subshell.
	assert_eq!(out(&mut s, "export BAR=x; env BAR=y true; echo $BAR").await, "x\n");
	// Its stdin is the caller's.
	assert_eq!(out(&mut s, "echo piped | env cat").await, "piped\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_clear_and_unset_remove_inherited_non_shell_entries() {
	// What a program spawned with an empty environment sees anyway: a test
	// runner may add variables to every process this one spawns (cango's
	// tracer adds `CANGO_TRACE`).
	let injected = std::process::Command::new("/usr/bin/env")
		.env_clear()
		.output()
		.unwrap()
		.stdout;
	let injected: Vec<&[u8]> = injected
		.split(|&b| b == b'\n')
		.filter_map(|line| line.split(|&b| b == b'=').next())
		.filter(|name| !name.is_empty())
		.collect();
	let own = |out: String| -> String {
		let mut kept = String::new();
		for line in out.lines() {
			if !injected.contains(&line.split('=').next().unwrap_or_default().as_bytes()) {
				kept.push_str(line);
				kept.push('\n');
			}
		}
		kept
	};
	let mut s = session_in(&std::env::current_dir().unwrap(), &[
		("PI_PROBE-DASH", "1"),
		("PI_PROBE_PLAIN", "1"),
	]);
	let plain = out(&mut s, "/usr/bin/env").await;
	assert!(plain.lines().any(|line| line == "PI_PROBE-DASH=1"));
	assert!(plain.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
	assert_eq!(own(out(&mut s, "env -i /usr/bin/env").await), "");
	assert_eq!(own(out(&mut s, "env -i A=1 /usr/bin/env").await), "A=1\n");
	assert_eq!(own(out(&mut s, "env -i 'PI_PROBE-DASH=2' /usr/bin/env").await), "PI_PROBE-DASH=2\n");
	// A command-prefix assignment shadows the exported global: clearing or
	// removing the binding must not uncover the global's value.
	assert_eq!(own(out(&mut s, "PI_PROBE_PLAIN=temp env -i /usr/bin/env").await), "");
	let shadowed = out(&mut s, "PI_PROBE_PLAIN=temp env -u PI_PROBE_PLAIN /usr/bin/env").await;
	assert!(
		!shadowed
			.lines()
			.any(|line| line.starts_with("PI_PROBE_PLAIN="))
	);
	assert_eq!(
		own(out(&mut s, "f() { local -x PI_PROBE_PLAIN=local; env -i /usr/bin/env; }; f").await),
		""
	);
	let unset = out(&mut s, "env -u 'PI_PROBE-DASH' /usr/bin/env").await;
	assert!(!unset.lines().any(|line| line.starts_with("PI_PROBE-DASH=")));
	assert!(unset.lines().any(|line| line == "PI_PROBE_PLAIN=1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_runs_builtins_and_programs() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf '1\\n2\\n' | xargs -n1 echo").await, "1\n2\n");
	assert_eq!(out(&mut s, "echo hi | xargs sh -c 'echo \"[$1]\"' sh").await, "[hi]\n");
	assert_eq!(out(&mut s, "echo hi | xargs /bin/echo").await, "hi\n");
	assert_eq!(out(&mut s, "printf 'b\\na\\n' | xargs -n1 echo | sort").await, "a\nb\n");
}

/// `tail -f` writing into an engine pipe (no native handle) notices while
/// idle that the extra reading it exited, as it does on a native pipe.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tail_follow_stops_once_the_extra_reading_it_exits() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("log"), "first\nsecond\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	let ran = tokio::time::timeout(Duration::from_secs(20), run(&mut s, "tail -f log | head -n1"))
		.await
		.expect("tail -f kept following after head exited");
	assert_eq!(ran.stdout, "first\n", "stderr: {:?}", ran.stderr);
}

/// Files an extra creates get the shell's `umask`, whether it runs as a task
/// (`touch`, `mkdir`) or a tool call (`find -fprint`), looser or stricter
/// than the process's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extras_create_files_under_the_shell_umask() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	let mode = |name: &str| {
		std::fs::metadata(dir.path().join(name))
			.unwrap()
			.permissions()
			.mode()
			& 0o777
	};
	out(&mut s, "umask 077; touch strict; mkdir strict-dir; find . -maxdepth 0 -fprint strict-find")
		.await;
	assert_eq!(mode("strict"), 0o600);
	assert_eq!(mode("strict-dir"), 0o700);
	assert_eq!(mode("strict-find"), 0o600);
	out(&mut s, "umask 000; touch loose; mkdir loose-dir; find . -maxdepth 0 -fprint loose-find")
		.await;
	assert_eq!(mode("loose"), 0o666);
	assert_eq!(mode("loose-dir"), 0o777);
	assert_eq!(mode("loose-find"), 0o666);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_does_not_run_functions_and_reports_missing_commands() {
	let mut s = session();
	// pi's runner never ran shell functions: `f` is looked up as a program.
	let ran = run(&mut s, "f(){ echo fn; }; echo a | xargs f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
	assert!(ran.stderr.contains("xargs: f"), "stderr: {:?}", ran.stderr);
	let ran = run(&mut s, "echo a | xargs no-such-command-here; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 127\n", "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "find . -name x -exec echo {} \\;").await, "./x\n");
	assert_eq!(out(&mut s, "find . -name x -exec cat {} +").await, "hello\n");
}

/// A directory of commands GNU's `execvp` cannot run, each for one reason:
/// - `noexec`, a file without an execute bit (`EACCES`);
/// - `ia`, a script whose `#!` interpreter is `noexec` (`EACCES`);
/// - `s`, a script whose `#!` interpreter is a symlink to a name past
///   `NAME_MAX` (`ENAMETOOLONG`, which only the `exec` sees);
/// - `mi`, a script whose `#!` interpreter does not exist (`ENOENT`);
/// - `d`, a directory (`EACCES`);
///
/// with `words` and `findroot` for `xargs` and `find` to run them on.
#[cfg(target_os = "linux")]
fn cannot_run_dir() -> tempfile::TempDir {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let at = |name: &str| dir.path().join(name);
	let write = |name: &str, text: &str, mode: u32| {
		std::fs::write(at(name), text).unwrap();
		std::fs::set_permissions(at(name), std::fs::Permissions::from_mode(mode)).unwrap();
	};
	std::fs::write(at("words"), "1\n2\n3\n").unwrap();
	std::fs::create_dir_all(at("findroot/a")).unwrap();
	std::fs::write(at("findroot/f1"), "").unwrap();
	std::fs::write(at("findroot/a/f2"), "").unwrap();
	write("noexec", "echo ran\n", 0o644);
	write("ia", &format!("#!{}\n", at("noexec").display()), 0o755);
	std::os::unix::fs::symlink(at(&"0".repeat(256)), at("ll")).unwrap();
	write("s", &format!("#!{}\n", at("ll").display()), 0o755);
	write("mi", "#!/nonexistent/interpreter\n", 0o755);
	std::fs::create_dir(at("d")).unwrap();
	dir
}

/// The commands of [`cannot_run_dir`] a wrapper cannot run, with the status
/// and error GNU's wrappers give for them after `execvp`: 127 for `ENOENT`
/// (by name, by path, or for a `#!` interpreter), else 126.
#[cfg(target_os = "linux")]
const CANNOT_RUN: [(&str, i32, &str); 7] = [
	("no-such-command-here", 127, "No such file or directory"),
	("./nosuch", 127, "No such file or directory"),
	("./mi", 127, "No such file or directory"),
	("./noexec", 126, "Permission denied"),
	("./ia", 126, "Permission denied"),
	("./d", 126, "Permission denied"),
	("./s", 126, "File name too long"),
];

/// Runs `WRAPPER "$P"` (`env`, `timeout 5`, `nohup`) in `dir`, `P` being
/// `program`, with `LC_ALL` set to `locale` and the variables `env`, and
/// asserts `expected`: the status, stdout and stderr GNU coreutils gives
/// there. Where `/usr/bin/NAME --version` names GNU coreutils, that program
/// runs the same command too (named `NAME`), as a check of `expected`
/// itself; elsewhere (no `/usr/bin/NAME`, or another implementation) pi's
/// answer alone is checked.
#[cfg(target_os = "linux")]
async fn assert_wrapper_as_coreutils(
	dir: &Path,
	wrapper: &str,
	program: &str,
	locale: &str,
	env: &[(&str, &str)],
	expected: (i32, &str, &str),
) {
	use std::os::unix::process::CommandExt as _;

	let mut vars = vec![("LC_ALL", locale), ("P", program)];
	vars.extend_from_slice(env);
	let ran = run(&mut session_in(dir, &vars), &format!("{wrapper} \"$P\"")).await;
	let case = format!("LC_ALL={locale} {env:?} {wrapper} {program:?}");
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), expected, "{case}");
	let words: Vec<&str> = wrapper.split(' ').collect();
	let gnu_path = format!("/usr/bin/{}", words[0]);
	if !is_gnu_coreutils(&gnu_path) {
		return;
	}
	let gnu = std::process::Command::new(&gnu_path)
		.arg0(words[0])
		.args(&words[1..])
		.arg(program)
		.current_dir(dir)
		.env("LC_ALL", locale)
		.envs(env.iter().copied())
		.stdin(std::process::Stdio::null())
		.output()
		.unwrap();
	let (gnu_out, gnu_err) =
		(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
	let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
	assert_eq!(gnu, expected, "{case}: {gnu_path} itself");
}

/// Whether the program at `path` is GNU coreutils', as the first line of
/// its `--version` says.
#[cfg(target_os = "linux")]
fn is_gnu_coreutils(path: &str) -> bool {
	std::process::Command::new(path)
		.arg("--version")
		.stdin(std::process::Stdio::null())
		.output()
		.is_ok_and(|out| {
			String::from_utf8_lossy(&out.stdout)
				.lines()
				.next()
				.is_some_and(|line| line.contains("(GNU coreutils)"))
		})
}

/// `env PROGRAM` for each of [`CANNOT_RUN`], as GNU's `env` reports it:
/// `env: 'NAME': ERROR`. Its lookup refuses all but `./s`, whose `#!`
/// interpreter only the system's `exec` refuses.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for (program, status, error) in CANNOT_RUN {
		let stderr = format!("env: '{program}': {error}\n");
		let expected = (status, "", stderr.as_str());
		assert_wrapper_as_coreutils(dir.path(), "env", program, "C", &[], expected).await;
	}
}

/// `timeout 5 PROGRAM` for each of [`CANNOT_RUN`], as GNU's `timeout`
/// reports it: `timeout: failed to run command 'NAME': ERROR`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for (program, status, error) in CANNOT_RUN {
		let stderr = format!("timeout: failed to run command '{program}': {error}\n");
		let expected = (status, "", stderr.as_str());
		assert_wrapper_as_coreutils(dir.path(), "timeout 5", program, "C", &[], expected).await;
	}
}

/// `nohup PROGRAM` for each of [`CANNOT_RUN`], as GNU's `nohup` reports it:
/// `nohup: failed to run command 'NAME': ERROR`, the same in the C and the
/// UTF-8 locale (its quotes are a shell word's, not the locale's).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_reports_a_command_it_cannot_run_as_coreutils() {
	let dir = cannot_run_dir();
	for locale in ["C", "C.UTF-8"] {
		for (program, status, error) in CANNOT_RUN {
			let stderr = format!("nohup: failed to run command '{program}': {error}\n");
			let expected = (status, "", stderr.as_str());
			assert_wrapper_as_coreutils(dir.path(), "nohup", program, locale, &[], expected).await;
		}
	}
}

/// `nohup` names a command it cannot run as GNU's `nohup` does, as a shell
/// word (gnulib's `quoteaf`), so the name it reports reads back as the one it
/// was given: a single quote switches to double quotes, a control character
/// or a byte that is not UTF-8 becomes an escape, and a character that is not
/// ASCII stays as itself only in a UTF-8 locale. Quoted bytes as they come, or
/// a replacement character, would name another command. Where
/// `/usr/bin/nohup` is GNU's, it runs each case too.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_quotes_a_command_it_cannot_run_as_a_shell_word() {
	use std::os::unix::process::CommandExt as _;

	let dir = tempfile::tempdir().unwrap();
	let gnu_nohup = is_gnu_coreutils("/usr/bin/nohup");
	// The name as `printf` writes it, its bytes, and how GNU 9.7's `nohup`
	// quotes it in C and in C.UTF-8.
	let cases: [(&str, &[u8], &str, &str); 4] = [
		(r"it\047s", b"it's", r#""it's""#, r#""it's""#),
		(r"a\nb", b"a\nb", r"'a'$'\n''b'", r"'a'$'\n''b'"),
		(r"x\377y", b"x\xffy", r"'x'$'\377''y'", r"'x'$'\377''y'"),
		(r"\303\251t\303\251", "été".as_bytes(), r"''$'\303\251''t'$'\303\251'", "'été'"),
	];
	for (printf, name, in_c, in_utf8) in cases {
		for (locale, quoted) in [("C", in_c), ("C.UTF-8", in_utf8)] {
			let err = format!("nohup: failed to run command {quoted}: No such file or directory\n");
			let expected = (127, "", err.as_str());
			let case = format!("LC_ALL={locale} nohup {:?}", BString::from(name));
			let mut s = session_in(dir.path(), &[("LC_ALL", locale)]);
			let ran = run(&mut s, &format!("nohup \"$(printf '{printf}')\"")).await;
			assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), expected, "{case}");
			if !gnu_nohup {
				continue;
			}
			let gnu = std::process::Command::new("/usr/bin/nohup")
				.arg0("nohup")
				.arg(std::ffi::OsStr::from_bytes(name))
				.current_dir(dir.path())
				.env("LC_ALL", locale)
				.stdin(std::process::Stdio::null())
				.output()
				.unwrap();
			let (gnu_out, gnu_err) =
				(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
			let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
			assert_eq!(gnu, expected, "{case}: /usr/bin/nohup itself");
		}
	}
}

/// The categories glibc's `setlocale(LC_ALL, "")` loads; a test sets each,
/// so that the build host's own stay out of its environment.
#[cfg(target_os = "linux")]
const LOCALE_CATEGORIES: [&str; 12] = [
	"LC_CTYPE",
	"LC_NUMERIC",
	"LC_TIME",
	"LC_COLLATE",
	"LC_MONETARY",
	"LC_MESSAGES",
	"LC_PAPER",
	"LC_NAME",
	"LC_ADDRESS",
	"LC_TELEPHONE",
	"LC_MEASUREMENT",
	"LC_IDENTIFICATION",
];

/// `nohup` stays in the C locale when any category the environment names fails
/// to load, as GNU's `setlocale(LC_ALL, "")` does: `LC_CTYPE=C.UTF-8` with an
/// unloadable `LC_TIME` (or `LANG`) quotes a non-ASCII name in octal, while
/// `LC_ALL=C.UTF-8` overrides it. Where `/usr/bin/nohup` is GNU's, it runs
/// each case too.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_quotes_in_c_when_another_locale_category_does_not_load() {
	use std::os::unix::process::CommandExt as _;

	const MISSING: &str = "xx_YY.UTF-8";
	let dir = tempfile::tempdir().unwrap();
	let gnu_nohup = is_gnu_coreutils("/usr/bin/nohup");
	let in_c = r"''$'\303\251''t'$'\303\251'";
	let in_utf8 = "'été'";
	for (lc_all, others, lang, own, quoted) in [
		("", "C.UTF-8", "", Some(("LC_TIME", MISSING)), in_c),
		("", "", MISSING, None, in_c),
		("", "C.UTF-8", "", None, in_utf8),
		("C.UTF-8", "C.UTF-8", "", Some(("LC_TIME", MISSING)), in_utf8),
	] {
		let mut vars: Vec<(&str, &str)> = vec![("LC_ALL", lc_all), ("LANG", lang)];
		for category in LOCALE_CATEGORIES {
			let value = match own {
				Some((key, val)) if key == category => val,
				_ if category == "LC_CTYPE" => "C.UTF-8",
				_ => others,
			};
			vars.push((category, value));
		}
		let err = format!("nohup: failed to run command {quoted}: No such file or directory\n");
		let expected = (127, "", err.as_str());
		let case = format!("LC_ALL={lc_all:?} others={others:?} LANG={lang:?} own={own:?}");
		let mut s = session_in(dir.path(), &vars);
		let ran = run(&mut s, r#"nohup "$(printf '\303\251t\303\251')""#).await;
		assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), expected, "{case}");
		if !gnu_nohup {
			continue;
		}
		let mut cmd = std::process::Command::new("/usr/bin/nohup");
		cmd.arg0("nohup")
			.arg(std::ffi::OsStr::from_bytes("été".as_bytes()))
			.current_dir(dir.path())
			.stdin(std::process::Stdio::null());
		for &(key, value) in &vars {
			cmd.env(key, value);
		}
		let gnu = cmd.output().unwrap();
		let (gnu_out, gnu_err) =
			(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
		let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
		assert_eq!(gnu, expected, "{case}: /usr/bin/nohup itself");
	}
}

/// A locale variable whose value is not UTF-8 is set all the same, and names
/// no locale that loads, so `nohup` stays in the C locale as GNU's
/// `setlocale(LC_ALL, "")` does: `LC_CTYPE=$'\xff' LANG=C.UTF-8` (or the same
/// `LC_TIME`) quotes a non-ASCII name in octal, where an empty `LC_CTYPE`
/// leaves it to `LANG`. Where `/usr/bin/nohup` is GNU's, it runs each case
/// too.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_quotes_in_c_when_a_locale_value_is_not_utf8() {
	use std::os::unix::process::CommandExt as _;

	let dir = tempfile::tempdir().unwrap();
	let gnu_nohup = is_gnu_coreutils("/usr/bin/nohup");
	let in_c = r"''$'\303\251''t'$'\303\251'";
	let mut vars: Vec<(&str, &str)> = vec![("LC_ALL", ""), ("LANG", "C.UTF-8")];
	vars.extend(LOCALE_CATEGORIES.map(|category| (category, "")));
	let mut s = session_in(dir.path(), &vars);
	// The variable, its value as the shell writes it and as bytes, and how
	// GNU's `nohup` quotes the name then.
	let cases: [(&str, &str, &[u8], &str); 3] = [
		("LC_CTYPE", r"$'\xff'", b"\xff", in_c),
		("LC_TIME", r"$'\xff'", b"\xff", in_c),
		("LC_CTYPE", "''", b"", "'été'"),
	];
	for (category, written, value, quoted) in cases {
		let err = format!("nohup: failed to run command {quoted}: No such file or directory\n");
		let expected = (127, "", err.as_str());
		let case = format!("{category}={written} LANG=C.UTF-8");
		let command = format!(r#"{category}={written} nohup "$(printf '\303\251t\303\251')""#);
		let ran = run(&mut s, &command).await;
		assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), expected, "{case}");
		if !gnu_nohup {
			continue;
		}
		let mut cmd = std::process::Command::new("/usr/bin/nohup");
		cmd.arg0("nohup")
			.arg(std::ffi::OsStr::from_bytes("été".as_bytes()))
			.current_dir(dir.path())
			.stdin(std::process::Stdio::null());
		for &(key, value) in &vars {
			cmd.env(key, value);
		}
		cmd.env(category, std::ffi::OsStr::from_bytes(value));
		let gnu = cmd.output().unwrap();
		let (gnu_out, gnu_err) =
			(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
		let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
		assert_eq!(gnu, expected, "{case}: /usr/bin/nohup itself");
	}
}

/// `timeout` and `nohup` find a command as `execvp` does: a file that cannot
/// be run earlier on `PATH` is passed over for one that can, as by GNU's, and
/// the shell's hash table is not consulted, so a program the session ran
/// (and hashed) that has since moved to a later `PATH` entry runs from
/// there, as GNU's run it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_find_a_command_as_execvp_does() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	for (sub, mode) in [("a", 0o644), ("b", 0o755)] {
		std::fs::create_dir(p.join(sub)).unwrap();
		let file = p.join(sub).join("foo");
		std::fs::write(&file, format!("#!/bin/sh\necho {}\n", sub.to_uppercase())).unwrap();
		std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();
	}
	for sub in ["first", "later"] {
		std::fs::create_dir(p.join(sub)).unwrap();
	}
	let path = format!(
		"{}:{}:{}",
		p.join("a").display(),
		p.join("b").display(),
		std::env::var("PATH").unwrap()
	);
	let moves = format!(
		"{}:{}:{}",
		p.join("first").display(),
		p.join("later").display(),
		std::env::var("PATH").unwrap()
	);
	let (first, later) = (p.join("first/mover"), p.join("later/mover"));
	for wrapper in ["timeout 5", "nohup"] {
		let path = [("PATH", path.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &path, (0, "B\n", "")).await;

		let _ = std::fs::remove_file(&later);
		std::fs::write(&first, "#!/bin/sh\necho MOVED\n").unwrap();
		std::fs::set_permissions(&first, std::fs::Permissions::from_mode(0o755)).unwrap();
		let command = format!("mover; mv {} {}; {wrapper} mover", first.display(), later.display());
		let ran = run(&mut session_in(p, &[("PATH", moves.as_str())]), &command).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(0, "MOVED\nMOVED\n", ""),
			"{wrapper} after the hashed program moved"
		);
		let moves = [("PATH", moves.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "mover", "C", &moves, (0, "MOVED\n", "")).await;
	}
}

/// `set -x` traces the wrapper's command line as the caller wrote it, and
/// none of the words that run its program; a DEBUG trap under `set -T` sees
/// only the caller's command, as for a program bash runs.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_trace_only_their_own_command_line() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	for wrapper in ["timeout 5", "nohup"] {
		let ran = run(&mut s, &format!("set -x; {wrapper} /bin/echo hi")).await;
		assert_eq!(
			(ran.stdout.as_str(), ran.stderr.as_str()),
			("hi\n", &*format!("+ {wrapper} /bin/echo hi\n")),
			"{wrapper}"
		);
		let trapped = "trap 'echo \"D:$BASH_COMMAND\" >&2' DEBUG";
		let command = format!("set +x -T; {trapped}; {wrapper} /bin/true; trap - DEBUG");
		let ran = run(&mut s, &command).await;
		let seen: Vec<&str> = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with("D:"))
			.collect();
		assert_eq!(
			seen,
			[format!("D:{wrapper} /bin/true"), "D:trap - DEBUG".to_owned()],
			"{wrapper}: {}",
			ran.stderr
		);
	}
}

/// A function or a builtin still runs under `timeout` and `nohup` (pi's
/// own), though a program they cannot run is reported as GNU's do.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_still_run_functions_and_builtins() {
	let dir = tempfile::tempdir().unwrap();
	let mut s = session_in(dir.path(), &[]);
	for wrapper in ["timeout 5", "nohup"] {
		let command = format!("f() {{ echo F \"$@\"; }}; {wrapper} f 1; {wrapper} echo b");
		let ran = run(&mut s, &command).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, "F 1\nb\n"), "{wrapper}: {}", ran.stderr);
	}
}

/// `timeout` and `nohup` derive a not-found refusal from the searched
/// `PATH`, not from `cwd/NAME`: a directory in `cwd` does not turn into
/// `EACCES`/126 when `PATH` excludes `.`, a directory in a `PATH` entry
/// yields `EACCES`/126 when nothing runnable follows it (and is passed over
/// when a runnable file follows), a search whose last entry is a file ends
/// with that entry's `ENOTDIR`/126, as `execvp` ends with the last error,
/// and an empty command name yields `ENOENT`/127.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_derive_refusal_from_searched_path() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	// Directory in cwd only, while PATH=/bin does not search cwd.
	std::fs::create_dir(p.join("cwdonly")).unwrap();
	// Directory in a PATH entry only, absent from cwd.
	std::fs::create_dir_all(p.join("inpath/pathdir")).unwrap();
	// Directory in an earlier PATH entry, runnable file in a later one.
	std::fs::create_dir_all(p.join("early/both")).unwrap();
	std::fs::create_dir_all(p.join("late")).unwrap();
	let both = p.join("late/both");
	std::fs::write(&both, "#!/bin/sh\necho LATER\n").unwrap();
	std::fs::set_permissions(&both, std::fs::Permissions::from_mode(0o755)).unwrap();

	let path_only_bin = [("PATH", "/bin")];
	let inpath = format!("{}:/bin", p.join("inpath").display());
	let path_with_dir = [("PATH", inpath.as_str())];
	let both_path = format!("{}:{}:/bin", p.join("early").display(), p.join("late").display());
	let path_dir_then_file = [("PATH", both_path.as_str())];
	let path_then_file = [("PATH", "/bin:/etc/passwd")];

	for (wrapper, prefix) in [
		("timeout 5", "timeout: failed to run command "),
		("nohup", "nohup: failed to run command "),
		("env", "env: "),
	] {
		let enoent = format!("{prefix}'cwdonly': No such file or directory\n");
		assert_wrapper_as_coreutils(p, wrapper, "cwdonly", "C", &path_only_bin, (127, "", &enoent))
			.await;

		let eacces = format!("{prefix}'pathdir': Permission denied\n");
		assert_wrapper_as_coreutils(p, wrapper, "pathdir", "C", &path_with_dir, (126, "", &eacces))
			.await;

		assert_wrapper_as_coreutils(p, wrapper, "both", "C", &path_dir_then_file, (0, "LATER\n", ""))
			.await;

		let enotdir = format!("{prefix}'lastisfile': Not a directory\n");
		let expected = (126, "", enotdir.as_str());
		assert_wrapper_as_coreutils(p, wrapper, "lastisfile", "C", &path_then_file, expected).await;

		let empty = format!("{prefix}'': No such file or directory\n");
		assert_wrapper_as_coreutils(p, wrapper, "", "C", &path_only_bin, (127, "", &empty)).await;
	}
}

/// `timeout`, `nohup` and `env` go on past a `PATH` candidate that is a
/// script whose `#!` interpreter is missing (`ENOENT`), as `execvp` does: it
/// gives way to a runnable file of its name in a later entry; with none, the
/// search ends with `ENOENT` (127), or with `EACCES` (126) where a later
/// entry holds a directory of the name.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_go_on_past_a_script_whose_interpreter_is_missing() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	std::fs::create_dir(p.join("broken")).unwrap();
	let broken = p.join("broken/foo");
	std::fs::write(&broken, "#!/nonexistent/interpreter\necho BROKEN\n").unwrap();
	std::fs::set_permissions(&broken, std::fs::Permissions::from_mode(0o755)).unwrap();
	std::fs::create_dir(p.join("runs")).unwrap();
	let runs = p.join("runs/foo");
	std::fs::write(&runs, "#!/bin/sh\necho LATER\n").unwrap();
	std::fs::set_permissions(&runs, std::fs::Permissions::from_mode(0o755)).unwrap();
	std::fs::create_dir_all(p.join("dirs/foo")).unwrap();

	let entry = |name: &str| p.join(name).display().to_string();
	let then_runs = format!("{}:{}", entry("broken"), entry("runs"));
	let then_bin = format!("{}:/bin", entry("broken"));
	let then_dir = format!("{}:{}", entry("broken"), entry("dirs"));

	for (wrapper, prefix) in [
		("timeout 5", "timeout: failed to run command "),
		("nohup", "nohup: failed to run command "),
		("env", "env: "),
	] {
		let path = [("PATH", then_runs.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &path, (0, "LATER\n", "")).await;

		let enoent = format!("{prefix}'foo': No such file or directory\n");
		let path = [("PATH", then_bin.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &path, (127, "", &enoent)).await;

		let eacces = format!("{prefix}'foo': Permission denied\n");
		let path = [("PATH", then_dir.as_str())];
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &path, (126, "", &eacces)).await;
	}
}

/// `timeout`, `nohup` and `env` end their `PATH` search where `execvp` does,
/// at a candidate whose search fails with an error other than a missing file
/// or `EACCES`, and report that error (126): a `PATH` entry that is a symlink
/// loop (`ELOOP`), also when a later entry holds the program, and a name
/// longer than a file name can be (`ENAMETOOLONG`). A name with a slash is
/// not searched: they report its own error, `ENOTDIR` for `/etc/passwd/x`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_report_the_error_that_ends_the_path_search() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	std::os::unix::fs::symlink("loop", p.join("loop")).unwrap();
	std::fs::create_dir(p.join("late")).unwrap();
	let both = p.join("late/both");
	std::fs::write(&both, "#!/bin/sh\necho LATER\n").unwrap();
	std::fs::set_permissions(&both, std::fs::Permissions::from_mode(0o755)).unwrap();

	let looped = p.join("loop").display().to_string();
	let path_loop = [("PATH", looped.as_str())];
	let loop_then_late = format!("{looped}:{}", p.join("late").display());
	let path_loop_then_file = [("PATH", loop_then_late.as_str())];
	let path_only_bin = [("PATH", "/bin")];
	let long = "n".repeat(300);

	for (wrapper, prefix) in [
		("timeout 5", "timeout: failed to run command "),
		("nohup", "nohup: failed to run command "),
		("env", "env: "),
	] {
		let eloop = |name: &str| format!("{prefix}'{name}': Too many levels of symbolic links\n");
		let (foo, both) = (eloop("foo"), eloop("both"));
		assert_wrapper_as_coreutils(p, wrapper, "foo", "C", &path_loop, (126, "", &foo)).await;
		assert_wrapper_as_coreutils(p, wrapper, "both", "C", &path_loop_then_file, (126, "", &both))
			.await;

		let too_long = format!("{prefix}'{long}': File name too long\n");
		assert_wrapper_as_coreutils(p, wrapper, &long, "C", &path_only_bin, (126, "", &too_long))
			.await;

		let not_dir = format!("{prefix}'/etc/passwd/x': Not a directory\n");
		let expected = (126, "", not_dir.as_str());
		assert_wrapper_as_coreutils(p, wrapper, "/etc/passwd/x", "C", &path_only_bin, expected).await;
	}
}

/// `timeout`, `nohup` and `env` pass over a `PATH` entry of `PATH_MAX` bytes
/// or more, as musl's `execvp` skips it (glibc's passes over it too, then
/// tries the current directory, which holds no `foo` or `echo` here), and run
/// the program a later entry holds (`foo`); so does `env` for a builtin of
/// the shell that stands in for one (`echo`). Where `/usr/bin/NAME` is GNU's,
/// it runs each case too.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_nohup_and_env_pass_over_a_path_entry_of_path_max_bytes_or_more() {
	use std::os::unix::{fs::PermissionsExt as _, process::CommandExt as _};

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	std::fs::create_dir(p.join("b")).unwrap();
	std::fs::write(p.join("b/foo"), "#!/bin/sh\necho ok\n").unwrap();
	std::fs::set_permissions(p.join("b/foo"), std::fs::Permissions::from_mode(0o755)).unwrap();
	let path = format!("{}:{}:/bin", "x".repeat(5000), p.join("b").display());
	let cases = ["timeout 5 foo", "nohup foo", "env foo", "env echo ok"];
	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &path)]);
	let mut outcomes = Vec::new();
	for command in cases {
		let ran = run(&mut s, command).await;
		outcomes.push((command, ran.status, ran.stdout, ran.stderr));
	}
	let expected = cases.map(|command| (command, 0, "ok\n".to_owned(), String::new()));
	assert_eq!(outcomes, expected, "PATH=<5000 bytes>:{}/b:/bin", p.display());
	for command in cases {
		let words: Vec<&str> = command.split(' ').collect();
		let gnu_path = format!("/usr/bin/{}", words[0]);
		if !is_gnu_coreutils(&gnu_path) {
			continue;
		}
		let gnu = std::process::Command::new(&gnu_path)
			.arg0(words[0])
			.args(&words[1..])
			.current_dir(p)
			.env("LC_ALL", "C")
			.env("PATH", &path)
			.stdin(std::process::Stdio::null())
			.output()
			.unwrap();
		let (gnu_out, gnu_err) =
			(String::from_utf8_lossy(&gnu.stdout), String::from_utf8_lossy(&gnu.stderr));
		let gnu = (gnu.status.code().unwrap(), &*gnu_out, &*gnu_err);
		assert_eq!(gnu, (0, "ok\n", ""), "{command}: {gnu_path} itself");
	}
}

/// A real directory under `root` whose full pathname is longer than
/// `PATH_MAX` bytes, made with `mkdirat`/`openat` steps so the test process's
/// own working directory never moves.
#[cfg(target_os = "linux")]
fn cwd_past_path_max(root: &Path) -> std::path::PathBuf {
	use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};

	let mut dir: OwnedFd = std::fs::File::open(root).unwrap().into();
	let mut full = root.to_path_buf();
	let seg = "d".repeat(200);
	let c_seg = std::ffi::CString::new(seg.as_str()).unwrap();
	while full.as_os_str().as_encoded_bytes().len() <= crate::sys::PATH_MAX {
		// SAFETY: `dir` is an open directory fd and `c_seg` is NUL-terminated.
		let rc = unsafe { libc::mkdirat(dir.as_raw_fd(), c_seg.as_ptr(), 0o755) };
		assert_eq!(rc, 0, "mkdirat failed: {}", io::Error::last_os_error());
		// SAFETY: `dir` is an open directory fd and `c_seg` is NUL-terminated.
		let next = unsafe {
			libc::openat(
				dir.as_raw_fd(),
				c_seg.as_ptr(),
				libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
			)
		};
		assert!(next >= 0, "openat failed: {}", io::Error::last_os_error());
		// SAFETY: `next` is a fresh open file descriptor owned here.
		dir = unsafe { OwnedFd::from_raw_fd(next) };
		full.push(&seg);
	}
	full
}

/// Under an absolute `cwd` longer than `PATH_MAX` bytes, a relative `PATH`
/// entry whose candidate reaches `PATH_MAX` only because of `cwd` is passed
/// over, as `main` passed over it, instead of ending the search at 126:
/// `env` and `xargs` reach `/bin` and the shell's own `sh`; `timeout` and
/// `nohup` report a name `PATH` lacks as not found (127), `nohup` falls back
/// to the engine's own shell, and both run pi's `ps` for an option it defers
/// to `PATH`. Passed over as a missing file, the entry also clears the error
/// an earlier entry left (`ENOTDIR` for a file), as `execvp` ends with a
/// missing file's (127). `env` and `xargs` take a relative name with a slash
/// that only `cwd` makes too long as missing (127), as `main` does. A
/// relative candidate that is itself too long (a name over `NAME_MAX`) still
/// ends at 126, as `execvp` ends.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wrappers_pass_over_a_relative_path_entry_under_an_overlong_cwd() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	let deep = cwd_past_path_max(&root);
	let mut s = session_in(&deep, &[("LC_ALL", "C")]);
	let ps = run(&mut s, "PATH=.:/nonexistent ps -eo pid,args --forest").await;
	assert_eq!(ps.status, 1, "{:?}", ps.stderr);
	let long = "n".repeat(300);
	let file = root.join("file");
	std::fs::write(&file, "data").unwrap();
	let file = file.display();
	let missing = |tool: &str| {
		format!("{tool}: failed to run command 'no-such-cmd': No such file or directory\n")
	};
	let cases = [
		("PATH=.:/bin env sh -c :".to_owned(), 0, String::new()),
		("PATH=.:/bin xargs sh -c :".to_owned(), 0, String::new()),
		("PATH=.:/nonexistent nohup sh -c :".to_owned(), 0, String::new()),
		("PATH=.:/nonexistent timeout 5 no-such-cmd".to_owned(), 127, missing("timeout")),
		("PATH=.:/nonexistent nohup no-such-cmd".to_owned(), 127, missing("nohup")),
		("PATH=.:/nonexistent timeout 5 ps -eo pid,args --forest".to_owned(), 1, ps.stderr.clone()),
		("PATH=.:/nonexistent nohup ps -eo pid,args --forest".to_owned(), 1, ps.stderr.clone()),
		(format!("PATH={file}:. timeout 5 no-such-cmd"), 127, missing("timeout")),
		(format!("PATH={file}:. nohup no-such-cmd"), 127, missing("nohup")),
		(
			format!("PATH={file}:. env no-such-cmd"),
			127,
			"env: 'no-such-cmd': No such file or directory\n".to_owned(),
		),
		("env ./missing".to_owned(), 127, "env: './missing': No such file or directory\n".to_owned()),
		("env bin/foo".to_owned(), 127, "env: 'bin/foo': No such file or directory\n".to_owned()),
		(
			"xargs ./missing".to_owned(),
			127,
			"xargs: ./missing: No such file or directory\n".to_owned(),
		),
		(
			format!("PATH=. timeout 5 {long}"),
			126,
			format!("timeout: failed to run command '{long}': File name too long\n"),
		),
	];
	let mut outcomes = Vec::new();
	let mut expected = Vec::new();
	for (command, status, stderr) in cases {
		let ran = run(&mut s, &command).await;
		outcomes.push((command.clone(), ran.status, ran.stdout, ran.stderr));
		expected.push((command, status, String::new(), stderr));
	}
	assert_eq!(outcomes, expected, "cwd len {}", deep.as_os_str().as_encoded_bytes().len());
}

/// A configured pi command whose arguments defer to `PATH` (such as
/// `ps -eo pid,args --forest`) is treated as a program under `timeout`,
/// `nohup` and `env`: `set -x` does not trace it a second time, and a
/// refused start reports GNU's message instead of the shell's diagnostic.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_treat_deferred_builtins_as_programs() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	std::fs::create_dir(p.join("ok")).unwrap();
	let ok_ps = p.join("ok/ps");
	std::fs::write(&ok_ps, "#!/bin/sh\necho ext-ps\n").unwrap();
	std::fs::set_permissions(&ok_ps, std::fs::Permissions::from_mode(0o755)).unwrap();

	std::fs::create_dir(p.join("bad")).unwrap();
	let bad_ps = p.join("bad/ps");
	std::fs::write(&bad_ps, "echo nope\n").unwrap();
	std::fs::set_permissions(&bad_ps, std::fs::Permissions::from_mode(0o644)).unwrap();

	let ok_path = format!("{}:/bin:/usr/bin", p.join("ok").display());
	let bad_path = p.join("bad").display().to_string();

	for wrapper in ["timeout 5", "nohup"] {
		let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &ok_path)]);
		let ran = run(&mut s, &format!("set -x; {wrapper} ps -eo pid,args --forest")).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(0, "ext-ps\n", &*format!("+ {wrapper} ps -eo pid,args --forest\n")),
			"{wrapper} trace"
		);

		let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &bad_path)]);
		let ran = run(&mut s, &format!("{wrapper} ps -eo pid,args --forest")).await;
		let tool = wrapper.split(' ').next().unwrap();
		let expected = format!("{tool}: failed to run command 'ps': Permission denied\n");
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(126, "", expected.as_str()),
			"{wrapper} refusal"
		);
	}

	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &bad_path)]);
	let ran = run(&mut s, "env ps -eo pid,args --forest").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(126, "", "env: 'ps': Permission denied\n"),
		"env refusal"
	);
}

/// A configured pi command whose arguments defer to `PATH` (such as
/// `ps -eo pid,args --forest`) runs after all under `env` where `PATH` has
/// no program of its name, as the shell runs it: `ps` itself then reports
/// the option it does not implement.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_runs_a_deferred_builtin_that_path_lacks() {
	let dir = tempfile::tempdir().unwrap();
	let empty = dir.path().display().to_string();
	let mut s = session_in(dir.path(), &[("LC_ALL", "C"), ("PATH", &empty)]);
	let shell = run(&mut s, "ps -eo pid,args --forest").await;
	let env = run(&mut s, "env ps -eo pid,args --forest").await;
	assert_eq!(
		(env.status, env.stdout.as_str(), env.stderr.as_str()),
		(shell.status, shell.stdout.as_str(), shell.stderr.as_str()),
		"env ps beside ps"
	);
	assert_eq!(shell.status, 1, "{:?}", shell.stderr);
	assert!(shell.stderr.contains("unrecognized option '--forest'"), "{:?}", shell.stderr);
}

/// `timeout` and `nohup` run a configured pi command whose arguments defer to
/// `PATH` (such as `ps -eo pid,args --forest`) where `PATH` has no program of
/// its name, as the shell and `env` run it: `ps` itself then reports the
/// option it does not implement.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn timeout_and_nohup_run_a_deferred_builtin_that_path_lacks() {
	let dir = tempfile::tempdir().unwrap();
	let empty = dir.path().display().to_string();
	let mut s = session_in(dir.path(), &[("LC_ALL", "C"), ("PATH", &empty)]);
	let shell = run(&mut s, "ps -eo pid,args --forest").await;
	assert_eq!(shell.status, 1, "{:?}", shell.stderr);
	assert!(shell.stderr.contains("unrecognized option '--forest'"), "{:?}", shell.stderr);
	let (mut outcomes, mut expected) = (Vec::new(), Vec::new());
	for wrapper in ["timeout 5", "nohup"] {
		let ran = run(&mut s, &format!("{wrapper} ps -eo pid,args --forest")).await;
		outcomes.push((wrapper, ran.status, ran.stdout, ran.stderr));
		expected.push((wrapper, shell.status, shell.stdout.clone(), shell.stderr.clone()));
	}
	assert_eq!(outcomes, expected, "each wrapper beside ps itself");
}

/// A bare self-shell (`sh`, `bash`, `zsh`) under `nohup` (or inside an
/// already-detached lineage) resolves to `PATH` when runnable, so `nohup`
/// classifies it as a program: `set -x` does not trace the hidden shell
/// command a second time, and a refused start reports GNU's message rather
/// than the shell's: a `PATH` entry that is a file is no reason to fall back
/// to the engine's own shell, as a missing `sh` is, so `nohup` reports its
/// `ENOTDIR` (126). A shell function of the same name still runs as a
/// function, and non-detached `timeout 5 sh -c …` still runs in-engine.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nohup_treats_detached_self_shell_as_program() {
	use std::os::unix::fs::PermissionsExt as _;

	let dir = tempfile::tempdir().unwrap();
	let p = dir.path();
	// Runnable `#!` script named `sh` whose interpreter does not exist:
	// `PATH` finds it, `execve` fails `ENOENT` -> 127 under `nohup`, 126
	// (`bad interpreter`) if handled by the shell.
	std::fs::create_dir(p.join("mi")).unwrap();
	let mi_sh = p.join("mi/sh");
	std::fs::write(&mi_sh, "#!/nonexistent/interpreter\n").unwrap();
	std::fs::set_permissions(&mi_sh, std::fs::Permissions::from_mode(0o755)).unwrap();

	// Non-executable `sh` on `PATH`: `execvp` refuses with `EACCES` (126).
	std::fs::create_dir(p.join("bad")).unwrap();
	let bad_sh = p.join("bad/sh");
	std::fs::write(&bad_sh, "echo nope\n").unwrap();
	std::fs::set_permissions(&bad_sh, std::fs::Permissions::from_mode(0o644)).unwrap();

	let mi_path = p.join("mi").display().to_string();
	let bad_path = p.join("bad").display().to_string();

	let mut s = session_in(p, &[("LC_ALL", "C")]);
	let ran = run(&mut s, "set -x; nohup sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(0, "", "+ nohup sh -c :\n"),
		"nohup trace"
	);

	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &mi_path)]);
	let ran = run(&mut s, "nohup sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(127, "", "nohup: failed to run command 'sh': No such file or directory\n"),
		"nohup missing interpreter"
	);

	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &bad_path)]);
	let ran = run(&mut s, "nohup sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(126, "", "nohup: failed to run command 'sh': Permission denied\n"),
		"nohup denied PATH entry"
	);

	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", "/etc/passwd")]);
	let ran = run(&mut s, "nohup sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(126, "", "nohup: failed to run command 'sh': Not a directory\n"),
		"nohup PATH entry that is a file"
	);

	let mut s = session_in(p, &[("LC_ALL", "C")]);
	let ran = run(&mut s, "set -x; nohup timeout 5 sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(0, "", "+ nohup timeout 5 sh -c :\n+ timeout 5 sh -c :\n"),
		"nohup timeout trace"
	);

	let mut s = session_in(p, &[("LC_ALL", "C"), ("PATH", &mi_path)]);
	let ran = run(&mut s, "nohup timeout 5 sh -c :").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(127, "", "timeout: failed to run command 'sh': No such file or directory\n"),
		"nohup timeout refusal"
	);

	let mut s = session_in(p, &[("LC_ALL", "C")]);
	let ran = run(&mut s, "sh() { echo fn \"$@\"; }; nohup sh -c :").await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "fn -c :\n", ""));

	let mut s = session_in(p, &[("LC_ALL", "C")]);
	let ran = run(&mut s, "timeout 5 sh -c 'type cat'").await;
	assert_eq!(
		(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
		(0, "cat is a shell builtin\n", "")
	);
}

/// A file the lookup finds but none may run (no execute bit, a directory, a
/// `#!` interpreter without one): `xargs` tries the first line only, stops,
/// and exits 126 with its own `Command could not be run: permission denied`,
/// not the shell's diagnostic.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn xargs_stops_with_126_for_a_command_it_may_not_run() {
	let dir = cannot_run_dir();
	for program in ["./noexec", "./d", "./ia"] {
		let command = format!("xargs -t -n1 {program} < words");
		let ran = run(&mut session_in(dir.path(), &[]), &command).await;
		let (tried, said): (Vec<&str>, Vec<&str>) = ran
			.stderr
			.lines()
			.partition(|line| line.starts_with(&format!("{program} ")));
		assert_eq!((ran.status, ran.stdout.as_str()), (126, ""), "{program}: {}", ran.stderr);
		assert_eq!(tried, [format!("{program} 1")], "{program}: xargs went on after the first line");
		assert_eq!(said, ["xargs: Command could not be run: permission denied"], "{program}");
	}
}

/// `find -exec … +` and `-exec … ;` with a command the lookup refuses:
/// `Failed to run NAME: ERROR`, find's own words, once per command line, in
/// any locale; find goes on, and exits 1 for `+` (0 for `;`, whose failure
/// is only the test's). One command line per directory with `-execdir`.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_reports_a_command_it_cannot_start() {
	let dir = cannot_run_dir();
	let p = dir.path();
	let abs = |name: &str| p.join(name).display().to_string();
	for locale in ["C", "C.UTF-8"] {
		let mut s = session_in(p, &[("LC_ALL", locale)]);
		let mut check = async |command: String, program: &str, said: &str, times: usize, rc: i32| {
			let ran = run(&mut s, &format!("{command}; echo rc=$?")).await;
			assert_eq!(ran.stdout, format!("rc={rc}\n"), "{locale} {command}: {}", ran.stderr);
			let message = format!("Failed to run {program}: {said}");
			let said: Vec<&str> = ran.stderr.lines().collect();
			assert_eq!(said, vec![message.as_str(); times], "{locale} {command}");
		};
		for (program, said) in [
			("no-such-command-here", "entity not found"),
			("./noexec", "permission denied"),
			("./d", "permission denied"),
		] {
			check(format!("find findroot -type f -exec {program} {{}} +"), program, said, 1, 1).await;
			check(format!("find findroot -type f -exec {program} {{}} \\;"), program, said, 2, 0)
				.await;
		}
		for (name, said) in [("noexec", "permission denied"), ("nosuch", "entity not found")] {
			let execdir = format!("find findroot -type f -execdir {} {{}} +", abs(name));
			check(execdir, &abs(name), said, 2, 1).await;
		}
	}
}

/// When an extra is turned off and a session command holds its name, `env`
/// runs the session command even for an option the extra would defer to
/// `PATH`: ordinary dispatch resolves a session command as `Resolved::Device`
/// and never applies utility deferral to it. When the extra is on, it still
/// wins over the session command and defers the option to `PATH`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn env_runs_a_session_command_without_utility_deferral() {
	use std::os::unix::fs::PermissionsExt as _;

	use crate::{
		commands::{
			SessionCommandFuture, SessionCommandHandler, SessionCommandRequest, SessionCommandResult,
			SessionCommands,
		},
		session::RunOptions,
	};

	struct Echo;
	impl SessionCommandHandler for Echo {
		fn call(&self, request: SessionCommandRequest) -> SessionCommandFuture {
			Box::pin(async move {
				Ok(SessionCommandResult {
					stdout:    format!("from-session {}\n", request.argv.join(" ")),
					stderr:    String::new(),
					exit_code: 0,
				})
			})
		}
	}

	let dir = tempfile::tempdir().unwrap();
	let bin = dir.path().join("bin");
	std::fs::create_dir(&bin).unwrap();
	let program = bin.join("rm");
	std::fs::write(&program, "#!/bin/sh\necho from-path \"$@\"\n").unwrap();
	std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
	let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
	let handler: Arc<dyn SessionCommandHandler> = Arc::new(Echo);

	let cases: [(&[(&str, &str)], &str); 2] = [
		(&[("PATH", path.as_str()), ("PI_DISABLE_RM_BUILTIN", "1")], "from-session --unsupported\n"),
		(&[("PATH", path.as_str())], "from-path --unsupported\n"),
	];
	for (extra_env, expected) in cases {
		let mut s = session_in(dir.path(), extra_env);
		let (out, err) = (tempfile::tempfile().unwrap(), tempfile::tempfile().unwrap());
		let stdio = RunStdio {
			stdin:  Some(std::fs::File::open("/dev/null").unwrap()),
			stdout: Some(out.try_clone().unwrap()),
			stderr: Some(err.try_clone().unwrap()),
		};
		let mut opts = RunOptions::new("env rm --unsupported");
		opts.commands = Some(SessionCommands::new(["rm".to_owned()], Arc::clone(&handler)));
		let outcome = s
			.run_with(opts, stdio, CancellationToken::new())
			.await
			.unwrap();
		let (stdout, stderr) = (read_back(out), read_back(err));
		assert_eq!(
			(outcome.status, stdout.as_str(), stderr.as_str()),
			(0, expected, ""),
			"{extra_env:?}"
		);
	}
}

/// A shell a utility starts in another directory (`find -execdir`) has that
/// directory as `$PWD`: like bash, it does not keep an inherited `$PWD` that
/// names another one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_run_in_another_directory_gets_it_as_pwd() {
	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	std::fs::create_dir_all(root.join("sub/inner")).unwrap();
	let mut s = session_in(&root, &[]);
	let sub = root.join("sub").display().to_string();
	let command = "find sub -mindepth 1 -name inner -execdir sh -c 'echo \"$PWD\"; pwd' {} \\;";
	assert_eq!(out(&mut s, command).await, format!("{sub}\n{sub}\n"));
}

/// A new shell keeps an inherited absolute `$PWD` that names its working
/// directory, however it is spelled (`D/`, a symlink to `D`), as bash 5.2.37
/// does, and the inherited `$PWD` where the working directory is gone; any
/// other `$PWD` gives way to the working directory, before `BASH_ENV` is
/// expanded. Only a bash or `sh` started in POSIX mode (`--posix`,
/// `-o posix`, `POSIXLY_CORRECT`) writes the kept `$PWD` in its lexical form
/// (a leading `//` kept), or the working directory where that form is no
/// directory; not `sh` itself, an imported `SHELLOPTS`, nor a script with no
/// `#!`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_inherited_pwd_stays_only_where_it_names_the_working_directory() {
	use std::os::unix::fs::{PermissionsExt as _, symlink};

	let dir = tempfile::tempdir().unwrap();
	let root = std::fs::canonicalize(dir.path()).unwrap();
	for path in ["d/real", "s/r/sub", "s/r/q", "dd/x"] {
		std::fs::create_dir_all(root.join(path)).unwrap();
	}
	symlink("real", root.join("d/link")).unwrap();
	symlink("r/sub", root.join("s/l")).unwrap();
	std::fs::write(root.join("d/nosb"), "echo \"$PWD\"\n").unwrap();
	std::fs::write(root.join("d/rc"), "echo rc-in-d\n").unwrap();
	std::fs::write(root.join("s/rc"), "echo rc-in-s\n").unwrap();
	std::fs::set_permissions(root.join("d/nosb"), std::fs::Permissions::from_mode(0o755)).unwrap();
	let d = root.join("d").display().to_string();
	let top = root.join("s").display().to_string();
	let gone = root.join("dd/x").display().to_string();
	let both = "'echo \"$PWD\"; pwd'";
	let one = "'echo \"$PWD\"'";
	let mut s = session_in(&root, &[]);
	for (command, expected) in [
		(format!("cd {d} && PWD={d}/ bash -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ sh -c {both}"), format!("{d}/\n{d}\n")),
		(format!("cd {d} && PWD={d}/ bash --posix -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && sh -c 'PWD={d}/ ./nosb'"), format!("{d}/\n")),
		(format!("cd {d} && env SHELLOPTS=posix PWD={d}/ bash -c {one}"), format!("{d}/\n")),
		(format!("cd {d}/real && PWD={d}/link bash -c {one}"), format!("{d}/link\n")),
		(format!("cd {d} && PWD=/ bash -c {both}"), format!("{d}\n{d}\n")),
		(format!("cd {d} && PWD={top} BASH_ENV='$PWD/rc' bash -c {one}"), format!("rc-in-d\n{d}\n")),
		(format!("cd / && PWD=// bash --posix -c {one}"), "//\n".to_owned()),
		(format!("cd {d} && PWD=/{d} bash --posix -c {one}"), format!("/{d}\n")),
		(format!("cd {top}/r/q && PWD={top}/l/../q bash --posix -c {one}"), format!("{top}/r/q\n")),
		(format!("cd {gone} && rmdir ../x && PWD=/ bash -c {one}"), "/\n".to_owned()),
	] {
		assert_eq!(out(&mut s, &command).await, expected, "{command}");
	}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fd_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "fd -x echo {/}").await, "x\n");
	assert_eq!(out(&mut s, "fd -X cat").await, "hello\n");
}

/// awk's command strings are command lines of the shell itself, so pi's
/// builtins run in them; a missing command is the shell's 127.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn awk_runs_command_lines_in_the_shell() {
	let mut s = session();
	assert_eq!(
		out(&mut s, "awk 'BEGIN { system(\"type sort\") }'").await,
		"sort is a shell builtin\n"
	);
	assert_eq!(
		out(&mut s, "printf 'b\\na\\n' | awk '{ print | \"sort\" } END { close(\"sort\") }'").await,
		"a\nb\n"
	);
	assert_eq!(
		out(&mut s, "awk 'BEGIN { while ((\"echo hi\" | getline line) > 0) print \"got \" line }'")
			.await,
		"got hi\n"
	);
	let ran = run(&mut s, "awk 'BEGIN { print system(\"no-such-command-here\") }'").await;
	assert_eq!(ran.stdout, "127\n", "stderr: {:?}", ran.stderr);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ifne_runs_its_command_on_input() {
	let mut s = session();
	assert_eq!(out(&mut s, "printf 'x\\n' | ifne cat").await, "x\n");
	assert_eq!(out(&mut s, "printf '' | ifne echo nonempty; echo \"s $?\"").await, "s 0\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn suspend_is_withheld_and_exec_spares_pi() {
	let mut s = session();
	let ran = run(&mut s, "suspend -f; echo \"status $?\"").await;
	assert_eq!(ran.stdout, "status 1\n");
	assert_eq!(ran.stderr, "suspend: not available in this shell\n");
	assert_eq!(out(&mut s, "(exec /bin/echo hi); echo after").await, "hi\nafter\n");
	// `exec` of a program ends the run, not pi; the session goes on.
	assert_eq!(out(&mut s, "exec /bin/echo bye; echo unreachable").await, "bye\n");
	assert_eq!(out(&mut s, "echo alive").await, "alive\n");
}

// ---------------------------------------------------------------------------
// A provider filesystem.

const NOTES: &[u8] = b"pear\napple\n";

/// One read-only provider file, `mem://notes`; every other path is the host's.
#[derive(Debug)]
struct Notes;

#[async_trait]
impl FileSystem for Notes {
	fn is_native_local(&self, path: &Path) -> bool {
		!omp_vfs::is_virtual_path(path)
	}

	async fn open(&self, path: &Path, _options: &OpenOptions) -> io::Result<omp_vfs::File> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(omp_vfs::File::from_handle(NotesHandle { pos: Mutex::new(0) }))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		if path != Path::new("mem://notes") {
			return Err(io::ErrorKind::NotFound.into());
		}
		Ok(notes_meta())
	}

	async fn read_dir(&self, _path: &Path) -> io::Result<ReadDir> {
		Err(io::ErrorKind::NotFound.into())
	}
}

fn notes_meta() -> Metadata {
	Metadata::new(
		FileType::from_kind(omp_vfs::FileKind::File),
		NOTES.len() as u64,
		Permissions::from_mode(0o644),
	)
}

#[derive(Debug)]
struct NotesHandle {
	pos: Mutex<usize>,
}

#[async_trait]
impl FileHandle for NotesHandle {
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
		let mut pos = self.pos.lock();
		let n = (NOTES.len() - *pos).min(buf.len());
		buf[..n].copy_from_slice(&NOTES[*pos..*pos + n]);
		*pos += n;
		Ok(n)
	}

	async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
		Err(io::ErrorKind::PermissionDenied.into())
	}

	async fn seek(&self, pos: io::SeekFrom) -> io::Result<u64> {
		let mut at = self.pos.lock();
		*at = match pos {
			io::SeekFrom::Start(to) => usize::try_from(to).unwrap_or(usize::MAX).min(NOTES.len()),
			_ => return Err(io::ErrorKind::Unsupported.into()),
		};
		Ok(*at as u64)
	}

	async fn metadata(&self) -> io::Result<Metadata> {
		Ok(notes_meta())
	}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn utilities_read_provider_files() {
	let vfs = VfsFs::new(omp_vfs::Fs::new(Arc::new(Notes)), tokio::runtime::Handle::current());
	let cwd = std::env::current_dir().unwrap();
	let mut s = Session::new(SessionConfig {
		env:             env_with(&[]),
		cwd:             BString::from(cwd.as_os_str().as_bytes()),
		fs:              Box::new(vfs.clone()),
		vfs:             Some(vfs),
		runtime:         tokio::runtime::Handle::current(),
		extras:          None,
		output_decoding: None,
	})
	.unwrap();
	assert_eq!(out(&mut s, "sort mem://notes").await, "apple\npear\n");
	assert_eq!(out(&mut s, "head -n1 mem://notes").await, "pear\n");
	assert_eq!(out(&mut s, "cat mem://notes | sort | head -n1").await, "apple\n");
	assert_eq!(out(&mut s, "x=$(sort mem://notes); echo \"[$x]\"").await, "[apple\npear]\n");
}

/// A directory holding `a.txt`, by its real path.
fn watched_dir() -> (tempfile::TempDir, std::path::PathBuf) {
	let dir = tempfile::tempdir().unwrap();
	let root = dir.path().canonicalize().unwrap();
	std::fs::write(root.join("a.txt"), "first\n").unwrap();
	(dir, root)
}

/// `entr` runs its utility as a command of the shell: a builtin, a shell
/// command line with the changed file as `$0`, and a missing command in
/// entr's own words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_runs_its_utility_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[("SHELL", "/bin/sh")]);
	let file = root.join("a.txt");
	assert_eq!(
		out(&mut s, "echo a.txt | entr -z echo ran /_").await,
		format!("ran {}\n", file.display())
	);

	let ran = run(&mut s, "echo a.txt | entr -zs 'echo \"changed $0\"; exit 4'").await;
	assert_eq!(
		(ran.status, ran.stdout),
		(4, format!("changed {}\n", file.display())),
		"{}",
		ran.stderr
	);

	let ran = run(&mut s, "echo a.txt | entr -z no-such-utility").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(1, "entr: exec no-such-utility: No such file or directory\n")
	);
}

/// `entr -r` ends the running utility's process before it starts the next,
/// and a cancelled `entr` leaves none behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn entr_reload_replaces_the_process_and_cancel_ends_it() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command =
		format!("echo a.txt | entr -r /bin/sh -c 'echo $$ >> {}; exec sleep 30'", pids.display());
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		// A change `entr` discounts right after the start is made again.
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.txt"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first utility {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a utility of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}
}

/// `watchexec` runs its command as a command line of the shell itself, or
/// with `-n` as an argv, and `-1` reports the command's status.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_runs_its_command_through_the_shell() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	assert_eq!(
		out(&mut s, "watchexec -1 -q 'greet() { echo \"hello $1\"; }; greet shell; type cat'").await,
		"hello shell\ncat is a shell builtin\n"
	);
	assert_eq!(out(&mut s, "watchexec -1 -q -n -- echo 'a  b' '$HOME'").await, "a  b $HOME\n");
	let ran = run(&mut s, "watchexec -1 -E CODE=7 'exit $CODE'").await;
	assert_eq!(
		(ran.status, ran.stderr.as_str()),
		(7, "[Running: exit $CODE]\n[Command exited with 7]\n")
	);
}

/// `watchexec -r` stops the running command's process before it starts the
/// next, `-s` signals the command where it runs, and a cancelled `watchexec`
/// leaves no process behind.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_restarts_signals_and_cancels_its_command() {
	let (_dir, root) = watched_dir();
	let logs = tempfile::tempdir().unwrap();
	let pids = logs.path().join("pids");
	let started = || -> Vec<i32> {
		std::fs::read_to_string(&pids)
			.unwrap_or_default()
			.lines()
			.filter_map(|line| line.parse().ok())
			.collect()
	};
	let alive = |pid: i32| {
		// SAFETY: signal 0 only probes existence.
		unsafe { libc::kill(pid, 0) == 0 }
	};
	let mut s = session_in(&root, &[]);
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -r -e trigger -n -- /bin/sh -c 'echo $$ >> {}; exec sleep 30'",
		pids.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while started().len() < 2 {
			assert!(Instant::now() < deadline, "started {:?}", started());
			if !started().is_empty() && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("a.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		let pids = started();
		let replaced = !alive(pids[0]);
		trigger.cancel();
		(pids, replaced)
	};
	let (ran, (pids, replaced)) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert!(replaced, "the first command {} was still running beside the second", pids[0]);
	let gone = Instant::now();
	while pids.iter().any(|&pid| alive(pid)) {
		assert!(gone.elapsed() < Duration::from_secs(5), "a command of {pids:?} survived the cancel");
		tokio::time::sleep(Duration::from_millis(20)).await;
	}

	// A signal reaches a command that runs in the shell itself: its trap
	// runs, and the command goes on.
	let log = logs.path().join("log");
	let seen = || std::fs::read_to_string(&log).unwrap_or_default();
	let cancel = CancellationToken::new();
	let command = format!(
		"watchexec -s USR1 -e trigger 'trap \"echo reloaded >> {log}\" USR1; echo ready >> {log}; \
		 while :; do sleep 0.05; done'",
		log = log.display()
	);
	let trigger = cancel.clone();
	let probe = async {
		let deadline = Instant::now() + Duration::from_secs(20);
		let mut touched = Instant::now();
		while !seen().contains("reloaded") {
			assert!(Instant::now() < deadline, "saw {:?}", seen());
			if seen().contains("ready") && touched.elapsed() >= Duration::from_millis(500) {
				std::fs::write(root.join("b.trigger"), "again\n").unwrap();
				touched = Instant::now();
			}
			tokio::time::sleep(Duration::from_millis(10)).await;
		}
		trigger.cancel();
	};
	let (ran, ()) = tokio::join!(run_with(&mut s, &command, cancel), probe);
	assert!(ran.cancelled, "status {} stderr {:?}", ran.status, ran.stderr);
	assert_eq!(seen().matches("ready").count(), 1, "the command was restarted: {:?}", seen());
}

/// `watchexec -j` runs its filter programs as the shell's `jq` over each
/// event: only events a program answers `true` for reach the command, and a
/// program that does not compile ends `watchexec` before it watches.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn watchexec_filter_programs_decide_which_events_run_the_command() {
	let (_dir, root) = watched_dir();
	let mut s = session_in(&root, &[]);
	let ran = run(&mut s, "watchexec -1 -j 'any(.tags[' -n true").await;
	assert_eq!(ran.status, 1, "{}", ran.stdout);
	assert!(ran.stderr.contains("invalid filter program: any(.tags["), "{}", ran.stderr);

	let command = r#"watchexec -p -1 -q -e trigger --emit-events-to=stdio -j 'any(.tags[] | select(.kind == "path"); .absolute | test("keep"))' cat"#;
	let done = std::sync::atomic::AtomicBool::new(false);
	let probe = async {
		while !done.load(std::sync::atomic::Ordering::Relaxed) {
			std::fs::write(root.join("drop.trigger"), "x").unwrap();
			std::fs::write(root.join("keep.trigger"), "x").unwrap();
			tokio::time::sleep(Duration::from_millis(200)).await;
		}
	};
	let watching = async {
		let ran = run(&mut s, command).await;
		done.store(true, std::sync::atomic::Ordering::Relaxed);
		ran
	};
	let (ran, ()) = tokio::join!(watching, probe);
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	let keep = root.join("keep.trigger");
	assert!(!ran.stdout.is_empty(), "{}", ran.stderr);
	for line in ran.stdout.lines() {
		assert!(line.ends_with(&format!(":{}", keep.display())), "{}", ran.stdout);
	}
}
