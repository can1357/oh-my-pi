import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, TERMINAL_TOOL_RESULT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { parseToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { encodeRpcFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import {
	COST_GATE_NOTICE_SOURCE,
	guardStreamFn,
	MODEL_CALL_CAP_NOTICE_SOURCE,
} from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { cfgSessionMaxCost, cfgSessionMaxModelCalls } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { postmortem, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const claude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const gemini = getBundledModel("google", "gemini-1.5-flash")!;
const callTool = (id: string, name = "record", args: Record<string, unknown> = { value: "data" }): MockResponse => ({
	content: [{ type: "toolCall", name, id, arguments: args }],
	stopReason: "toolUse",
});
const answer: MockResponse = { content: ["Task complete."] };
const transient: MockResponse = { throw: "503 service unavailable: overloaded_error" };
const pause: MockResponse = { content: ["Checking the result."], stopDetails: { type: "pause_turn" } };

function createSession(
	responses: MockHandler[],
	settings: Settings,
	options: {
		model?: Model;
		judge?: Model;
		persistent?: boolean;
		storage?: FileSessionStorage;
		waitForTool?: () => Promise<void>;
		agentRegistry?: AgentRegistry;
		extension?: { loaded: Extension; runtime: ExtensionRuntime };
	} = {},
) {
	const temp = TempDir.createSync("@omp-model-call-limit-");
	const auth = createInMemoryAuthStorage();
	const model = options.model ?? claude;
	auth.keys.setRuntime(model.provider, "test-key");
	const registry = new ModelRegistry(auth, path.join(temp.path(), "models.yml"));
	if (options.judge) {
		auth.keys.setRuntime(options.judge.provider, "test-key");
		settings.setModelRole("judge", `${options.judge.provider}/${options.judge.id}`);
		vi.spyOn(registry, "getAvailable").mockReturnValue([options.judge, model]);
	}
	const provider = createMockModel({ id: model.id, provider: model.provider, responses, handler: answer });
	const toolExecutions: string[] = [];
	const parameters = type({ value: "string" });
	const tool: AgentTool<typeof parameters> = {
		name: "record",
		label: "Record",
		description: "Record a value",
		parameters,
		async execute(id) {
			toolExecutions.push(id);
			await options.waitForTool?.();
			return { content: [{ type: "text", text: "Recorded." }] };
		},
	};
	const agent = new Agent({
		initialState: { model, systemPrompt: ["Test"], tools: [tool] },
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: guardStreamFn(provider.stream, () => session.costGate),
	});
	const sessionManager = options.persistent
		? SessionManager.create(temp.path(), path.join(temp.path(), "sessions"), options.storage)
		: SessionManager.inMemory(temp.path());
	const { extension } = options;
	const session: AgentSession = new AgentSession({
		agent,
		settings,
		modelRegistry: registry,
		sessionManager,
		agentId: options.agentRegistry ? "ModelCapParent" : undefined,
		agentRegistry: options.agentRegistry,
		extensionRunner: extension
			? new ExtensionRunner([extension.loaded], extension.runtime, temp.path(), sessionManager, registry)
			: undefined,
	});
	const events: AgentSessionEvent[] = [];
	const frames: RpcPromptResultFrame[] = [];
	const rpc = new RpcPromptResults(session, frame => frames.push(JSON.parse(encodeRpcFrame(frame))), undefined, {
		requestCapRefusal: () => session.requestCapRefusal,
	});
	session.subscribe(event => {
		events.push(event);
		rpc.observe(event);
	});
	return {
		session,
		provider,
		events,
		toolExecutions,
		frames,
		rpc,
		async prompt(id = "request") {
			const begin = frames.length;
			const ticket = rpc.begin(id);
			await session.prompt("Complete the task and report the result.");
			rpc.settle(ticket);
			await session.waitForIdle();
			const flush = Promise.withResolvers<void>();
			setImmediate(flush.resolve);
			await flush.promise;
			expect(frames.slice(begin).map(frame => frame.id)).toEqual([id]);
			return frames[begin];
		},
		async [Symbol.asyncDispose]() {
			try {
				await session.dispose();
			} finally {
				auth.close();
				temp.removeSync();
			}
		},
	};
}

function makeSettings(cap?: number, overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"session.maxModelCalls": cap,
		"compaction.enabled": false,
		"retry.enabled": true,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 1,
		"todo.enabled": false,
		"todo.reminders": false,
		...overrides,
	});
}

async function saveOtherSession(session: AgentSession, source: string): Promise<string> {
	const other = SessionManager.create(session.sessionManager.getCwd(), path.dirname(source));
	await other.ensureOnDisk();
	const file = other.getSessionFile()!;
	await other.close();
	return file;
}

function expectRefusal(frame: RpcPromptResultFrame, events: AgentSessionEvent[], cap: number): void {
	expect(frame).toMatchObject({
		type: "prompt_result",
		agentInvoked: true,
		status: "error",
		error: { code: "model_call_cap", retryable: false, message: expect.stringContaining(`${cap} of its ${cap}`) },
	});
	const notices = events.filter(event => event.type === "notice" && event.source === MODEL_CALL_CAP_NOTICE_SOURCE);
	expect(notices).toEqual([expect.objectContaining({ level: "error", message: frame.error?.message })]);
}

const paths: { name: string; response: MockResponse; model?: Model; continued?: boolean; toolError?: string }[] = [
	{ name: "session retry after a transient provider failure", response: transient, continued: true },
	{
		name: "unexpected-stop continuation",
		response: { content: [{ type: "thinking", thinking: "Still working." }], stopReason: "stop" },
		continued: true,
	},
	{ name: "tool call cut short by the output limit", response: { ...callTool("truncated"), stopReason: "length" } },
	{ name: "refused unknown tool call", response: callTool("unknown", "not_a_tool") },
	{
		name: "tool arguments that fail schema validation",
		response: callTool("missing-value", "record", {}),
		toolError: "Validation failed for tool",
	},
	{
		name: "tool arguments that are not JSON",
		response: callTool("bad-json", "record", parseToolCallArguments('{"value":"ok" nope}')),
		toolError: "Tool call arguments are not valid JSON",
	},
	{
		name: "malformed function-call continuation",
		response: {
			content: ["```call:default_api:record{value: unfinished}```"],
			stopReason: "error",
			errorMessage: "Generation failed with finish reason: MALFORMED_FUNCTION_CALL",
		},
		model: gemini,
		continued: true,
	},
	{ name: "pause_turn resample", response: pause },
];

for (const scenario of paths) {
	for (const cap of [1, 2]) {
		it(`stops ${scenario.name} at ${cap} model call${cap === 1 ? "" : "s"}`, async () => {
			const prefix = cap === 2 ? [callTool("allowed")] : [];
			await using harness = createSession([...prefix, scenario.response, answer], makeSettings(cap), {
				model: scenario.model,
			});
			const frame = await harness.prompt();
			expect(harness.provider.calls).toHaveLength(cap);
			expectRefusal(frame, harness.events, cap);
			expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(scenario.continued ? 2 : 1);
			expect(harness.toolExecutions).toEqual(cap === 2 ? ["allowed"] : []);
			if (scenario.toolError !== undefined) {
				const { toolError } = scenario;
				expect(
					harness.events.some(
						event =>
							event.type === "message_end" &&
							event.message.role === "toolResult" &&
							event.message.isError &&
							event.message.content.some(block => block.type === "text" && block.text.includes(toolError)),
					),
				).toBe(true);
			}
		});
	}
}

it("(a) keeps the spent call when preflight drops a new submission before it claims the agent", async () => {
	const settings = makeSettings(1, { "retry.enabled": false });
	await using harness = createSession([transient, answer], settings);
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");

	session.costGate.record(2);
	cfgSessionMaxCost.override(settings, 1);
	await expect(
		session.prompt("This submission should not reach the agent", { throwOnDrop: true }),
	).rejects.toBeInstanceOf(PromptDroppedError);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(1);
	cfgSessionMaxCost.override(settings, undefined);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(b) ends a refused automatic retry as failed without starting another recovery", async () => {
	await using harness = createSession([transient, answer], makeSettings(1));
	const frame = await harness.prompt();
	expect(harness.provider.calls).toHaveLength(1);
	expectRefusal(frame, harness.events, 1);
	expect(harness.events.filter(event => event.type === "auto_retry_start")).toHaveLength(1);
	expect(harness.events.filter(event => event.type === "auto_retry_end")).toEqual([
		expect.objectContaining({ attempt: 1, success: false, finalError: frame.error?.message }),
	]);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(2);
});

async function expectQueuedFollowUpRefusal(
	settings: Settings,
	code: "model_call_cap" | "cost_cap",
	attribution: "user" | "agent" = "user",
): Promise<void> {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await release.promise;
				return { ...callTool("first"), usage: { cost: { total: 1 } } };
			},
			answer,
		],
		settings,
	);
	const { session, provider, frames, rpc } = harness;
	const settled = Promise.withResolvers<void>();
	const watcher = new RpcSessionSettleWatcher(session, () => settled.resolve());
	const repeatedDrain = Promise.withResolvers<void>();
	let starts = 0;
	session.subscribe(event => {
		watcher.observe(event);
		// A single queued follow-up needs at most one drain run. Stop waiting
		// for idle if the same queued input starts a second drain.
		if (event.type === "agent_start" && ++starts === 3) repeatedDrain.resolve();
	});
	const firstTicket = rpc.begin("first");
	const first = session.prompt("Run a tool").then(() => rpc.settle(firstTicket));
	const followUpText = "Keep this follow-up in the transcript";
	await started.promise;
	try {
		const followUpTicket = rpc.begin("follow-up");
		expect(await session.prompt(followUpText, { streamingBehavior: "followUp", attribution })).toBe(true);
		rpc.settle(followUpTicket);
		expect(session.queuedMessageCount).toBe(1);
	} finally {
		release.resolve();
	}
	await withTimeout(first, 1000, "Original RPC prompt did not finish");
	await Promise.race([session.waitForIdle(), repeatedDrain.promise]);
	expect(session.queuedMessageCount).toBe(0);
	expect(session.buildDisplaySessionContext().messages).toContainEqual(
		expect.objectContaining({ role: "user", attribution, content: [{ type: "text", text: followUpText }] }),
	);
	expect(provider.calls).toHaveLength(1);
	expect(harness.toolExecutions).toEqual(["first"]);
	await withTimeout(settled.promise, 1000, "RPC session did not emit session_settled");
	expect(frames).toHaveLength(2);
	for (const id of ["first", "follow-up"]) {
		expect(frames.find(frame => frame.id === id)).toMatchObject({
			status: "error",
			agentInvoked: true,
			error: { code, retryable: false },
		});
	}
}

