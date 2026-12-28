/**
 * Subagent worker entry for the focus-view tests: the real link wiring of
 * `subagent-worker-entry` with the identity, agents and auth services, plus a
 * probe service that hands the test functions driving real `AgentSession`s
 * homed on this worker. Sessions are built over the main thread's model
 * registry (its worker mirror); `[hold]` streams one delta, waits for the test
 * to open the gate, then sends a burst of two more.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { authService } from "../../src/thread/services/auth";
import { identityThreadService } from "../../src/thread/services/identity";

/** What the worker-side session reports about itself. */
export interface FocusSessionReport {
	configuredThinkingLevel: string | undefined;
	steering: string[];
	followUp: string[];
	customEntries: Array<{ customType: string; data: unknown }>;
	userTexts: string[];
	todoPhases: TodoPhase[];
}

/** Operations the test drives on the worker. */
export interface FocusProbe {
	delayedWake(id: string, finish: boolean): Promise<void>;
	compactTool(id: string): Promise<void>;
	reusedTask(id: string, action: "start" | "progress" | "late" | "late-progress" | "complete"): Promise<void>;
	reusedBash(id: string, action: "start" | "late" | "end"): Promise<void>;
	/** Build, register, and return the key of a session homed here, over main's `registry`. */
	open(id: string, registry: ModelRegistry, settings: Record<string, unknown>): Promise<string>;
	/** Prompt the session on its home thread; resolves when the run settles. */
	prompt(id: string, text: string): Promise<void>;
	/** Release the reply's remaining deltas. */
	release(): Promise<void>;
	report(id: string): Promise<FocusSessionReport>;
	/** Drop every queued follow-up for good, as queue editing does. */
	dropFollowUps(id: string): Promise<void>;
	/** Begin a request trace on the session and record one frame (the fixture's stream does not trace). */
	beginRequest(id: string): Promise<void>;
	/** End the session's live request trace. */
	endRequest(id: string): Promise<void>;
	/** Whether the session's live request is marked as restarting. */
	restarting(id: string): Promise<boolean>;
	/** Record an event on the session's raw SSE capture. */
	recordRawSse(id: string, data: string): Promise<void>;
}

/** Test-only boot globals of the probe service. */
export interface FocusProbeGlobals {
	ready(probe: FocusProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const sessions = new Map<string, AgentSession>();
let gate = Promise.withResolvers<void>();

function zeroUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** `[hold]` streams "Hel", waits for the gate, then emits two deltas together; others answer "ok". */
function heldStream(model: Model<Api>, context: Context, _options?: SimpleStreamOptions): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const lastUser = context.messages.findLast(message => message.role === "user");
	const hold = textOf(lastUser?.content).includes("[hold]");
	void (async () => {
		const text: TextContent = { type: "text", text: "" };
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		partial.content.push(text);
		stream.push({ type: "text_start", contentIndex: 0, partial });
		if (hold) {
			text.text = "Hel";
			stream.push({ type: "text_delta", contentIndex: 0, delta: "Hel", partial });
			await gate.promise;
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: "l",
				partial: { ...partial, content: [{ type: "text", text: "Hell" }] },
			});
			text.text = "Hello";
			stream.push({ type: "text_delta", contentIndex: 0, delta: "o", partial });
		} else {
			text.text = "ok";
			stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial });
		}
		stream.push({ type: "text_end", contentIndex: 0, content: text.text, partial });
		partial.duration = 10;
		stream.push({ type: "done", reason: "stop", message: partial });
	})();
	return stream;
}

function local(id: string): AgentSession {
	const session = sessions.get(id);
	if (!session) throw new Error(`no local session ${id}`);
	return session;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
	}
	return text;
}

