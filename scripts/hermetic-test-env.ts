#!/usr/bin/env bun
/**
 * The environment test processes run in. A run started from a developer shell or from inside an omp session must never
 * read that operator's omp state, or tests attach to their real MCP servers, daemon, sessions and credentials:
 * - HOME is a fresh, empty temporary directory, so the default agent dir, the daemon dir, and every tool config omp
 *   discovers under `~` (Claude, Codex, Cursor, …) resolve inside it;
 * - every `PI_*` / `OMP_*` variable is dropped (`PI_CODING_AGENT_DIR`, `OMP_DAEMON_DIR`, `PI_SESSION_FILE`,
 *   `PI_TOUCH_SOCK`, … point at live state; CI sets none of them);
 * - XDG base-dir overrides are dropped (omp honors `$XDG_*_HOME/omp` ahead of HOME);
 * - credentials are dropped (see isCredentialEnvVar).
 *
 * CLI: `bun scripts/hermetic-test-env.ts <command> [args...]` runs one command that way, removes its HOME afterwards,
 * and exits with the command's code.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

type Env = Record<string, string | undefined>;

// Self-hosted runners may carry cloud credentials (`AWS_*`) in their
// environment, GitHub Actions injects `GITHUB_TOKEN`,
// and a host may carry provider API keys. Any of these make env-sensitive code
// non-deterministic in tests — e.g. leaked AWS creds make `amazon-bedrock` look
// authenticated and win the provider startup fallback over `anthropic`.
const CREDENTIAL_ENV_PREFIXES = ["AWS_", "GOOGLE_CLOUD_"];
const CREDENTIAL_ENV_NAMES: Record<string, true> = {
	GITHUB_TOKEN: true,
	GH_TOKEN: true,
	COPILOT_GITHUB_TOKEN: true,
	GOOGLE_APPLICATION_CREDENTIALS: true,
	ANTHROPIC_OAUTH_TOKEN: true,
	XAI_OAUTH_TOKEN: true,
};

const XDG_BASE_DIR_VARS: Record<string, true> = {
	XDG_CONFIG_HOME: true,
	XDG_DATA_HOME: true,
	XDG_STATE_HOME: true,
	XDG_CACHE_HOME: true,
};

// Toolchains installed under the operator's HOME by default (rustup's cargo shims, bun's cache): pinned to the
// operator's directories so a test, or the Rust task, still finds them once HOME moves.
const TOOLCHAIN_HOME_VARS: Record<string, string> = {
	CARGO_HOME: ".cargo",
	RUSTUP_HOME: ".rustup",
	BUN_INSTALL: ".bun",
};

function isCredentialEnvVar(key: string): boolean {
	if (CREDENTIAL_ENV_NAMES[key]) return true;
	if (CREDENTIAL_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) return true;
	// Any provider credential, e.g. ANTHROPIC_API_KEY / XAI_OAUTH_TOKEN / bedrock bearer.
	return /_(API_KEY|OAUTH_TOKEN)$/.test(key) || key.includes("BEARER_TOKEN");
}

/** `parent` without the operator's omp state and credentials, with `home` as HOME and the test-runtime marker set. */
export function hermeticTestEnv(parent: Env, home: string): Env {
	const env: Env = {};
	for (const [key, value] of Object.entries(parent)) {
		const operatorVar = key.startsWith("PI_") || key.startsWith("OMP_") || XDG_BASE_DIR_VARS[key];
		if (!operatorVar && !isCredentialEnvVar(key)) env[key] = value;
	}
	const operatorHome = parent.HOME ?? os.homedir();
	for (const [key, dir] of Object.entries(TOOLCHAIN_HOME_VARS)) {
		env[key] = parent[key] ?? path.join(operatorHome, dir);
	}
	env.HOME = home;
	if (process.platform === "win32") env.USERPROFILE = home;
	env.PI_TEST_RUNTIME = "1";
	return env;
}

/** A fresh, empty HOME for one test process; disposing it removes it. */
export interface TestHome extends AsyncDisposable {
	readonly path: string;
}

export async function createTestHome(): Promise<TestHome> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-test-home-"));
	return {
		path: dir,
		[Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }),
	};
}

if (import.meta.main) {
	const command = process.argv.slice(2);
	if (command.length === 0) {
		process.stderr.write("usage: bun scripts/hermetic-test-env.ts <command> [args...]\n");
		process.exit(2);
	}
	await using home = await createTestHome();
	const child = Bun.spawn(command, {
		env: hermeticTestEnv(Bun.env, home.path),
		stdio: ["inherit", "inherit", "inherit"],
	});
	process.exitCode = await child.exited;
}
