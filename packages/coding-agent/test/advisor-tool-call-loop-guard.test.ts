import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	type Agent,
	type AgentMessage,
	type AgentTool,
	type AgentToolContext,
	type StreamFn,
	type ToolCallContext,
} from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AdvisorConfig } from "@oh-my-pi/pi-coding-agent/advisor/advisor-config-types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AdviseTool } from "../src/advisor/advise-tool";
import { AdvisorLoopGuard } from "../src/advisor/loop-guard";
import { cfgAdvisorReviewInterval } from "../src/advisor/settings";
import { activateTodoTool, createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";
import { createAdvisedSession } from "./helpers/tcodingagen42";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

type AdviceArgs = { note: string; severity: "nit" | "concern" | "blocker" };

function assistant(
	model: Pick<Model, "api" | "provider" | "id">,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage,
		stopReason,
		timestamp: Date.now(),
	};
}

const READ_MISSING = { type: "toolCall", name: "read", arguments: { path: "missing.ts" } } as const;
const TEST_MODEL = { api: "anthropic-messages", provider: "anthropic", id: "test" } as const;

/** Advisor-visible tool that fails the same way on every call. */
const failingReadTool: AgentTool = {
	name: "read",
	label: "Read",
	description: "Mock read tool",
	parameters: type({ "path?": "string" }),
	execute: async () => ({
		content: [{ type: "text" as const, text: "ENOENT: no such file or directory" }],
		isError: true,
	}),
};

/** A loop guard over its own message list, threshold `threshold`. */
function loopGuard(threshold: number, exemptTools: string[] = [], abort = () => {}) {
	const messages: AgentMessage[] = [];
	const guard = new AdvisorLoopGuard({
		settings: Settings.isolated({
			"model.toolCallLoopGuard.enabled": true,
			"model.toolCallLoopGuard.threshold": threshold,
			"model.toolCallLoopGuard.exemptTools": exemptTools,
		}),
		name: "test",
		liveMessages: () => messages,
		appendMessage: message => messages.push(message),
		abort,
	});
	return { guard, messages };
}

