use std::{
	env,
	ffi::OsString,
	path::{Path, PathBuf},
	process::Command,
};

fn main() {
	// wasm builds have no host helper binaries.
	let is_wasm = env::var("CARGO_CFG_TARGET_FAMILY").as_deref() == Ok("wasm");
	if is_wasm {
		ensure_emnapi_link_dir();
	}
	// `napi-build` supports wasm/emnapi (it emits the wasm linking setup).
	napi_build::setup();
	if !is_wasm {
		build_oauth_callback_helper();
		name_cursor_art_files();
	}
	if matches!(env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("linux" | "android")) {
		// Bind references to the addon's own exports (src/bundled_libc.rs, the
		// wasm C API) within it. Bazel builds hide those exports instead
		// (BUILD.bazel's :exports_map), which a cargo link cannot: GNU ld
		// rejects a second anonymous version script beside rustc's.
		println!("cargo:rustc-cdylib-link-arg=-Wl,-Bsymbolic");
	}
	if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
		// Without an explicit install name, ld64 records cargo's build-dir path,
		// which varies per build (and per Nix sandbox).
		println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/libpi_natives.dylib");
		build_darwin_native_helper(
			"src/desktop/macos/capture/helper.m",
			"omp-capture-helper",
			"OMP_CAPTURE_DARWIN_HELPER",
			&["AppKit", "ScreenCaptureKit", "CoreGraphics", "CoreMedia", "CoreVideo"],
			"14.0",
		);
		build_darwin_native_helper(
			"src/desktop/macos/keymap-helper.m",
			"omp-keymap-helper",
			"OMP_KEYMAP_DARWIN_HELPER",
			&["Carbon"],
			"12.0",
		);
		build_darwin_native_helper(
			"src/desktop/presenter/helper.m",
			"omp-presenter-helper",
			"OMP_PRESENTER_DARWIN_HELPER",
			&["AppKit", "CoreGraphics"],
			"12.0",
		);
		build_darwin_native_helper(
			"src/desktop/cursor/helper.m",
			"omp-agent-cursor",
			"OMP_AGENT_CURSOR_DARWIN_HELPER",
			&["AppKit", "CoreGraphics"],
			"12.0",
		);
		build_darwin_native_helper(
			"src/desktop/system_audio/helper.m",
			"omp-system-audio-helper",
			"OMP_SYSTEM_AUDIO_HELPER",
			&["Foundation", "ScreenCaptureKit", "CoreGraphics", "CoreMedia", "AudioToolbox"],
			"13.0",
		);
		build_rust_helper(
			"src/desktop/macos/release_helper.rs",
			&["src/desktop/macos/release.rs", "src/desktop/macos/route.rs"],
			"omp_input_release",
			"omp-input-release",
			"OMP_INPUT_RELEASE_HELPER",
		);
		build_applefm_bridge();
	}
}

/// Locates the emnapi WASI archive when `EMNAPI_LINK_DIR` was not passed by the
/// caller (the napi-rs CLI normally sets it). The root and package-local
/// `node_modules/emnapi` installs are probed before `napi_build::setup()` reads
/// the variable.
fn ensure_emnapi_link_dir() {
	if env::var_os("EMNAPI_LINK_DIR").is_some() {
		return;
	}
	let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
	let target = env::var("TARGET").expect("TARGET should be set");
	let archive = if target.ends_with("-threads") {
		"libemnapi-napi-rs-mt.a"
	} else {
		"libemnapi-basic-napi-rs.a"
	};
	let mut candidates = Vec::with_capacity(4);
	for node_modules in ["../../node_modules", "../../packages/natives/node_modules"] {
		candidates.push(
			manifest
				.join(node_modules)
				.join("emnapi")
				.join("lib")
				.join(&target),
		);
		if target != "wasm32-wasip1" {
			candidates.push(
				manifest
					.join(node_modules)
					.join("emnapi")
					.join("lib")
					.join("wasm32-wasip1"),
			);
		}
	}
	for candidate in candidates {
		if candidate.join(archive).is_file() {
			// SAFETY: build scripts run single-threaded before napi_build reads
			// the variable synchronously.
			unsafe { env::set_var("EMNAPI_LINK_DIR", &candidate) };
			return;
		}
	}
}

