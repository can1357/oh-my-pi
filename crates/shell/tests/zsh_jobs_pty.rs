//! Job control of `obash` invoked as an interactive `zsh -f -i`, against the
//! real `/bin/zsh` on the same pty sessions: `^Z` on a foreground external,
//! `jobs`, `bg`, `fg` and `^C`, the terminal modes after a suspension, and
//! `exit` with a stopped job. Only the job lines are compared (`zsh: …`,
//! `[n] …`) with pids masked: the prompts are the line editor's.

#![cfg(unix)]

mod pty_support;

use std::{io, thread, time::Duration};

use pty_support::{Pty, Spawn, TIMEOUT, have_real_zsh};

/// How long a just-typed external gets to start before a key signals it.
const START: Duration = Duration::from_millis(600);

/// An interactive `zsh -f` on a fresh pty: obash as `zsh`, or the real one.
fn shell(real: bool) -> io::Result<Pty> {
	let spawn = if real {
		Spawn::real_zsh()
	} else {
		Spawn::zsh()
	};
	spawn.args(["-f", "-i"]).env("PS1", "").spawn()
}

/// Type `line` and a return.
fn line(pty: &mut Pty, text: &str) -> io::Result<()> {
	pty.write(format!("{text}\r"))
}

/// Wait for a job line with `text`, its newline included: the echo of a key
/// typed before that could share the line, before or after the notice.
fn job_line(pty: &mut Pty, text: &str) -> io::Result<String> {
	let seen = pty.read_until(text, TIMEOUT)?;
	pty.read_until("\n", TIMEOUT)?;
	Ok(seen)
}

/// The job lines of `out` (`zsh: suspended  …`, `[1]  + running    …`,
/// `zsh: you have …`), the pid of `[1]  + 12345 …` and the pids of
/// `[1] 12345 12346` replaced by `PID`.
fn job_lines(out: &str) -> Vec<String> {
	out.split('\n')
		.map(|l| {
			// What a line shows: the text after its last carriage return.
			let l = l.trim_end_matches('\r');
			let l = l.rsplit('\r').next().unwrap_or(l).trim_end();
			// The terminal's echo of `^Z` when no newline followed it.
			l.strip_prefix("^Z").unwrap_or(l).to_owned()
		})
		.filter(|l| l.starts_with("zsh: ") || l.starts_with('['))
		.map(|l| {
			let job = l.starts_with('[');
			let is_pid = |w: &str| !w.is_empty() && w.bytes().all(|b| b.is_ascii_digit());
			// `[n] pid…`: a background job's start, one pid per process.
			let start = job && l.split(' ').skip(1).all(is_pid);
			let words: Vec<&str> = l
				.split(' ')
				.enumerate()
				.map(|(i, w)| {
					if is_pid(w) && job && (start || i == 3) {
						"PID"
					} else {
						w
					}
				})
				.collect();
			words.join(" ")
		})
		.collect()
}

/// Run `drive` against obash and, when present, the real zsh; the job
/// lines of each.
fn both(
	drive: impl Fn(&mut Pty) -> io::Result<()>,
) -> io::Result<(Vec<String>, Option<Vec<String>>)> {
	let mut ours = shell(false)?;
	drive(&mut ours)?;
	let ours = job_lines(&ours.output());
	if !have_real_zsh() {
		return Ok((ours, None));
	}
	let mut real = shell(true)?;
	drive(&mut real)?;
	Ok((ours, Some(job_lines(&real.output()))))
}

