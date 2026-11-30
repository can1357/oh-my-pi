import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { formatResultOutputFallback } from "@oh-my-pi/pi-coding-agent/task";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	toolEnd,
	yieldEnd,
} from "../helpers/Ucodingagen10";

/**
 * Contract: runaway-subagent guards.
 *
 * 1. The executor counts assistant requests (message_end events) and surfaces
 *    the count on `SingleResult.requests`.
 * 2. Crossing the soft request budget injects exactly ONE steering notice
 *    (on by default) into the child session asking it to wrap up; crossing
 *    1.5x the budget force-stops the free-running turn and drives a forced
 *    final yield. A child that still yields nothing is reported as a budget
 *    abort with the precise reason.
 * 3. A cancelled/aborted child that produced no completed output salvages its
 *    last assistant text into a `[cancelled after N req, …]` summary instead
 *    of the parent seeing "(no output)" and redoing the work.
 */

interface SteerCall {
	content: string;
	options?: { deliverAs?: "steer" | "followUp" | "aside" };
}

interface FakeSessionConfig {
	/** Events pushed to the executor's subscriber on the next microtask. */
	events?: AgentSessionEvent[];
	/** When true, prompt/waitForIdle hang until abort() is called. */
	hang?: boolean;
	/** Returned from getLastAssistantMessage (salvage source). */
	lastAssistantMessage?: unknown;
	/** When true, events after abort() are never delivered, like a provider stream that stops on abort. */
	stopOnAbort?: boolean;
}

interface FakeSessionHandle {
	session: AgentSession;
	steerCalls: SteerCall[];
	abortCalls: () => number;
}

function assistantMessageEnd(text: string, usage?: Record<string, number>): AgentSessionEvent {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			content: text ? [{ type: "text", text }] : [],
			usage: usage ?? { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
		},
	} as unknown as AgentSessionEvent;
}

function assistantMessageStart(): AgentSessionEvent {
	return { type: "message_start", message: { role: "assistant", content: [] } } as unknown as AgentSessionEvent;
}

function yieldToolStart(): AgentSessionEvent {
	return {
		type: "tool_execution_start",
		toolCallId: "tool-yield",
		toolName: "yield",
		args: {},
	} as unknown as AgentSessionEvent;
}

function readToolEnd(id: string) {
	return toolEnd("read", id, "file contents");
}

function createFakeSession(config: FakeSessionConfig = {}): FakeSessionHandle {
	let abortCount = 0;
	const steerCalls: SteerCall[] = [];
	const { promise: hang, resolve: releaseHang } = Promise.withResolvers<void>();
	if (!config.hang) releaseHang();

	const session = {
		...childSessionDefaults(),
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			if (config.events?.length) {
				const events = config.events;
				queueMicrotask(() => {
					for (const event of events) {
						if (config.stopOnAbort && abortCount > 0) break;
						listener(event);
					}
				});
			}
			return () => {};
		},
		prompt: async () => {
			await hang;
			return true;
		},
		waitForIdle: async () => {
			await hang;
		},
		sendUserMessage: async (content: string, options?: SteerCall["options"]) => {
			steerCalls.push({ content: String(content), options });
			return { handled: "prompt" };
		},
		getLastAssistantMessage: () => (config.lastAssistantMessage ?? undefined) as never,
		abort: async () => {
			abortCount += 1;
			releaseHang();
		},
	};
	return {
		session: session as unknown as AgentSession,
		steerCalls,
		abortCalls: () => abortCount,
	};
}

async function runGuard(id: string, config: FakeSessionConfig, overrides?: Record<string, unknown>) {
	const handle = createFakeSession(config);
	mockCreateAgentSession(handle.session);
	const settings = Settings.isolated({ "task.maxRuntimeMs": 0, ...overrides });
	const result = await runSubprocess(executorOptions(id, { settings }));
	return { result, ...handle };
}

const assistantTurns = (count: number) => Array.from({ length: count }, () => assistantMessageEnd(""));
const report = () => yieldEnd({ ok: true }, "tool-yield");

