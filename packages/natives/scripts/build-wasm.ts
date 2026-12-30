/**
 * Build the WebAssembly (`wasm32-wasip1`) flavor of `@oh-my-pi/pi-natives`
 * and install it as `native/pi_natives.wasm32-wasip1.wasm`.
 *
 * Usage:
 *   bun --cwd=packages/natives run build:wasm [--profile <name>] [--no-opt]
 *
 * `OMP_WASM_CARGO_PROFILE` selects the cargo profile (default `release`).
 */
import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { stampNativeVersion } from "../../../scripts/stamp-native-version";
import packageJson from "../package.json" with { type: "json" };

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const CRATE_MANIFEST = path.join(REPO_ROOT, "crates/natives/Cargo.toml");
const NATIVE_DIR = path.resolve(import.meta.dir, "../native");
const OUTPUT_PATH = path.join(NATIVE_DIR, "pi_natives.wasm32-wasip1.wasm");
const TARGET = "wasm32-wasip1";

interface BuildOptions {
	profile: string;
	optimize: boolean;
}

function parseArgs(argv: string[]): BuildOptions {
	let profile = process.env.OMP_WASM_CARGO_PROFILE?.trim() || "release";
	let optimize = true;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			console.log(
				"Usage: bun --cwd=packages/natives run build:wasm [--profile <name>] [--no-opt]\n" +
					"  --profile <name>  Cargo profile (default: release; env OMP_WASM_CARGO_PROFILE)\n" +
					"  --no-opt          Skip wasm-opt -O2 even when wasm-opt is on PATH",
			);
			process.exit(0);
		}
		if (arg === "--no-opt") {
			optimize = false;
			continue;
		}
		if (arg === "--profile") {
			const value = argv[++i];
			if (!value) throw new Error("--profile requires a value");
			profile = value;
			continue;
		}
		if (arg.startsWith("--profile=")) {
			profile = arg.slice("--profile=".length);
			continue;
		}
		throw new Error(`Unknown build:wasm argument: ${arg}`);
	}
	return { profile, optimize };
}

function ensureTargetInstalled(): void {
	const result = childProcess.spawnSync("rustup", ["target", "list", "--installed"], {
		encoding: "utf8",
	});
	const installed = (result.stdout ?? "")
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	if (result.error || result.status !== 0 || !installed.includes(TARGET)) {
		throw new Error(`Rust target ${TARGET} is not installed. Install it with:\n  rustup target add ${TARGET}`);
	}
}

async function ensureEmnapiLinkDir(): Promise<void> {
	if (process.env.EMNAPI_LINK_DIR) return;
	const archive = "libemnapi-basic-napi-rs.a";
	const candidates = [
		path.join(REPO_ROOT, "node_modules/emnapi/lib", TARGET, archive),
		path.join(REPO_ROOT, "packages/natives/node_modules/emnapi/lib", TARGET, archive),
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return;
		} catch {
			// Try the next workspace node_modules location.
		}
	}
	throw new Error(
		`Missing emnapi WASI archive (${archive}). Install the \`emnapi\` package ` +
			"(e.g. `bun add --cwd=packages/natives emnapi`) or set EMNAPI_LINK_DIR to a directory containing it.",
	);
}

function cargoProfileDir(profile: string): string {
	if (profile === "dev") return "debug";
	return profile;
}

async function resolveBuiltWasm(profile: string): Promise<string> {
	const targetRoot = process.env.CARGO_TARGET_DIR
		? path.resolve(process.env.CARGO_TARGET_DIR)
		: path.join(REPO_ROOT, "target");
	const profileDir = cargoProfileDir(profile);
	const candidates = [
		path.join(targetRoot, TARGET, profileDir, "pi_natives.wasm"),
		path.join(targetRoot, TARGET, profileDir, "pi_natives.wasm32-wasip1.wasm"),
		path.join(REPO_ROOT, "crates/natives/target", TARGET, profileDir, "pi_natives.wasm"),
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return candidate;
		} catch {
			// Try the next known cargo output layout.
		}
	}
	throw new Error(
		`cargo build succeeded but no WebAssembly artifact was found. Looked in:\n  ${candidates.join("\n  ")}`,
	);
}

async function main(): Promise<void> {
	const { profile, optimize } = parseArgs(process.argv.slice(2));
	ensureTargetInstalled();
	await ensureEmnapiLinkDir();

	console.log(`Building ${TARGET} (${profile}) with package-local feature resolution...`);
	const cargo = childProcess.spawnSync(
		"cargo",
		[
			"build",
			"--manifest-path",
			CRATE_MANIFEST,
			"--target",
			TARGET,
			"--config",
			'resolver.feature-unification="package"',
			"--profile",
			profile,
		],
		{ cwd: REPO_ROOT, stdio: "inherit" },
	);
	if (cargo.error) throw cargo.error;
	if (cargo.status !== 0) {
		throw new Error(`cargo build for ${TARGET} failed with exit code ${cargo.status ?? "unknown"}`);
	}

	const builtPath = await resolveBuiltWasm(profile);

	await fs.mkdir(NATIVE_DIR, { recursive: true });
	await fs.copyFile(builtPath, OUTPUT_PATH);

	if (optimize) {
		const probe = childProcess.spawnSync("wasm-opt", ["--version"], { encoding: "utf8" });
		if (!probe.error && probe.status === 0) {
			const optimizedPath = `${OUTPUT_PATH}.opt.${process.pid}.wasm`;
			const opt = childProcess.spawnSync(
				"wasm-opt",
				[
					"-O2",
					"--enable-bulk-memory",
					"--enable-bulk-memory-opt",
					"--enable-nontrapping-float-to-int",
					"--enable-sign-ext",
					"--enable-mutable-globals",
					"--enable-reference-types",
					"--enable-multivalue",
					OUTPUT_PATH,
					"-o",
					optimizedPath,
				],
				{
					stdio: "inherit",
				},
			);
			if (opt.error) {
				await fs.rm(optimizedPath, { force: true });
				throw opt.error;
			}
			if (opt.status !== 0) {
				await fs.rm(optimizedPath, { force: true });
				throw new Error(`wasm-opt -O2 failed with exit code ${opt.status ?? "unknown"}`);
			}
			await fs.rename(optimizedPath, OUTPUT_PATH);
			console.log("Optimized with wasm-opt -O2");
		} else {
			console.log("wasm-opt not found on PATH; shipping unoptimized WebAssembly");
		}
	}

	await stampNativeVersion(OUTPUT_PATH, packageJson.version);

	const stat = await fs.stat(OUTPUT_PATH);
	const mib = (stat.size / (1024 * 1024)).toFixed(2);
	console.log(`Wrote ${path.relative(REPO_ROOT, OUTPUT_PATH)} (${stat.size} bytes, ${mib} MiB)`);
}

if (import.meta.main) {
	await main();
}