it("(c) drains and refuses a queued RPC follow-up, then settles the session", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(1), "model_call_cap");
});

it("drains and refuses a queued RPC follow-up after the cost cap stops a tool round", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(undefined, { "session.maxCost": 1 }), "cost_cap");
});

it("drains and refuses a queued agent-authored follow-up after the model call cap stops a tool round", async () => {
	await expectQueuedFollowUpRefusal(makeSettings(1), "model_call_cap", "agent");
});

it("drains a queued follow-up as a follow-up when neither cap is set", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	await using harness = createSession([callTool("yield"), answer], makeSettings(), {
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	const { session, provider } = harness;
	// End the loop after the tool result (as a terminal yield does) so that
	// the follow-up is still queued when the session schedules its drain.
	session.agent.subscribe(event => {
		if (event.type === "tool_execution_end") session.agent.abort(TERMINAL_TOOL_RESULT_ABORT_REASON);
	});
	const prompting = session.prompt("Run a tool");
	const followUpText = "Do this after the answer";
	await toolStarted.promise;
	try {
		await session.prompt(followUpText, { streamingBehavior: "followUp" });
		expect(session.queuedMessageCount).toBe(1);
	} finally {
		finishTool.resolve();
	}
	await prompting;
	await session.waitForIdle();
	expect(session.queuedMessageCount).toBe(0);
	// The upstream drain starts with queued input, even after a tool result.
	expect(provider.calls).toHaveLength(2);
	expect(JSON.stringify(provider.calls[1]?.context.messages)).toContain(followUpText);
	const updates = harness.events.filter(event => event.type === "queue_update");
	expect(updates.some(event => event.followUp.includes(followUpText))).toBe(true);
	expect(updates.some(event => event.steering.includes(followUpText))).toBe(false);
});

it("(d) uses the live run's remaining call for a follow-up and refuses the next call", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await release.promise;
				return answer;
			},
			pause,
			answer,
		],
		makeSettings(2),
	);
	const result = harness.prompt();
	const followUpText = "Check the answer";
	await started.promise;
	try {
		expect(await harness.session.prompt(followUpText, { streamingBehavior: "followUp" })).toBe(true);
	} finally {
		release.resolve();
	}
	expectRefusal(await result, harness.events, 2);
	expect(harness.provider.calls).toHaveLength(2);
	expect(harness.events.filter(event => event.type === "agent_start")).toHaveLength(1);
	expect(JSON.stringify(harness.provider.calls[1]?.context.messages)).toContain(followUpText);
});

