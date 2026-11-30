import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as codexResponses from "@oh-my-pi/pi-ai/providers/openai-codex-state";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TodoTool, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgTodoEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import {
	createTestSession,
	disposeTestSessions,
	harnessDir,
	sonnet,
	type TestSession,
} from "./helpers/t-agent-session-7";

// Re-injecting eager preludes after compaction: the first-message preludes are the
// oldest messages, so compaction summarizes them away and the agent silently loses
// the delegate-via-tasks / phased-todo guidance. The post-compaction auto-continuation
// turn must carry the gated reminders again (reminder-only — never a forced tool_choice).

const TASK_DELEGATION_MARKER = "Task delegation enabled";

type Continuation = { texts: string[]; options?: SimpleStreamOptions };

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

function mockTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Mock ${name} tool`,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};
}

function createHarness(overrides: Record<string, unknown> = {}, opts: { sub?: boolean; model?: Model } = {}) {
	const continuation = Promise.withResolvers<Continuation>();
	const settings = Settings.isolated({
		"compaction.enabled": true,
		// Assert the blocking threshold pass itself; keep the speculation grace band from deferring it.
		"compaction.asyncEnabled": false,
		"compaction.autoContinue": true,
		"compaction.methodOrder": ["soft"],
		"task.eager": "always",
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...overrides,
	});
	const tools = [mockTool("task"), mockTool("bash")];
	if (cfgTodoEnabled.get(settings)) {
		const todo = new TodoTool({
			cwd: harnessDir().path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		});
		tools.unshift(todo as unknown as AgentTool);
	}
	let calls = 0;
	const harness: TestSession = createTestSession({
		// Pin the window and output reservation: the high-usage turn trips the context-full
		// strategy at a 200k/64k threshold; catalog regeneration must not shift the headroom math.
		model: { ...(opts.model ?? sonnet()), contextWindow: 200_000, maxTokens: 64_000 },
		tools,
		settings,
		mock: {
			handler: (context, options) => {
				if (calls++ > 0)
					continuation.resolve({
						texts: context.messages.map(message => JSON.stringify(message.content)),
						options,
					});
				return { content: ["done"] };
			},
		},
		agent: { convertToLlm, getToolChoice: () => harness.session.nextToolChoiceDirective() },
		config: {
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			agentId: opts.sub ? "SubAgent" : undefined,
			agentKind: opts.sub ? "sub" : undefined,
		},
	});
	return { ...harness, continuation: continuation.promise };
}

/** Prompt under an active goal, then emit a high-usage turn to drive threshold auto-compaction. */
async function runToContinuation(
	{ session, continuation }: { session: AgentSession; continuation: Promise<Continuation> },
	firstKeptEntryId?: () => string,
): Promise<Continuation> {
	await session.prompt("refactor the parser across modules");
	session.setGoalModeState({
		enabled: true,
		mode: "active",
		goal: {
			id: "eager-prelude-compaction",
			objective: "finish the parser refactor",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		},
	});
	const keptId = firstKeptEntryId?.();
	// Short-circuit the LLM summary so compaction completes without a network call.
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "compacted",
		shortSummary: undefined,
		firstKeptEntryId: keptId ?? preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
	const message = {
		...createAssistantMessage("Done."),
		usage: { ...createAssistantMessage("").usage, input: 190_000, output: 1_000, totalTokens: 191_000 },
	};
	session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
	return continuation;
}

describe("AgentSession eager prelude re-injection after compaction", () => {
	it("re-injects the eager task reminder on the auto-continuation turn (task.eager always)", async () => {
		const continuation = await runToContinuation(createHarness());

		expect(continuation.texts.find(text => text.includes(TASK_DELEGATION_MARKER))).toContain("`task`");
		// Reminder-only: the post-compaction nudge never forces a tool on the resumed turn.
		expect(continuation.options?.toolChoice).toBeUndefined();
	});

	it.each([
		["task.eager is default", () => createHarness({ "task.eager": "default" })],
		["task.eager is preferred", () => createHarness({ "task.eager": "preferred" })],
		["subagent sessions", () => createHarness({}, { sub: true })],
		[
			"plan mode",
			() => {
				const harness = createHarness();
				harness.session.setPlanModeState({ enabled: true, planFilePath: harnessDir().join("plan.md") });
				return harness;
			},
		],
	])("does not re-inject the eager task reminder for %s", async (_, build) => {
		const continuation = await runToContinuation(build());

		expect(continuation.texts.some(text => text.includes(TASK_DELEGATION_MARKER))).toBe(false);
	});

	// `always` keeps the strong forced wording in the reminder text, but post-compaction
	// never attaches the forced todo tool_choice.
	it.each([
		["preferred", "Consider calling"],
		["always", "You MUST call"],
	])("re-injects the eager todo reminder reminder-only (todo.eager %s)", async (eager, wording) => {
		const harness = createHarness({ "task.eager": "default", "todo.enabled": true, "todo.eager": eager });
		const continuation = await runToContinuation(harness);

		expect(continuation.texts.some(text => text.includes(wording))).toBe(true);
		expect(continuation.options?.toolChoice).toBeUndefined();
	});

	it("does not re-inject the eager todo reminder when todos survived compaction", async () => {
		const harness = createHarness({ "task.eager": "default", "todo.enabled": true, "todo.eager": "preferred" });
		// A surviving todo entry; pin firstKeptEntryId so compaction preserves it in the branch.
		const continuation = await runToContinuation(harness, () =>
			harness.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
				phases: [{ name: "Work", tasks: [{ content: "do the thing", status: "pending" }] }],
			}),
		);

		expect(harness.session.getTodoPhases().length).toBeGreaterThan(0);
		expect(continuation.texts.some(text => text.includes("Consider calling") || text.includes("You MUST call"))).toBe(
			false,
		);
	});

	it("resets Codex provider history after successful auto-compaction", async () => {
		const resetSpy = vi.spyOn(codexResponses, "resetOpenAICodexHistoryAfterCompaction");
		const harness = createHarness({}, { model: getBundledModel("openai-codex", "gpt-5.6-terra") });
		const { session } = harness;

		await runToContinuation(harness);

		expect(resetSpy).toHaveBeenCalledTimes(1);
		expect(resetSpy.mock.calls[0]?.[0]).toMatchObject({
			providerSessionState: session.providerSessionState,
			sessionId: session.sessionId,
			compaction: { trigger: "auto", reason: "context_limit", phase: "pre_turn" },
		});
	});
});
