import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentLoop, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { AgentLoopConfig, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createUserMessage } from "./helpers";

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

const echoSchema = type({ msg: "string" });
/** An echo tool recording each executed message, optionally awaiting `beforeExecute` first. */
function makeEchoTool(executed: string[], beforeExecute?: (message: string) => void | Promise<void>): AgentTool {
	const echoTool: AgentTool<typeof echoSchema, { msg: string }> = {
		name: "echo",
		label: "Echo",
		description: "Echo a message back",
		parameters: echoSchema,
		async execute(_toolCallId, params) {
			await beforeExecute?.(params.msg);
			executed.push(params.msg);
			return { content: [{ type: "text", text: `echoed:${params.msg}` }], details: params };
		},
	};
	return echoTool as AgentTool;
}

const echoCall = (msg: string) => ({ type: "toolCall" as const, name: "echo", arguments: { msg } });
type LoopOptions = Omit<Partial<AgentLoopConfig>, "model" | "convertToLlm">;

function runLoop(mock: MockModel, tools: AgentTool[] = [], options: LoopOptions = {}, signal?: AbortSignal) {
	return agentLoop(
		[createUserMessage("hi")],
		{ systemPrompt: ["Test"], messages: [], tools },
		{ model: mock.model, convertToLlm: identityConverter, ...options },
		signal,
		mock.stream,
	).result();
}

interface GateWait {
	parked: Promise<void>;
	restore(): void;
}

function observeGateWait(): GateWait {
	const parked = Promise.withResolvers<void>();
	const originalWait = agentPauseGate.waitUntilResumed;
	agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
		parked.resolve();
		return originalWait.call(agentPauseGate, signal);
	};
	return {
		parked: parked.promise,
		restore() {
			agentPauseGate.waitUntilResumed = originalWait;
		},
	};
}

