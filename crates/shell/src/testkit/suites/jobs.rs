//! Job control (`set -m`): job states, current/previous jobs, job specs,
//! `fg`/`bg`/`wait`/`kill` on jobs, `jobs -x`, command substitutions and
//! the `SIGCHLD` trap. Goldens from bash 5.3.20 (`bash -c`); where bash
//! learns of a stop asynchronously its run had a short `sleep` after the
//! `kill -STOP`, which the engine does not need.

use super::run;
use crate::testkit::{FakeHost, Fault, run_script};

const LOOP: &str = "while :; do\n    :;\ndone";

#[test]
fn queued_children_keep_positional_values_and_counts() {
	let (out, err, status) = run(
		"for h in one two; do set -- \"$h\"; ( echo \"pos:$1:$#\"; printf '<%s>\\n' \"$@\" ) & \
		 done; set -- final extra; wait",
	);
	let mut lines: Vec<_> = out.lines().collect();
	lines.sort_unstable();
	assert_eq!(lines, ["<one>", "<two>", "pos:one:1", "pos:two:1"]);
	assert_eq!(err, "");
	assert_eq!(status, 0);
}

#[test]
fn background_fork_bindings_survive_restoring_running_frames() {
	let src = b"\n\nf() {\n echo \"old:$LINENO\"\n}\nv=before; set -- one; \
	            ( f; echo \"$v:$1:${later-absent}\" ) & \
	            f() { echo new; }; v=after; set -- two; later=new; wait";
	let out = run_script(FakeHost::new(), src, &[], Fault::Snapshot { every: 1 });
	assert_eq!(out.stdout, b"old:4\nbefore:one:absent\n");
	assert!(out.stderr.is_empty());
	assert_eq!(out.status, 0);
	assert!(out.snapshots > 0);
}

#[test]
fn wait_returns_when_a_job_stops_and_fg_resumes_it() {
	let (out, err, _) = run(
		"set -m; { kill -STOP $BASHPID; exit 7; } & wait %1; kill -l $?; jobs; fg %1; echo $?; \
		 jobs; echo end",
	);
	assert_eq!(
		out,
		"STOP\n[1]+  Stopped                    { kill -STOP $BASHPID; exit 7; }\n{ kill -STOP \
		 $BASHPID; exit 7; }\n7\nend\n"
	);
	assert_eq!(err, "");
}

#[test]
fn stops_and_continues_move_the_current_and_previous_jobs() {
	let (out, ..) = run(
		"set -m; while :; do :; done & while :; do :; done & while :; do :; done & kill -STOP %2; \
		 jobs; echo r; jobs -r; echo s; jobs -s; kill -CONT %2; jobs; kill -STOP %3; bg %3; jobs %+ \
		 %-; jobs -n; echo n; exec 2>/dev/null; kill -9 %1 %2 %3; wait; echo $?; jobs; echo end",
	);
	let running = |n: u32, mark: char| format!("[{n}]{mark}  Running                    {LOOP} &\n");
	let want = [
		running(1, ' '),
		format!("[2]+  Stopped                    {LOOP}\n"),
		running(3, '-'),
		"r\n".into(),
		running(1, ' '),
		running(3, '-'),
		"s\n".into(),
		format!("[2]+  Stopped                    {LOOP}\n"),
		// `kill -CONT` of a stopped job keeps it current (bash `kill_pid`).
		running(1, ' '),
		running(2, '+'),
		running(3, '-'),
		format!("[3]+ {LOOP} &\n"),
		running(3, '+'),
		running(2, '-'),
		// `wait` collects the jobs just killed (bash's `wait` finds them still
		// being reaped: jobs.right, Linux).
		"n\n0\nend\n".into(),
	]
	.concat();
	assert_eq!(out, want);
}

