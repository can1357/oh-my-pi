import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-8";

/**
 * An eval cell awaiting a subagent consumes its output after the delivery sink parked an async-result for it; the
 * step-boundary drain drops that stale entry, so a peek skipping the staleness check acts on a phantom notice.
 */
describe("AgentSession peek at consumed background completions", () => {
	const harness = useSessionHarness();
	let manager: AsyncJobManager;
	beforeEach(() => {
		manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
	});
	afterEach(() => {
		AsyncJobManager.resetForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Register a session-owned job that runs until its gate resolves. */
	function gatedJob(id: string, type: "bash" | "task"): PromiseWithResolvers<string> {
		const gate = Promise.withResolvers<string>();
		manager.register(type, id, async () => await gate.promise, { id, ownerId: "Main" });
		return gate;
	}

	/** Wait-tool session whose first turn finishes `job`, awaits its parked async-result, maybe consumes it, waits. */
	function createSession(job: PromiseWithResolvers<string>, opts: { consume?: string; launch?: boolean } = {}) {
		const queued = Promise.withResolvers<void>();
		const turns: MockHandler[] = [
			async () => {
				job.resolve("job output");
				await queued.promise;
				if (opts.consume) manager.consumeJobResults([opts.consume]);
				return { content: [{ type: "toolCall", name: "wait", arguments: {} }] };
			},
			{ content: ["Done"] },
		];
		const wait = new WaitTool({
			cwd: harness.cwd,
			settings: Settings.isolated({ "launch.enabled": opts.launch ?? false }),
			agentRegistry: AgentRegistry.global(),
			asyncJobManager: manager,
			getAgentId: () => "Main",
		} as unknown as ToolSession) as unknown as AgentTool;
		const { session } = harness.create({
			mock: { responses: turns },
			tools: [wait],
			settings: { "todo.enabled": false },
			agent: { convertToLlm },
			config: { agentId: "Main", asyncJobManager: manager },
		});
		const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
		vi.spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			const receipt = enqueue(kind, entry);
			if (kind === "async-result") queued.resolve();
			return receipt;
		});
		const run = async () => {
			await session.prompt("wait");
			await session.waitForIdle();
			return session.agent.state.messages.find(m => m.role === "toolResult" && m.toolName === "wait");
		};
		return { session, queued, run };
	}

	it("does not interrupt a wait for a completion the eval cell already consumed", async () => {
		const cell = gatedJob("cell", "bash");
		const { session, run } = createSession(gatedJob("subagent", "task"), { consume: "subagent" });
		// The cell finishes only once the wait blocks on it and the run loop has peeked for completions.
		const peek = session.agent.hasBackgroundCompletions!;
		const peeked = Promise.withResolvers<void>();
		session.agent.hasBackgroundCompletions = async () => await Promise.resolve(peek()).finally(peeked.resolve);
		const watch = manager.watchJobs.bind(manager);
		vi.spyOn(manager, "watchJobs").mockImplementation(ids => {
			if (ids.includes("cell")) void peeked.promise.then(() => cell.resolve("cell finished"));
			return watch(ids);
		});

		expect(JSON.stringify(await run())).toContain("cell finished");
	});

	it("reports nothing left to wake the session once the only queued result was consumed", async () => {
		const subagent = gatedJob("subagent", "task");
		const { session, queued } = createSession(subagent);
		subagent.resolve("subagent report");
		await queued.promise;
		manager.consumeJobResults(["subagent"]);
		expect(session.wakeSources).toBeUndefined();
	});

	it("returns a job's queued completion from a wait whose service refresh the completion cut short", async () => {
		// A broker request in flight until the wait's signal aborts, as the real client's does.
		const request = (_operation: unknown, signal?: AbortSignal) =>
			untilAborted(signal, Promise.withResolvers<never>().promise);
		const subscribe = () => () => {};
		const broker = { request, onCompletion: subscribe, onNotify: subscribe, onReconnect: subscribe };
		vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(broker as unknown as DaemonClient);
		const { session, run } = createSession(gatedJob("build", "bash"), { launch: true });

		const waitResult = await run();
		expect(waitResult).toMatchObject({ isError: false });
		expect(JSON.stringify(waitResult)).toContain("job output");
		// The wait consumed the result, so the queued notice is dropped rather than repeated.
		expect(session.agent.state.messages).not.toContainEqual(expect.objectContaining({ customType: "async-result" }));
	});
});
