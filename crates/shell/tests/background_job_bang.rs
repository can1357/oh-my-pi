//! `$!` in subshells, as Bash 5.3 runs a script (Bash 5.2.21 agrees on
//! every row): every subshell copies it, while the child it names stays
//! its parent's, not the subshell's.
#![cfg(unix)]

use omp_shell::{Shell, ShellRunOptions, cancel::CancelToken};

/// Runs each script in a fresh shell and asserts the expected output and
/// exit status 0, reporting every row that differs.
async fn assert_shell_outputs(rows: &[(&str, &str)]) {
	let mut mismatches = Vec::new();
	for &(script, expected) in rows {
		let (tx, rx) = flume::unbounded::<String>();
		let result = Shell::new(None)
			.run(
				ShellRunOptions { command: script.to_owned(), ..Default::default() },
				Some(tx),
				CancelToken::new(Some(20_000)),
			)
			.await
			.expect("run");
		let output: String = rx.drain().collect();
		if (result.exit_code, output.as_str()) != (Some(0), expected) {
			mismatches.push(format!(
				"`{script}`\n  expected: Some(0) {expected:?}\n  omp:      {:?} {output:?}",
				result.exit_code
			));
		}
	}
	assert!(
		mismatches.is_empty(),
		"{} of {} rows differ:\n{}",
		mismatches.len(),
		rows.len(),
		mismatches.join("\n")
	);
}

/// An extra launched as a whole background job used to show an ID that
/// only the embedded shell could see. The operating system must see it
/// while it is running, and the usual job-control operations still work.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_extra_has_an_os_pid() {
	assert_shell_outputs(&[
		(
			r#"PATH=/usr/bin:/bin
yes >/dev/null & P=$!
seen=$(/bin/ps -o pid= -p "$P")
set -- $seen
listed=$(jobs -p)
nested=$(printf '%s' "$!")
pipeline=$(printf x | printf '%s' "$!")
kill "$P"; wait "$!" 2>/dev/null; stopped=$?
[ "${1-}" = "$P" ] && [ "$listed" = "$P" ] && [ "$nested" = "$P" ] &&
[ "$pipeline" = "$P" ] && ( [ "$!" = "$P" ] ) && [ "$stopped" = 143 ] &&
printf 'found and reaped\n'"#,
			"found and reaped\n",
		),
		(
			r#"PATH=/usr/bin:/bin
sleep 30 & P=$!
seen=$(/bin/ps -o pid= -p "$P")
set -- $seen
kill %1 && wait && [ "${1-}" = "$P" ] && printf 'job stopped\n'"#,
			"job stopped\n",
		),
	])
	.await;
}

/// Only process-lifetime extras switch to `PATH` under `&`: a text utility
/// keeps its own dialect (and the `scheme://` paths only builtins open), so
/// its `$!` stays shell-only.
#[tokio::test(flavor = "multi_thread")]
async fn a_background_text_utility_stays_in_process() {
	assert_shell_outputs(&[(
		r#"PATH=/usr/bin:/bin
cat </dev/null & p=$!
wait "$p" && [ "$p" -ge 1073741824 ] && printf 'in-process\n'"#,
		"in-process\n",
	)])
	.await;
}

/// Missing or non-executable PATH entries must not make an extra fail, and
/// an executable only overrides the extra when the command is backgrounded.
#[tokio::test(flavor = "multi_thread")]
async fn background_path_preference_falls_back_to_the_extra() {
	// A child `sh` writes each file the script runs, for the reason
	// `omp_shell::testkit::program` gives.
	assert_shell_outputs(&[(
		r#"dir=$(/usr/bin/mktemp -d) || exit
trap 'rm -rf "$dir"' EXIT
PATH="$dir" yes --version >/dev/null & absent=$!
wait "$absent"; a=$?
/bin/sh -c ': > "$1"' sh "$dir/yes"
PATH="$dir" yes --version >/dev/null & nonexec=$!
wait "$nonexec"; n=$?
/bin/sh -c 'printf "%s\n" "$2" "$3" > "$1"' sh "$dir/yes" '#!/bin/sh' 'exit 19'
/bin/chmod +x "$dir/yes"
PATH="$dir" yes --version >/dev/null; fg=$?
PATH="$dir" yes --version >/dev/null & external=$!
wait "$external"; bg=$?
[ "$absent" -ge 1073741824 ] && [ "$nonexec" -ge 1073741824 ] &&
[ "$external" -lt 1073741824 ] &&
printf 'statuses=%s,%s,%s,%s\n' "$a" "$n" "$fg" "$bg""#,
		"statuses=0,0,0,19\n",
	)])
	.await;
}

