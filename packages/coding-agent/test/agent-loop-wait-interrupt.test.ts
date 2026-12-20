import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop, agentPauseGate, type AgentTool, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import type { AgentLoopConfig, AgentToolContext } from "@oh-my-pi/pi-agent-core/types";
import type { Message, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createDispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { applyToolProxy } from "@oh-my-pi/pi-coding-agent/extensibility/tool-proxy";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";

const sources = ["background", "peer", "parent"] as const;
type Source = (typeof sources)[number];
const stages = ["queued behind an earlier call", "queued before execute", "in flight"] as const;
type Stage = (typeof stages)[number];
/** Cancel `context`: from the last pre-execute hook after a steer, with the owned job already settled. */
type Case = [Source, Stage, { alias?: boolean; cancel?: "after interrupt" | "context" }];

function userMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

const toolBase = { label: "test tool", description: "test tool", parameters: type({}) };

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	agentPauseGate.resume();
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

/** Runs one real agent-loop batch ending in a wait (or `ordinary`) call while a `source` wake lands at `stage`. */
async function run(source: Source, stage: Stage, options: Case[2] = {}) {
	const manager = new AsyncJobManager({});
	const releaseJob = Promise.withResolvers<string>();
	const deliveryReceipt = Promise.withResolvers<void>();
	cleanups.push(() => {
		releaseJob.resolve("released");
		deliveryReceipt.resolve();
		return manager.dispose();
	});
	// The host owns the inbox and boundary injection; the real WaitTool hands every bus message to it.
	const inbox: IrcMessage[] = [];
	const session = {
		hasIrcInterrupts: () => inbox.length > 0,
		deliverIrcMessage: async (message: IrcMessage) => {
			inbox.push(message);
			return "queued";
		},
	} as unknown as AgentSession;
	AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", status: "running", session });
	const payload = `${source} wake payload`;
	const queuedCompletion = Promise.withResolvers<void>();
	let completionPending = false;
	manager.registerDeliverySink("Main", async () => {
		completionPending = true;
		queuedCompletion.resolve();
		await deliveryReceipt.promise;
	});
	const jobId = manager.register("bash", "owned job", () => releaseJob.promise, { ownerId: "Main" });
	const consumed = vi.spyOn(manager, "consumeJobResults");
	const wait = new WaitTool({
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Main",
	});
	const execute = vi.spyOn(wait, "execute");
	let parentPending = false;
	let wakeRequested = false;
	const queueWake = async () => {
		if (wakeRequested) return;
		wakeRequested = true;
		if (source === "peer") await IrcBus.global().send({ from: "Peer", to: "Main", body: payload });
		if (source === "background" || options.cancel === "context") {
			releaseJob.resolve(source === "background" ? payload : "settled owned output");
			await manager.getJob(jobId)?.promise;
			// In-flight waits watch their jobs, suppressing the push; earlier stages park it on the host queue.
			if (source === "background" && stage !== "in flight") await queuedCompletion.promise;
		}
		if (source === "parent") parentPending = true;
	};
	const barrier: AgentTool = {
		...toolBase,
		name: "barrier",
		async execute() {
			await queueWake();
			return { content: [] };
		},
	};
	const alias = { name: "receive" };
	applyToolProxy(wait, alias);
	const target = options.alias ? (alias as AgentTool) : wait;
	const controller = new AbortController();
	let pausedBeforeExecute = false;
	const calls = stage === "queued behind an earlier call" ? [barrier, target] : [target];
	const toolCalls = calls.map(({ name }) => ({ type: "toolCall" as const, name, arguments: {} }));
	const firstTurn = () => {
		if (stage === "queued before execute") agentPauseGate.pause();
		return { content: toolCalls };
	};
	const mock = createMockModel({ responses: [firstTurn, { content: ["Done"] }] });
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm: messages => messages as Message[],
		// The wait follows the calls before it, so a wake the barrier queues lands before the wait proceeds.
		getToolContext: toolCall => {
			if (options.cancel === "context" && parentPending) controller.abort("cancelled by user");
			return { toolCall } as AgentToolContext;
		},
		hasBackgroundCompletions: () =>
			source === "background" && completionPending && !manager.isDeliverySuppressed(jobId),
		hasIrcInterrupts: () => source === "peer" && inbox.length > 0,
		hasSteeringMessages: () => ({ queued: parentPending, source: "agent" }),
		getSteeringMessages: async () => {
			if (!parentPending) return [];
			parentPending = false;
			return [userMessage(payload)];
		},
		getAsideMessages: async () => {
			const messages = inbox.splice(0).map(message => userMessage(message.body));
			if (completionPending) {
				completionPending = false;
				if (!manager.isDeliverySuppressed(jobId)) messages.push(userMessage(payload));
				deliveryReceipt.resolve();
			}
			return messages;
		},
		onPauseChange: paused => {
			if (paused) {
				pausedBeforeExecute = true;
				void queueWake();
			} else if (pausedBeforeExecute) {
				if (options.cancel === "after interrupt") controller.abort("cancelled by user");
				agentPauseGate.resume();
			}
		},
	};
	const context = { systemPrompt: ["Test"], messages: [], tools: [barrier, target] };
	const stream = agentLoop([userMessage("Wait for the next event")], context, config, controller.signal, mock.stream);
	for await (const event of stream) {
		if (stage === "in flight" && event.type === "tool_execution_update") await queueWake();
	}
	const messages = await stream.result();
	const results = messages.filter(m => m.role === "toolResult" && m.toolName === target.name) as ToolResultMessage[];
	expect(results).toHaveLength(1);
	const carriers = messages.filter(message => JSON.stringify(message).includes(payload));
	return { result: results[0], carriers, jobId, consumed, execute, manager };
}

