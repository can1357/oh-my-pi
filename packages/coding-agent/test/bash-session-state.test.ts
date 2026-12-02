/**
 * The bash tool's persistent shell: state set by one call is visible to the next through the default
 * auto-background path, including after backgrounded and non-zero calls (native side pinned in
 * `crates/shell` `exit_and_errexit_keep_session_state`).
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import { releaseShellSessions } from "../src/exec/bash-executor";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";

let tmp: TempDir;
let cwd: string;
let manager: AsyncJobManager;

beforeEach(() => {
	tmp = TempDir.createSync("@omp-bash-session-state-");
	cwd = tmp.path();
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose();
	releaseShellSessions(cwd);
	await tmp.remove();
});

const posixIt = it.skipIf(process.platform === "win32");

function bashTool(settings: Record<string, unknown> = {}, overrides: Partial<ToolSession> = {}): BashTool {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated(settings),
		...overrides,
	};
	return new BashTool(session);
}

async function run(tool: BashTool, command: string) {
	const result = await tool.execute("bash-session-state", { command });
	const text = result.content.find(block => block.type === "text")?.text ?? "";
	return { text, async: result.details?.async };
}

it.each([
	{ managed: false, settings: { "bash.autoBackground.enabled": false } },
	{ managed: true, settings: { "bash.autoBackground.enabled": true } },
])("does not stream or return a run trace when visualization is disabled (managed: $managed)", async ({ settings }) => {
	const tool = bashTool({ ...settings, "display.shellVisualization": false });
	const traces: unknown[] = [];
	const result = await tool.execute("trace-disabled", { command: "printf 'plain output\\n'" }, undefined, update =>
		traces.push(update.details?.trace),
	);
	expect(traces.length).toBeGreaterThan(0);
	expect(traces.filter(Boolean)).toEqual([]);
	expect(result.details?.trace).toBeUndefined();
	expect(result.content.find(block => block.type === "text")?.text).toContain("plain output");
});

posixIt("keeps variables and functions set by one call for the next call", async () => {
	const tool = bashTool();
	await run(tool, "PI_STATE_VAR=kept; pi_state_fn() { printf 'called %s' \"$1\"; }");
	expect((await run(tool, 'printf "%s " "$PI_STATE_VAR"; pi_state_fn twice')).text).toBe("kept called twice");
});

posixIt("keeps state and options after a call that exits non-zero", async () => {
	const tool = bashTool();
	await run(tool, "set -uo pipefail; PI_STATE_VAR=kept");
	expect((await run(tool, "false")).text).toContain("[exit code 1]");
	expect((await run(tool, 'printf "%s %s" "$PI_STATE_VAR" "$-"')).text).toMatch(/^kept \S*u\S*$/);
});

posixIt(
	"carries what calls overlapping a backgrounded one set back into the session shell",
	async () => {
		const tool = bashTool({ "bash.autoBackground.thresholdMs": 100 });
		await run(tool, "PI_STATE_VAR=kept; PI_BOTH_VAR=before");
		expect((await run(tool, "PI_BOTH_VAR=owner; sleep 2")).async?.state).toBe("running");

		const overlapping = await run(
			tool,
			'printf "[%s]" "$PI_STATE_VAR"; PI_STATE_VAR=carried; PI_BOTH_VAR=fork; pi_fork_fn() { printf fn; }',
		);
		expect(overlapping.text).toBe("[kept]");
		// The next overlapping call sees it before the backgrounded one ends.
		expect((await run(tool, 'printf "%s:" "$PI_STATE_VAR"; pi_fork_fn')).text).toBe("carried:fn");

		await manager.waitForAll();
		// The backgrounded call ended last, so its own state lands and it keeps the name both set.
		expect((await run(tool, 'printf "%s %s:" "$PI_STATE_VAR" "$PI_BOTH_VAR"; pi_fork_fn')).text).toBe(
			"carried owner:fn",
		);
	},
	10_000,
);

posixIt(
	"keeps background jobs an overlapping call starts alive and says they stay in its copy",
	async () => {
		const tool = bashTool({ "bash.autoBackground.thresholdMs": 100 });
		expect((await run(tool, "sleep 2")).async?.state).toBe("running");

		const overlapping = await run(tool, "/bin/sleep 30 & printf %s $!");
		expect(overlapping.text).toContain("[jobs invisible to later calls]");
		const pid = Number.parseInt(overlapping.text, 10);
		try {
			Bun.gc(true);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			process.kill(pid, "SIGKILL");
		}
		await manager.waitForAll();
	},
	10_000,
);

posixIt(
	"runs a call in the shell of the session it started in when the session changes first",
	async () => {
		const [first, second] = [`${cwd}:first`, `${cwd}:second`];
		let sessionId = first;
		const tool = bashTool({}, { getSessionId: () => sessionId });
		try {
			const pending = run(tool, "PI_STATE_VAR=from-first");
			// The session changes after the call started but before its shell runs.
			sessionId = second;
			await pending;

			expect((await run(tool, 'printf "[%s]" "$PI_STATE_VAR"')).text).toBe("[]");
			// The left session's shell was dropped when that call finished.
			sessionId = first;
			expect((await run(tool, 'printf "[%s]" "$PI_STATE_VAR"')).text).toBe("[]");
		} finally {
			releaseShellSessions(first);
			releaseShellSessions(second);
		}
	},
	10_000,
);
