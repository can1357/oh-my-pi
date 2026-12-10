import { afterEach, describe, expect, it, vi } from "bun:test";
import { AgentBusyError, type AgentTelemetryConfig, type Tracer } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions, LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type ExecutorOptions,
	finalizeSubprocessOutput,
	runSubagentFollowUpTurn,
	runSubprocess,
	SUBAGENT_WARNING_EMPTY_MESSAGE,
	SUBAGENT_WARNING_MISSING_YIELD,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { logger } from "@oh-my-pi/pi-utils";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { toolCallResponse, useSessionHarness } from "../helpers/agent-session-8";
import { createSessionDefaults } from "../helpers/session-defaults";

interface PromptCtx {
	text: string;
	options?: PromptOptions;
	promptIndex: number;
	emit: (event: AgentSessionEvent) => void;
	state: { messages: AssistantMessage[] };
}

const YIELD_ERROR = "result must be an object containing either data or error";
let toolCallSeq = 0;

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function yieldEnd(details: Record<string, unknown>, isError = false): AgentSessionEvent {
	const text = isError ? String(details.error) : "Result submitted.";
	return {
		type: "tool_execution_end",
		toolCallId: `tool-${++toolCallSeq}`,
		toolName: "yield",
		result: { content: [{ type: "text", text }], details },
		isError,
	};
}

const yieldOk = (data: unknown = { ok: true }) => yieldEnd({ status: "success", data });
const yieldMalformed = () => yieldEnd({ status: "error", error: YIELD_ERROR }, true);

/** Records an assistant turn the way the agent loop does: into state, then as message_end. */
function stop({ state, emit }: PromptCtx, message: string | AssistantMessage): void {
	const msg = typeof message === "string" ? assistant(message) : message;
	state.messages.push(msg);
	emit({ type: "message_end", message: msg });
}

/** Mock session; `extra` property descriptors (getters included) are copied onto it. */
function createMockSession(onPrompt: (ctx: PromptCtx) => void | Promise<void>, extra: object = {}): AgentSession {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const state = { messages: [] as AssistantMessage[] };
	let promptIndex = 0;
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const session = {
		...createSessionDefaults(),
		state,
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["read", "yield"],
		getEnabledToolNames: () => ["read", "yield"],
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		prompt: async (text: string, options?: PromptOptions) => {
			await onPrompt({ text, options, promptIndex: ++promptIndex, emit, state });
			return true;
		},
		getLastAssistantMessage: () => state.messages.at(-1),
	};
	Object.defineProperties(session, Object.getOwnPropertyDescriptors(extra));
	return session as unknown as AgentSession;
}

const yieldingSession = (data?: unknown, extra?: object) => createMockSession(({ emit }) => emit(yieldOk(data)), extra);

const modelRegistry = (extra: object = {}) => ({ refresh: async () => {}, ...extra }) as unknown as ModelRegistry;

const baseAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };
const baseOptions = {
	cwd: "/tmp",
	agent: baseAgent,
	task: "do work",
	index: 0,
	id: "subagent-1",
	settings: Settings.isolated(),
	modelRegistry: modelRegistry(),
	enableLsp: false,
};
/** Runs `session` as a fresh subagent; `opts` is what createAgentSession received. */
async function run(session: AgentSession | undefined, overrides: Partial<ExecutorOptions> = {}) {
	const spy = vi.spyOn(sdkModule, "createAgentSession");
	if (session) {
		spy.mockResolvedValue({
			session,
			extensionsResult: {} as unknown as LoadExtensionsResult,
			setToolUIContext: () => {},
			eventBus: new EventBus(),
		});
	}
	const result = await runSubprocess({ ...baseOptions, ...overrides });
	return { result, opts: spy.mock.calls[0]?.[0], calls: spy.mock.calls.length };
}
/** Drives a pooled follow-up turn for `id`, registering `session` for the duration. */
async function followUp(id: string, session?: AgentSession, extra: object = {}) {
	if (session) AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session });
	try {
		return await runSubagentFollowUpTurn({ ...baseOptions, id, message: "batch work", ...extra });
	} finally {
		AgentRegistry.global().unregister(id);
	}
}

function systemPromptOf(opts: { systemPrompt?: unknown } | undefined, base: string[]): string[] {
	const builder = opts?.systemPrompt;
	if (typeof builder !== "function") throw new Error("Expected system prompt builder");
	return builder(base);
}