const deliveries: Case[] = [
	...sources.flatMap(source => stages.map((stage): Case => [source, stage, {}])),
	// Wakes drain through a renamed proxy, not by recognizing the wait tool's name.
	["background", "queued behind an earlier call", { alias: true }],
];
it.each(deliveries)("delivers a %s wake exactly once when %s %j", async (source, stage, options) => {
	const { result, carriers, jobId, consumed, execute, manager } = await run(source, stage, options);
	expect(result.isError).toBe(false);
	expect(execute).toHaveBeenCalledTimes(1);
	expect(carriers).toHaveLength(1);
	if (stage.startsWith("queued")) expect(execute.mock.calls[0][2]?.reason).toBe(TOOL_INTERRUPT_ABORT_REASON);
	if (source === "background") {
		expect(manager.isJobResultConsumed(jobId)).toBe(true);
		expect(consumed.mock.calls.filter(([ids]) => ids.includes(jobId))).toHaveLength(1);
	} else {
		// A message never rides in the wait's result: it arrives as a user turn after it.
		expect(result.details).toMatchObject({ interrupted: true });
		expect(carriers[0].role).toBe("user");
	}
});

const cancellations: Case[] = [
	...sources.map((source): Case => [source, "queued before execute", { cancel: "after interrupt" }]),
	// The steer is queued and the owned job already settled when the last pre-execute hook cancels.
	["parent", "queued before execute", { cancel: "context" }],
];
it.each(cancellations)("honors external cancellation of a %s wake %s %j", async (source, stage, options) => {
	const { result, execute, consumed, jobId, manager } = await run(source, stage, options);
	expect(result.isError).toBe(true);
	expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining("cancelled by user") });
	expect(execute).not.toHaveBeenCalled();
	expect(consumed).not.toHaveBeenCalled();
	expect(manager.isJobResultConsumed(jobId)).toBe(false);
});

describe("refusal while a tool is paused", () => {
	it("ends the park without resuming the gate or executing the wait", async () => {
		const refusal = new Error("paused tool owner refused");
		const lifetime = new AbortController();
		const record = createDispatchRefusalRecord(() => lifetime.abort());
		const runRefusal = Object.assign(record, { refusalSignal: lifetime.signal });
		const execute = vi.fn(async () => ({ content: [] }));
		const wait: AgentTool = { ...toolBase, name: "wait", interruptible: true, handlesToolInterrupt: true, execute };
		const mock = createMockModel({
			responses: [
				() => {
					agentPauseGate.pause();
					return { content: [{ type: "toolCall", name: wait.name, arguments: {} }] };
				},
			],
		});
		let parked = false;
		const stream = agentLoop(
			[userMessage("Wait.")],
			{ systemPrompt: ["Test"], messages: [], tools: [wait] },
			{
				model: mock.model,
				convertToLlm: messages => messages as Message[],
				[Symbol.for("@oh-my-pi/pi-agent-core/loop-run-refusal")]: runRefusal,
				onPauseChange: paused => {
					if (!paused) return;
					parked = true;
					runRefusal.refuse(refusal);
				},
			},
			undefined,
			mock.stream,
		);
		const outcome = await Array.fromAsync(stream).then(
			() => ({ rejected: false, error: undefined }),
			error => ({ rejected: true, error }),
		);
		expect(parked).toBe(true);
		expect(agentPauseGate.paused).toBe(true);
		expect(outcome).toEqual({ rejected: true, error: refusal });
		expect(execute).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
	});
});