describe("agentPauseGate", () => {
	afterEach(() => {
		// The gate is process-global: never leak an engaged pause into other files.
		agentPauseGate.resume();
	});

	// Signals exactly when the loop parks on the gate: a test-local manual patch (not vi.spyOn)
	// so a sibling file's restoreAllMocks cannot remove it, and a gate regression that never
	// parks hangs the await (test timeout) instead of racing past a vacuous assertion.
	let gateWait: GateWait;
	beforeEach(() => {
		gateWait = observeGateWait();
	});
	afterEach(() => {
		gateWait.restore();
	});

	it("holds the next model call while paused and releases it on resume", async () => {
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		expect(agentPauseGate.pause()).toBe(true);
		expect(agentPauseGate.pause()).toBe(false); // already engaged

		const result = runLoop(mock);
		await gateWait.parked;
		expect(mock.calls).toHaveLength(0); // parked before the first provider call

		expect(agentPauseGate.resume()).toBeGreaterThanOrEqual(0);
		expect((await result).at(-1)?.role).toBe("assistant");
		expect(mock.calls).toHaveLength(1);
	});

	it("holds tool execution at the tool boundary when paused mid-turn", async () => {
		const executed: string[] = [];
		const mock = createMockModel({
			responses: [
				() => {
					// Engage the gate while the response is produced: the tool batch must park before the tool starts.
					agentPauseGate.pause();
					return { content: [echoCall("frozen")] };
				},
				{ content: ["done"] },
			],
		});

		const result = runLoop(mock, [makeEchoTool(executed)]);
		await gateWait.parked;
		expect(executed).toEqual([]); // tool parked, not started
		expect(mock.calls).toHaveLength(1); // and no follow-up model call either

		agentPauseGate.resume();
		await result;
		expect(executed).toEqual(["frozen"]);
		expect(mock.calls).toHaveLength(2);
	});

	it("lets an external abort unwind a parked run without releasing the gate", async () => {
		const mock = createMockModel({ responses: [{ content: ["never sent"] }] });
		const abortController = new AbortController();
		agentPauseGate.pause();
		const result = runLoop(mock, [], {}, abortController.signal);
		await gateWait.parked;
		abortController.abort("user interrupt");

		// The run terminates as aborted promptly instead of staying parked until resume; whether
		// the transport is entered with the aborted signal is an implementation detail.
		expect((await result).at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(agentPauseGate.paused).toBe(true); // aborting one run never resumes the process
	});

	it("re-parks a waiter when the gate is re-engaged in the same tick as resume", async () => {
		agentPauseGate.pause();
		let released = false;
		const waiter = agentPauseGate.waitUntilResumed().then(() => {
			released = true;
		});

		agentPauseGate.resume();
		agentPauseGate.pause(); // re-engage before the waiter's microtask runs
		await Promise.resolve();
		expect(released).toBe(false);

		agentPauseGate.resume();
		await waiter;
		expect(released).toBe(true);
	});

	it("reports pause state transitions to onChange subscribers", () => {
		const transitions: boolean[] = [];
		const unsubscribe = agentPauseGate.onChange(paused => transitions.push(paused));
		agentPauseGate.pause();
		agentPauseGate.resume();
		unsubscribe();
		agentPauseGate.pause();
		agentPauseGate.resume();
		expect(transitions).toEqual([true, false]);
	});

	it("reports the user pause apart from host holds", () => {
		const transitions: boolean[] = [];
		const unsubscribe = agentPauseGate.onUserPauseChange(paused => transitions.push(paused));
		const release = agentPauseGate.hold();
		expect([agentPauseGate.paused, agentPauseGate.userPaused]).toEqual([true, false]);
		agentPauseGate.pause();
		agentPauseGate.pause();
		agentPauseGate.resume();
		// Resumed by the user, still held by the host.
		expect([agentPauseGate.paused, agentPauseGate.userPaused]).toEqual([true, false]);
		release();
		unsubscribe();
		expect(agentPauseGate.paused).toBe(false);
		expect(transitions).toEqual([true, false]);
	});

	it("acknowledges a provider-boundary pause before executing a returned tool", async () => {
		const started = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const paused = Promise.withResolvers<void>(),
			resumed = Promise.withResolvers<void>();
		const transitions: boolean[] = [],
			executed: string[] = [];
		const mock = createMockModel({
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: [echoCall("once")] };
				},
				{ content: ["done"] },
			],
		});
		const result = runLoop(mock, [makeEchoTool(executed)], {
			onPauseChange: value => {
				transitions.push(value);
				if (value) paused.resolve();
				else if (transitions.includes(true)) resumed.resolve();
			},
		});
		let finished = false;
		void result.then(() => {
			finished = true;
		});
		await started.promise;
		agentPauseGate.pause();
		release.resolve();
		await paused.promise;
		expect(executed).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		expect(finished).toBe(false);
		agentPauseGate.resume();
		await result;
		await resumed.promise;
		expect(executed).toEqual(["once"]);
		expect(transitions).toContain(true);
		expect(transitions.at(-1)).toBe(false);
	});

	it("waits for a running parallel tool before acknowledging and releasing the next", async () => {
		const started = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const paused = Promise.withResolvers<void>();
		const transitions: boolean[] = [],
			executed: string[] = [];
		const mock = createMockModel({
			responses: [{ content: [echoCall("first"), echoCall("second")] }, { content: ["done"] }],
		});
		const result = runLoop(
			mock,
			[
				makeEchoTool(executed, async msg => {
					if (msg === "first") {
						agentPauseGate.pause();
						started.resolve();
						await release.promise;
					}
				}),
			],
			{
				onPauseChange: value => {
					transitions.push(value);
					if (value) paused.resolve();
				},
			},
		);
		await started.promise;
		await gateWait.parked;
		expect(transitions).not.toContain(true);
		expect(executed).toEqual([]);
		release.resolve();
		await paused.promise;
		expect(transitions).toContain(true);
		expect(executed).toEqual(["first"]);
		agentPauseGate.resume();
		await result;
		expect(executed).toEqual(["first", "second"]);
		expect(mock.calls).toHaveLength(2);
	});

	it("pauses after asynchronous beforeModelCall preparation and before the provider call", async () => {
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const paused = Promise.withResolvers<void>(),
			mock = createMockModel({ responses: [{ content: ["done"] }] });
		const result = runLoop(mock, [], {
			beforeModelCall: async () => {
				entered.resolve();
				await release.promise;
			},
			onPauseChange: value => {
				if (value) paused.resolve();
			},
		});
		await entered.promise;
		agentPauseGate.pause();
		release.resolve();
		await paused.promise;
		expect(mock.calls).toHaveLength(0);
		agentPauseGate.resume();
		await result;
		expect(mock.calls).toHaveLength(1);
	});

	it("clears Agent pause acknowledgement on re-pause and abort", async () => {
		const mock = createMockModel({ responses: [{ content: ["never sent"] }] });
		const agent = new Agent({ initialState: { model: mock.model }, streamFn: mock.stream });
		agentPauseGate.pause();
		const prompt = agent.prompt("hi");
		await gateWait.parked;
		expect(agent.isPaused).toBe(true);
		expect(agent.state.isStreaming).toBe(true);
		agentPauseGate.resume();
		expect(agent.isPaused).toBe(false);
		agentPauseGate.pause();
		expect(agent.isPaused).toBe(true);
		await Promise.resolve();
		expect(agent.isPaused).toBe(true);
		agent.abort();
		expect(agent.isPaused).toBe(false);
		await prompt;
		expect(agent.state.isStreaming).toBe(false);
	});

	it("keeps a parked prompt running when a pause listener throws", async () => {
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		const agent = new Agent({ initialState: { model: mock.model }, streamFn: mock.stream });
		const transitions: boolean[] = [];
		agent.onPauseChange(paused => {
			transitions.push(paused);
			throw new Error("observer failed");
		});
		agentPauseGate.pause();
		const prompt = agent.prompt("hi");
		await gateWait.parked;
		expect(agent.isPaused).toBe(true);
		agentPauseGate.resume();
		await prompt;
		expect(transitions).toEqual([true, false]);
		expect(agent.state.error).toBeUndefined();
		expect(mock.calls).toHaveLength(1);
	});
});