/** Pool-contract trackers: `isStreaming` stays true until `waitForIdle` runs `streamingUntilWait` times. */
function poolTrackers(calls: string[], tag: string, streamingWaits = 0) {
	let waits = 0;
	return {
		get isStreaming() {
			return waits < streamingWaits;
		},
		setWorkPoolYieldItems: async () => {
			calls.push(`setYield${tag}`);
		},
		waitForIdle: async () => {
			waits++;
			calls.push(`waitForIdle${tag}`);
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runSubprocess", () => {
	const harness = useSessionHarness();

	it("waits for session_start extension user messages before prompting the subagent", async () => {
		let sendUserMessage: ExtensionActions["sendUserMessage"] | undefined;
		let messageInFlight = false;
		let sendStarted = false;
		const session = createMockSession(
			({ emit }) => {
				if (messageInFlight) throw new AgentBusyError();
				emit(yieldOk());
			},
			{
				sendUserMessage: async () => {
					sendStarted = true;
					messageInFlight = true;
					await Bun.sleep(20);
					messageInFlight = false;
				},
				extensionRunner: {
					initialize: (actions: ExtensionActions) => {
						sendUserMessage = actions.sendUserMessage;
					},
					onError: () => {},
					emit: async (event: { type: string }) => {
						if (event.type === "session_start") sendUserMessage?.("hello", { deliverAs: "followUp" });
					},
				},
			},
		);

		const { result } = await run(session);

		expect(sendStarted).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
	});

	it("appends the per-spawn subagent prompt after the default blocks so the static prefix stays shared", async () => {
		let userPrompt = "";
		const session = createMockSession(({ text, emit }) => {
			userPrompt = text;
			emit(yieldOk());
		});
		const { opts } = await run(session);

		const systemPrompt = systemPromptOf(opts, ["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt.slice(0, 2)).toEqual(["system", "<project-context>\ncwd\n</project-context>"]);
		expect(systemPrompt).toHaveLength(3);
		expect(systemPrompt[2]).toContain(baseAgent.systemPrompt);
		// Subagents get their background inside the assignment, never a parent-conversation CONTEXT dump.
		expect(systemPrompt[2]).not.toMatch(/CONTEXT\n=+/);
		expect(userPrompt).not.toMatch(/CONTEXT\n=+/);
	});

	it("resets yield state after an intervening wake wins the follow-up prompt race", async () => {
		let prompts = 0;
		let wakeEmitted = false;
		let emitWake: ((event: AgentSessionEvent) => void) | undefined;
		const yieldTool = new YieldTool({
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			outputSchema: {},
		});
		const session = createMockSession(
			({ emit }) => {
				emitWake ??= emit;
				// An IRC wake owns the session when the follow-up first dispatches.
				if (++prompts === 1) throw new AgentBusyError("wake turn is running");
				emit(yieldOk({ batch: true }));
			},
			{
				getToolByName: (name: string) => (name === "yield" ? yieldTool : undefined),
				setWorkPoolYieldItems: async () => {},
				waitForIdle: async () => {
					// The wake turn yields while the batch backs off. The batch monitor must be detached,
					// so this yield neither marks the batch yielded nor leaks wake output into its result.
					if (wakeEmitted) return;
					wakeEmitted = true;
					emitWake?.(yieldOk({ intruder: true }));
					await yieldTool.execute("wake-section", { type: ["findings"], data: "wake section" });
				},
			},
		);

		const result = await followUp("subagent-race", session, { outputSchema: {} });

		expect(prompts).toBe(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
		expect(result.output).not.toContain("intruder");
		await expect(yieldTool.execute("empty-after-race", { type: "result" })).rejects.toThrow(/none were submitted/);
	});

	it("waits out a running turn before installing the pooled contract", async () => {
		// Installing pooled items under the running wake would reject its in-flight calls.
		const calls: string[] = [];
		const session = yieldingSession({ batch: true }, poolTrackers(calls, "", 1));
		const result = await followUp("subagent-prewait", session);
		expect(calls.slice(0, 2)).toEqual(["waitForIdle", "setYield"]);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"batch": true');
	});

	it("fails the follow-up instead of installing under a wedged turn", async () => {
		// Installing would corrupt the active turn and waiting forever would hang the pool.
		const calls: string[] = [];
		const session = createMockSession(() => {}, poolTrackers(calls, "", Infinity));
		await expect(followUp("subagent-wedged", session)).rejects.toThrow("stayed busy through 3 ownership waits");
		expect(calls).toEqual(["waitForIdle", "waitForIdle", "waitForIdle"]);
	});

	it.each([
		// The idle TTL fires during the install rebuild: drive the revived replacement, not the corpse.
		[
			"drives the reacquired session when parking replaces the worker mid-install",
			0,
			["setYield:stale", "setYield:revived"],
		],
		// An IRC delivery revives the replacement straight into a wake: wait it out before installing.
		[
			"waits out a wake running on the replacement worker before reinstalling",
			1,
			["setYield:stale", "waitForIdle:revived", "setYield:revived"],
		],
	])("%s", async (_name, revivedStreamingWaits, expectedCalls) => {
		const calls: string[] = [];
		const stale = createMockSession(() => {}, poolTrackers(calls, ":stale"));
		const revived = yieldingSession({ revived: true }, poolTrackers(calls, ":revived", revivedStreamingWaits));
		const ensureLive = vi
			.spyOn(AgentLifecycleManager.global(), "ensureLive")
			.mockResolvedValueOnce(stale)
			.mockResolvedValue(revived);

		const result = await followUp("subagent-revive", undefined);

		expect(ensureLive).toHaveBeenCalledTimes(3);
		expect(calls).toEqual(expectedCalls);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"revived": true');
	});

	it("fails fast when parking replaces the worker on every install", async () => {
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive");
		for (let i = 0; i < 4; i++) {
			ensureLive.mockResolvedValueOnce(createMockSession(() => {}, { setWorkPoolYieldItems: async () => {} }));
		}
		await expect(followUp("subagent-churn", undefined)).rejects.toThrow("was replaced during every install attempt");
		expect(ensureLive).toHaveBeenCalledTimes(4);
	});

	it("returns the final message verbatim, with no yield tool or reminders, when unstructured", async () => {
		const report = "## Summary\nAuth lives in `src/auth.ts:10-40`.";
		let prompts = 0;
		const session = createMockSession(ctx => {
			prompts++;
			const working = assistant("Looking at auth first.", { stopReason: "toolUse" });
			working.content.push({ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } });
			const final = assistant(report);
			stop(ctx, working);
			stop(ctx, final);
			ctx.emit({ type: "agent_end", messages: [working, final] });
		});

		const { result, opts } = await run(session, { agent: { ...baseAgent, tools: ["read", "yield"] } });

		expect(opts?.requireYieldTool).toBe(false);
		expect(opts?.toolNames).toEqual(["read"]);
		expect(systemPromptOf(opts, ["system"]).at(-1)).toContain("your final message is your result");
		expect(prompts).toBe(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("returns only the text after Cursor's last server-resolved tool call", async () => {
		const report = "## Result\nThe auth lookup is complete.";
		const session = createMockSession(ctx => {
			const final = assistant("Checking auth.", { api: "cursor-agent", provider: "cursor" });
			for (const name of ["edit", "read"]) {
				const call = { type: "toolCall" as const, id: name, name, arguments: {}, [kCursorExecResolved]: true };
				final.content.push(call);
			}
			final.content.push({ type: "text", text: report });
			stop(ctx, final);
			ctx.emit({ type: "agent_end", messages: [final] });
		});
		const { result } = await run(session);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(report);
	});

	it("collects each stopped loop's output once across pauses and the run end", async () => {
		const session = createMockSession(ctx => {
			if (ctx.promptIndex > 1) return;
			for (const [text, yielded] of [
				["First.", false],
				["Second.", true],
			] as const) {
				const msg = assistant(text);
				ctx.emit({ type: "agent_start" } as AgentSessionEvent);
				stop(ctx, msg);
				ctx.emit({ type: "agent_pause", messages: [msg], yielded, awaiting: yielded });
			}
			// Nothing woke the paused run: it ends with the paused loop's messages again.
			ctx.emit({ type: "agent_end", messages: [ctx.state.messages[1]] });
		});
		const { result } = await run(session, { outputSchema: {} });
		// Accumulated loop output is only the fallback of a yield-bound run, under the missing-yield warning.
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_MISSING_YIELD);
		expect(result.output).toBe(`${SUBAGENT_WARNING_MISSING_YIELD}\n\nFirst.Second.`);
	});

	it.each([
		["prose follows a locally runnable tool call in the stop turn", true],
		["the run ends without a final message", false],
	])("fails an unstructured run when %s", async (_name, withToolCall) => {
		let prompts = 0;
		const session = createMockSession(ctx => {
			prompts++;
			const msg = assistant("");
			if (withToolCall) {
				msg.content.push(
					{ type: "toolCall", id: "tool-read", name: "read", arguments: { path: "src/auth.ts" } },
					{ type: "text", text: "The auth lookup is complete." },
				);
			}
			stop(ctx, msg);
			ctx.emit({ type: "agent_end", messages: [msg] });
		});
		const { result } = await run(session);
		expect(prompts).toBe(1);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(SUBAGENT_WARNING_EMPTY_MESSAGE);
	});

	it.each([
		["sends a reminder when the subagent stops without yield", undefined, yieldOk({ done: true }), '"done": true'],
		[
			"retries when the yield tool errors before succeeding",
			yieldEnd({ status: "error", error: "Output does not match schema" }, true),
			yieldOk(),
			'"ok": true',
		],
		[
			"keeps the null-data warning when yield succeeds without data",
			undefined,
			yieldEnd({ status: "success" }),
			"SYSTEM WARNING: Subagent called yield with null data.",
		],
	])("%s", async (_name, firstYield, secondYield, expected) => {
		const attributions: Array<PromptOptions["attribution"]> = [];
		const session = createMockSession(ctx => {
			attributions.push(ctx.options?.attribution);
			if (ctx.promptIndex > 1) return ctx.emit(secondYield);
			stop(ctx, "did some work");
			if (firstYield) ctx.emit(firstYield);
		});
		const { result } = await run(session, { outputSchema: {} });
		expect(attributions).toEqual(["agent", "agent"]);
		expect(result.output).toContain(expected);
		expect(result.output.includes("SYSTEM WARNING")).toBe(expected.startsWith("SYSTEM WARNING"));
	});

	it.each([
		["fails instead of waiting forever when yield submit errors repeat", undefined, false],
		["ignores malformed yield siblings after a valid yield", yieldOk(), true],
		[
			"fails when malformed yields repeat after an incremental yield section",
			yieldEnd({ status: "success", data: { note: "partial" }, type: ["section"] }),
			false,
		],
	])("%s", async (_name, leading, validYield) => {
		const released = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			released.resolve();
		};
		const session = createMockSession(
			async ctx => {
				if (leading) ctx.emit(leading);
				for (let attempt = 1; attempt <= 6; attempt++) {
					stop(ctx, `malformed yield attempt ${attempt}`);
					ctx.emit(yieldMalformed());
				}
				await released.promise;
			},
			{ abort },
		);
		const { result } = await run(session);

		expect(result.aborted).toBe(false);
		expect(aborts).toBe(1);
		if (validYield) {
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain('"ok": true');
			expect(result.stderr).toBe("");
			expect(result.error).toBeUndefined();
		} else {
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("Subagent submitted invalid yield results 6 times");
			expect(result.stderr).toContain("stopping to avoid an infinite submit loop");
			expect(result.stderr).toContain(YIELD_ERROR);
			expect(result.error).toBe(result.stderr);
		}
	});

	it("waits for yield-triggered abort cleanup before resolving the subagent", async () => {
		const promptCleanup = Promise.withResolvers<void>();
		const abortCleanup = Promise.withResolvers<void>();
		const validYieldEmitted = Promise.withResolvers<void>();
		let aborts = 0;
		const abort = async () => {
			aborts++;
			promptCleanup.resolve();
			await abortCleanup.promise;
		};
		const session = createMockSession(
			async ctx => {
				if (ctx.promptIndex === 1) {
					stop(ctx, "malformed yield attempt");
					return ctx.emit(yieldMalformed());
				}
				ctx.emit(yieldOk());
				validYieldEmitted.resolve();
				await promptCleanup.promise;
			},
			{ abort },
		);
		let settled = false;
		const resultPromise = run(session, { outputSchema: {} }).finally(() => {
			settled = true;
		});

		await validYieldEmitted.promise;
		// Real delay: the executor must stay unsettled while abort cleanup is pending.
		await Bun.sleep(20);
		expect(aborts).toBe(1);
		expect(settled).toBe(false);

		abortCleanup.resolve();
		const { result } = await resultPromise;
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain('"ok": true');
	});

	it.each([
		// A real run failure is not masked by a successful yield.
		[{ rawOutput: "partial output", stderr: "Provider returned error finish_reason", doneAborted: false }, 1],
		// A valid yield clears internal termination without stderr.
		[{ rawOutput: "", stderr: "", doneAborted: true }, 0],
	])("finalizes yield over run status %o", (input, exitCode) => {
		const result = finalizeSubprocessOutput({
			...input,
			exitCode: 1,
			signalAborted: false,
			yieldItems: [{ status: "success", data: { ok: true } }],
			outputSchema: undefined,
		});
		expect(result.exitCode).toBe(exitCode);
		expect(result.stderr).toBe(input.stderr);
		expect(result.rawOutput).toContain('"ok": true');
	});

	it("traces a partial terminal yield as a submission when the task rejects it", async () => {
		const exporter = new InMemorySpanExporter();
		const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
		try {
			const outputSchema = {
				type: "object",
				required: ["summary", "notes"],
				properties: { summary: { type: "string" }, notes: { type: "string" } },
			};
			const submittedSummary = "partial summary";
			const { session, settings } = harness.create({
				settings: { "task.workerThreads": 0 },
				mock: {
					responses: [
						toolCallResponse("yield", { type: ["summary"], data: submittedSummary }, "section"),
						toolCallResponse("yield", { type: "result" }, "finalize"),
					],
				},
				tools: [
					new YieldTool({
						cwd: harness.cwd,
						hasUI: false,
						getSessionFile: () => null,
						getSessionSpawns: () => "*",
						settings: Settings.isolated(),
						outputSchema,
					}),
				],
				agent: { telemetry: { tracer: provider.getTracer("task-yield-test"), captureMessageContent: true } },
			});
			const { result } = await run(session, {
				id: "subagent-partial-yield",
				cwd: harness.cwd,
				modelRegistry: harness.modelRegistry,
				settings,
				outputSchema,
				outputSchemaMode: "strict",
				outputSchemaSource: "caller",
			});

			expect(result.exitCode).toBe(1);
			expect(JSON.parse(result.output)).toMatchObject({ error: "schema_violation", missingRequired: ["notes"] });

			const spans = exporter.getFinishedSpans();
			const invoke = spans.find(span => span.name.startsWith("invoke_agent"));
			expect(invoke?.attributes["omp.gen_ai.agent.output.disposition"]).toBe("submitted");
			expect(invoke?.attributes["output.value"]).toBeUndefined();
			const section = spans.find(span => span.attributes["gen_ai.tool.call.id"] === "section");
			expect(JSON.parse(section?.attributes["output.value"] as string)).toMatchObject({
				details: { status: "success", data: submittedSummary },
			});
		} finally {
			await provider.shutdown();
		}
	});

	it("uses provided thinking level when model override has no explicit suffix", async () => {
		const { opts } = await run(yieldingSession(), {
			modelOverride: "openai/gpt-4o",
			thinkingLevel: Effort.High,
			modelRegistry: modelRegistry({ getAvailable: () => [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }] }),
		});
		expect(opts?.thinkingLevel).toBe(Effort.High);
	});

	it("fails after 3 reminders when yield is never called for a structured task", async () => {
		let prompts = 0;
		const session = createMockSession(ctx => {
			prompts++;
			stop(ctx, "still no yield");
		});
		const { result } = await run(session, {
			outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		});
		expect(prompts).toBe(4);
		expect(result).toMatchObject({ exitCode: 1, aborted: false, stderr: SUBAGENT_WARNING_MISSING_YIELD });
		expect(result.abortReason).toBeUndefined();
	});

	it("surfaces abort reason when yield reports aborted status", async () => {
		const session = createMockSession(ctx => {
			if (ctx.promptIndex === 1) stop(ctx, "cannot proceed");
			ctx.emit(yieldEnd({ status: "aborted", error: "blocked by permissions" }));
		});
		const { result } = await run(session);
		expect(result).toMatchObject({ aborted: true, abortReason: "blocked by permissions" });
	});

	it("marks pre-aborted subprocess with a concrete reason", async () => {
		const { result } = await run(undefined, { signal: AbortSignal.abort("caller cancelled task") });
		const reason = "Cancelled before start";
		expect(result).toMatchObject({ aborted: true, abortReason: reason, stderr: reason });
	});

	it.each([
		// A failed turn is attributed with its resolved provider and model.
		[
			"error",
			"Connect error invalid_argument: Error",
			{ aborted: false, error: "[openai/mock] Connect error invalid_argument: Error" },
		],
		// An internal turn abort (no caller signal or runtime limit) reports the assistant's errorMessage, not
		// "Cancelled by caller": the eval agent() bridge re-raises it, so a generic reason surfaces opaquely.
		["aborted", "Request was aborted", { aborted: true, abortReason: "Request was aborted", stderr: "" }],
	] as const)("surfaces a %s assistant turn's errorMessage", async (stopReason, errorMessage, expected) => {
		const session = createMockSession(ctx => stop(ctx, assistant("", { stopReason, errorMessage })));
		const { result } = await run(session);
		expect(result).toMatchObject({ exitCode: 1, ...expected });
		expect(result.stderr).toBe("error" in expected ? expected.error : "");
		if (expected.aborted) expect(result.error).toBeUndefined();
	});

	it("reuses the parent registry and its authStorage without refreshing; forwards no absent telemetry", async () => {
		const authStorage = { sentinel: "registry-storage" } as unknown as AuthStorage;
		const registry = modelRegistry({ authStorage });
		const refreshSpy = vi.spyOn(registry, "refresh");
		const { opts, calls } = await run(yieldingSession(), { modelRegistry: registry });
		expect(refreshSpy).not.toHaveBeenCalled();
		expect(calls).toBe(1);
		expect(opts?.authStorage).toBe(authStorage);
		expect(opts?.telemetry).toBeUndefined();
	});

	it("rejects when options.authStorage and options.modelRegistry.authStorage are different instances", async () => {
		// Mismatch fails via runSubprocess's standard catch path (exitCode=1 + stderr), not a thrown promise.
		const { result, calls } = await run(undefined, {
			authStorage: { sentinel: "other" } as unknown as AuthStorage,
			modelRegistry: modelRegistry({ authStorage: { sentinel: "registry" } }),
		});
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toMatch(/options\.authStorage.*modelRegistry\.authStorage/);
		expect(calls).toBe(0);
	});

	it("logs reminder-loop aborts at debug, not error (issue #1623)", async () => {
		// ^C or compaction aborts while the reminder loop awaits session.prompt; the resulting
		// ToolAbortError used to surface as logger.error.
		const abortController = new AbortController();
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
		const session = createMockSession(ctx => {
			if (ctx.promptIndex === 1) stop(ctx, "no yield yet");
			else abortController.abort();
		});

		const { result } = await run(session, { signal: abortController.signal, outputSchema: {} });

		expect(result.aborted).toBe(true);
		expect(errorSpy).not.toHaveBeenCalledWith("Subagent prompt failed", expect.anything());
		expect(debugSpy).toHaveBeenCalledWith("Subagent prompt aborted");
	});

	it("derives subagent telemetry from parent: keeps tracer/hooks, swaps agent identity, clears conversationId", async () => {
		const parentTelemetry: AgentTelemetryConfig = {
			tracer: { startSpan: () => undefined } as unknown as Tracer,
			captureMessageContent: true,
			attributes: { "deployment.id": "prod" },
			agent: { id: "0-Main", name: "main", description: "primary agent" },
			conversationId: "parent-conversation",
			onSpanStart: () => {},
			onSpanEnd: () => {},
			costEstimator: () => undefined,
		};

		const { opts } = await run(yieldingSession(), { id: "subagent-telemetry-derive", parentTelemetry });

		// Child loop falls back to its own session id for gen_ai.conversation.id.
		expect(opts?.telemetry).toEqual({
			...parentTelemetry,
			agent: { id: "subagent-telemetry-derive", name: baseAgent.name, description: baseAgent.description },
			conversationId: undefined,
		});
		expect(opts?.telemetry?.tracer).toBe(parentTelemetry.tracer);
	});
});
