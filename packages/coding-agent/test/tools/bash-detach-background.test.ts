import { describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";

function session(asyncJobManager: AsyncJobManager): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"async.enabled": true,
			"bash.autoBackground.enabled": true,
			"bash.autoBackground.thresholdMs": 60_000,
			"bashInterceptor.enabled": false,
			"astGrep.enabled": false,
			"astEdit.enabled": false,
			"grep.enabled": false,
			"glob.enabled": false,
		}),
		asyncJobManager,
		getClientBridge: () => undefined,
	} as unknown as ToolSession;
}

function context(detachSignal: AbortSignal): AgentToolContext {
	return {
		abort: () => {},
		hasQueuedMessages: () => false,
		toolCall: { batchId: "b", index: 0, total: 1, toolCalls: [{ id: "call-1", name: "bash" }], detachSignal },
	} as unknown as AgentToolContext;
}

const text = (result: { content: readonly { type: string; text?: string }[] }) =>
	result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");

/**
 * Defends the interrupt contract for a foreground bash command: a detaching
 * interrupt (`AgentSession.abort({ detachTools: true })`, the empty-prompt
 * interrupt-and-send and Esc with queued input) keeps the command running as a
 * job. The detach signal and the hard abort land in the same tick, so the
 * decision must come from the request — the settlement race may report the
 * abort first, and cancelling there would kill work the user asked to keep.
 */
describe("BashTool detaching abort", () => {
	it("backgrounds the command when the detach request is up alongside the abort", async () => {
		const asyncJobManager = new AsyncJobManager({});
		const tool = new BashTool(session(asyncJobManager));
		const abort = new AbortController();
		const detach = new AbortController();
		abort.abort();
		detach.abort();

		const result = await tool.execute(
			"call-1",
			{ command: "sleep 5", timeout: 30 },
			abort.signal,
			undefined,
			context(detach.signal),
		);

		expect(result.details?.async).toMatchObject({ state: "running", type: "bash" });
		expect(text(result)).toContain("[backgrounded as sleep");
		await asyncJobManager.dispose();
	});

	it("cancels the command when the abort carried no detach request", async () => {
		const asyncJobManager = new AsyncJobManager({});
		const tool = new BashTool(session(asyncJobManager));
		const abort = new AbortController();
		abort.abort();

		const outcome = tool.execute(
			"call-1",
			{ command: "sleep 5", timeout: 30 },
			abort.signal,
			undefined,
			context(new AbortController().signal),
		);

		await expect(outcome).rejects.toThrow("[aborted]");
		await asyncJobManager.dispose();
	});
});