it("(e) resets on new, committed switch, and clear, but not on reload or rollback", async () => {
	await using harness = createSession([answer], makeSettings(1), { persistent: true });
	const { session, provider } = harness;
	expect((await harness.prompt()).status).toBe("completed");
	await session.sessionManager.flush();
	const original = session.sessionFile!;

	// A continuation probes the count without resetting it like a new prompt would.
	const continueAfter = async (boundary: string, expectedCalls: number) => {
		session.agent.steer({ role: "user", content: boundary, timestamp: Date.now() });
		await session.agent.continue();
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(expectedCalls);
	};

	await session.reload();
	expect(session.sessionFile).toBe(original);
	await continueAfter("Unchanged reload", 1);

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const rejectCwdChange = vi.fn(async () => false);
	expect(await session.switchSession(target, { onCwdChange: rejectCwdChange })).toBe(false);
	expect(rejectCwdChange).toHaveBeenCalled();
	expect(session.sessionFile).toBe(original);
	await continueAfter("Rolled-back switch", 1);

	expect(await session.newSession()).toBe(true);
	await continueAfter("New session", 2);

	expect(await session.switchSession(original)).toBe(true);
	expect(session.sessionFile).toBe(original);
	await continueAfter("Committed switch", 3);

	expect(await session.resetSessionContext()).toBeDefined();
	await continueAfter("Cleared context", 4);
});

