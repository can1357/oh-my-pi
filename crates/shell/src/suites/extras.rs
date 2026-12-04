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

/// No function of the caller's runs for the words a callout generates
/// (`exec` for a program, `command` for a builtin), as no shell function
/// runs in a real xargs' children: one named `exec` or `command` would run
/// once for each command xargs starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_function_of_the_callers_runs_for_the_words_xargs_generates() {
	for (function, command) in [
		(r#"exec() { echo SIDE >&2; builtin exec "$@"; }"#, "/usr/bin/printf '%s\\n'"),
		(r#"command() { echo SIDE >&2; builtin command "$@"; }"#, "echo"),
	] {
		let line = format!("{function}; printf '1\\n2\\n' | xargs -n1 {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(0, "1\n2\n", ""),
			"{function}"
		);
	}
}

/// The commands xargs runs start with none of the caller's functions, as
/// a program's children do: `xargs eval f` finds no `f` directly, in a
/// pipeline, in `( … )` or in `$( … )`, and the caller's
/// `command_not_found_handle` does not run. The caller keeps them, and an
/// exported one still reaches programs in the environment, unless `env -i`
/// clears it (a read-only one too).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_commands_xargs_runs_have_none_of_the_callers_functions() {
	let mut s = session();
	let f = "f() { echo F; }";
	for command in ["eval f", "eval 'f | cat; :'", "eval '(f); :'", "eval 'echo $(f); :'"] {
		let ran = run(&mut s, &format!("{f}; echo x | xargs {command}")).await;
		assert!(!ran.stdout.contains('F'), "{command}: the caller's f ran: {}", ran.stdout);
		assert!(ran.stderr.contains("f: command not found"), "{command}: {}", ran.stderr);
	}
	let hook = "command_not_found_handle() { echo HOOK >&2; return 127; }";
	let ran = run(&mut s, &format!("{hook}; echo x | xargs eval nosuchcmd")).await;
	assert!(!ran.stderr.contains("HOOK"), "the caller's hook ran: {}", ran.stderr);
	assert_eq!(ran.status, 123, "{}", ran.stderr);
	let ran = run(&mut s, &format!("{f}; echo x | xargs eval f; f")).await;
	assert_eq!(ran.stdout, "F\n", "the caller lost its f: {}", ran.stderr);

	// No input: xargs runs `/usr/bin/env` once, with no argument.
	let ran = run(&mut s, &format!("{f}; export -f f; xargs /usr/bin/env < /dev/null")).await;
	assert!(ran.stdout.contains("BASH_FUNC_f%%=() "), "the exported f did not reach the program");
	let single = format!(
		"{f}; g() {{ echo G; }}; export -f f g; xargs env -u 'BASH_FUNC_f%%' /usr/bin/env < \
		 /dev/null"
	);
	let ran = run(&mut session(), &single).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""), "{}", ran.stdout);
	assert!(!ran.stdout.contains("BASH_FUNC_f"), "env -u left the exported f: {}", ran.stdout);
	assert!(
		ran.stdout.contains("BASH_FUNC_g%%=() "),
		"env -u dropped the other exported g: {}",
		ran.stdout
	);
	let readonly = format!("{f}; export -f f; readonly -f f; xargs env -i /usr/bin/env < /dev/null");
	let ran = run(&mut s, &readonly).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (0, ""), "{}", ran.stdout);
	assert!(!ran.stdout.contains("BASH_FUNC_f"), "env -i left the exported f: {}", ran.stdout);
}

