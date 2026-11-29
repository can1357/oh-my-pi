use std::sync::LazyLock;

/// Cargo supplies the binary for the active checkout when running integration
/// tests. Older nextest releases use their own name for the same runtime path.
pub fn obash_path() -> &'static str {
	static PATH: LazyLock<String> = LazyLock::new(|| {
		std::env::var("CARGO_BIN_EXE_obash")
			.or_else(|_| std::env::var("NEXTEST_BIN_EXE_obash"))
			.expect("test runner did not provide the obash executable path")
	});
	&PATH
}