it("(e4) keeps the call spent by a prompt in the successful switch reconciler", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	await session.sessionManager.ensureOnDisk();
	const target = await saveOtherSession(session, session.sessionFile!);
	const reconcile = vi.fn(async () => {
		expect(session.sessionFile).toBe(target);
		const frame = await harness.prompt("reconciled");
		expect(frame.status).toBe("error");
		expect(frame.error?.message).toContain("overloaded_error");
	});
	session.setSessionSwitchReconciler(reconcile);

	expect(await session.switchSession(target)).toBe(true);
	expect(reconcile).toHaveBeenCalledTimes(1);
	await reconcile.mock.results[0]!.value;
	expect(provider.calls).toHaveLength(1);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e4) keeps the call spent by a prompt in the new session reconciler", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	await session.sessionManager.ensureOnDisk();
	const previous = session.sessionFile;
	const reconcile = vi.fn(async () => {
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(previous);
		const frame = await harness.prompt("reconciled");
		expect(frame.status).toBe("error");
		expect(frame.error?.message).toContain("overloaded_error");
	});
	session.setSessionSwitchReconciler(reconcile);

	expect(await session.newSession()).toBe(true);
	expect(reconcile).toHaveBeenCalledTimes(1);
	await reconcile.mock.results[0]!.value;
	expect(provider.calls).toHaveLength(1);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e4) keeps the call spent by a prompt the accepted cwd change starts in the target file", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	await using harness = createSession([callTool("target-tool"), answer], makeSettings(1), {
		persistent: true,
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	const { session, provider } = harness;
	await session.sessionManager.ensureOnDisk();
	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	let prompted: Promise<boolean> | undefined;
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(target);
		prompted = session.prompt("Run the tool in the target session");
		await toolStarted.promise;
		return true;
	});
	session.setSessionSwitchReconciler(async () => finishTool.resolve());

	try {
		expect(await session.switchSession(target, { onCwdChange })).toBe(true);
	} finally {
		finishTool.resolve();
	}
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(await prompted).toBe(true);
	await session.waitForIdle();
	expect(harness.toolExecutions).toEqual(["target-tool"]);
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it.each(["fork", "entry fork", "branch", "/btw branch"] as const)(
	"(e) keeps the spent call across %s and gives the next prompt a fresh count",
	async boundary => {
		await using harness = createSession([transient, pause], makeSettings(1, { "retry.enabled": false }), {
			persistent: true,
		});
		const { session, provider, events } = harness;
		expect((await harness.prompt()).error?.message).toContain("overloaded_error");
		expect(provider.calls).toHaveLength(1);
		await session.sessionManager.flush();
		const source = session.sessionFile!;

		if (boundary === "fork") {
			expect(await session.fork()).toBe(true);
		} else if (boundary === "entry fork") {
			const failed = session.sessionManager.getBranch().findLast(entry => entry.type === "message");
			expect(failed).toMatchObject({ message: { role: "assistant", stopReason: "error" } });
			expect(await session.fork(failed!.id)).toBe(true);
		} else if (boundary === "branch") {
			// Branching excludes the selected prompt, keeping the failed turn before it.
			const next = session.sessionManager.appendMessage({
				role: "user",
				content: "Draft another request",
				timestamp: Date.now(),
			});
			expect((await session.branch(next)).cancelled).toBe(false);
		} else {
			const manager = session.sessionManager;
			// A failed side answer makes the promoted turn eligible for /retry.
			const sideAnswer = { ...createAssistantMessage(""), content: [], stopReason: "error" as const };
			const result = await session.branchFromBtw(
				"A side question",
				sideAnswer,
				manager.getLeafId()!,
				manager.getSessionId(),
			);
			expect(result.cancelled).toBe(false);
		}
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(source);

		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(1);
		expect(session.requestCapRefusal?.code).toBe("model_call_cap");

		const beforePrompt = events.length;
		expectRefusal(await harness.prompt("after-boundary"), events.slice(beforePrompt), 1);
		expect(provider.calls).toHaveLength(2);
	},
);

it("(e) keeps the spent call on a switch rejected after a nested fork", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(target);
		expect(await session.fork()).toBe(true);
		expect(session.sessionFile).not.toBe(target);
		return false;
	});
	expect(await session.switchSession(target, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) keeps the spent call on a switch rejected after a nested clear", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(target);
		expect(await session.resetSessionContext()).toBeDefined();
		return false;
	});
	expect(await session.switchSession(target, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e3) keeps the retry spent during a switch rolled back after a nested clear", async () => {
	const runtime = new ExtensionRuntime();
	const loaded = await loadExtensionFromFactory(
		pi =>
			pi.on("session_before_switch", async () => {
				expect(await session.retry()).toBe(true);
				await session.waitForIdle();
			}),
		import.meta.dir,
		new EventBus(),
		runtime,
	);
	await using harness = createSession([transient, transient, answer], makeSettings(2, { "retry.enabled": false }), {
		persistent: true,
		extension: { loaded, runtime },
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	expect(provider.calls).toHaveLength(1);
	await session.sessionManager.flush();
	const source = session.sessionFile!;

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	expect(
		await session.switchSession(target, {
			onCwdChange: async () => {
				expect(provider.calls).toHaveLength(2);
				expect(await session.resetSessionContext()).toBeDefined();
				return false;
			},
		}),
	).toBe(false);
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(2);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) refuses a retry in the rollback reconciler after a nested /clear", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const onCwdChange = vi.fn(async () => {
		expect(session.sessionFile).toBe(target);
		expect(await session.resetSessionContext()).toBeDefined();
		return false;
	});
	const reconcile = vi.fn(async () => {
		expect(session.sessionFile).toBe(source);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(1);
		expect(session.requestCapRefusal?.code).toBe("model_call_cap");
	});
	session.setSessionSwitchReconciler(reconcile);

	expect(await session.switchSession(target, { onCwdChange })).toBe(false);
	expect(onCwdChange).toHaveBeenCalledTimes(1);
	expect(reconcile).toHaveBeenCalledTimes(1);
	await reconcile.mock.results[0]!.value;
});