#[test]
fn job_specs_by_name_and_their_errors() {
	let (out, err, _) = run(
		"set -m; while :; do :; done & until false; do :; done & jobs %wh; jobs %?until; jobs %?o; \
		 echo $?; jobs %% %-; disown -h @12; echo $?; fg -s; echo $?; bg %1; echo $?; jobs -q; echo \
		 $?; fg %3; echo $?; exec 2>/dev/null; kill -9 %1 %2; wait; echo end",
	);
	let until = "until false; do\n    :;\ndone";
	assert_eq!(
		out,
		format!(
			"[1]-  Running                    {LOOP} &\n[2]+  Running                    {until} \
			 &\n1\n[2]+  Running                    {until} &\n[1]-  Running                    \
			 {LOOP} &\n1\n2\n0\n2\n1\nend\n"
		)
	);
	assert_eq!(
		err,
		"bash: line 1: jobs: o: ambiguous job spec\nbash: line 1: jobs: %?o: no such job\nbash: \
		 line 1: disown: warning: @12: job specification requires leading `%'\nbash: line 1: \
		 disown: @12: no such job\nbash: line 1: fg: -s: invalid option\nfg: usage: fg \
		 [job_spec]\nbash: line 1: bg: job 1 already in background\nbash: line 1: jobs: -q: invalid \
		 option\njobs: usage: jobs [-lnprs] [jobspec ...] or jobs -x command [args]\nbash: line 1: \
		 fg: %3: no such job\n"
	);
}

#[test]
fn wait_operand_errors_and_the_p_variable() {
	let (out, err, _) = run(
		"wait %1; echo $?; wait 1-1; echo $?; wait -- -4; echo $?; wait 12345; echo $?; wait -p \
		 invalid-varname; echo $?; readonly WV; wait -p WV; echo $?; x=1; wait -p x; echo $?; \
		 declare -p x",
	);
	assert_eq!(out, "127\n1\n1\n127\n1\n1\n0\n");
	assert_eq!(
		err,
		"bash: line 1: wait: %1: no such job\nbash: line 1: wait: `1-1': not a pid or valid job \
		 spec\nbash: line 1: wait: `-4': not a pid or valid job spec\nbash: line 1: wait: pid 12345 \
		 is not a child of this shell\nbash: line 1: wait: `invalid-varname': not a valid \
		 identifier\nbash: line 1: wait: WV: cannot unset: readonly variable\nbash: line 1: \
		 declare: x: not found\n"
	);
}

#[test]
fn a_trapped_signal_ends_wait_with_128_plus_n() {
	let (out, ..) = run(
		"trap 'echo got USR1' USR1; while :; do :; done & p=$!; { kill -USR1 $$; } & wait $p; kill \
		 -l $?; kill -9 $p; wait $p; echo $?",
	);
	assert_eq!(out, "got USR1\nUSR1\n137\n");
}

#[test]
fn the_chld_trap_runs_once_per_finished_child() {
	let (out, ..) = run(
		"set -m; trap 'echo CHLD' CHLD; { :; } & wait; (exit 0) & (:) & wait; echo x; (:); echo y; \
		 trap - CHLD; (:) & wait; echo end",
	);
	assert_eq!(out, "CHLD\nCHLD\nCHLD\nx\nCHLD\ny\nend\n");
}

#[test]
fn command_substitutions_list_the_parents_jobs_but_cannot_move_them() {
	let (out, err, _) = run(
		"set -m; while :; do :; done & p=$!; [ \"$(jobs -x echo %1)\" = \"$p\" ] && echo same; jobs \
		 -l -x echo; echo $?; echo $(jobs); echo $(fg %% ; echo $?; jobs); jobs | while IFS= read \
		 -r l; do echo \"<$l>\"; done; ( jobs; fg; echo $? ); kill -9 %1; wait; echo end",
	);
	assert_eq!(
		out,
		"same\n1\n[1]+ Running while :; do :; done &\n1 [1]+ Running while :; do :; done &\n<[1]+  \
		 Running                    while :; do>\n<    :;>\n<done &>\n1\nend\n"
	);
	assert_eq!(
		err,
		"bash: line 1: jobs: no other options allowed with `-x'\nbash: line 1: fg: no current \
		 jobs\nbash: line 1: fg: no job control\n"
	);
}

