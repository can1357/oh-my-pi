//! Signal parsing and `kill` behavior at the virtual-process boundary.

use bstr::ByteSlice as _;

use crate::{
	bash::{Platform, SigSet, Signal},
	testkit::{FakeHost, Fault, run_script},
};

#[test]
fn signal_specs_follow_the_configured_platform() {
	assert_eq!(Signal::parse_spec(b"SIGUSR1", Platform::Linux), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"10", Platform::Linux), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"30", Platform::MacOs), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"10", Platform::MacOs), Some(Signal::Bus));
	assert_eq!(Signal::parse_spec(b"sigusr1", Platform::MacOs), Some(Signal::Usr1));
	assert_eq!(Signal::parse_spec(b"EMT", Platform::MacOs), Some(Signal::Emt));
	assert_eq!(Signal::parse_spec(b"EMT", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"STKFLT", Platform::Linux), Some(Signal::Stkflt));
	assert_eq!(Signal::parse_spec(b"STKFLT", Platform::MacOs), None);
	assert_eq!(Signal::parse_spec(b"0", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"BOGUS", Platform::Linux), None);
}

#[test]
fn realtime_names_numbers_and_sets_are_platform_specific() {
	for n in 34..=64 {
		let signal = Signal::from_number(n, Platform::Linux).unwrap();
		assert_eq!(signal.number(Platform::Linux), n);
		assert_eq!(
			Signal::parse_spec(format!("RTMIN+{}", n - 34).as_bytes(), Platform::Linux),
			Some(signal)
		);
		assert_eq!(
			Signal::parse_spec(format!("SIGRTMAX-{}", 64 - n).as_bytes(), Platform::Linux),
			Some(signal)
		);
		assert_eq!(Signal::from_number(n, Platform::MacOs), None);
	}
	assert_eq!(Signal::parse_spec(b"RTMIN+31", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"RTMAX-31", Platform::Linux), None);
	assert_eq!(Signal::parse_spec(b"RTMAX", Platform::MacOs), None);
	assert_eq!(Signal::parse_spec(b"RTMIN", Platform::Windows), None);
	let set = SigSet::EMPTY.with(Signal::Rtmin).with(Signal::Rtmax);
	assert!(set.contains(Signal::Rtmin));
	assert!(set.contains(Signal::Rtmax));
	assert!(!set.without(Signal::Rtmax).contains(Signal::Rtmax));
}

