//! The bound on what one read keeps (`EngineConfig::input_limit`), on
//! engines configured with a small one so the inputs stay small.

use crate::{
	bash::{EngineConfig, Script},
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// Run `src` as bash on `fs`, keeping at most `input_limit` bytes in one
/// read: stdout, stderr, status.
fn bash_with_limit(fs: MemFs, input_limit: usize, src: &str) -> (String, String, i32) {
	let cfg = EngineConfig { input_limit, ..EngineConfig::default() };
	let mut rig = Rig::with_config(FakeHost::new().with_fs(fs), skeleton_init(&[]), cfg);
	let status = rig.run(Script::command(src.as_bytes().to_vec()), Fault::None);
	(
		String::from_utf8_lossy(&rig.host.stdout.bytes()).into_owned(),
		String::from_utf8_lossy(&rig.host.stderr.bytes()).into_owned(),
		status,
	)
}

/// The shell sessions build their engines with `EngineConfig::default()`,
/// which keeps at most 256 MiB in one read.
#[test]
fn the_default_input_limit_is_256_mib() {
	assert_eq!(EngineConfig::default().input_limit, 256 << 20);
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