it("(e1) keeps the spent call when a pre-switch hook switches away and back before vetoing", async () => {
	const runtime = new ExtensionRuntime();
	const loaded = await loadExtensionFromFactory(
		pi =>
			pi.on("session_before_switch", async event => {
				if (event.targetSessionFile !== target) return;
				await switchAwayAndBack();
				return { cancel: true };
			}),
		import.meta.dir,
		new EventBus(),
		runtime,
	);
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
		extension: { loaded, runtime },
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const other = await saveOtherSession(session, source);
	const target = path.join(path.dirname(source), "vetoed.jsonl");
	const switchAwayAndBack = vi.fn(async () => {
		expect(await session.switchSession(other)).toBe(true);
		expect(session.sessionFile).toBe(other);
		expect(await session.switchSession(source)).toBe(true);
	});

	expect(await session.switchSession(target)).toBe(false);
	expect(switchAwayAndBack).toHaveBeenCalledTimes(1);
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) keeps the spent call when the rollback reconciler switches away and back", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const other = await saveOtherSession(session, source);
	const target = path.join(path.dirname(source), "malformed.jsonl");
	await Bun.write(target, "{not a session header}\n");

	let switchedAwayAndBack = false;
	session.setSessionSwitchReconciler(async () => {
		session.setSessionSwitchReconciler(null);
		switchedAwayAndBack = (await session.switchSession(other)) && (await session.switchSession(source));
	});

	await expect(session.switchSession(target)).rejects.toThrow("the session header is missing or malformed");
	expect(switchedAwayAndBack).toBe(true);
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e1) keeps the spent call after a prompt runs in the rollback reconciler", async () => {
	await using harness = createSession([transient, answer], makeSettings(1, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	const firstPrompt = "Recover the original request";
	const secondPrompt = "Check a different request";
	expect(await session.prompt(firstPrompt)).toBe(true);
	await session.waitForIdle();
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	await session.sessionManager.flush();
	const source = session.sessionFile!;
	const other = await saveOtherSession(session, source);
	const target = path.join(path.dirname(source), "malformed.jsonl");
	await Bun.write(target, "{not a session header}\n");

	session.setSessionSwitchReconciler(async () => {
		session.setSessionSwitchReconciler(null);
		if (!(await session.switchSession(other))) return;
		await session.prompt(secondPrompt);
		await session.waitForIdle();
		await session.switchSession(source);
	});

	await expect(session.switchSession(target)).rejects.toThrow("the session header is missing or malformed");
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(
		provider.calls.map(call => JSON.stringify(call.context.messages.findLast(message => message.role === "user"))),
	).toEqual([expect.stringContaining(firstPrompt), expect.stringContaining(secondPrompt)]);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e2) keeps a source retry counted when reading the switch target fails", async () => {
	const storage = new FileSessionStorage();
	await using harness = createSession([transient, answer], makeSettings(2, { "retry.enabled": false }), {
		persistent: true,
		storage,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	expect(provider.calls).toHaveLength(1);
	const source = session.sessionFile!;
	const target = path.join(path.dirname(source), "malformed.jsonl");
	await Bun.write(target, "{not a session header}\n");

	const readStarted = Promise.withResolvers<void>();
	const finishRead = Promise.withResolvers<void>();
	const readText = storage.readText.bind(storage);
	vi.spyOn(storage, "readText").mockImplementation(async file => {
		if (file === target) {
			readStarted.resolve();
			await finishRead.promise;
		}
		return readText(file);
	});

	const switching = session.switchSession(target);
	try {
		await withTimeout(readStarted.promise, 1000, "The switch did not start reading the target");
		expect(session.sessionFile).toBe(source);
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(2);
	} finally {
		finishRead.resolve();
		await expect(switching).rejects.toThrow("the session header is missing or malformed");
	}
	expect(session.sessionFile).toBe(source);

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(2);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e2) keeps the restored prompt's count after another prompt runs during a failed switch", async () => {
	await using harness = createSession([transient, transient, answer], makeSettings(2, { "retry.enabled": false }), {
		persistent: true,
	});
	const { session, provider } = harness;
	expect((await harness.prompt()).error?.message).toContain("overloaded_error");
	expect(provider.calls).toHaveLength(1);
	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(2);
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	await session.sessionManager.flush();
	const source = session.sessionFile!;

	using targetCwd = TempDir.createSync("@omp-model-call-switch-");
	const other = SessionManager.create(targetCwd.path(), targetCwd.path());
	await other.ensureOnDisk();
	const target = other.getSessionFile()!;
	await other.close();
	const secondPrompt = "Check a different request";
	const onCwdChange = async () => {
		expect(await session.prompt(secondPrompt)).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(3);
		expect(JSON.stringify(provider.calls[2]?.context.messages)).toContain(secondPrompt);
		return false;
	};
	expect(await session.switchSession(target, { onCwdChange })).toBe(false);
	expect(session.sessionFile).toBe(source);
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });

	expect(await session.retry()).toBe(true);
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(3);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
});