#[test]
fn suspend_needs_job_control_outside_subshells() {
	let (out, err, _) = run("suspend -z; echo $?; suspend; echo $?; set -m; ( suspend; echo $? )");
	assert_eq!(out, "2\n1\n1\n");
	assert_eq!(
		err,
		"bash: line 1: suspend: -z: invalid option\nsuspend: usage: suspend [-f]\nbash: line 1: \
		 suspend: cannot suspend: no job control\nbash: line 1: suspend: cannot suspend: no job \
		 control\n"
	);
}

#[test]
fn reported_and_waited_jobs_leave_the_table() {
	// `jobs -n` reports a finished job once and forgets it; `wait` keeps
	// the `$!` job that finished before it.
	let (out, ..) = run(
		"set -m; { exit 5; } & (:); jobs -n; jobs -n; echo x; jobs; { :; } & (:); wait; jobs; echo b",
	);
	assert_eq!(
		out,
		"[1]+  Exit 5                     { exit 5; }\nx\n[1]+  Done                       { :; \
		 }\nb\n"
	);
}

/// `$_` is the last word of the simple command that ended last.
#[test]
fn underscore_is_the_previous_commands_last_word() {
	for (script, expected) in [
		("true a 'b c'; echo \"$_\"; echo \"$_\"", "b c\nb c\n"),
		("f() { echo \"in:$#\"; return 3; }; f x; echo $_", "in:1\nx\n"),
		("v=dir; true \"$v\" >/dev/null; echo $_", "dir\n"),
		("true a; x=1; echo \"[$_]\"", "[]\n"),
		("true a; ( true b ); [[ c ]]; ((1)); echo $_", "a\n"),
		("for _ in 1 2; do echo $_; done", "1\n2\n"),
		("readonly _=kept; true a; echo $_", "kept\n"),
	] {
		let (out, err, status) = run(script);
		assert_eq!((out.as_str(), err.as_str(), status), (expected, "", 0), "{script}");
	}
}

/// bash ignores the `!` of a background job, except that `set -e` spares it.
#[test]
fn a_negated_job_keeps_its_status() {
	for (script, expected) in [
		("! false & wait $!; echo st=$?", "st=1\n"),
		("! ( exit 3 ) & wait $!; echo st=$?", "st=3\n"),
		("! : | { exit 4; } & wait $!; echo st=$?", "st=4\n"),
		("! false && : & wait $!; echo st=$?", "st=0\n"),
		("{ ! :; } & wait $!; echo st=$?", "st=1\n"),
		("set -e; ! { false; echo on; } & wait $!; echo st=$?", "on\nst=0\n"),
	] {
		let (out, err, status) = run(script);
		assert_eq!((out.as_str(), err.as_str(), status), (expected, "", 0), "{script}");
	}
}

/// bash forks once for `( … ) &`, so `$!` is the subshell's own pid. Failure
/// modes of running it in the job's vproc: the status it starts with counts
/// as its failure, the job reports one the subshell already reported (`ERR`),
/// and its redirections are undone before its last output.
#[test]
fn a_background_subshell_is_the_job_itself() {
	for (script, expected) in [
		("( echo $BASHPID >/pid ) & p=$!; wait; [[ $(</pid) == \"$p\" ]] && echo same", "same\n"),
		("( ( echo $BASHPID >/pid ) ) & p=$!; wait; [[ $(</pid) == \"$p\" ]] && echo same", "same\n"),
		("( echo $BASH_SUBSHELL ) & wait; ( ( echo $BASH_SUBSHELL ) ) & wait", "1\n2\n"),
		(
			"set -e; if false; then :; else ( echo a; echo b ) & fi; wait $!; echo st=$?",
			"a\nb\nst=0\n",
		),
		(
			"set -E; trap 'echo err' ERR; if false; then :; else ( echo a ) & fi; wait $!; echo st=$?",
			"a\nst=0\n",
		),
		("set -E; trap 'echo err' ERR; ( false; true ) & wait $!; echo st=$?", "err\nst=0\n"),
		("set -E; trap 'echo err' ERR; ( false ) & wait; echo st=$?", "err\nst=0\n"),
		("set -E; trap 'echo err' ERR; ( ! true ) & wait; echo st=$?", "st=0\n"),
		("shopt -s lastpipe; set -o pipefail; false | ( exit 0 ) & wait $!; echo st=$?", "st=1\n"),
		(
			"( trap 'echo bye' EXIT; echo body; exit 3 ) >/out & wait $!; echo st=$?; echo \
			 \"$(</out)\"",
			"st=3\nbody\nbye\n",
		),
		(
			"( set -u; echo \"$unset\" ) 2>/err & wait $!; echo st=$?; [[ -s /err ]] && echo reported",
			"st=1\nreported\n",
		),
	] {
		let (out, err, status) = run(script);
		assert_eq!((out.as_str(), err.as_str(), status), (expected, "", 0), "{script}");
	}
}