describe("advisor tool-call loop guard", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	// What the primary's tool context store hands the advisor.
	let primaryToolContext = (toolCall?: ToolCallContext) => ({ toolCall }) as AgentToolContext;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-advisor-tool-call-loop-guard-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		primaryToolContext = toolCall => ({ toolCall }) as AgentToolContext;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function live(): AgentSession {
		if (!session) throw new Error("Expected live session");
		return session;
	}

	async function promptAndCatchUp(text: string): Promise<void> {
		await live().prompt(text);
		expect(await live().waitForAdvisorCatchup(2_000)).toBe(true);
	}

	const completions = () =>
		live().agent.state.messages.filter(
			message => message.role === "assistant" && JSON.stringify(message.content).includes("primary complete"),
		).length;
	const cards = (text: string) =>
		live().agent.state.messages.filter(message => message.role === "custom" && JSON.stringify(message).includes(text))
			.length;

	/**
	 * Live advisor agent built through the real `SessionAdvisors` path, driven by
	 * a stream that repeats one identical failing tool call `repeats` times. Each
	 * review start (a request ending on the Session-update user message) first
	 * raises the next `advice` note instead, if any.
	 */
	function createAdvisor(
		options: {
			settings?: Record<string, unknown>;
			repeats?: number;
			configs?: AdvisorConfig[];
			primaryToolSteps?: number;
			advice?: AdviceArgs[] | ((context: Context) => AdviceArgs | undefined);
		} = {},
	): { advisor: Agent; contexts: Context[]; reviewStarts: Context[] } {
		const { repeats = 8, primaryToolSteps = 0, advice } = options;
		const primaryMock = createMockModel({
			provider: "anthropic",
			responses: [
				...Array.from({ length: primaryToolSteps }, (_, index) => ({
					content: [{ ...READ_MISSING, id: `primary-read-${index}` }],
				})),
				...Array.from({ length: 3 }, () => ({ content: ["primary complete"] })),
			],
		});
		const advisorMock = createMockModel({ provider: "anthropic" });
		const contexts: Context[] = [];
		const reviewStarts: Context[] = [];
		let turn = 0;
		const advisorStreamFn: StreamFn = (_model, context) => {
			contexts.push(context);
			const isReviewStart = context.messages.at(-1)?.role === "user";
			if (isReviewStart) reviewStarts.push(context);
			// Deliberately ignore the corrective: the enabled guard must hard-stop
			// this stream; the finite ceiling keeps the disabled control bounded.
			const note = !isReviewStart ? undefined : typeof advice === "function" ? advice(context) : advice?.shift();
			const repeating = note !== undefined || turn < repeats;
			turn++;
			const message = assistant(
				advisorMock,
				repeating
					? [
							note
								? { type: "toolCall", id: `tc-${turn}`, name: "advise", arguments: note }
								: { ...READ_MISSING, id: `tc-${turn}` },
						]
					: [{ type: "text", text: "Stopped repeating." }],
				repeating ? "toolUse" : "stop",
			);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: repeating ? "toolUse" : "stop", message });
			});
			return stream;
		};
		session = createAdvisedSession({
			authStorage,
			dir: tempDir,
			primary: primaryMock,
			tools: primaryToolSteps > 0 ? [failingReadTool] : [],
			settings: { "advisor.syncBacklog": "1", ...options.settings },
			advisorTools: fixedAdvisorTools(failingReadTool),
			advisorStreamFn,
			advisorGetToolContext: toolCall => primaryToolContext(toolCall),
			advisorConfigs: options.configs,
		});
		const advisor = session.getAdvisorAgent()!;
		advisor.setModel(advisorMock);
		return { advisor, contexts, reviewStarts };
	}

	/** Run `advise` as a concern delivered into a live primary, which must queue one steer. */
	async function steerLive(advisor: Agent, note: string): Promise<void> {
		const advise = advisor.state.tools.find(tool => tool.name === "advise")!;
		live().agent.state.isStreaming = true;
		try {
			await advise.execute(note, { note, severity: "concern" });
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(live().agent.peekSteeringQueue()).toHaveLength(1);
			live().agent.clearSteeringQueue();
		} finally {
			live().agent.state.isStreaming = false;
		}
	}

	it("lets an advisor read observe an earlier writer's final state", async () => {
		const { advisor } = createAdvisor({ repeats: 0 });
		const readStarted = Promise.withResolvers<void>();
		let bytes = "old";
		advisor.streamFn = createMockModel({
			provider: "anthropic",
			responses: [
				{
					content: [
						{ type: "toolCall", id: "writer", name: "bash", arguments: {} },
						{ type: "toolCall", id: "reader", name: "read", arguments: {} },
					],
				},
				{ content: ["done"] },
			],
		}).stream;
		advisor.setTools([
			{
				name: "bash",
				label: "Bash",
				description: "Changes bytes",
				parameters: type({}),
				approval: "exec",
				async execute() {
					await readStarted.promise;
					for (let turn = 0; turn < 5; turn++) await Promise.resolve();
					bytes = "new";
					return { content: [] };
				},
			},
			{
				name: "read",
				label: "Read",
				description: "Reconciles bytes",
				parameters: type({}),
				approval: "read",
				async execute(_id, _args, _signal, _update, context) {
					let result = bytes;
					readStarted.resolve();
					const call = (context as (AgentToolContext & { toolCall?: ToolCallContext }) | undefined)?.toolCall;
					if (call?.earlierSettled) {
						await call.earlierSettled(earlier => earlier.effect !== "read");
						result = bytes;
					}
					return { content: [{ type: "text", text: result }] };
				},
			},
		]);
		await advisor.prompt("run the writer and read");
		const read = advisor.state.messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === "reader",
		);
		expect(read?.content).toEqual([{ type: "text", text: "new" }]);
	});

	it("scopes an advisor tool's abort and tool list to the advisor, not the primary", async () => {
		let primaryAborts = 0;
		primaryToolContext = toolCall =>
			({ toolCall, abort: () => void primaryAborts++, toolNames: ["read", "bash"] }) as unknown as AgentToolContext;
		const { advisor } = createAdvisor({ repeats: 0 });
		const advisorAborts = spyOn(advisor, "abort");
		let seenToolNames: string[] | undefined;
		advisor.streamFn = createMockModel({
			provider: "anthropic",
			responses: [
				{ content: [{ type: "toolCall", id: "cancel", name: "ask", arguments: {} }] },
				{ content: ["done"] },
			],
		}).stream;
		advisor.setTools([
			{
				name: "ask",
				label: "Ask",
				description: "Stands in for a dialog the user cancels",
				parameters: type({}),
				approval: "read",
				async execute(_id, _args, _signal, _update, context) {
					seenToolNames = context?.toolNames;
					context?.abort();
					return { content: [{ type: "text", text: "cancelled" }] };
				},
			},
		]);
		await advisor.prompt("ask the user");
		expect(primaryAborts).toBe(0);
		expect(advisorAborts).toHaveBeenCalled();
		expect(seenToolNames).toEqual(["ask"]);
	});

	it("redirects the advisor's own repeated tool call and reaches its next request", async () => {
		const { advisor, contexts } = createAdvisor({
			settings: { "model.toolCallLoopGuard.enabled": true, "model.toolCallLoopGuard.threshold": 3 },
			repeats: 20,
		});

		await promptAndCatchUp("review the current update");

		// First threshold injects one corrective; ignoring it re-arms the
		// detector and the second threshold aborts before the next request:
		// two thresholds' worth (6) of twenty repeats.
		expect(contexts).toHaveLength(6);
		const delivered = JSON.stringify(contexts[3]!.messages);
		expect(delivered).toContain("The `read` call pattern repeated for 3 consecutive turns");
		expect(delivered).toContain("ENOENT: no such file or directory");
		const redirects = advisor.state.messages.filter(
			message => message.role === "user" && JSON.stringify(message.content).includes("tool_call_loop_detected"),
		);
		expect(redirects).toHaveLength(1);
		expect(advisor.state.messages.filter(message => message.role === "custom")).toHaveLength(0);
		expect(advisor.state.error).toBeUndefined();
	});

	it("leaves the advisor unbounded when the shared loop guard is disabled", async () => {
		const { advisor, contexts } = createAdvisor({ settings: { "model.toolCallLoopGuard.enabled": false } });

		await advisor.prompt("review the current update");

		expect(contexts.some(context => JSON.stringify(context.messages).includes("tool_call_loop_detected"))).toBe(
			false,
		);
		// Eight repeated tool-call turns plus the final stop.
		expect(contexts).toHaveLength(9);
	});

	it.each([
		{ command: "mcp__peers_wait --json {}", exempt: "mcp__peers_wait", redirects: 0 },
		{ command: "mcp__other_tool --json {}", exempt: "mcp__peers_wait", redirects: 1 },
		{ command: "mcp__peers_wait --json {}", exempt: "bash", redirects: 0 },
	])("applies advisor exemption $exempt to the `$command` tool command", ({ command, exempt, redirects }) => {
		const { guard, messages } = loopGuard(2, [exempt], () => {
			throw new Error("Unexpected advisor abort");
		});
		for (let index = 0; index < 2; index++) {
			guard.recordTurn(messages, {
				message: assistant(TEST_MODEL, [
					{ type: "toolCall", id: `call-${index}`, name: "bash", arguments: { command } },
				]),
				toolResults: [],
				willContinue: true,
			});
		}
		expect(messages).toHaveLength(redirects);
		if (redirects > 0) expect(JSON.stringify(messages[0])).toContain("tool_call_loop_detected");
	});

	it("starts repetition counting fresh after an advisor context reset", () => {
		const { guard, messages } = loopGuard(3);
		const turn = (id: string) =>
			guard.recordTurn(messages, {
				message: assistant(TEST_MODEL, [{ ...READ_MISSING, id }]),
				toolResults: [
					{
						role: "toolResult",
						toolCallId: id,
						toolName: "read",
						content: [{ type: "text", text: "ENOENT" }],
						isError: true,
						timestamp: Date.now(),
					},
				],
				willContinue: true,
			});

		turn("before-1");
		turn("before-2");
		guard.reset();
		turn("after-1");
		turn("after-2");
		expect(messages).toHaveLength(0);
		turn("after-3");
		expect(messages).toHaveLength(1);
		expect(messages[0]?.role).toBe("user");
	});

	it.each([
		// Below advisor.continueSeverity: preserved as a visible card, never steering against completed work.
		{ severity: "nit", settings: {}, completions: 1 },
		{ severity: "concern", settings: { "advisor.continueSeverity": "blocker" }, completions: 1 },
		// A concern at the default threshold deserves one steering turn.
		{ severity: "concern", settings: {}, completions: 2 },
	] as const)("routes a terminal-boundary $severity note %j", async ({ severity, settings, ...expected }) => {
		const { reviewStarts } = createAdvisor({ settings, repeats: 0, advice: [{ note: "looks fine", severity }] });

		await promptAndCatchUp("only update");

		expect(reviewStarts).toHaveLength(1);
		expect(completions()).toBe(expected.completions);
		expect(cards("looks fine")).toBe(1);
	});

	it("lets a terminal blocker steer one continuation that schedules no review of its own", async () => {
		const { reviewStarts } = createAdvisor({ repeats: 0, advice: [{ note: "broken handoff", severity: "blocker" }] });

		await promptAndCatchUp("only update");
		// Exactly one continuation, which must not schedule another review, or
		// advisor and primary keep waking each other up.
		expect(completions()).toBe(2);
		expect(reviewStarts).toHaveLength(1);

		await promptAndCatchUp("second update");
		expect(reviewStarts).toHaveLength(2);
		// The next review receives the continuation's captured delta and the fresh input.
		const delivered = JSON.stringify(reviewStarts[1]!.messages);
		expect(delivered).toContain("primary complete");
		expect(delivered).toContain("second update");
	});

	it("cancels reviews of the handoff a deferred concern continues and reviews the fix instead", async () => {
		// A concern deferred during the run steers a continuation at the final
		// boundary while the review of the pre-fix handoff is still queued
		// (catch-up off). That review would re-raise the issue as a blocker
		// against the fix in progress; it is cancelled, and the continuation's
		// boundary reviews pre- and post-fix work together.
		const seen = (context: Context) => JSON.stringify(context.messages).split("primary complete").length - 1;
		const { reviewStarts } = createAdvisor({
			settings: { "advisor.syncBacklog": "off" },
			repeats: 0,
			primaryToolSteps: 1,
			advice: context =>
				[
					{ note: "drop the hash pin", severity: "concern" } as const,
					{ note: "hash pin still present", severity: "blocker" } as const,
				][seen(context)],
		});

		await live().prompt("only update");
		await live().agent.waitForIdle();
		expect(await live().waitForAdvisorCatchup(2_000)).toBe(true);
		await live().agent.waitForIdle();
		expect(
			live().agent.state.messages.some(message => JSON.stringify(message).includes("hash pin still present")),
		).toBe(false);
		expect(completions()).toBe(2);
		expect(seen(reviewStarts.at(-1)!)).toBe(2);
	});

	it("reviews a todo-reminder continuation after a final review", async () => {
		const { reviewStarts } = createAdvisor({
			settings: { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 1 },
			repeats: 0,
			configs: [{ name: "Final reviewer", reviewMode: "agent-end" }],
		});
		activateTodoTool(live(), tempDir.path());
		live().setTodoPhases([{ name: "Work", tasks: [{ content: "Finish the migration", status: "in_progress" }] }]);
		const reminderRunEnded = Promise.withResolvers<void>();
		let reminded = false;
		live().subscribe(event => {
			if (event.type === "todo_reminder") reminded = true;
			if (event.type === "agent_end" && reminded) reminderRunEnded.resolve();
		});

		await live().prompt("migrate the schema");
		await reminderRunEnded.promise;
		expect(await live().waitForAdvisorCatchup(2_000)).toBe(true);

		// The reminder's own final yield is reviewed too, unlike an advisor-started continuation.
		expect(reviewStarts).toHaveLength(2);
		expect(JSON.stringify(reviewStarts[1]!.messages)).toContain("incomplete todo");
	});

	it("merges simultaneous terminal blockers into one continuation turn", async () => {
		createAdvisor({
			repeats: 0,
			configs: [{ name: "Reviewer A" }, { name: "Reviewer B" }],
			advice: [
				{ note: "first broken handoff", severity: "blocker" },
				{ note: "second broken handoff", severity: "blocker" },
			],
		});

		await promptAndCatchUp("only update");

		// Two blockers at one boundary steer ONE merged continuation, not one turn each.
		expect(completions()).toBe(2);
		const advisorMessages = live().agent.state.messages.filter(
			message => message.role === "custom" && JSON.stringify(message).includes("broken handoff"),
		);
		expect(advisorMessages).toHaveLength(1);
		const merged = JSON.stringify(advisorMessages[0]);
		for (const part of ["first broken handoff", "second broken handoff", "Reviewer A", "Reviewer B"]) {
			expect(merged).toContain(part);
		}
		expect(merged).toContain("aggregated review from other models");
	});

	it("steers one continuation for a concern that lands after the boundary with catch-up off", async () => {
		createAdvisor({
			settings: { "advisor.syncBacklog": "off" },
			repeats: 0,
			advice: [{ note: "finished work has a null deref", severity: "concern" }],
		});
		const continuationEnded = Promise.withResolvers<void>();
		let agentEnds = 0;
		live().subscribe(event => {
			if (event.type === "agent_end" && ++agentEnds === 2) continuationEnded.resolve();
		});

		// The boundary does not wait for the review, so the concern arrives after the merge window closed.
		await promptAndCatchUp("only update");
		await continuationEnded.promise;
		expect(completions()).toBe(2);
	});

	it.each<[string, AdvisorConfig[] | undefined]>([
		["a final reviewer's interval", [{ name: "Final reviewer", reviewMode: "agent-end", reviewInterval: 2 }]],
		["an advisor.reviewInterval edit to the default advisor", undefined],
	])("accumulates cadence-skipped updates under %s", async (_name, configs) => {
		const { reviewStarts } = createAdvisor({ repeats: 0, configs });
		if (!configs) cfgAdvisorReviewInterval.set(live().settings, 2);

		await promptAndCatchUp("first update");
		expect(reviewStarts).toHaveLength(0);
		await promptAndCatchUp("second update");
		expect(reviewStarts).toHaveLength(1);
		const delivered = JSON.stringify(reviewStarts[0]!.messages);
		expect(delivered).toContain("first update");
		expect(delivered).toContain("second update");
	});

	it("keeps a cadence-skipped update across an advisor roster rebuild", async () => {
		const { reviewStarts } = createAdvisor({
			repeats: 0,
			configs: [{ name: "Interval reviewer", reviewInterval: 2 }],
		});

		await live().prompt("first update");
		expect(reviewStarts).toHaveLength(0);
		// Saving an edited roster replaces every live runtime.
		live().applyAdvisorConfigs(
			[{ name: "Interval reviewer", reviewInterval: 2, instructions: "Check retry limits." }],
			undefined,
		);

		await promptAndCatchUp("second update");
		expect(reviewStarts).toHaveLength(1);
		expect(JSON.stringify(reviewStarts[0]!.messages)).toContain("first update");
	});

	it("defers agent-end review across tool-loop continuation", async () => {
		const { contexts } = createAdvisor({
			repeats: 0,
			configs: [{ name: "Final reviewer", reviewMode: "agent-end" }],
			primaryToolSteps: 1,
		});

		await promptAndCatchUp("inspect missing file");
		expect(contexts).toHaveLength(1);
		const delivered = JSON.stringify(contexts[0]!.messages);
		expect(delivered).toContain("inspect missing file");
		expect(delivered).toContain("ENOENT: no such file or directory");
	});

	it("expires interruption immunity across tool-loop steps even for an agent-end reviewer", async () => {
		const { advisor } = createAdvisor({
			settings: { "advisor.immuneTurns": 1 },
			repeats: 0,
			configs: [{ name: "Final reviewer", reviewMode: "agent-end" }],
			primaryToolSteps: 2,
		});
		// Delivery into a live primary before its next two steps.
		await steerLive(advisor, "The first operation loses the selected file.");
		await promptAndCatchUp("inspect missing file");
		// Hold a real primary run open so agent_start clears terminal-unwind
		// preservation before the next concern arrives.
		const liveStarted = Promise.withResolvers<void>();
		const releaseLiveRun = Promise.withResolvers<void>();
		live().agent.streamFn = model => {
			const message = assistant(model, [{ type: "text", text: "primary complete" }], "stop");
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				liveStarted.resolve();
				void releaseLiveRun.promise.then(() => stream.push({ type: "done", reason: "stop", message }));
			});
			return stream;
		};
		const livePrompt = live().prompt("continue inspection");
		await liveStarted.promise;
		try {
			await advisor.state.tools
				.find(tool => tool.name === "advise")!
				.execute("next-note", {
					note: "The next operation overwrites the destination file.",
					severity: "concern",
				});
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(live().agent.peekSteeringQueue()).toHaveLength(1);
		} finally {
			live().agent.clearSteeringQueue();
			releaseLiveRun.resolve();
			await livePrompt;
		}
	});

	it("routes a mid-run WIP concern as a non-interrupting aside without arming the immune window", async () => {
		// advisor.wipDelivery defaults to aside: a concern raised while the primary
		// is mid-turn must ride the non-interrupting aside queue, never steer, and
		// must NOT arm the post-interrupt immune window (it did not interrupt).
		const { advisor } = createAdvisor({ settings: { "advisor.syncBacklog": "1" }, repeats: 0 });
		if (!session) throw new Error("Expected live session");
		const advise = advisor.state.tools.find(tool => tool.name === "advise");
		if (!(advise instanceof AdviseTool)) throw new Error("Expected advise tool");

		session.agent.state.isStreaming = true;
		try {
			// In-progress review: the concern is forced onto the aside channel.
			advise.beginUpdate(true, 1);
			await advise.execute("wip-note", {
				note: "The in-progress edit drops the retry guard.",
				severity: "concern",
			});
			await new Promise<void>(resolve => setImmediate(resolve));
			// Aside, not steer: nothing entered the steering queue; the note is on
			// the advisor aside channel instead.
			expect(session.agent.peekSteeringQueue()).toHaveLength(0);
			expect(session.yieldQueue.hasDeliverable("advisor")).toBe(true);
			session.yieldQueue.clear("advisor");

			// Immunity NOT armed by the aside: a subsequent non-WIP concern in the
			// same live turn still steers. Had the aside armed immunity, this concern
			// would be downgraded to an aside and the steering queue would stay empty.
			advise.beginUpdate(false);
			await advise.execute("live-note", {
				note: "A second distinct operation overwrites the destination file.",
				severity: "concern",
			});
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(session.agent.peekSteeringQueue()).toHaveLength(1);
		} finally {
			session.agent.clearSteeringQueue();
			session.agent.state.isStreaming = false;
		}
	});

	it("flushes a pending advisor aside into the terminal-boundary delivery instead of stranding it", async () => {
		// A WIP aside left in the queue from an earlier streaming step (skipIdleFlush,
		// so no idle flush drains it) must be pulled into the boundary merge when the
		// primary reaches its terminal boundary, applying continueSeverity and the
		// staleness stamp — not stranded for the next prompt nor shipped stampless.
		const { advisor } = createAdvisor({ settings: { "advisor.syncBacklog": "1" }, repeats: 0 });
		if (!session) throw new Error("Expected live session");
		if (!advisor) throw new Error("Expected advisor agent");
		session.yieldQueue.enqueue("advisor", {
			note: "The earlier edit still needs a regression test.",
			severity: "nit",
			turn: 0,
		});

		await session.prompt("only update");
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
		await session.waitForIdle();

		// Delivered once, as a visible card (a nit is below the default
		// continueSeverity) carrying a turns_ago stamp — the boundary-merge path, not
		// the dispatcher's stampless build.
		const cards = session.agent.state.messages.filter(
			message =>
				message.role === "custom" &&
				message.customType === "advisor" &&
				JSON.stringify(message).includes("still needs a regression test"),
		);
		expect(cards).toHaveLength(1);
		const card = cards[0];
		const content = card && "content" in card && typeof card.content === "string" ? card.content : "";
		expect(content).toContain('turns_ago="1"');
		// The leftover aside must not also survive in the queue.
		expect(session.yieldQueue.hasDeliverable("advisor")).toBe(false);
	});

	it("preserves a late WIP nit after the terminal boundary instead of starting an extra turn", async () => {
		const { advisor } = createAdvisor({ settings: { "advisor.syncBacklog": "strict" }, repeats: 0 });
		if (!session) throw new Error("Expected live session");
		const advise = advisor.state.tools.find(tool => tool.name === "advise");
		if (!(advise instanceof AdviseTool)) throw new Error("Expected advise tool");

		let raised = false;
		// The core loop has completed its terminal-boundary callback but still
		// reports streaming until the final aside poll. Simulate a delayed WIP
		// review reaching advise in that gap.
		session.agent.setOnBeforeYield(async () => {
			if (raised) return;
			raised = true;
			advise.beginUpdate(true, 0);
			await advise.execute("late-wip-nit", { note: "The earlier change needs a regression test.", severity: "nit" });
		});

		await session.prompt("make one update");
		await session.waitForIdle();
		expect(raised).toBe(true);
		expect(session.agent.state.messages.filter(message => message.role === "assistant")).toHaveLength(1);
		const cards = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "advisor",
		);
		expect(cards).toHaveLength(1);
		expect(JSON.stringify(cards[0])).toContain("The earlier change needs a regression test.");
		expect(session.yieldQueue.hasDeliverable("advisor")).toBe(false);
	});

	it("holds a final-review continuation during the post-interrupt cooldown", async () => {
		// Inside the post-interrupt immune window a final-review concern
		// preserves as a card instead of steering a second consecutive continuation.
		const { advisor } = createAdvisor({
			repeats: 0,
			configs: [{ name: "Final reviewer", reviewMode: "agent-end" }],
			advice: [{ note: "finished work drops the audit row", severity: "concern" }],
		});
		await steerLive(advisor, "The running step loses the selected file.");

		await promptAndCatchUp("only update");

		expect(completions()).toBe(1);
		expect(cards("drops the audit row")).toBe(1);
	});

	it("releases deferred advice at a terminal boundary skipped by cadence", async () => {
		const note = "The missing file still needs a fallback path before this change is safe.";
		createAdvisor({
			settings: { "advisor.syncBacklog": "strict" },
			repeats: 0,
			configs: [{ name: "Step reviewer", reviewInterval: 2 }],
			primaryToolSteps: 2,
			advice: [{ note, severity: "nit" }],
		});

		await live().prompt("inspect both missing files");
		const delivered = [
			...live().agent.state.messages,
			...live()
				.yieldQueue.drainLazy()
				.map(build => build()),
		];
		expect(
			delivered.some(
				message =>
					message?.role === "custom" &&
					message.customType === "advisor" &&
					JSON.stringify(message.content).includes(note),
			),
		).toBe(true);
	});

	it("resolves catch-up per advisor: a strict final reviewer waits while an off override never parks the boundary", async () => {
		// Global policy is strict, but the turn reviewer overrides to "off": its
		// review starts, yet the boundary never waits for it. The final
		// reviewer's own "strict" override IS waited.
		const primaryMock = createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] });
		let parkedReviewStarted = false;
		const parkedMock = createMockModel({
			provider: "anthropic",
			responses: [
				() => {
					parkedReviewStarted = true;
					return { content: ["parked"], delayMs: 60_000 };
				},
			],
		});
		const finalMock = createMockModel({
			provider: "anthropic",
			responses: [
				{
					content: [
						{
							type: "toolCall",
							name: "advise",
							arguments: { note: "final review found a stale fixture", severity: "nit" },
						},
					],
				},
			],
		});
		session = createAdvisedSession({
			authStorage,
			dir: tempDir,
			primary: primaryMock,
			settings: { "advisor.syncBacklog": "strict" },
			advisorStreamFn: (streamModel, context, options) =>
				(JSON.stringify(context.systemPrompt ?? "").includes("parked-reviewer-marker")
					? parkedMock
					: finalMock
				).stream(streamModel, context, options),
			advisorConfigs: [
				{ name: "Parked reviewer", syncBacklog: "off", instructions: "parked-reviewer-marker" },
				{
					name: "Final reviewer",
					reviewMode: "agent-end",
					syncBacklog: "strict",
					instructions: "final-reviewer-marker",
				},
			],
		});

		await session.prompt("only update");

		expect(parkedReviewStarted).toBe(true);
		// An advise-only turn ends the review: one request, no wrap-up call.
		expect(finalMock.calls).toHaveLength(1);
		expect(cards("stale fixture")).toBe(1);
		// A preserved nit never steers a continuation turn.
		expect(primaryMock.calls).toHaveLength(1);
	});

	/**
	 * Session with one strict `agent-end` reviewer at interval 2 whose review
	 * takes `reviewDelayMs`, after one primary prompt: its only final yield is
	 * held, as in a one-prompt headless run.
	 */
	async function promptStrictFinalReviewer(
		reviewDelayMs: number,
	): Promise<{ held: AgentSession; reviews: Context[] }> {
		const advisorMock = createMockModel({
			provider: "anthropic",
			responses: [{ content: ["Reviewed."], delayMs: reviewDelayMs }],
		});
		const reviews: Context[] = [];
		const held = createAdvisedSession({
			authStorage,
			dir: tempDir,
			primary: createMockModel({ provider: "anthropic", responses: [{ content: ["primary complete"] }] }),
			settings: { "advisor.syncBacklog": "strict" },
			advisorStreamFn: (streamModel, context, options) => {
				reviews.push(context);
				return advisorMock.stream(streamModel, context, options);
			},
			advisorConfigs: [{ name: "Final reviewer", reviewMode: "agent-end", reviewInterval: 2 }],
		});
		session = held;
		await held.prompt("ship the retry change");
		expect(reviews).toHaveLength(0);
		return { held, reviews };
	}

	it("reviews a cadence-skipped final yield in the print-mode drain, past the drain budget when strict", async () => {
		const { held, reviews } = await promptStrictFinalReviewer(200);

		held.prepareForHeadlessAdvisorDrain();
		expect(await held.waitForAdvisorCatchup(50, { waitThroughRecovery: true, strictWithoutDeadline: true })).toBe(
			true,
		);
		expect(reviews).toHaveLength(1);
		expect(JSON.stringify(reviews[0]!.messages)).toContain("ship the retry change");
	});

	it("finishes subagent teardown within its cleanup deadline despite a strict reviewer", async () => {
		const { held, reviews } = await promptStrictFinalReviewer(10_000);

		const started = performance.now();
		await finalizeSubagentLifecycle({
			id: "strict-reviewer-subagent",
			session: held,
			aborted: false,
			keepAlive: false,
			isolated: false,
			agentIdleTtlMs: 0,
			maxIdleAgents: 0,
			reviveSession: null,
			cleanupDeadlineAt: Date.now() + 200,
		});
		session = undefined;

		// The held final yield was still sent for review before disposal.
		expect(reviews).toHaveLength(1);
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});