it("(e) drains a queued follow-up once after a cost refusal during a fork", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	const forkHookStarted = Promise.withResolvers<void>();
	const finishForkHook = Promise.withResolvers<void>();
	const runtime = new ExtensionRuntime();
	const loaded = await loadExtensionFromFactory(
		pi =>
			pi.on("session_switch", async event => {
				if (event.reason !== "fork") return;
				forkHookStarted.resolve();
				await finishForkHook.promise;
			}),
		import.meta.dir,
		new EventBus(),
		runtime,
	);
	await using harness = createSession(
		[{ ...callTool("costly"), usage: { cost: { total: 1 } } }, answer],
		makeSettings(undefined, { "session.maxCost": 1 }),
		{
			persistent: true,
			extension: { loaded, runtime },
			waitForTool: () => {
				toolStarted.resolve();
				return finishTool.promise;
			},
		},
	);
	const { session, events, provider } = harness;
	await session.sessionManager.ensureOnDisk();
	const source = session.sessionFile;
	const forking = session.fork();
	session.subscribe(event => {
		if (event.type === "notice" && event.level === "error" && event.source === COST_GATE_NOTICE_SOURCE) {
			finishForkHook.resolve();
		}
	});
	const followUpText = "Keep this follow-up in the fork";
	try {
		await withTimeout(forkHookStarted.promise, 1000, "The fork did not reach its switch hook");
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(source);
		const prompting = harness.prompt();
		await withTimeout(toolStarted.promise, 1000, "The prompt did not start its tool during the fork");
		expect(await session.prompt(followUpText, { streamingBehavior: "followUp" })).toBe(true);
		expect(session.queuedMessageCount).toBe(1);
		finishTool.resolve();

		expect(await withTimeout(forking, 1000, "The cost refusal did not release the fork hook")).toBe(true);
		expect((await prompting).error?.code).toBe("cost_cap");
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(1);
		expect(events.filter(event => event.type === "agent_start")).toHaveLength(2);
		expect(session.queuedMessageCount).toBe(0);
		expect(session.buildDisplaySessionContext().messages).toContainEqual(
			expect.objectContaining({ role: "user", content: [{ type: "text", text: followUpText }] }),
		);
	} finally {
		finishForkHook.resolve();
		finishTool.resolve();
		await forking;
	}
});

it("(e) reports a refused automatic retry as failed when a fork finishes at the refusal", async () => {
	await using harness = createSession([transient, answer], makeSettings(1), { persistent: true });
	const { session, events, provider } = harness;
	const retryReady = Promise.withResolvers<void>();
	const fileReady = Promise.withResolvers<void>();
	const finishFork = Promise.withResolvers<void>();
	const manager = session.sessionManager;
	const forkFile = manager.fork.bind(manager);
	// Let the real file write finish, but return to the session boundary only after the retry is refused.
	vi.spyOn(manager, "fork").mockImplementation(async spend => {
		const result = await forkFile(spend);
		fileReady.resolve();
		await finishFork.promise;
		return result;
	});
	let preparedCalls = 0;
	session.agent.addBeforeModelCallHook(async () => {
		if (++preparedCalls !== 2) return;
		retryReady.resolve();
		await fileReady.promise;
	});
	session.subscribe(event => {
		if (event.type === "notice" && event.source === MODEL_CALL_CAP_NOTICE_SOURCE) finishFork.resolve();
	});
	const source = session.sessionFile;
	const prompting = harness.prompt();
	let forking: Promise<boolean> | undefined;
	try {
		await withTimeout(retryReady.promise, 1000, "The automatic retry did not reach model-call preparation");
		forking = session.fork();
		expect(await withTimeout(forking, 1000, "The model-call refusal did not release the fork")).toBe(true);
		expect(session.sessionFile).toBeDefined();
		expect(session.sessionFile).not.toBe(source);

		const frame = await withTimeout(prompting, 1000, "The refused retry did not finish");
		expect(provider.calls).toHaveLength(1);
		expectRefusal(frame, events, 1);
		expect(events.filter(event => event.type === "auto_retry_end")).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: frame.error?.message }),
		]);
	} finally {
		fileReady.resolve();
		finishFork.resolve();
		await forking;
	}
});

it("(f) starts a fresh count for a new prompt after a refusal", async () => {
	await using harness = createSession([pause, answer], makeSettings(1));
	const limited = await harness.prompt("limited");
	expectRefusal(limited, harness.events, 1);
	const fresh = await harness.prompt("fresh");
	expect(harness.provider.calls).toHaveLength(2);
	expect(fresh).toMatchObject({ id: "fresh", status: "completed" });
	expect(fresh.error).toBeUndefined();
});

it("(g) sends no request when a tool finishes during disposal before the agent aborts", async () => {
	const toolStarted = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	await using harness = createSession([callTool("during-disposal"), answer], makeSettings(1), {
		waitForTool: () => {
			toolStarted.resolve();
			return finishTool.promise;
		},
	});
	// Disposal abandons the open run without an RPC result; the prompt still resolves.
	const result = harness.session.prompt("Complete the task and report the result.");
	await toolStarted.promise;
	// The host starts disposal before awaiting its own teardown and calling dispose().
	harness.session.beginDispose();
	finishTool.resolve();
	await result;
	await harness.session.dispose();
	expect(harness.provider.calls).toHaveLength(1);
});

