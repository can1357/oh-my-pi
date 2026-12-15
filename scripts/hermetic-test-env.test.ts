import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const CLI = path.join(import.meta.dir, "hermetic-test-env.ts");

// What a test process started through the CLI sees: its home, its contents, and the env it was handed.
const PROBE = `
	const fs = require("node:fs");
	const os = require("node:os");
	const home = os.homedir();
	process.stdout.write(JSON.stringify({ home, homeEntries: fs.readdirSync(home), env: process.env }));
	process.exit(Number(process.env.PROBE_EXIT ?? 0));
`;

describe("hermetic-test-env CLI", () => {
	let operatorHome: string;
	let operatorEnv: Record<string, string>;

	beforeEach(async () => {
		operatorHome = await fs.mkdtemp(path.join(os.tmpdir(), "hermetic-operator-home-"));
		await Bun.write(path.join(operatorHome, ".omp/agent/mcp.json"), '{"mcpServers":{"operator":{"command":"x"}}}');
		// An operator shell inside an omp session: live agent dir, daemon, session and touch socket, XDG overrides, a key.
		operatorEnv = {
			PATH: Bun.env.PATH ?? "",
			HOME: operatorHome,
			PI_CODING_AGENT_DIR: path.join(operatorHome, ".omp/agent"),
			OMP_DAEMON_DIR: path.join(operatorHome, "daemon"),
			PI_SESSION_FILE: path.join(operatorHome, "session.jsonl"),
			PI_TOUCH_SOCK: path.join(operatorHome, "touch.sock"),
			XDG_DATA_HOME: path.join(operatorHome, ".local/share"),
			ANTHROPIC_API_KEY: "sk-operator",
			UNRELATED: "kept",
		};
	});

	afterEach(async () => {
		await fs.rm(operatorHome, { recursive: true, force: true });
	});

	async function runProbe(extraEnv: Record<string, string> = {}) {
		const child = Bun.spawn([process.execPath, CLI, process.execPath, "-e", PROBE], {
			env: { ...operatorEnv, ...extraEnv },
			stdout: "pipe",
			stderr: "inherit",
		});
		const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
		return {
			exitCode,
			seen: JSON.parse(stdout) as { home: string; homeEntries: string[]; env: Record<string, string> },
		};
	}

	it("runs the command in a fresh empty HOME without the operator's omp state or credentials", async () => {
		const { exitCode, seen } = await runProbe();

		expect(exitCode).toBe(0);
		expect(seen.home).not.toBe(operatorHome);
		expect(seen.homeEntries).toEqual([]);
		expect(seen.env.HOME).toBe(seen.home);
		for (const key of [
			"PI_CODING_AGENT_DIR",
			"OMP_DAEMON_DIR",
			"PI_SESSION_FILE",
			"PI_TOUCH_SOCK",
			"XDG_DATA_HOME",
			"ANTHROPIC_API_KEY",
		]) {
			expect(seen.env[key]).toBeUndefined();
		}
		expect(seen.env.UNRELATED).toBe("kept");
		expect(seen.env.PI_TEST_RUNTIME).toBe("1");
		// Toolchains stay where the operator installed them.
		expect(seen.env.CARGO_HOME).toBe(path.join(operatorHome, ".cargo"));
		expect(seen.env.RUSTUP_HOME).toBe(path.join(operatorHome, ".rustup"));
	});

	it("exits with the command's code and removes the HOME it made", async () => {
		const { exitCode, seen } = await runProbe({ PROBE_EXIT: "3" });

		expect(exitCode).toBe(3);
		expect(await fs.exists(seen.home)).toBe(false);
	});
});
