import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

// End-to-end --wait-async guard + wake (#22872): the fixture launches through
// runRootCommand(parseArgs(...)) with an injected createAgentSession, so the
// launch guard's `waitShellJobs` is observed, not assumed. The mock answers
// WOKE_AFTER_JOB only when the context carries the session's "async-result"
// wake message, so a pass proves the finished shell job actually woke the
// model — the signal holdsRun/computeOwnerWake unit assertions cannot observe.
//
// Note: this deliberately does not use RpcClient.waitForSettled/getState after
// the prompt. In this fixture get_state fails with "JSON.stringify cannot
// serialize cyclic structures" once a turn has run (observed 2026-12, both
// with and without --wait-async; a pre-prompt get_state succeeds), which makes
// waitForSettled throw — so settling is observed via agent_end counts instead.
async function runCase(extraArgs: string[]) {
	using dir = TempDir.createSync("omp-rpc-wait-async-");
	const directory = dir.path();
	const client = new RpcClient({
		command: agentArgs => [
			process.execPath,
			path.join(import.meta.dir, "..", "fixtures", "wait-async-rpc-agent.ts"),
			directory,
			...agentArgs,
			...extraArgs,
		],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	const agentEnds: string[] = [];
	const offEvent = client.onEvent(event => {
		if (event.type === "agent_end") agentEnds.push(JSON.stringify(event).slice(0, 200));
	});
	try {
		await client.start();
		await client.promptAndWait("run the job");
		// Without the wake the first agent_end is the end; with it, a second
		// agent_start/agent_end pair follows when the job completes. The job
		// is gated on the fixture observing the first loop end, so completion
		// lands at idle however long the first loop took — no timing assumption.
		// Poll for the wake turn, then settle briefly so a late passive
		// delivery would also be caught.
		const deadline = Date.now() + 8_000;
		while (agentEnds.length < 2 && Date.now() < deadline) await Bun.sleep(200);
		await Bun.sleep(500);
		const capture = JSON.parse(await fs.readFile(path.join(directory, "wait-async-capture.json"), "utf8")) as {
			waitShellJobs?: boolean;
			waitAsync?: boolean;
		};
		const messages = (await client.getMessages().catch(() => [])) as unknown[];
		const all = JSON.stringify(messages);
		return {
			capture,
			agentEndCount: agentEnds.length,
			hasJobMarker: all.includes("JOB_DONE_42"),
			hasAsyncResult: all.includes("async-result"),
			hasWoke: all.includes("WOKE_AFTER_JOB"),
		};
	} finally {
		offEvent();
		await client.stop();
	}
}

it("with --wait-async: guard sets waitShellJobs and the finished job wakes the model", async () => {
	const result = await runCase(["--wait-async"]);
	expect(result.capture.waitAsync).toBe(true);
	expect(result.capture.waitShellJobs).toBe(true);
	expect(result.hasJobMarker).toBe(true);
	// Observed wake: a second turn driven by the async-result delivery.
	expect(result.hasAsyncResult).toBe(true);
	expect(result.agentEndCount).toBe(2);
	expect(result.hasWoke).toBe(true);
}, 60_000);

it("without --wait-async: guard leaves waitShellJobs false and no wake arrives", async () => {
	const result = await runCase([]);
	expect(result.capture.waitAsync).toBe(false);
	expect(result.capture.waitShellJobs).toBe(false);
	expect(result.hasJobMarker).toBe(true);
	// The passive-job-result delivery may still enter history; the wake that
	// matters is a second model turn, so agentEndCount/hasWoke are the signal.
	expect(result.agentEndCount).toBe(1);
	expect(result.hasWoke).toBe(false);
}, 60_000);