/// The generated agent cursor files `desktop::cursor::art`'s tests compare with
/// the renderer.
fn name_cursor_art_files() {
	let root =
		PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR should be set"))
			.join("../..");
	for (var, file) in [
		(
			"OMP_CURSOR_ART_RELAY_JSON",
			"packages/browser-relay/extension/overlay/cursor-art.generated.json",
		),
		(
			"OMP_CURSOR_ART_TRAIL_JSON",
			"packages/browser-relay/test/fixtures/cursor-trail.generated.json",
		),
		(
			"OMP_CURSOR_ART_PALETTES_JSON",
			"packages/coding-agent/src/tools/cursor-palettes.generated.json",
		),
	] {
		let path = root.join(file);
		println!("cargo:rerun-if-changed={}", path.display());
		println!("cargo:rustc-env={var}={}", path.display());
	}
}

/// Builds the Apple Foundation Models bridge dylib through
/// `src/applefm/build-bridge.sh` (shared with Bazel) and exposes it to the
/// crate as `OMP_APPLEFM_BRIDGE` for embedding: `bridge.swift` when a Swift
/// 6.4+ / macOS 27 SDK toolchain exists and the target is Apple silicon,
/// otherwise an empty file (bridge not built). A set `OMP_APPLEFM_SWIFTC`
/// must be usable: it is never replaced by another toolchain or a stub.
///
/// Cargo reruns this only when the sources, the toolchain selection inputs, or
/// the selected compiler/SDK change; Swift module caches persist across builds
/// (see the script).
fn build_applefm_bridge() {
	let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR should be set"));
	let sources = Path::new("src/applefm");
	let script = sources.join("build-bridge.sh");
	for file in ["build-bridge.sh", "bridge.swift"] {
		println!("cargo:rerun-if-changed={}", sources.join(file).display());
	}
	for variable in [
		"OMP_APPLEFM_SWIFTC",
		"OMP_APPLEFM_DISABLE",
		"OMP_APPLEFM_MODULE_CACHE",
		"SDKROOT",
		"DEVELOPER_DIR",
	] {
		println!("cargo:rerun-if-env-changed={variable}");
	}
	// SDK installs and upgrades change which toolchain is detected. Watch files,
	// not directories: cargo scans directories recursively.
	let selected_sdk = Command::new("/usr/bin/xcrun")
		.args(["--sdk", "macosx", "--show-sdk-path"])
		.output()
		.ok()
		.and_then(|output| String::from_utf8(output.stdout).ok())
		.map(|path| PathBuf::from(path.trim()));
	for sdk in
		[Some(PathBuf::from("/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk")), selected_sdk]
			.into_iter()
			.flatten()
	{
		let settings = sdk.join("SDKSettings.plist");
		if settings.exists() {
			println!("cargo:rerun-if-changed={}", settings.display());
		}
	}

	let architecture = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
		Ok("aarch64") => "arm64",
		_ => "x86_64",
	};
	let toolchain = if architecture == "arm64" {
		detect_swift_toolchain(&script)
	} else {
		None
	};
	let library = out_dir.join("libomp_applefm.dylib");
	let mut command = Command::new("/bin/sh");
	command
		.arg(&script)
		.arg("build")
		.arg(&library)
		.arg(architecture);
	if let Some((swiftc, sdk)) = &toolchain {
		println!("cargo:rerun-if-changed={}", swiftc.display());
		println!("cargo:rerun-if-changed={}", sdk.join("SDKSettings.plist").display());
		// The shared script gives swiftc an absolute source filename.
		let source_map = format!("{}=.", env::current_dir().expect("crate directory").display());
		command
			.arg(swiftc)
			.arg(sdk)
			.arg("-file-prefix-map")
			.arg(&source_map)
			.arg("-debug-prefix-map")
			.arg(&source_map);
	} else if architecture == "arm64" && env::var("OMP_APPLEFM_DISABLE").as_deref() != Ok("1") {
		println!(
			"cargo:warning=no Swift 6.4+ toolchain with the macOS 27 SDK; Apple Foundation Models \
			 support is stubbed out"
		);
	}
	let result = command.output().unwrap_or_else(|error| {
		panic!("failed to run Apple Foundation Models bridge build: {error}")
	});
	assert!(
		result.status.success(),
		"Apple Foundation Models bridge build failed ({}):\nstdout:\n{}\nstderr:\n{}",
		result.status,
		String::from_utf8_lossy(&result.stdout),
		String::from_utf8_lossy(&result.stderr)
	);

	println!("cargo:rustc-env=OMP_APPLEFM_BRIDGE={}", library.display());
}