/// `^Z` on `sleep 100` prints `zsh: suspended  sleep 100`, `jobs` lists the
/// stopped job, and `kill -9 %1` reports it killed before the next command.
#[test]
fn ctrl_z_suspends_a_foreground_job_and_jobs_lists_it() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		job_line(pty, "suspended  sleep 100")?;
		line(pty, "jobs")?;
		job_line(pty, "[1]  + suspended  sleep 100")?;
		line(pty, "jobs -l")?;
		job_line(pty, "suspended  sleep 100")?;
		line(pty, "kill -9 %1")?;
		job_line(pty, "killed     sleep 100")?;
		line(pty, "echo next")?;
		pty.settle(Duration::from_millis(300), TIMEOUT)
	})?;
	assert_eq!(ours, [
		"zsh: suspended  sleep 100",
		"[1]  + suspended  sleep 100",
		"[1]  + PID suspended  sleep 100",
		"[1]  + killed     sleep 100",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// `bg` continues the stopped job (`[1]  + continued  sleep 100`), `fg`
/// brings it back to the terminal, and `^C` interrupts it: `$?` is 130.
#[test]
fn bg_then_fg_then_ctrl_c() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		job_line(pty, "suspended  sleep 100")?;
		line(pty, "bg")?;
		job_line(pty, "continued  sleep 100")?;
		line(pty, "jobs")?;
		job_line(pty, "running    sleep 100")?;
		line(pty, "fg")?;
		job_line(pty, "running    sleep 100")?;
		thread::sleep(START);
		pty.write("\x03")?;
		line(pty, "echo st=$?")?;
		pty.read_until("st=130", TIMEOUT)?;
		Ok(())
	})?;
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A background pipeline's start line names each of its processes, as
/// zsh's does (`[1] 1846 1847`), not only the one `$!` names.
#[test]
fn a_background_pipeline_names_each_process() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100 | sleep 100 &")?;
		thread::sleep(START);
		line(pty, "kill %1")?;
		job_line(pty, "terminated")?;
		line(pty, "echo next")?;
		pty.settle(Duration::from_millis(300), TIMEOUT)
	})?;
	assert_eq!(ours.first().map(String::as_str), Some("[1] PID PID"), "{ours:?}");
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A pipeline suspends as one job (`sleep 100 | cat`, its last stage run
/// by the shell itself); `fg` continues both, `^C` ends both.
#[test]
fn a_suspended_pipeline_is_one_job() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100 | cat")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		job_line(pty, "suspended  sleep 100 | cat")?;
		line(pty, "jobs")?;
		job_line(pty, "[1]  + suspended  sleep 100 | cat")?;
		line(pty, "fg")?;
		job_line(pty, "continued  sleep 100 | cat")?;
		thread::sleep(START);
		pty.write("\x03")?;
		line(pty, "echo st=$?")?;
		pty.read_until("st=130", TIMEOUT)?;
		Ok(())
	})?;
	assert_eq!(ours, [
		"zsh: suspended  sleep 100 | cat",
		"[1]  + suspended  sleep 100 | cat",
		"[1]  + continued  sleep 100 | cat",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// `^Z` inside a loop suspends the rest of the loop with it (zsh forks the
/// construct): the next iteration does not run until `fg`, the rest of the
/// command line is dropped, and the finished job is named by the loop.
///
/// The real zsh is compared on killing the stopped process by its pid.
/// `kill -9 %1` also kills the shell it forked for the rest of the loop,
/// and when zsh 5.9 reaps that one first it prints `suspended` again and
/// never the `killed` notice; obash must always print it.
#[test]
fn a_suspended_loop_takes_the_rest_of_the_loop_with_it() -> io::Result<()> {
	let suspend = |pty: &mut Pty| {
		line(pty, "for i in 1 2; do sleep 100; echo it$i; done; echo after")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		job_line(pty, "suspended  sleep 100")?;
		line(pty, "jobs")?;
		job_line(pty, "[1]  + suspended  sleep 100")
	};
	let killed = |pty: &mut Pty, job: &str| {
		line(pty, &format!("kill -9 {job}"))?;
		job_line(pty, "killed")?;
		line(pty, "echo done")?;
		pty.settle(Duration::from_millis(300), TIMEOUT)
	};

	let mut pty = shell(false)?;
	suspend(&mut pty)?;
	killed(&mut pty, "%1")?;
	assert_eq!(job_lines(&pty.output()), [
		"zsh: suspended  sleep 100",
		"[1]  + suspended  sleep 100",
		"[1]  + killed     for i in 1 2; do; sleep 100; echo it$i; done",
	]);
	drop(pty);

	let (ours, real) = both(|pty| {
		suspend(pty)?;
		line(pty, "jobs -l")?;
		let listed = job_line(pty, " suspended  sleep 100")?;
		let pid = listed
			.rsplit_once("[1]  + ")
			.and_then(|(_, job)| job.split(' ').next())
			.ok_or_else(|| io::Error::other(format!("no pid in {listed:?}")))?;
		killed(pty, pid)
	})?;
	assert_eq!(ours, [
		"zsh: suspended  sleep 100",
		"[1]  + suspended  sleep 100",
		"[1]  + PID suspended  sleep 100",
		"[1]  + killed     for i in 1 2; do; sleep 100; echo it$i; done",
	]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}

/// A job that turned echo off and was suspended leaves the terminal as the
/// shell had it: the next command sees `echo` on.
#[test]
fn a_suspended_job_does_not_leave_its_terminal_modes() -> io::Result<()> {
	for real in [false, true] {
		if real && !have_real_zsh() {
			continue;
		}
		let mut pty = shell(real)?;
		line(&mut pty, "sh -c 'stty -echo; sleep 100'")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		pty.read_until("suspended  sh -c", TIMEOUT)?;
		line(&mut pty, "stty -a | tr ' ' '\\n' | grep -x -e echo -e -echo | sed 's/^/mode=/'")?;
		let seen = pty.read_until("\nmode=", TIMEOUT)?;
		let rest = pty.read_until("\n", TIMEOUT)?;
		assert_eq!(rest.trim_end(), "echo", "real zsh: {real}; {seen}");
	}
	Ok(())
}

/// `exit` with a stopped job warns once (`zsh: you have suspended jobs.`);
/// an `exit` right after leaves.
#[test]
fn exit_with_a_stopped_job_warns_once() -> io::Result<()> {
	let (ours, real) = both(|pty| {
		line(pty, "sleep 100")?;
		thread::sleep(START);
		pty.write("\x1a")?;
		job_line(pty, "suspended  sleep 100")?;
		line(pty, "exit")?;
		job_line(pty, "you have suspended jobs.")?;
		line(pty, "exit")?;
		pty.wait(TIMEOUT)?;
		Ok(())
	})?;
	assert_eq!(ours, ["zsh: suspended  sleep 100", "zsh: you have suspended jobs."]);
	if let Some(real) = real {
		assert_eq!(ours, real);
	}
	Ok(())
}