/// A function the command xargs or `find -exec` runs defines itself is its
/// own, and runs: in `eval`, in a pipeline of it, and in a sourced file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_function_the_command_defines_runs_in_xargs_and_find() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("lib.sh"), "h() { echo H; }\nh\n").unwrap();
	std::fs::create_dir_all(dir.path().join("r/a")).unwrap();
	std::fs::write(dir.path().join("r/0"), "").unwrap();
	std::fs::write(dir.path().join("r/a/0"), "").unwrap();
	let mut s = session_in(dir.path(), &[]);
	let g = "g() { echo G; }";
	for (command, said) in [
		(format!("echo x | xargs eval '{g}; g; :'"), "G\n"),
		(format!("echo x | xargs eval '{g}; g | cat; :'"), "G\n"),
		("echo x | xargs source lib.sh".to_owned(), "H\n"),
		(format!("find r -name 0 -exec eval '{g}; g' \\;"), "G\nG\n"),
	] {
		let ran = run(&mut s, &command).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, said), "{command}: {}", ran.stderr);
	}
}

/// The words a callout generates (`exec`, `command`, and `env`'s `export`
/// and `unset`) take none of the caller's aliases, as a program's children
/// have none: an alias would run once for each command xargs starts. Nor
/// does the caller's `enable -n` stop them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_words_a_callout_generates_take_no_alias_or_disabled_builtin() {
	let printf = "/usr/bin/printf '%s\\n'";
	for (alias, command) in [
		("exec", printf.to_owned()),
		("command", "echo".to_owned()),
		("export", "env PI_TEST_VAR=1 echo".to_owned()),
		("unset", format!("env -u HOME {printf}")),
	] {
		let aliased = format!("shopt -s expand_aliases; alias {alias}='echo SIDE >&2; {alias}'");
		let line = format!("{aliased}; printf '1\\n2\\n' | xargs -n1 {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str(), ran.stderr.as_str()),
			(0, "1\n2\n", ""),
			"alias {alias}"
		);
	}
	for (builtin, command, said) in [("exec", printf, "1\n2\n"), ("command", "echo", "1 2\n")] {
		let line = format!("enable -n {builtin}; printf '1\\n2\\n' | xargs {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!(
			(ran.status, ran.stdout.as_str()),
			(0, said),
			"enable -n {builtin}: {}",
			ran.stderr
		);
	}
}

/// A caller-loaded builtin (`enable -f`) is not visible inside a callout,
/// whether enabled or disabled with `enable -n`, while the caller keeps it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn callout_does_not_expose_caller_loaded_builtins() {
	let disabled = "enable -f dummy strmatch; enable -n strmatch; env eval 'strmatch abc \"a*\"'";
	let ran = run(&mut session(), disabled).await;
	assert_eq!(ran.status, 127, "disabled loadable ran: {:?}", ran.stderr);
	assert!(ran.stderr.contains("strmatch: command not found"), "stderr: {:?}", ran.stderr);

	let enabled = "enable -f dummy strmatch; env eval 'strmatch abc \"a*\"'";
	let mut s = session();
	let ran = run(&mut s, enabled).await;
	assert_eq!(ran.status, 127, "loaded builtin ran in callout: {:?}", ran.stderr);
	assert!(ran.stderr.contains("strmatch: command not found"), "stderr: {:?}", ran.stderr);

	let caller = run(&mut s, "strmatch abc 'a*'").await;
	assert_eq!(caller.status, 0, "caller lost its loaded strmatch: {:?}", caller.stderr);
}

/// The caller's `set -x` traces `xargs` once, and none of the commands it
/// runs, as GNU's xargs' children do not trace: directly and through
/// `env`. The caller still traces what follows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_callers_xtrace_does_not_trace_the_commands_xargs_runs() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("two"), "1\n2\n").unwrap();
	for wrapper in ["", "env "] {
		let line = format!("set -x; xargs -n1 -a two {wrapper}/usr/bin/printf '%s\\n'; : after");
		let ran = run(&mut session_in(dir.path(), &[]), &line).await;
		let traced: Vec<&str> = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with('+'))
			.collect();
		assert_eq!(traced.len(), 2, "{wrapper}: {traced:?}");
		assert!(
			traced[0].starts_with("+ xargs ") && traced[1] == "+ : after",
			"{wrapper}: {traced:?}"
		);
		assert_eq!((ran.status, ran.stdout.as_str()), (0, "1\n2\n"), "{wrapper}: {}", ran.stderr);
	}
}