/// Returns `(swiftc, sdk)` for the first toolchain `build-bridge.sh detect`
/// accepts; panics with its message when it rejects an explicit compiler.
fn detect_swift_toolchain(script: &Path) -> Option<(PathBuf, PathBuf)> {
	let output = Command::new("/bin/sh")
		.arg(script)
		.arg("detect")
		.output()
		.unwrap_or_else(|error| {
			panic!("failed to run Apple Foundation Models toolchain detection: {error}")
		});
	assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr).trim_end());
	let line = String::from_utf8(output.stdout).ok()?;
	let mut fields = line.trim_end().split('\t');
	let swiftc = PathBuf::from(fields.next().filter(|field| !field.is_empty())?);
	let sdk = PathBuf::from(fields.next()?);
	Some((swiftc, sdk))
}

fn build_oauth_callback_helper() {
	let target_os = env::var("CARGO_CFG_TARGET_OS").expect("CARGO_CFG_TARGET_OS should be set");
	if target_os == "macos" {
		build_darwin_oauth_callback_helper();
	} else {
		build_oauth_callback_relay(&target_os);
	}
}

fn build_oauth_callback_relay(target_os: &str) {
	let mut name = String::from("omp-oauth-callback-relay");
	if target_os == "windows" {
		name.push_str(".exe");
	}
	build_rust_helper(
		"src/oauth_callback/relay.rs",
		&["src/oauth_callback/publication.rs"],
		"omp_oauth_callback_relay",
		&name,
		"OMP_OAUTH_RELAY_BINARY",
	);
}

/// Compiles the standalone binary rooted at `root` (with the modules it
/// includes, `sources`) for the target with rustc directly, and exposes it to
/// the crate as `embed_variable` for embedding.
fn build_rust_helper(
	root: &str,
	sources: &[&str],
	crate_name: &str,
	name: &str,
	embed_variable: &str,
) {
	let target_os = env::var("CARGO_CFG_TARGET_OS").expect("CARGO_CFG_TARGET_OS should be set");
	let target = env::var("TARGET").expect("TARGET should be set");
	let rustc = env::var_os("RUSTC").unwrap_or_else(|| OsString::from("rustc"));
	let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR should be set")).join(name);

	for source in std::iter::once(root).chain(sources.iter().copied()) {
		println!("cargo:rerun-if-changed={source}");
	}
	println!("cargo:rerun-if-env-changed=RUSTC_LINKER");
	let target_linker_variable =
		format!("CARGO_TARGET_{}_LINKER", target.replace(['-', '.'], "_").to_ascii_uppercase());
	println!("cargo:rerun-if-env-changed={target_linker_variable}");

	let mut command = Command::new(rustc);
	command
		.arg("--remap-path-prefix")
		.arg(format!("{}=.", env::current_dir().expect("crate directory").display()))
		.arg("--crate-name")
		.arg(crate_name)
		.arg("--crate-type=bin")
		.arg("--edition=2024")
		.arg("--target")
		.arg(&target)
		.arg("-Copt-level=z")
		.arg("-Ccodegen-units=1")
		.arg("-Cpanic=abort")
		.arg("-Cstrip=symbols")
		.arg(root)
		.arg("-o")
		.arg(&output);

	if let Some(encoded_flags) = env::var_os("CARGO_ENCODED_RUSTFLAGS") {
		for flag in encoded_flags
			.to_string_lossy()
			.split('\u{1f}')
			.filter(|flag| !flag.is_empty())
		{
			command.arg(flag);
		}
	}
	if let Some(linker) = target_linker(&target) {
		let mut linker_argument = OsString::from("linker=");
		linker_argument.push(linker);
		command.arg("-C").arg(linker_argument);
	}
	if target_os == "windows" {
		command.arg("-Ctarget-feature=+crt-static");
	}
	if target_os == "macos" {
		// Linkers sign arm64 ad hoc by default but not x86_64.
		command.arg("-Clink-arg=-Wl,-adhoc_codesign");
	}

	let result = command
		.output()
		.unwrap_or_else(|error| panic!("failed to invoke rustc for {name}: {error}"));
	assert!(
		result.status.success(),
		"failed to build {name} for {target} ({}):\nstdout:\n{}\nstderr:\n{}",
		result.status,
		String::from_utf8_lossy(&result.stdout),
		String::from_utf8_lossy(&result.stderr)
	);
	println!("cargo:rustc-env={embed_variable}={}", output.display());
}