#[test]
fn a_process_substitution_sets_the_last_background_pid() {
	let (out, ..) = run("read x < <(exit 123); wait $!; echo $?");
	assert_eq!(out, "123\n");
}

#[test]
fn stopping_pipeline_stages_updates_the_job() {
	let body = format!("{{ {LOOP}; }}");
	let pipe_cmd = format!(": | {body}");
	let sub_cmd = format!(": | ( {LOOP} )");
	let time_cmd = format!("time : | {body}");
	let two_stage_cmd = format!("{{ until [[ -e /go ]]; do\n    :;\ndone; }} | {body}");
	let stopped_then_cont = |cmd: &str, job_text: &str| {
		(
			format!(
				"set -m; {cmd} & p=$!; kill -STOP $p; wait $p; kill -l $?; jobs; kill -CONT $p; jobs; \
				 kill -9 %1; wait"
			),
			format!(
				"STOP\n[1]+  Stopped                    {job_text}\n[1]+  Running                    \
				 {job_text} &\n"
			),
		)
	};
	for (script, expected) in [
		stopped_then_cont(": | { while :; do :; done; }", &pipe_cmd),
		stopped_then_cont(": | ( while :; do :; done )", &sub_cmd),
		stopped_then_cont("time : | { while :; do :; done; }", &time_cmd),
	] {
		for fault in [Fault::None, Fault::Snapshot { every: 1 }] {
			let out = run_script(FakeHost::new(), script.as_bytes(), &[], fault);
			assert_eq!(String::from_utf8_lossy(&out.stdout), expected, "{fault:?}: {script}");
			assert_eq!(out.status, 0, "{fault:?}: {script}");
			if matches!(fault, Fault::Snapshot { .. }) {
				assert!(out.snapshots > 0, "{script}");
			}
		}
	}

	// Two live stages stay `Running` when only `$!` stops; once the first
	// stage ends the job stops with the saved signal, and killing `$!` while
	// stopped transitions it back to `Running` so `wait` returns `KILL`.
	let script = "set -m; { until [[ -e /go ]]; do :; done; } | { while :; do :; done; } & p=$!; \
	              kill -STOP $p; jobs; : >/go; wait $p; kill -l $?; jobs; kill -9 $p; wait $p; \
	              kill -l $?; jobs";
	let expected = format!(
		"[1]+  Running                    {two_stage_cmd} &\nSTOP\n[1]+  Stopped                    \
		 {two_stage_cmd}\nKILL\n"
	);
	for fault in [Fault::None, Fault::Snapshot { every: 1 }] {
		let out = run_script(FakeHost::new(), script.as_bytes(), &[], fault);
		assert_eq!(String::from_utf8_lossy(&out.stdout), expected, "{fault:?}");
		assert_eq!(out.status, 0, "{fault:?}");
		if matches!(fault, Fault::Snapshot { .. }) {
			assert!(out.snapshots > 0);
		}
	}
}
