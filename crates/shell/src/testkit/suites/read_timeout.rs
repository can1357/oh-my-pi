//! `read -t` on bash's contract: the timeout has no effect when reading from
//! regular files (bash manual, `read`), so such a read runs to its delimiter
//! or end of file however long that takes. Expected output comes from
//! `/usr/bin/bash` 5.2.

use crate::{
	bash::Script,
	testkit::{FakeHost, Fault, MemFs, Rig, fault::skeleton_init},
};

/// The testkit clock moves 1 µs on every read of it, so a 1 µs timeout has
/// passed by the time a read's second part starts. A continuation line and a
/// dropped NUL each end a part.
#[test]
fn read_timeout_has_no_effect_on_regular_files() {
	let fs = MemFs::new();
	fs.add_file("/tmp/lines", b"a\\\nb\\\nc\nnext\n", 0o644);
	fs.add_file("/tmp/nul", b"x\0\0y", 0o644);
	let mut rig = Rig::new(FakeHost::new().with_fs(fs), skeleton_init(&[]));
	let status = rig.run(
		Script::command(
			b"read -t 0.000001 x < /tmp/lines; echo \"st=$? x=$x\"; read -t 0.000001 -N 2 y < /tmp/nul; \
			  echo \"st=$? y=$y\""
				.to_vec(),
		),
		Fault::None,
	);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		"st=0 x=abc\nst=0 y=xy\n",
		"stderr: {}",
		String::from_utf8_lossy(&rig.host.stderr.bytes())
	);
	assert_eq!(status, 0);
}

/// A here-string or a quoted here-document keeps the timeout, as in bash,
/// which passes one of up to 64 KiB through a pipe and times out. A longer
/// one goes through a temporary file, where the timeout has no effect.
#[test]
fn read_timeout_still_applies_to_here_documents() {
	let script = format!(
		"read -t 0.000001 x <<< $'a\\\\\\nb\\\\\\nc'; echo \"st=$?\"\nread -t 0.000001 y \
		 <<'EOF'\na\\\nb\\\nc\nEOF\necho \"st=$?\"\nread -t 0.000001 z <<'EOF'\n{}\\\nb\nEOF\necho \
		 \"st=$? len=${{#z}}\"",
		"a".repeat(70_000)
	);
	let mut rig = Rig::new(FakeHost::new(), skeleton_init(&[]));
	let status = rig.run(Script::command(script.into_bytes()), Fault::None);
	assert_eq!(
		String::from_utf8_lossy(&rig.host.stdout.bytes()),
		"st=142\nst=142\nst=0 len=70001\n",
		"stderr: {}",
		String::from_utf8_lossy(&rig.host.stderr.bytes())
	);
	assert_eq!(status, 0);
}