it("(h) counts from the next call if the run already has a gate, or from the next run otherwise", async () => {
	for (const maxCost of [undefined, 10]) {
		const settings = makeSettings(undefined, { "retry.enabled": false, "session.maxCost": maxCost });
		const toolStarted = Promise.withResolvers<void>();
		const finishTool = Promise.withResolvers<void>();
		await using harness = createSession(
			[callTool("held"), callTool("same-loop"), transient, pause, pause],
			settings,
			{
				waitForTool: () => {
					toolStarted.resolve();
					return finishTool.promise;
				},
			},
		);
		const { session, provider, events } = harness;
		const result = harness.prompt();
		await toolStarted.promise;
		try {
			cfgSessionMaxModelCalls.override(settings, 1);
		} finally {
			finishTool.resolve();
		}
		const frame = await result;
		expect(events.filter(event => event.type === "agent_start")).toHaveLength(1);
		if (maxCost !== undefined) {
			expectRefusal(frame, events, 1);
			// The first call predates registration; the next call spends the new limit.
			expect(provider.calls).toHaveLength(2);
			continue;
		}

		expect(frame.error?.message).toContain("overloaded_error");
		expect(session.requestCapRefusal).toBeUndefined();
		expect(provider.calls).toHaveLength(3);

		// The retry's first call now counts; the pause_turn resample would exceed the limit.
		expect(await session.retry()).toBe(true);
		await session.waitForIdle();
		expect(provider.calls).toHaveLength(4);
		expect(session.requestCapRefusal?.code).toBe("model_call_cap");

		const beforeNextPrompt = events.length;
		expectRefusal(await harness.prompt("next-prompt"), events.slice(beforeNextPrompt), 1);
		expect(provider.calls).toHaveLength(5);
	}
});

it("wakes a parent paused after a model call cap refusal when its child starts waiting", async () => {
	const settings = makeSettings(1);
	const registry = new AgentRegistry();
	await using harness = createSession([pause, answer], settings, { agentRegistry: registry });
	const { session, provider, events } = harness;
	registry.register({
		id: "ModelCapChild",
		displayName: "ModelCapChild",
		kind: "sub",
		parentId: "ModelCapParent",
		session: { runStartedAt: Date.now() } as unknown as AgentSessionHandle,
	});
	await session.prompt("Ask the child, then wait");
	await session.waitForIdle();
	expect(provider.calls).toHaveLength(1);
	expect(session.requestCapRefusal?.code).toBe("model_call_cap");
	expect(events.filter(event => event.type === "agent_pause")).toEqual([expect.objectContaining({ awaiting: true })]);
	expect(session.wakeSources?.agents).toEqual(["ModelCapChild"]);

	cfgSessionMaxModelCalls.override(settings, 2);
	const release = registry.awaits.hold("ModelCapChild", ["ModelCapParent"], { interruptible: true, message: true });
	try {
		await session.waitForRunEnd();
		expect(provider.calls).toHaveLength(2);
		expect(JSON.stringify(provider.calls[1]?.context.messages)).toContain("waiting for your next message");
	} finally {
		release();
	}
});

it("preserves the count when the caller steers a live run", async () => {
	const started = Promise.withResolvers<void>();
	const steered = Promise.withResolvers<void>();
	await using harness = createSession(
		[
			async () => {
				started.resolve();
				await steered.promise;
				return callTool("allowed");
			},
			pause,
			answer,
		],
		makeSettings(2),
	);
	const result = harness.prompt();
	await started.promise;
	try {
		await harness.session.prompt("Steer this run", { streamingBehavior: "steer" });
	} finally {
		steered.resolve();
	}
	const frame = await result;
	expect(harness.provider.calls).toHaveLength(2);
	expect(JSON.stringify(harness.provider.calls[1]?.context.messages)).toContain("Steer this run");
	expectRefusal(frame, harness.events, 2);
});

it("sends the continued calls normally when the limit is unset or removed", async () => {
	const settings = makeSettings();
	await using harness = createSession([transient, answer, pause, pause, answer], settings);
	expect((await harness.prompt("unset")).status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(2);
	cfgSessionMaxModelCalls.override(settings, 1);
	expectRefusal(await harness.prompt("set"), harness.events, 1);
	expect(harness.provider.calls).toHaveLength(3);
	cfgSessionMaxModelCalls.override(settings, undefined);
	expect((await harness.prompt("removed")).status).toBe("completed");
	expect(harness.provider.calls).toHaveLength(5);
});

it("leaves an abort before the next dispatch retryable without registering a gate when unset", async () => {
	// Agent records the pre-dispatch abort whether or not a gate exists.
	// Check registration at its public boundary as well as the retry outcome.
	const registerGate = vi.spyOn(Agent.prototype, "addBeforeModelCall");
	await using harness = createSession([callTool("allowed"), answer], makeSettings());
	const beforeDispatch = Promise.withResolvers<void>();
	let preparedCalls = 0;
	harness.session.agent.addBeforeModelCallHook(async signal => {
		if (++preparedCalls !== 2) return;
		if (!signal) throw new Error("Expected a model-call preparation signal");
		const interrupted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
		beforeDispatch.resolve();
		await interrupted.promise;
	});

	const prompting = harness.prompt();
	await beforeDispatch.promise;
	await harness.session.abort();
	expect((await prompting).status).toBe("aborted");
	expect(harness.provider.calls).toHaveLength(1);
	expect(await harness.session.retry()).toBe(true);
	await harness.session.waitForIdle();
	expect(harness.provider.calls).toHaveLength(2);
	expect(registerGate).not.toHaveBeenCalled();
});

it("does not charge the auto-thinking judge's request to the main loop", async () => {
	const judge = getBundledModel("anthropic", "claude-sonnet-4-6")!;
	const settings = makeSettings(2);
	await using harness = createSession([callTool("allowed"), pause], settings, { judge });
	const judgeRequest = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("medium"));
	harness.session.setThinkingLevel(AUTO_THINKING);
	const frame = await harness.prompt();
	expect(judgeRequest).toHaveBeenCalledTimes(1);
	expect(judgeRequest.mock.calls[0]?.[0].id).toBe(judge.id);
	expect(harness.provider.calls).toHaveLength(2);
	expectRefusal(frame, harness.events, 2);
});