/// An exported `SHELLOPTS` that lists `xtrace` does not trace the command that
/// `timeout` or `nohup` runs for `xargs` or `env`: both exec it and start no
/// shell, and bash reads `SHELLOPTS` only when a bash process starts. The
/// caller traces its own lines, and none is the command's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exported_shellopts_does_not_trace_the_command_timeout_and_nohup_run() {
	for (command, traces, stdout) in [
		("echo x | xargs timeout 5 /usr/bin/printf '%s\\n'", 3, "x\n"),
		("env nohup /usr/bin/printf 'y\\n'", 2, "y\n"),
	] {
		let line = format!("set -x; export SHELLOPTS; {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!((ran.status, ran.stdout.as_str()), (0, stdout), "{line}: {}", ran.stderr);
		// `export SHELLOPTS`, the command's own words, and for `xargs` its input.
		let traced: Vec<&str> = ran
			.stderr
			.lines()
			.filter(|line| line.starts_with('+'))
			.collect();
		assert_eq!(traced.len(), traces, "{line}: {traced:?}");
		assert!(
			traced
				.iter()
				.all(|line| !line.starts_with("+ /usr/bin/printf")),
			"{line}: the command was traced: {traced:?}"
		);
	}
}

/// Turning `xtrace` off for a callout keeps `$-` and `$SHELLOPTS` in sync
/// for shell code the callout runs itself (`env eval`), also behind a
/// wrapper callout (`env env eval`, `xargs env eval`), without rewriting an
/// explicitly exported `SHELLOPTS` handed to a real program.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn callout_xtrace_reset_syncs_shellopts_without_rewriting_exported_value() {
	let show = "'printf \"%s\\n\" \"$-\" \"$SHELLOPTS\"'";
	for prefix in ["set -x", "set -x; export SHELLOPTS"] {
		// `xargs` appends its input word, which `:` takes.
		for command in [
			format!("env eval {show}"),
			format!("env env eval {show}"),
			format!("echo x | xargs env eval {show} ';' :"),
		] {
			let line = format!("{prefix}; {command}");
			let ran = run(&mut session(), &line).await;
			assert_eq!(ran.status, 0, "{line}: {}", ran.stderr);
			let lines: Vec<&str> = ran.stdout.lines().collect();
			assert_eq!(lines.len(), 2, "{line}: {:?}", ran.stdout);
			assert!(!lines[0].contains('x'), "{line}: $- still has x: {:?}", lines[0]);
			assert!(
				!lines[1].split(':').any(|opt| opt == "xtrace"),
				"{line}: SHELLOPTS still lists xtrace: {:?}",
				lines[1]
			);
		}
	}

	let ran = run(&mut session(), "set -x; export SHELLOPTS; env /usr/bin/env").await;
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	let shellopts = ran
		.stdout
		.lines()
		.find_map(|line| line.strip_prefix("SHELLOPTS="));
	assert!(
		shellopts.is_some_and(|v| v.split(':').any(|opt| opt == "xtrace")),
		"exported SHELLOPTS lost xtrace for real program: {shellopts:?}"
	);

	let ran = run(&mut session(), "set -x; export SHELLOPTS; env -u SHELLOPTS /usr/bin/env").await;
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	assert!(
		!ran
			.stdout
			.lines()
			.any(|line| line.starts_with("SHELLOPTS=")),
		"env -u SHELLOPTS left SHELLOPTS in env: {}",
		ran.stdout
	);

	let override_env = "set -x; export SHELLOPTS; env SHELLOPTS=posix /usr/bin/env";
	let ran = run(&mut session(), override_env).await;
	assert_eq!(ran.status, 0, "{}", ran.stderr);
	assert!(
		ran.stdout.lines().any(|line| line == "SHELLOPTS=posix"),
		"env SHELLOPTS=posix was overwritten: {}",
		ran.stdout
	);
}