const probe: FocusProbe = {
	delayedWake: async (id, finish) => {
		const session = local(id);
		const call = { toolCallId: "delayed", toolName: "task", args: {} };
		const result = (state: string, wakeRevision: number) => ({
			content: [{ type: "text" as const, text: state }],
			details: { async: { state, jobId: "job", type: "task", wakeRevision } },
		});
		if (finish)
			session.agent.emitExternalEvent({
				...call,
				type: "tool_execution_update",
				partialResult: result("failed", 2),
			});
		else {
			session.agent.emitExternalEvent({ ...call, type: "tool_execution_start" });
			session.agent.emitExternalEvent({
				...call,
				type: "tool_execution_update",
				partialResult: result("running", 1),
			});
			session.agent.emitExternalEvent({ ...call, type: "tool_execution_end", result: result("completed", 0) });
		}
		await session.settleInFlightMessagePersistence();
	},
	reusedBash: async (id, action) => {
		const { agent } = local(id);
		const call = { toolCallId: "shared-bash", toolName: "bash" };
		const frame = (state: "running" | "completed") => ({
			content: [{ type: "text" as const, text: state }],
			details: { async: { state, jobId: "older", type: "bash" } },
		});
		const output = {
			content: [{ type: "text" as const, text: "foreground output" }],
			details: { terminalId: "terminal-2" },
		};
		if (action === "start") {
			agent.emitExternalEvent({ type: "tool_execution_start", ...call, args: { command: "first" } });
			agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: frame("running") });
			agent.emitExternalEvent({ type: "tool_execution_start", ...call, args: { command: "second" } });
			agent.emitExternalEvent({
				type: "tool_execution_update",
				...call,
				args: { command: "second" },
				partialResult: output,
			});
		} else if (action === "late") {
			agent.emitExternalEvent({
				type: "tool_execution_update",
				...call,
				args: { command: "first" },
				partialResult: frame("completed"),
			});
		} else agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: output });
	},
	reusedTask: async (id, action) => {
		const session = local(id);
		const call = { toolCallId: "reused", toolName: "task" };
		const frame = (jobId: string, state: "running" | "completed") => ({
			content: [{ type: "text" as const, text: jobId + " " + state }],
			details: { async: { jobId, state, type: "task" } },
		});
		if (action === "start") {
			for (const job of ["older", "newer"]) {
				session.agent.emitExternalEvent({ type: "tool_execution_start", ...call, args: {} });
				session.agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: frame(job, "running") });
			}
			return;
		}
		session.agent.emitExternalEvent({
			type: "tool_execution_update",
			...call,
			args: {},
			partialResult: frame(
				action.startsWith("late") ? "older" : "newer",
				action.endsWith("progress") ? "running" : "completed",
			),
		});
		await session.settleInFlightMessagePersistence();
	},
	compactTool: async id => {
		const session = local(id);
		const old = { role: "user" as const, content: "HIDDEN_PROMPT", timestamp: 900 };
		session.agent.emitExternalEvent({ type: "message_start", message: old });
		session.agent.emitExternalEvent({ type: "message_end", message: old });
		await session.settleInFlightMessagePersistence();
		const first = session.sessionManager.appendMessage({ role: "user", content: "RETAINED_PROMPT", timestamp: 1000 });
		const toolCallId = "hidden-call";
		const toolName = "grep";
		const args = { pattern: "HIDDEN_PATTERN" };
		const step: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: zeroUsage(),
			stopReason: "toolUse",
			timestamp: 1100,
		};
		const message: ToolResultMessage = {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text: "HIDDEN_OUTPUT" }],
			isError: false,
			timestamp: 1150,
		};
		session.agent.emitExternalEvent({ type: "message_end", message: step });
		session.agent.emitExternalEvent({ type: "tool_execution_start", toolCallId, toolName, args });
		session.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result: { content: message.content, details: {} },
			isError: false,
		});
		session.agent.emitExternalEvent({ type: "message_start", message });
		session.agent.emitExternalEvent({ type: "message_end", message });
		await session.settleInFlightMessagePersistence();
		session.sessionManager.appendCompaction("summary", undefined, first, 9000);
	},
	open: async (id, registry, overrides) => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("bundled model missing");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Focus fixture"], tools: [] },
			convertToLlm,
			streamFn: heldStream,
		});
		const sessionManager = SessionManager.inMemory();
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(overrides),
			modelRegistry: registry,
			extensionRunner: new ExtensionRunner([], new ExtensionRuntime(), process.cwd(), sessionManager, registry),
			agentId: id,
		});
		sessions.set(id, session);
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, sessionFile: null, status: "idle" });
		AgentRegistry.global().syncSessionStatus(id, session);
		return session.instanceKey;
	},
	prompt: async (id, text) => {
		await local(id).prompt(text);
	},
	release: async () => {
		gate.resolve();
		gate = Promise.withResolvers<void>();
	},
	report: async id => {
		const session = local(id);
		return {
			configuredThinkingLevel: session.configuredThinkingLevel(),
			steering: [...session.getQueuedMessages().steering],
			followUp: [...session.getQueuedMessages().followUp],
			customEntries: session.sessionManager
				.getEntries()
				.flatMap(entry => (entry.type === "custom" ? [{ customType: entry.customType, data: entry.data }] : [])),
			userTexts: session.messages.flatMap(message => (message.role === "user" ? [textOf(message.content)] : [])),
			todoPhases: session.getTodoPhases(),
		};
	},
	dropFollowUps: async id => {
		const session = local(id);
		session.dropQueuedMessages(session.agent.peekFollowUpQueue());
	},
	beginRequest: async id => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("bundled model missing");
		local(id).requests.begin(model).instrument({}).onSseEvent?.({ event: "message_start", data: "{}", raw: [] });
	},
	endRequest: async id => {
		local(id).requests.release();
	},
	restarting: async id => local(id).requests.live?.restarting ?? false,
	recordRawSse: async (id, data) => {
		local(id).rawSseDebugBuffer.recordEvent({
			event: "message",
			data,
			raw: ["event: message", `data: ${data}`],
		});
	},
};

function isProbeGlobals(value: unknown): value is FocusProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "focus-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [identityThreadService, agentsThreadService, authService, probeService];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = {
			type: "subagent-worker-ready",
		};
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
