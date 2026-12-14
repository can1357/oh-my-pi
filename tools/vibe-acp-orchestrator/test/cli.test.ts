/**
 * End-to-end CLI runs against a fake `vibe-acp` executable: stdio transport,
 * structured stdout, usage errors, and timeout teardown of the agent's tree.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { makeWorkspace, type Workspace } from "./helpers";

const CLI = path.join(import.meta.dir, "..", "cli.ts");
const FIXTURE = path.join(import.meta.dir, "fixtures", "fake-vibe-acp.ts");

let ws: Workspace;
let agent: string;
beforeEach(async () => {
	ws = await makeWorkspace();
	await fs.mkdir(path.join(ws.base, "bin"));
	agent = path.join(ws.base, "bin", "vibe-acp");
	await fs.writeFile(agent, `#!/bin/sh\nexec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
});
afterEach(() => ws.cleanup());

async function cli(args: string[], env: Record<string, string> = {}) {
	const child = Bun.spawn([process.execPath, CLI, "--agent", agent, "--allowed-root", ws.root, ...args], {
		cwd: ws.root,
		env: { PATH: process.env.PATH ?? "", HOME: ws.base, ...env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, code };
}

/** Running (not exited, not a zombie awaiting its reaper). */
function alive(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
	} catch {
		return false;
	}
}

describe("cli", () => {
	it("prints one JSON result line and keeps verbose stderr to status lines", async () => {
		const logFile = path.join(ws.base, "fake-log.json");
		const { stdout, stderr, code } = await cli(["--prompt", "hi", "--verbose"], {
			FAKE_VIBE_MODE: "script",
			FAKE_VIBE_LOG: logFile,
		});
		expect(code).toBe(0);
		const lines = stdout.trim().split("\n");
		expect(lines).toHaveLength(1);
		const result = JSON.parse(lines[0]);
		expect(result).toMatchObject({
			ok: true,
			stopReason: "end_turn",
			text: "hello done",
			model: { status: "set", current: "deepseek-v4-1-flash-1017" },
			agentExitCode: 0,
		});
		for (const line of stderr.trim().split("\n")) expect(line).toStartWith("[vibe-acp] ");
		expect(stderr).toContain("permission reject_once kind=execute");
		const log = JSON.parse(await fs.readFile(logFile, "utf8"));
		expect(log).toMatchObject({ cwd: ws.root, closed: true, permissions: { "t-exec": "reject_once" } });
	});

	it("rejects a non-vibe-acp agent and a cwd outside the allowed root before spawning", async () => {
		const other = path.join(ws.base, "bin", "other-agent");
		await fs.copyFile(agent, other);
		const wrongAgent = Bun.spawnSync([
			process.execPath,
			CLI,
			"--agent",
			other,
			"--allowed-root",
			ws.root,
			"--prompt",
			"x",
		]);
		expect(wrongAgent.exitCode).toBe(2);
		expect(wrongAgent.stdout.toString()).toBe("");
		const outside = await cli(["--cwd", ws.outside, "--prompt", "x"]);
		expect(outside.code).toBe(2);
		expect(outside.stdout).toBe("");
		expect(outside.stderr.trim()).toBe("error: session cwd is outside the allowed root");
	});

	// Real clock on purpose: the CLI's own timeout must fire and tear down a live process tree.
	it("times out, kills the agent tree including a grandchild in its own session, exits 124", async () => {
		const pidFile = path.join(ws.base, "pids");
		const { stdout, code } = await cli(["--prompt", "hang", "--timeout-ms", "1500"], {
			FAKE_VIBE_MODE: "hang",
			FAKE_VIBE_PIDFILE: pidFile,
		});
		expect(code).toBe(124);
		expect(JSON.parse(stdout)).toMatchObject({ ok: false, timedOut: true });
		const pids = (await fs.readFile(pidFile, "utf8")).split(" ").map(Number);
		expect(pids).toHaveLength(2);
		for (const pid of pids) expect(alive(pid)).toBe(false);
	});
});