/// `timeout`'s operand is a shell command line, so a backgrounded `timeout`
/// must stay the tool: `PATH`'s program execs its operand and cannot run a
/// function or one of pi's own builtins (`timeout 30 pidwait -p "$pid"`).
#[tokio::test(flavor = "multi_thread")]
async fn a_backgrounded_timeout_runs_its_operand_as_a_shell_command() {
	// A child `sh` writes the script the fake program runs, for the reason
	// `omp_shell::testkit::program` gives.
	assert_shell_outputs(&[(
		r#"dir=$(/usr/bin/mktemp -d) || exit
trap 'rm -rf "$dir"' EXIT
/bin/sh -c 'printf "%s\n" "$2" "$3" > "$1"' sh "$dir/timeout" '#!/bin/sh' 'printf "external\n"'
/bin/chmod +x "$dir/timeout"
f(){ printf 'function\n'; }
PATH="$dir" timeout 5 f & p=$!
wait "$p"; s=$?
printf 'status=%s\n' "$s"
[ "$p" -ge 1073741824 ] && printf 'in-process\n'"#,
		"function\nstatus=0\nin-process\n",
	)])
	.await;
}

/// A command substitution, a `( )` subshell and a pipeline stage expand
/// `$!` to the parent's: a command substitution saw none.
#[tokio::test(flavor = "multi_thread")]
async fn every_subshell_sees_the_parents_bang() {
	assert_shell_outputs(&[
		(r#"/bin/sleep 0.1 & [ "$!" = "$(echo $!)" ] && echo same || echo differ; wait"#, "same\n"),
		(r#"f(){ :; }; f & [ "$!" = "$(echo $!)" ] && echo same || echo differ; wait"#, "same\n"),
		(r#"f(){ :; }; f & p=$!; ( [ "$!" = "$p" ] && echo same ); wait"#, "same\n"),
		(
			r#"f(){ :; }; f & p=$!; echo x | { read -r _; [ "$!" = "$p" ] && echo same; }; wait"#,
			"same\n",
		),
	])
	.await;
}

/// The child `$!` names is not the subshell's to wait for: `wait PID`,
/// `wait` and `wait -n PID` in the subshell leave it alone.
#[tokio::test(flavor = "multi_thread")]
async fn a_subshell_does_not_wait_for_its_parents_child() {
	assert_shell_outputs(&[
		(
			r#"f(){ sleep 0.2; }; f & p=$!; ( wait "$p" 2>/dev/null; echo "s=$?" ); wait "$!"; echo "t=$?""#,
			"s=127\nt=0\n",
		),
		(r"f(){ sleep 0.2; }; f & ( wait 2>&1 ); echo done; wait", "done\n"),
		(
			r#"f(){ sleep 0.2; }; f & p=$!; ( wait -n "$p" 2>/dev/null; echo "n=$?" ); wait"#,
			"n=127\n",
		),
	])
	.await;
}

/// bash runs `( … ) &` in the process `$!` names. A signal to it ended only a
/// virtual process that waited for the subshell, whose program ran on.
#[tokio::test(flavor = "multi_thread")]
async fn a_signal_to_bang_ends_a_background_subshells_program() {
	let program = r#"/bin/sh -c 'echo $$ >"$1"; exec /bin/sleep 30' sh "$T""#;
	let scripts = [
		format!("( cd / && {program} )"),
		format!("( {program} ) >/dev/null 2>&1"),
		format!("( exec {program} )"),
		format!("( timeout 30 {program} )"),
		format!("true | ( {program} )"),
		format!("true | ( timeout 30 {program} )"),
	]
	.map(|job| {
		format!(
			r#"T=$(mktemp); {job} & p=$!; until [ -s "$T" ]; do sleep 0.01; done; kill "$p"; wait "$p"; echo "st=$?"; kill -0 "$(cat "$T")" 2>/dev/null || echo ended; rm -f "$T""#
		)
	});
	assert_shell_outputs(&scripts.each_ref().map(|s| (s.as_str(), "st=143\nended\n"))).await;
}

/// `$!` of a background pipeline is its last process's pid, as the process
/// reports `$$` itself (it was the shell's virtual pid).
#[tokio::test(flavor = "multi_thread")]
async fn a_background_pipelines_bang_is_its_last_process() {
	assert_shell_outputs(&[(
		r#"T=$(mktemp); /bin/sleep 0.1 | /bin/sh -c 'echo $$ >"$1"; exec /bin/sleep 0.1' sh "$T" & p=$!; wait; [ "$p" = "$(cat "$T")" ] && echo last; rm -f "$T""#,
		"last\n",
	)])
	.await;
}