/// Inside an in-process callout (`env eval`), `export -n SHELLOPTS`,
/// re-exporting `SHELLOPTS`, `unset SHELLOPTS`, and `set -o`/`set +o`
/// changes govern the `SHELLOPTS` entry handed to a child program, rather
/// than a stale snapshot of the caller's exported `SHELLOPTS`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn callout_builtin_shellopts_changes_reach_programs() {
	let unexport = "set -x; export SHELLOPTS; env eval 'export -n SHELLOPTS; /usr/bin/env'";
	let ran = run(&mut session(), unexport).await;
	assert_eq!(ran.status, 0, "export -n: {}", ran.stderr);
	let entries: Vec<&str> = ran
		.stdout
		.lines()
		.filter(|line| line.starts_with("SHELLOPTS="))
		.collect();
	assert!(entries.is_empty(), "export -n SHELLOPTS left stale entry in env: {entries:?}");

	let reexport =
		"set -x; export SHELLOPTS; env eval 'export -n SHELLOPTS; export SHELLOPTS; /usr/bin/env'";
	let ran = run(&mut session(), reexport).await;
	assert_eq!(ran.status, 0, "re-export: {}", ran.stderr);
	let entries: Vec<&str> = ran
		.stdout
		.lines()
		.filter_map(|line| line.strip_prefix("SHELLOPTS="))
		.collect();
	assert_eq!(entries.len(), 1, "re-export emitted unexpected SHELLOPTS entries: {entries:?}");
	assert!(
		!entries[0].split(':').any(|opt| opt == "xtrace"),
		"re-export kept caller xtrace: {:?}",
		entries[0]
	);

	let set_opts =
		"set -x; export SHELLOPTS; env eval 'set -o noglob; set +o braceexpand; /usr/bin/env'";
	let ran = run(&mut session(), set_opts).await;
	assert_eq!(ran.status, 0, "set -o/+o: {}", ran.stderr);
	let entries: Vec<&str> = ran
		.stdout
		.lines()
		.filter_map(|line| line.strip_prefix("SHELLOPTS="))
		.collect();
	assert_eq!(entries.len(), 1, "set -o/+o emitted unexpected SHELLOPTS entries: {entries:?}");
	assert!(
		entries[0].split(':').any(|opt| opt == "noglob")
			&& !entries[0].split(':').any(|opt| opt == "braceexpand")
			&& !entries[0].split(':').any(|opt| opt == "xtrace"),
		"set -o/+o did not update exported SHELLOPTS: {:?}",
		entries[0]
	);

	let unset = "set -x; export SHELLOPTS; env eval 'unset SHELLOPTS 2>/dev/null; /usr/bin/env'";
	let ran = run(&mut session(), unset).await;
	assert_eq!(ran.status, 0, "unset: {}", ran.stderr);
	let entries: Vec<&str> = ran
		.stdout
		.lines()
		.filter_map(|line| line.strip_prefix("SHELLOPTS="))
		.collect();
	assert_eq!(entries.len(), 1, "unset emitted unexpected SHELLOPTS entries: {entries:?}");
	assert!(
		!entries[0].split(':').any(|opt| opt == "xtrace"),
		"unset kept caller xtrace: {:?}",
		entries[0]
	);
}

/// A program a callout starts gets the caller's exported `SHELLOPTS`
/// unchanged, as GNU's tools pass it on: a shell the engine runs itself,
/// started by `xargs`, `env` or `find -exec`, or through `env`, `timeout`
/// or `nohup`, turns on `xtrace` from it, as bash's child shells do.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shell_a_callout_starts_gets_the_callers_exported_shellopts() {
	let dir = tempfile::tempdir().unwrap();
	for command in [
		"echo x | xargs bash -c 'echo \"$-\"'",
		"env bash -c 'echo \"$-\"'",
		"find . -exec sh -c 'echo \"$-\"' \\;",
		"echo x | xargs env bash -c 'echo \"$-\"'",
		"timeout 5 bash -c 'echo \"$-\"'",
		"nohup bash -c 'echo \"$-\"'",
	] {
		let line = format!("set -x; export SHELLOPTS; {command}");
		let ran = run(&mut session_in(dir.path(), &[]), &line).await;
		assert_eq!(ran.status, 0, "{command}: {}", ran.stderr);
		let flags: Vec<&str> = ran.stdout.lines().collect();
		assert!(
			flags.len() == 1 && flags[0].contains('x'),
			"{command}: the child shell's $- lacks x: {flags:?}"
		);
	}
}

