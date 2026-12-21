//! The bound on what one read keeps (`EngineConfig::input_limit`), on
//! engines configured with a small one so the inputs stay small.

use crate::{
	bash::{EngineConfig, ModeId, Script, ShellInit},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// Run `src` as bash on `fs`, keeping at most `input_limit` bytes in one
/// read: stdout, stderr, status.
fn bash_with_limit(fs: MemFs, input_limit: usize, src: &str) -> (String, String, i32) {
	run_with_limit(skeleton_init(&[]), fs, input_limit, src)
}

/// As [`bash_with_limit`], under `init`'s mode.
fn run_with_limit(
	init: ShellInit,
	fs: MemFs,
	input_limit: usize,
	src: &str,
) -> (String, String, i32) {
	let cfg = EngineConfig { input_limit, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new().with_fs(fs), init, cfg);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// zsh `read` and a script read from standard input report a line past the
/// bound instead of ending as if their input had: `read` sets nothing and
/// returns 1, and the script stops there with status 1.
#[test]
fn zsh_read_and_a_stdin_script_report_the_input_limit() {
	const LIMIT: usize = 4096;
	let fs = MemFs::new();
	fs.add_file("/tmp/text", &vec![b'a'; LIMIT + 1], 0o644);
	fs.add_file(
		"/tmp/script",
		format!("echo {}\necho after\n", "a".repeat(LIMIT)).as_bytes(),
		0o644,
	);
	let zsh = ShellInit { mode: ModeId::Zsh, argv0: "zsh".into(), ..skeleton_init(&[]) };
	for (init, src, out) in [
		(zsh, "read -r x < /tmp/text; echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
		(skeleton_init(&[]), "bash < /tmp/script; echo \"st=$?\"", "st=1\n"),
	] {
		let (stdout, stderr, status) = run_with_limit(init, fs.clone(), LIMIT, src);
		assert_eq!((stdout.as_str(), status), (out, 0), "{src}: {stderr}");
		assert!(
			stderr.contains("input exceeds 4096 bytes, the most a read keeps"),
			"{src}: {stderr}"
		);
	}
}

#[test]
fn overlong_stdin_discards_pending_script_commands_but_eof_does_not() {
	const LIMIT: usize = 4096;
	let fs = MemFs::new();
	let heredoc = "echo before\necho pending <<EOF\npartial body\n";
	let continued = "echo before\necho pending \\\n";
	let long = "x".repeat(LIMIT + 1);
	for prefix in [heredoc, continued] {
		fs.add_file("/tmp/script", format!("{prefix}{long}\nEOF\necho after\n").as_bytes(), 0o644);
		let src = "bash < /tmp/script; echo \"st=$?\"";
		let (out, err, status) = bash_with_limit(fs.clone(), LIMIT, src);
		assert_eq!((out.as_str(), status), ("before\nst=1\n", 0), "{err}");
		assert!(err.contains("input exceeds 4096 bytes"), "{err}");
	}

	fs.add_file("/tmp/script", format!("{heredoc}EOF\necho last").as_bytes(), 0o644);
	let (out, err, status) = bash_with_limit(fs, LIMIT, "bash < /tmp/script");
	assert_eq!((out.as_str(), err.as_str(), status), ("before\npending\nlast\n", "", 0));
}

/// `$(<file)`, `mapfile` and `read` of one byte past the bound fail there
/// with a message and status 1, and keep nothing. They kept all of it, so
/// `x=$(</dev/zero)` filled memory until the run was cancelled. `read`
/// drops NUL bytes, so its input is text with no newline.
#[test]
fn a_read_keeps_at_most_the_input_limit() {
	const LIMIT: usize = 1 << 20;
	let fs = MemFs::new();
	fs.add_file("/tmp/zeros", &vec![0; LIMIT + 1], 0o644);
	fs.add_file("/tmp/text", &vec![b'a'; LIMIT + 1], 0o644);
	for (src, out) in [
		("x=$(< /tmp/zeros); echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
		("mapfile -t a < /tmp/zeros; echo \"st=$? n=${#a[@]}\"", "st=1 n=0\n"),
		("read -r x < /tmp/text; echo \"st=$? len=${#x}\"", "st=1 len=0\n"),
	] {
		let (stdout, stderr, status) = bash_with_limit(fs.clone(), LIMIT, src);
		assert_eq!((stdout.as_str(), status), (out, 0), "{src}: {stderr}");
		assert!(stderr.contains("input exceeds 1 MiB, the most a read keeps"), "{src}: {stderr}");
	}
}

/// `read` keeps a run of NUL bytes as one, so NUL input does not count
/// against the bound, and an endless source (`/dev/zero`) neither fills
/// memory nor ends the read. The file is read in blocks, and the NULs of a
/// block join within it. The pipe is read one byte at a time, as
/// `/dev/zero` is, so each NUL must join the one kept before it; its run
/// also outlasts one turn of the read.
#[test]
fn nul_input_of_a_read_does_not_fill_the_input_limit() {
	const LIMIT: usize = 4096;
	let fs = MemFs::new();
	let mut line = vec![0; 16 * LIMIT];
	line.extend_from_slice(b"end\n");
	fs.add_file("/tmp/zeros", &line, 0o644);
	for src in [
		"read x < /tmp/zeros; echo \"st=$? x=$x\"",
		"{ printf '\\0%.0s' {1..32768}; echo end; } | { read x; echo \"st=$? x=$x\"; }",
	] {
		let (stdout, stderr, status) = bash_with_limit(fs.clone(), LIMIT, src);
		assert_eq!((stdout.as_str(), status), ("st=0 x=end\n", 0), "{src}: {stderr}");
	}
}

/// The parts of one `read` share the bound. Without `-r` each `\`-newline
/// starts a new part, and the bound held for each part alone, so
/// `yes 'a\' | read x` grew until the run was cancelled. Here eight lines of
/// 512 bytes fill the bound and the ninth passes it.
#[test]
fn continuation_lines_of_one_read_share_the_input_limit() {
	let fs = MemFs::new();
	let line = format!("{}\\\n", "a".repeat(510));
	fs.add_file("/tmp/lines", format!("{}end\n", line.repeat(16)).as_bytes(), 0o644);
	let src = "read x < /tmp/lines; echo \"st=$? len=${#x}\"";
	let (stdout, stderr, status) = bash_with_limit(fs, 4096, src);
	assert_eq!((stdout.as_str(), status), ("st=1 len=0\n", 0), "{stderr}");
	assert!(stderr.contains("input exceeds 4096 bytes, the most a read keeps"), "{stderr}");
}

/// The parts of one `mapfile` share the bound too. With a callback it reads
/// a quantum of lines per part and runs the callback between parts, so
/// `yes | mapfile -C : a` grew without end. Here each part is one line of
/// 512 bytes: lines 1 to 7 are stored, line 8 is read for its callback, and
/// line 9 passes the bound.
#[test]
fn the_parts_of_one_mapfile_share_the_input_limit() {
	let fs = MemFs::new();
	let line = format!("{}\n", "b".repeat(511));
	fs.add_file("/tmp/lines", line.repeat(16).as_bytes(), 0o644);
	let src = "mapfile -t -C : -c 1 a < /tmp/lines; echo \"st=$? n=${#a[@]}\"";
	let (stdout, stderr, status) = bash_with_limit(fs, 4096, src);
	assert_eq!((stdout.as_str(), status), ("st=1 n=7\n", 0), "{stderr}");
	assert!(stderr.contains("input exceeds 4096 bytes, the most a read keeps"), "{stderr}");
}