#[path = "src/oauth_callback/darwin_compiler.rs"]
mod darwin_compiler;

fn build_darwin_oauth_callback_helper() {
	build_darwin_native_helper(
		"src/oauth_callback/darwin-helper.m",
		"omp-oauth-callback-darwin-helper",
		"OMP_OAUTH_DARWIN_HELPER",
		&["AppKit"],
		"12.0",
	);
}

fn build_darwin_native_helper(
	source: &str,
	name: &str,
	embed_variable: &str,
	frameworks: &[&str],
	minimum_macos: &str,
) {
	let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR should be set")).join(name);
	let architecture = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
		Ok("aarch64") => "arm64",
		Ok("x86_64") => "x86_64",
		Ok(architecture) => panic!("unsupported macOS helper architecture: {architecture}"),
		Err(error) => panic!("CARGO_CFG_TARGET_ARCH should be set: {error}"),
	};
	println!("cargo:rerun-if-changed={source}");
	println!("cargo:rerun-if-changed=src/oauth_callback/darwin_compiler.rs");
	println!("cargo:rerun-if-env-changed=CC");
	println!("cargo:rerun-if-env-changed=SDKROOT");
	println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");

	let mut command = darwin_compiler::darwin_compiler_command(env::var_os("CC").as_deref());
	if let Some(sdk_root) = darwin_compiler::darwin_sdk_root(env::var_os("SDKROOT").as_deref()) {
		command.arg("-isysroot").arg(sdk_root);
	}
	command
		.args([
			"-x",
			"objective-c",
			"-fobjc-arc",
			"-fblocks",
			"-fno-ident",
			"-fdebug-compilation-dir=.",
			"-Os",
			"-arch",
			architecture,
			"-Wl,-dead_strip",
			"-Wl,-adhoc_codesign",
		])
		.arg(format!("-mmacosx-version-min={minimum_macos}"));
	for framework in frameworks {
		command.arg("-framework").arg(framework);
	}
	let result = command
		.arg(source)
		.arg("-o")
		.arg(&output)
		.output()
		.unwrap_or_else(|error| panic!("failed to invoke clang for {name}: {error}"));
	assert!(
		result.status.success(),
		"failed to build macOS {name} ({}):\nstdout:\n{}\nstderr:\n{}",
		result.status,
		String::from_utf8_lossy(&result.stdout),
		String::from_utf8_lossy(&result.stderr)
	);
	println!("cargo:rustc-env={embed_variable}={}", output.display());
}

fn target_linker(target: &str) -> Option<OsString> {
	let target_key = target.replace(['-', '.'], "_").to_ascii_uppercase();
	env::var_os(format!("CARGO_TARGET_{target_key}_LINKER")).or_else(|| env::var_os("RUSTC_LINKER"))
}