describe("runSubprocess request guards", () => {
	afterEach(() => vi.restoreAllMocks());

	it("counts assistant requests without steering below the budget", async () => {
		const { result, steerCalls } = await runGuard("guard-count", { events: [...assistantTurns(3), report()] });
		expect(result).toMatchObject({ requests: 3, aborted: false });
		expect(steerCalls).toEqual([]);
	});

	it.each([
		{},
		{ "task.softRequestBudgetNotice": true },
		{
			"task.softRequestBudget": 2,
			"task.agentSoftRequestBudget": { task: 4 },
		},
	])("steers once at the effective budget with settings %j", async overrides => {
		const { result, steerCalls } = await runGuard(
			"guard-steer",
			{ events: [...assistantTurns(5), report()] },
			{
				"task.softRequestBudget": 4,
				...overrides,
			},
		);
		expect(result).toMatchObject({ requests: 5, aborted: false });
		expect(steerCalls).toEqual([
			{
				content: expect.stringContaining("used 4 requests"),
				options: expect.objectContaining({ deliverAs: "steer" }),
			},
		]);
	});

	it.each([true, false])("force-stops at 1.5x the soft budget with notices=%s", async notice => {
		const { result, steerCalls, abortCalls } = await runGuard(
			"guard-stop",
			{ hang: true, events: assistantTurns(3) },
			{
				"task.softRequestBudget": 2,
				"task.softRequestBudgetNotice": notice,
			},
		);
		expect(result).toMatchObject({
			aborted: true,
			exitCode: 1,
			abortReason: expect.stringContaining("request budget exceeded"),
		});
		expect(abortCalls()).toBeGreaterThanOrEqual(1);
		expect(steerCalls).toHaveLength(notice ? 1 : 0);
	});

	it.each([readToolEnd("read-2"), yieldEnd({ note: "partial" }, "progress", ["findings"])])(
		"budgets %s while the provider is still streaming one assistant response",
		async middle => {
			const events = [assistantMessageStart(), readToolEnd("read-1"), middle, readToolEnd("read-3")];
			const { result, steerCalls, abortCalls } = await runGuard(
				"guard-stream",
				{ hang: true, events },
				{ "task.softRequestBudget": 2 },
			);
			expect(steerCalls).toHaveLength(1);
			expect(steerCalls[0].content).toContain("used 2 requests");
			expect(abortCalls()).toBeGreaterThanOrEqual(1);
			expect(result.abortReason).toContain("request budget exceeded");
		},
	);

	it("lets a pending yield land before a sibling step's budget check can abort the run", async () => {
		// Parallel calls in one Cursor step: the yield is still validating while
		// siblings finish and push the count past 1.5x. The yield is the run's
		// terminal report; a budget abort in between would discard it.
		const { result } = await runGuard(
			"subagent-pending-yield",
			{
				hang: true,
				stopOnAbort: true,
				events: [
					assistantMessageStart(),
					yieldToolStart(),
					readToolEnd("read-1"),
					readToolEnd("read-2"),
					readToolEnd("read-3"),
					report(),
				],
			},
			{ "task.softRequestBudget": 2, "task.softRequestBudgetNotice": true },
		);

		expect(result.abortReason ?? "").not.toContain("request budget exceeded");
		expect(result.exitCode).toBe(0);
	});

	it("does not count tools run after the response ended as extra requests", async () => {
		const { result } = await runGuard("subagent-client-tools", {
			events: [
				assistantMessageStart(),
				assistantMessageEnd("reading"),
				readToolEnd("read-1"),
				readToolEnd("read-2"),
				assistantMessageStart(),
				assistantMessageEnd("done"),
				report(),
			],
		});

		expect(result.requests).toBe(2);
	});

	it("salvages the last assistant text for an aborted child with no completed output", async () => {
		const { result } = await runGuard(
			"subagent-salvage",
			{
				hang: true,
				events: [
					// One completed assistant turn with usage but no text content:
					// counts a request and tokens without producing output chunks.
					assistantMessageEnd("", { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 }),
				],
				lastAssistantMessage: {
					role: "assistant",
					stopReason: "aborted",
					content: [{ type: "text", text: "Reading   the\n\tconfig loader before patching" }],
				},
			},
			{ "task.maxRuntimeMs": 50 },
		);

		expect(result.aborted).toBe(true);
		expect(result.requests).toBe(1);
		expect(result.output).toContain("cancelled after 1 req");
		expect(result.output).toContain("150 tok");
		expect(result.output).toContain("last activity:");
		// Whitespace is flattened so the snippet stays a single line.
		expect(result.output).toContain("Reading the config loader before patching");
		expect(result.output).not.toContain("\n");
	});

	it("clips oversized salvage snippets", async () => {
		const longText = `start-marker ${"x".repeat(700)}`;
		const { result } = await runGuard(
			"subagent-salvage-clip",
			{
				hang: true,
				lastAssistantMessage: {
					role: "assistant",
					stopReason: "aborted",
					content: [{ type: "text", text: longText }],
				},
			},
			{ "task.maxRuntimeMs": 50 },
		);

		expect(result.aborted).toBe(true);
		expect(result.output).toContain("start-marker");
		expect(result.output).toContain("…");
		expect(result.output).not.toContain(longText);
		expect(result.output.length).toBeLessThan(700);
	});

	it("formats the (no output) fallback with the request count", () => {
		expect(formatResultOutputFallback({ output: "", stderr: "", requests: 7 })).toBe("(no output) after 7 req");
		expect(formatResultOutputFallback({ output: "  ", stderr: "", requests: 0 })).toBe("(no output)");
		expect(formatResultOutputFallback({ output: "real output", stderr: "", requests: 7 })).toBe("real output");
		expect(formatResultOutputFallback({ output: "", stderr: "boom", requests: 7 })).toBe("boom");
	});
});
