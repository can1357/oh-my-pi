/**
 * The bash tool's persistent shell: state set by one call is visible to the next through the default
 * auto-background path, including after backgrounded and non-zero calls (native side pinned in
 * `crates/shell` `exit_and_errexit_keep_session_state`).
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import type { AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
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
	tmp = TempDir.createSync("omp-bash-session-state-");
	cwd = tmp.path();
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	await manager.dispose();
	releaseShellSessions(cwd);
	await tmp.remove();
});

const posixIt = it.skipIf(process.platform === "win32");

interface HeldCommand {
	command: string;
	started: () => Promise<void>;
	release: () => Promise<void>;
}

/**
 * A command that holds the session shell until {@link HeldCommand.release} is called, so the overlap does not
 * depend on how long the calls in between take. {@link HeldCommand.started} resolves once the command runs, after
 * `prefix`, and so has the shell.
 */
function heldCommand(prefix = ""): HeldCommand {
	const marker = `${cwd}/held-call-runs`;
	const gate = `${cwd}/release-held-call`;
	return {
		command: `${prefix}: > '${marker}'; while [ ! -e '${gate}' ]; do sleep 0.02; done`,
		started: async () => {
			while (!(await Bun.file(marker).exists())) await Bun.sleep(5);
		},
		release: async () => {
			await Bun.write(gate, "");
		},
	};
}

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

async function run(tool: BashTool, command: string, context?: AgentToolContext) {
	const result = await tool.execute("bash-session-state", { command }, undefined, undefined, context);
	const text = result.content.find(block => block.type === "text")?.text ?? "";
	return { text, async: result.details?.async, jobs: result.details?.backgroundJobs };
}

/**
 * Runs `held` and steers its call to the background once the command has the session shell: a call that takes the
 * shell first overlaps nothing. A timeout short enough to background the call would also end the command, and with
 * it the overlap, before a slow next call starts.
 */
async function runHeld(tool: BashTool, held: HeldCommand) {
	const steering = new AbortController();
	const toolCall: ToolCallContext = {
		batchId: "batch-1",
		index: 0,
		total: 1,
		toolCalls: [{ id: "bash-session-state", name: "bash" }],
		steeringSignal: steering.signal,
	};
	const call = run(tool, held.command, { toolCall } as AgentToolContext);
	await held.started();
	steering.abort();
	return call;
}

it.each([false, true])(
	"does not stream or return a run trace when visualization is disabled (managed: %s)",
	async managed => {
		const tool = bashTool(
			{ "display.shellVisualization": false },
			{ asyncJobManager: managed ? manager : undefined },
		);
		const traces: unknown[] = [];
		const result = await tool.execute("trace-disabled", { command: "printf 'plain output\\n'" }, undefined, update =>
			traces.push(update.details?.trace),
		);
		expect(traces.length).toBeGreaterThan(0);
		expect(traces.filter(Boolean)).toEqual([]);
		expect(result.details?.trace).toBeUndefined();
		expect(result.content.find(block => block.type === "text")?.text).toContain("plain output");
	},
);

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
		// Only the held call is steered to the background; the rest run under the default threshold, far
		// beyond the test's own budget, so load never backgrounds them.
		const tool = bashTool();
		await run(tool, "PI_STATE_VAR=kept; PI_BOTH_VAR=before");
		const held = heldCommand("PI_BOTH_VAR=owner; ");
		expect((await runHeld(tool, held)).async?.state).toBe("running");

		const overlapping = await run(
			tool,
			'printf "[%s]" "$PI_STATE_VAR"; PI_STATE_VAR=carried; PI_BOTH_VAR=fork; pi_fork_fn() { printf fn; }',
		);
		expect(overlapping.text).toBe("[kept]");
		// The next overlapping call sees it before the backgrounded one ends.
		expect((await run(tool, 'printf "%s:" "$PI_STATE_VAR"; pi_fork_fn')).text).toBe("carried:fn");

		await held.release();
		await manager.waitForAll();
		// The backgrounded call ended last, so its own state lands and it keeps the name both set.
		expect((await run(tool, 'printf "%s %s:" "$PI_STATE_VAR" "$PI_BOTH_VAR"; pi_fork_fn')).text).toBe(
			"carried owner:fn",
		);
	},
	10_000,
);

posixIt(
	"keeps an overlapping call’s background job alive and independently addressable",
	async () => {
		const held = heldCommand();
		expect((await runHeld(bashTool(), held)).async?.state).toBe("running");

		const overlapping = await run(bashTool(), "/bin/sleep 30 & printf %s $!");
		const job = overlapping.jobs?.[0];
		if (!job) throw new Error("expected a job from the fork");
		expect(overlapping.text).toContain(`proc://${job.id}`);
		// `$!` carries back into the session shell, the job does not: the result says so below the listing.
		expect(overlapping.text).toMatch(/proc:\/\/[^]*\n\[jobs invisible to later bash calls/);
		const pid = Number.parseInt(overlapping.text, 10);
		try {
			Bun.gc(true);
			expect(() => process.kill(pid, 0)).not.toThrow();
		} finally {
			manager.cancel(job.id);
			await held.release();
		}
		await manager.waitForAll();
	},
	10_000,
);

posixIt(
	"says nothing about job visibility when the session's own shell started the job",
	async () => {
		const tool = bashTool();
		const started = await run(tool, "/bin/sleep 30 & PI_STATE_PID=$!");
		const job = started.jobs?.[0];
		if (!job) throw new Error("expected a published job");
		try {
			expect(started.text).toContain(`proc://${job.id}`);
			expect(started.text).not.toContain("invisible");
			expect((await run(tool, 'jobs -p | grep -cx "$PI_STATE_PID"')).text).toContain("1");
		} finally {
			manager.cancel(job.id);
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