#[cfg(target_os = "linux")]
#[test]
fn realtime_kill_lists_and_delivers_on_virtual_bus() {
	let result = run_script(
		FakeHost::new(),
		b"trap 'echo trapped' RTMAX; kill -s RTMIN+30 $$; kill -l 64; kill -l RTMAX-30",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"trapped\nRTMAX\n34\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_checks_self_and_rejects_bad_targets_and_signals() {
	let result = run_script(
		FakeHost::new(),
		b"kill -0 $$; echo $?; kill -BOGUS $$; echo $?; kill -0 not-a-pid; echo $?",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"0\n1\n1\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_accepts_attached_signal_options() {
	let result = run_script(FakeHost::new(), b"trap 'echo term' TERM; kill -sTERM $$; kill -n15 $$; kill -nBAD $$; echo $?; kill -sBAD $$; echo $?", &[], Fault::None);
	assert_eq!(result.stdout, b"term\nterm\n1\n1\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_lists_signal_names_and_exit_statuses() {
	let result =
		run_script(FakeHost::new(), b"kill -l TERM; kill -l 15; kill -l 143", &[], Fault::None);
	assert_eq!(result.stdout, b"15\nTERM\nTERM\n");
	assert_eq!(result.status, 0);
}

#[test]
fn kill_numbered_job_terminates_its_pipeline_after_snapshot() {
	for fault in [Fault::None, Fault::Snapshot { every: 17 }] {
		let mut host = FakeHost::new();
		host.countdown("hold", 10_000, 0);
		host.countdown("delay", 4, 0);
		let result = run_script(
			host,
			b"hold | hold & p=$!; delay; kill -KILL %1; wait \"$p\"; echo status=$?",
			&[],
			fault,
		);
		assert_eq!(result.stdout, b"status=137\n", "{fault:?}");
		assert_eq!(result.status, 0, "{fault:?}");
	}
}

/// bash forks once for `( … ) &` and for the last stage of `a | b &`, and
/// `$!` names that process (goldens from bash 5.3.20). Failure mode: the
/// signal is spent on a vproc that only waits for it: its traps do not run,
/// `wait` loses its status and it runs on.
#[test]
fn a_signal_to_a_jobs_pid_reaches_its_subshell_or_last_stage() {
	for (job, signals, expected) in [
		("( trap 'echo term; exit 3' TERM; spin ) &", "kill $p", "term\nst=3\n"),
		(
			"( trap 'echo usr' USR1; trap 'exit 4' TERM; spin ) &",
			"kill -USR1 $p; delay; kill $p",
			"usr\nst=4\n",
		),
		("( trap 'exit 5' TERM; spin ) >/log 2>&1 &", "kill $p", "st=5\n"),
		("( ( trap 'echo inner; exit 6' TERM; spin ) ) &", "kill $p", "inner\nst=6\n"),
		("hold | ( trap 'echo last; exit 7' TERM; spin ) &", "kill $p", "last\nst=7\n"),
		("hold | { trap 'echo last; exit 7' TERM; spin; } &", "kill $p", "last\nst=7\n"),
		("coproc ( trap 'exit 2' TERM; spin );", "kill $p", "st=2\n"),
		// A job is no pipeline of the shell's own (`lastpipe`), and its status is
		// not inverted.
		(
			"shopt -s lastpipe; hold | ( trap 'echo last; exit 7' TERM; spin ) &",
			"kill $p",
			"last\nst=7\n",
		),
		("! hold | ( trap 'exit 7' TERM; spin ) &", "kill $p", "st=7\n"),
		// The job goes on until every stage has ended, and by then `$!` may name
		// none.
		("{ hold; echo x >/left; } | spin &", "kill -KILL $p", "st=137\nleft\n"),
		("{ hold; echo x >/left; } | : &", "kill $p || echo gone", "gone\nst=0\nleft\n"),
		("( trap '' TERM; spin ) &", "kill $p; delay; kill -KILL $p", "st=137\n"),
		(
			"( spin beat ) &",
			"kill -STOP $p; : >/beat; delay; delay; [[ -s /beat ]] || echo stopped; kill -CONT $p; \
			 delay; delay; [[ -s /beat ]] && echo resumed; kill $p",
			"stopped\nresumed\nst=143\n",
		),
		// A trap for `CONT` does not keep the job stopped.
		(
			"( trap 'echo cont' CONT; trap 'exit 9' TERM; spin ) &",
			"kill -STOP $p; delay; kill -CONT $p; delay; delay; kill $p; delay; kill -KILL $p",
			"cont\nst=9\n",
		),
		// A process of its own inside the job gets no signal.
		("( hold | { trap 'echo last' TERM; delay; delay; } ) &", "kill $p", "st=143\n"),
		(
			"{ trap 'echo own; exit 8' TERM; ( delay; delay; echo ran ); } &",
			"kill $p",
			"ran\nown\nst=8\n",
		),
	] {
		for fault in [Fault::None, Fault::Snapshot { every: 17 }] {
			let mut host = FakeHost::new();
			host.countdown("hold", 60, 0);
			host.countdown("delay", 8, 0);
			let script = format!(
				"beat() {{ echo x >/beat; }}; spin() {{ for ((n = 0; n < 99; n++)); do $1; delay; \
				 done; }}; {job} p=$!; delay; {signals}; wait $p; echo st=$?; [[ -s /left ]] && echo \
				 left"
			);
			let result = run_script(host, script.as_bytes(), &[], fault);
			assert_eq!(result.stdout.as_bstr(), expected.as_bytes().as_bstr(), "{fault:?}: {job}");
		}
	}
}

#[test]
fn kill_signals_root_from_a_background_vproc() {
	let result = run_script(
		FakeHost::new(),
		b"trap 'echo trapped' USR1; (kill -s USR1 $$) & wait; echo done",
		&[],
		Fault::None,
	);
	assert_eq!(result.stdout, b"trapped\ndone\n");
	assert_eq!(result.status, 0);
}