/// A name that is a builtin only where the subshell has the caller's `enable`
/// state or the user's profile (`strmatch`, which `enable -f` loads;
/// `complete`, `compopt` and `bind`, which a program's shell lacks) starts
/// the program of that name from the path in a callout. It runs no shell
/// code, so it gets the caller's exported `SHELLOPTS` unchanged, `xtrace`
/// included, as any other program does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_named_like_a_builtin_the_callout_lacks_gets_the_callers_shellopts() {
	use std::os::unix::fs::symlink;

	let dir = tempfile::tempdir().unwrap();
	let path = dir.path().display();
	for name in ["strmatch", "complete", "compopt", "bind"] {
		// `env` run under another name prints its environment.
		symlink("/usr/bin/env", dir.path().join(name)).unwrap();
	}
	for (setup, name) in [
		("", "strmatch"),
		("enable -f dummy strmatch; ", "strmatch"),
		("", "complete"),
		("", "compopt"),
		("", "bind"),
	] {
		for command in [format!("env {name}"), format!("xargs {name} < /dev/null")] {
			let line =
				format!("set -x; export SHELLOPTS; export PATH={path}:\"$PATH\"; {setup}{command}");
			let ran = run(&mut session_in(dir.path(), &[]), &line).await;
			assert_eq!(ran.status, 0, "{line}: {}", ran.stderr);
			let entries: Vec<&str> = ran
				.stdout
				.lines()
				.filter_map(|line| line.strip_prefix("SHELLOPTS="))
				.collect();
			assert_eq!(entries.len(), 1, "{line}: unexpected SHELLOPTS entries: {entries:?}");
			assert!(
				entries[0].split(':').any(|opt| opt == "xtrace"),
				"{line}: the program lost the caller's xtrace: {:?}",
				entries[0]
			);
		}
	}
}

/// A command line a program runs (awk's `system()`) is a shell that program
/// starts. With no exported `SHELLOPTS` in the program's environment, the
/// line has no `xtrace` and its `SHELLOPTS` agrees with `$-`: nothing of the
/// caller's `set -x` reaches it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_line_a_program_runs_has_the_options_its_shellopts_names() {
	let show = r#"'BEGIN { system("echo \"$-\"; echo \"$SHELLOPTS\"") }'"#;
	for command in [format!("echo x | xargs awk {show}"), format!("env awk {show}")] {
		let line = format!("set -x; {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!(ran.status, 0, "{line}: {}", ran.stderr);
		let lines: Vec<&str> = ran.stdout.lines().collect();
		assert_eq!(lines.len(), 2, "{line}: {:?}", ran.stdout);
		assert!(!lines[0].contains('x'), "{line}: $- has x: {:?}", lines[0]);
		assert!(
			!lines[1].split(':').any(|opt| opt == "xtrace"),
			"{line}: SHELLOPTS lists xtrace: {:?}",
			lines[1]
		);
	}
}