it("does not charge a pre-prompt compaction request to the main loop", async () => {
	const settings = makeSettings(2, {
		"compaction.enabled": true,
		"compaction.methodOrder": ["soft"],
		"compaction.keepRecentTokens": 1,
	});
	const compactor = createMockModel({ handler: { content: ["Preserved context from earlier requests."] } });
	vi.spyOn(ai, "completeSimple").mockImplementation((model, context, options) =>
		compactor.stream(model, context, options).result(),
	);
	await using harness = createSession([callTool("allowed"), pause], settings);
	const old = createAssistantMessage("An answer worth preserving. ".repeat(100));
	const overflow = {
		...createAssistantMessage(""),
		model: claude.id,
		stopReason: "error",
		errorMessage: "prompt is too long",
	} as const;
	for (const message of [
		{ role: "user", content: "Earlier question", timestamp: Date.now() } as const,
		old,
		{ role: "user", content: "Previous question", timestamp: Date.now() } as const,
		overflow,
	]) {
		harness.session.sessionManager.appendMessage(message);
		harness.session.agent.appendMessage(message);
	}
	const frame = await harness.prompt();
	// Soft compaction generates both a history summary and a short summary.
	expect(compactor.calls).toHaveLength(2);
	expect(JSON.stringify(harness.provider.calls[0]?.context.messages)).toContain(
		"Preserved context from earlier requests",
	);
	expect(harness.provider.calls).toHaveLength(2);
	expectRefusal(frame, harness.events, 2);
});

it("rejects invalid configured and CLI limits with a usage error", async () => {
	for (const value of [0, -1, 1.5, "x"]) {
		expect(() => makeSettings(undefined, { "session.maxModelCalls": value })).toThrow(
			"Invalid session.maxModelCalls",
		);
		expect(() => parseArgs(["--max-model-calls", String(value)])).toThrow("Invalid --max-model-calls value");
	}
	expect(parseArgs(["--max-model-calls"]).invalidFlagValues).toEqual([
		"--max-model-calls requires a positive integer.",
	]);
	const previousExitCode = process.exitCode;
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		await runCli(["--max-model-calls", "1.5", "--print", "hello"]);
		expect(process.exitCode).toBe(2);
		expect(stderr.mock.calls.flat().join("")).toContain("Invalid --max-model-calls value");
	} finally {
		process.exitCode = previousExitCode ?? 0;
	}
});

it("uses the CLI model call limit instead of the configured setting", async () => {
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime(claude.provider, "test-key");
	const settings = makeSettings(3, { "marketplace.autoUpdate": "off" });
	const provider = createMockModel({ id: claude.id, provider: claude.provider, responses: [pause, answer] });
	const argv = [
		"--max-model-calls",
		"1",
		"--model",
		`${claude.provider}/${claude.id}`,
		"--offline",
		"--no-session",
		"--no-tools",
		"--no-skills",
		"--no-rules",
		"--no-lsp",
		"--no-judge",
		"--no-spotlight",
		"--print",
		"Work on the task",
	];
	vi.spyOn(ai, "streamSimple").mockImplementation(provider.stream);
	const quit = vi.spyOn(postmortem, "quit").mockResolvedValue(undefined);
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	let stderrText: string;
	try {
		await runRootCommand(parseArgs(argv), argv, { discoverAuthStorage: async () => auth, settings });
		stderrText = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
	} finally {
		stderr.mockRestore();
		auth.close();
	}
	expect(provider.calls).toHaveLength(1);
	expect(quit).toHaveBeenCalledWith(4);
	expect(stderrText).toMatch(/^Model call limit reached:/m);
});

for (const mode of ["text", "json"] as const) {
	it(`print mode reports the refusal on the ${mode === "text" ? "stderr" : "JSON event"} channel and exits 4`, async () => {
		await using harness = createSession([pause, answer], makeSettings(1));
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			const callback = args.at(-1);
			if (typeof callback === "function") (callback as (error?: Error | null) => void)(null);
			return true;
		});
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		let status: number;
		let stdoutText: string;
		let stderrText: string;
		try {
			status = await runPrintMode(harness.session, { mode, initialMessage: "Work on the task" });
			stdoutText = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
			stderrText = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
		} finally {
			stdout.mockRestore();
			stderr.mockRestore();
		}
		expect(harness.provider.calls).toHaveLength(1);
		expect(status).toBe(4);
		if (mode === "text") {
			expect(stderrText).toMatch(/^Model call limit reached:/m);
			expect(stderrText.match(/Model call limit reached/g)).toHaveLength(1);
		} else {
			expect(stderrText).not.toContain("Model call limit reached");
			expect(stdoutText.match(/"source":"model-call-cap"/g)).toHaveLength(1);
		}
		expect(stdoutText).not.toContain("Task complete.");
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	clearOmpExtensionCliRoots();
});