/// With the caller's `SHELLOPTS` exported, a command line a program runs
/// (awk's `system()`) starts from it as a shell does, as bash does: it turns
/// `xtrace` on, its `SHELLOPTS` agrees with `$-`, and what it starts gets the
/// exported value, as for a shell started by `xargs sh -c`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_line_a_program_runs_takes_xtrace_from_an_exported_shellopts() {
	let show = r#"'BEGIN { system("echo \"$-\"; echo \"$SHELLOPTS\"; /usr/bin/env") }'"#;
	for command in [format!("echo x | xargs awk {show}"), format!("env awk {show}")] {
		let line = format!("set -x; export SHELLOPTS; {command}");
		let ran = run(&mut session(), &line).await;
		assert_eq!(ran.status, 0, "{line}: {}", ran.stderr);
		let lines: Vec<&str> = ran.stdout.lines().collect();
		assert!(lines.len() > 2, "{line}: {:?}", ran.stdout);
		assert!(lines[0].contains('x'), "{line}: $- lacks x: {:?}", lines[0]);
		assert!(
			lines[1].split(':').any(|opt| opt == "xtrace"),
			"{line}: SHELLOPTS lacks xtrace: {:?}",
			lines[1]
		);
		let entries: Vec<&str> = lines
			.iter()
			.filter_map(|line| line.strip_prefix("SHELLOPTS="))
			.collect();
		assert_eq!(entries.len(), 1, "{line}: unexpected SHELLOPTS entries: {entries:?}");
		assert!(
			entries[0].split(':').any(|opt| opt == "xtrace"),
			"{line}: a program the line started lost xtrace: {:?}",
			entries[0]
		);
	}
}

/// Every way a utility hands a command line to a shell ends in the same fork,
/// so with an exported `SHELLOPTS` each line is a shell that turns `xtrace` on,
/// behind `env`: awk's `system()`, its input and output pipes, perl's
/// `system`, `flock -c` and `watchexec`'s line.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_command_line_a_utility_runs_takes_xtrace_from_an_exported_shellopts() {
	let (_dir, root) = watched_dir();
	for command in [
		r#"env awk 'BEGIN { system("echo \"$-\"") }'"#,
		r#"env awk 'BEGIN { "echo \"$-\"" | getline flags; print flags }'"#,
		r#"env awk 'BEGIN { print "" | "echo \"$-\"" }'"#,
		r#"env perl -e 'system("echo \"\$-\"")'"#,
		r#"env flock lock -c 'echo "$-"'"#,
		r#"env watchexec -1 -q 'echo "$-"'"#,
	] {
		let line = format!("set -x; export SHELLOPTS; {command}");
		let ran = run(&mut session_in(&root, &[]), &line).await;
		assert_eq!(ran.status, 0, "{command}: {}", ran.stderr);
		let flags = ran.stdout.lines().rfind(|line| !line.is_empty());
		assert!(flags.is_some_and(|flags| flags.contains('x')), "{command}: {:?}", ran.stdout);
	}
}

/// The commands xargs runs run none of the caller's DEBUG or ERR traps,
/// even under `set -T` and `set -E`, as a program's children run none:
/// each trap runs in the caller, once, for xargs, however many commands
/// xargs starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_callers_debug_and_err_traps_do_not_run_in_xargs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("two"), "1\n2\n").unwrap();
	let debug = "set -T; trap 'echo DBG >&2' DEBUG; xargs -n1 -a two /bin/echo";
	let ran = run(&mut session_in(dir.path(), &[]), debug).await;
	assert_eq!((ran.status, ran.stdout.as_str(), ran.stderr.as_str()), (0, "1\n2\n", "DBG\n"));
	let err = "set -E; trap 'echo ERR >&2' ERR; xargs -n1 -a two false";
	let ran = run(&mut session_in(dir.path(), &[]), err).await;
	assert_eq!((ran.status, ran.stderr.as_str()), (123, "ERR\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn find_exec_runs_commands() {
	let dir = tempfile::tempdir().unwrap();
	std::fs::write(dir.path().join("x"), "hello\n").unwrap();
	let mut s = session_in(dir.path(), &[]);
	assert_eq!(out(&mut s, "find . -name x -exec echo {} \\;").await, "./x\n");
	assert_eq!(out(&mut s, "find . -name x -exec cat {} +").await, "hello\n");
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
