import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { HELD_ANSWER_REVEAL_MS } from "@oh-my-pi/pi-coding-agent/advisor/answer-hold";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import type { AdvisorMessageDetails } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestRegistry, disposeTestSessions, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

/** A provider call that parks until `release()`, then answers `response`; `reached` resolves once it parks. */
function hold(response: MockResponse) {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const respond = async () => {
		reached.resolve();
		await gate.promise;
		return response;
	};
	return { reached: reached.promise, release: () => gate.resolve(), respond };
}

function textResponse(text: string): MockResponse {
	return { content: [text], stopReason: "stop" };
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part => {
			if (typeof part === "string") return part;
			if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
			return "";
		})
		.join("\n");
}

interface AdvisorSessionOptions {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings: Record<string, unknown>;
	/** Runs once, after the session's own hook, at the first primary turn end that will not continue. */
	onTerminalTurnEnd: () => Promise<unknown>;
}

function markCursorSettled(content: AssistantMessage["content"]): void {
	for (const block of content) {
		if (block.type === "toolCall") (block as CursorExecResolvedCarrier)[kCursorExecResolved] = true;
	}
}

/**
 * Re-emits `source` with every toolCall block stamped `kCursorExecResolved`, as
 * Cursor's exec channel does for calls it already ran server-side: the agent
 * loop runs none of them, so a turn carrying only those ends the run.
 */
function markToolCallsCursorSettled(source: AssistantMessageEventStream): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		for await (const event of source) {
			if ("partial" in event) markCursorSettled(event.partial.content);
			if (event.type === "done") markCursorSettled(event.message.content);
			stream.push(event);
		}
	})();
	return stream;
}

let active: { session: AgentSession; auth: AuthStorage; temp: TempDir } | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	await active?.session.dispose().catch(() => {});
	active?.auth.close();
	await active?.temp.remove().catch(() => {});
	active = undefined;
});

function advisorSession(options: AdvisorSessionOptions) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["terminal unwind regression"], tools: [step] },
		convertToLlm,
		streamFn: primaryMock.stream,
	});
	// Wrap before the session installs its hook in the constructor.
	let terminalSeen = false;
	const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
	agent.setOnTurnEnd = callback =>
		setOnTurnEnd(async (messages, signal, context) => {
			await callback?.(messages, signal, context);
			if (context?.willContinue !== false || terminalSeen) return;
			terminalSeen = true;
			await options.onTerminalTurnEnd();
		});
	const settings = Settings.isolated({ "advisor.syncBacklog": "off", ...options.settings });
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisorMock.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advise = session.getAdvisorAgent()!.state.tools.find(tool => tool.name === "advise")!;
	// Resolves with whether the primary loop was still streaming when the first advice was accepted.
	const adviceAccepted = Promise.withResolvers<boolean>();
	onDispose(() => adviceAccepted.resolve(false));
	const execute = advise.execute.bind(advise);
	advise.execute = async (...args) => {
		const result = await execute(...args);
		adviceAccepted.resolve(agent.state.isStreaming);
		return result;
	};
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	return { session, agent, advise, contexts, advisorMock, adviceAccepted: adviceAccepted.promise };
}

type Severity = "nit" | "concern" | "blocker";
/** [late terminal severity, settings, live severity during the same-run continuation (none: no continuation), stop it] */
type Case = [Severity, Record<string, unknown>, Severity | undefined, boolean];
const cases: Case[] = [
	["concern", { "advisor.continueSeverity": "blocker" }, undefined, false],
	["nit", {}, undefined, false],
	["concern", {}, "nit", false],
	...[{}, { "advisor.immuneTurns": 0 }].flatMap(settings =>
		(["concern", "nit", "blocker"] as const).map((live): Case => ["blocker", settings, live, false]),
	),
	["blocker", {}, "concern", true],
];

it.each(cases)("routes late %s advice (%j), then live %p advice, stop %p", async (severity, settings, live, stop) => {
	const terminalCalls = live === undefined ? 2 : stop ? 3 : 4;
	const marker = `LIVE_${live}_MARKER`;
	const review = hold({
		content: [{ type: "toolCall", id: "late-1", name: "advise", arguments: { note: "LATE", severity } }],
	});
	const continuationCall = hold({ content: ["continuation answer"] });
	const nextCall = hold({ content: ["next answer"] });
	const { session, agent, advise, contexts, adviceAccepted } = advisorSession({
		settings,
		primary: {
			responses: [
				{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
				{ content: ["terminal answer"] },
				...(live ? [continuationCall.respond] : []),
				...(live && !stop ? [{ content: ["continuation answer"] }] : []),
				nextCall.respond,
			],
			handler: { content: ["next answer"] },
		},
		advisor: { responses: [review.respond], handler: { content: ["advisor quiet"] } },
		// The late advice lands after the terminal turn's boundary, while the loop still streams.
		onTerminalTurnEnd: async () => {
			review.release();
			await adviceAccepted;
		},
	});
	let agentStarts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") agentStarts++;
	});

	const run = session.prompt("run a step then finish");
	expect(await adviceAccepted).toBe(true);
	if (live) {
		await continuationCall.reached;
		// The continuation is the run's third provider request, not a new run.
		expect([agent.state.isStreaming, agentStarts, contexts().length]).toEqual([true, 1, 3]);
		if (stop) {
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			continuationCall.release();
			await aborted;
		}
		await advise.execute("live-continuation", { note: marker, severity: live });
		continuationCall.release();
	}
	await run;
	await session.waitForIdle();
	expect(agentStarts).toBe(1);
	const advisorMessages = session.getAdvisorAgent()!.state.messages;
	expect(advisorMessages.map(m => m.role === "toolResult" && m.toolCallId)).toContain("late-1");
	// Live continuation advice rides in exactly the request after the one it arrived during.
	const markerCounts = contexts().map(context => context.split(marker).length - 1);
	expect(markerCounts).toEqual(live && !stop ? [0, 0, 0, 1] : Array(terminalCalls).fill(0));
	if (!live) {
		const cards = agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor");
		expect(cards.map(card => JSON.stringify(card))).toEqual([expect.stringContaining("LATE")]);
	}

	// A new user run also consumes live advice at its next provider request.
	const nextRun = session.prompt("NEXT_USER_CONTEXT_MARKER");
	await nextCall.reached;
	await advise.execute("live-next", { note: "live next-turn concern", severity: "concern" });
	nextCall.release();
	await nextRun;
	await session.waitForIdle();
	const [nextContext, adviceContext, ...extra] = contexts().slice(terminalCalls);
	expect(extra).toHaveLength(0);
	expect(adviceContext.split("live next-turn concern")).toHaveLength(2);
	if (stop) expect(nextContext.split(marker)).toHaveLength(2);
});

// Regression: a qualifying `nit` that lands after the boundary window closed, while the loop still
// streams, must take the latched continuation, not an aside the advisor would then review again.
it("continues once on a late nit at advisor.continueSeverity=nit without re-reviewing the continuation", async () => {
	const { session, advise, contexts, advisorMock, adviceAccepted } = advisorSession({
		settings: { "advisor.continueSeverity": "nit" },
		primary: { responses: [{ content: ["terminal answer"] }, { content: ["continuation answer"] }] },
		advisor: { handler: { content: ["advisor quiet"] } },
		onTerminalTurnEnd: () => advise.execute("late-nit", { note: "LATE_NIT_MARKER", severity: "nit" }),
	});

	await session.prompt("answer in one line");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

	expect(await adviceAccepted).toBe(true);
	expect(contexts()).toEqual([expect.any(String), expect.stringContaining("LATE_NIT_MARKER")]);
	// Only the user-started turn is reviewed; the advisor-started continuation is not.
	expect(advisorMock.calls.filter(call => call.context.messages.at(-1)?.role === "user")).toHaveLength(1);
});

describe("advisor.holdFinalAnswer", () => {
	interface HeldAnswerRun {
		/** Session messages and review decisions in listener order. */
		log: string[];
		advisorCards: Array<{ content: string; details: unknown }>;
		/** `<review state>:<getAdvisorAnswerHold(first draft)>` read when each review event reaches listeners. */
		draftHolds: string[];
		/** `isAdvisorAnswerHoldActive()` read when each assistant `message_start` reaches listeners. */
		startHolds: boolean[];
		primaryCalls: number;
		draftKey?: string;
	}

	interface HeldAnswerOptions {
		hold: boolean;
		severity: "concern" | "nit" | "blocker";
		prompts?: number;
		/** Session renders in the interactive TUI transcript; default true. */
		tuiTranscript?: boolean;
		/** First draft also carries a toolCall the loop never runs (Cursor already ran it server-side). */
		draftWithSettledToolCall?: boolean;
		/** First draft ends with a `pause_turn` stop: text only, but the loop re-samples. */
		pausedDraft?: boolean;
		/** Aborts the primary run from inside the review, after the advisor's first note. */
		abortDuringReview?: boolean;
		/** Extra settings over the harness defaults (`advisor.syncBacklog: strict`, …). */
		settings?: Record<string, unknown>;
		/** Advisor requests wait until a review event releases the draft, so the review outlasts the reveal timer. */
		advisorWaitsForRelease?: boolean;
		/** Reveal the draft as soon as the review starts instead of waiting for a deadline. */
		showDraft?: boolean;
		/** Turns plan mode on before the first prompt. */
		planMode?: boolean;
		agentKind?: "main" | "sub";
		interruption?: "review" | "withdraw" | "mixed" | "rewrite" | "failed";
		exhaustQuota?: boolean;
		mixedReviewers?: boolean;
		/** An advisor the run does not wait for steers a blocker while the first draft still streams. */
		steerWhileDrafting?: boolean;
		/** The first reply parks; the user queues a message and interrupts to send it. The draft answers that message. */
		interruptAndSend?: boolean;
	}

	async function runHeldAnswer({
		hold,
		severity,
		prompts = 1,
		tuiTranscript = true,
		draftWithSettledToolCall = false,
		pausedDraft = false,
		abortDuringReview = false,
		settings: extraSettings = {},
		advisorWaitsForRelease = false,
		showDraft = false,
		planMode = false,
		agentKind = "main",
		interruption,
		exhaustQuota = false,
		mixedReviewers = false,
		steerWhileDrafting = false,
		interruptAndSend = false,
	}: HeldAnswerOptions): Promise<HeldAnswerRun> {
		const temp = TempDir.createSync("@pi-advisor-hold-answer-");
		const auth = await AuthStorage.create(":memory:");
		auth.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		let primaryCalls = 0;
		const parked = Promise.withResolvers<void>();
		const primaryMock = createMockModel({
			id: "hold-answer-primary",
			provider: "anthropic",
			responses: [
				...(interruptAndSend
					? [
							() => {
								parked.resolve();
								return { content: ["working"], delayMs: 60_000 };
							},
						]
					: []),
				draftWithSettledToolCall
					? {
							content: [
								"draft answer",
								{ type: "toolCall", id: "cursor-exec-1", name: "shell", arguments: { command: "pwd" } },
							],
							stopReason: "stop",
						}
					: pausedDraft
						? { content: ["draft answer"], stopReason: "stop", stopDetails: { type: "pause_turn" } }
						: textResponse("draft answer"),
				interruption === "failed"
					? { content: ["cut off"], stopReason: "length" }
					: interruption === "rewrite"
						? { content: ["checking"], stopReason: "stop", stopDetails: { type: "pause_turn" } }
						: textResponse("rewritten answer"),
				textResponse("second draft"),
				textResponse("second rewrite"),
			],
			handler: () => textResponse("unexpected extra turn"),
		});
		const advisorMock = createMockModel({
			id: "hold-answer-advisor",
			provider: "anthropic",
			responses: [
				{
					content: [
						{ type: "toolCall", id: "advice-1", name: "advise", arguments: { note: "HELD_NOTE", severity } },
					],
					stopReason: "toolUse",
				},
				{
					content: [
						{
							type: "toolCall",
							id: "advice-2",
							name: "advise",
							arguments: {
								note: "SECOND_NOTE",
								severity:
									interruption === "review" || interruption === "mixed" || interruption === "rewrite"
										? "nit"
										: severity,
							},
						},
					],
					stopReason: "toolUse",
				},
			],
			handler: () => textResponse("advisor quiet"),
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["hold final answer"], tools: [] },
			steeringMode: interruption === "mixed" ? "all" : "one-at-a-time",
			convertToLlm,
			streamFn: (messages, context, options) => {
				primaryCalls++;
				const stream = primaryMock.stream(messages, context, options);
				return draftWithSettledToolCall && primaryCalls === 1 ? markToolCallsCursorSettled(stream) : stream;
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.syncBacklog": "strict",
			"advisor.holdFinalAnswer": hold,
			...extraSettings,
		});
		settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
			agentKind,
			advisorConfigs: mixedReviewers
				? [
						{ name: "Watch", scope: "main", syncBacklog: "off", instructions: "quiet-watch" },
						{ name: "Final", scope: "main", reviewMode: "agent-end", syncBacklog: "strict" },
					]
				: undefined,
			advisorStreamFn: async (advisorModel, context, options) => {
				if (exhaustQuota) throw new Error("insufficient_quota: you have exceeded your rate limit");
				if (mixedReviewers && JSON.stringify(context.systemPrompt).includes("quiet-watch")) {
					return createMockModel({ handler: textResponse("quiet") }).stream(advisorModel, context, options);
				}
				if (advisorWaitsForRelease) await draftReleased.promise;
				return advisorMock.stream(advisorModel, context, options);
			},
			tuiTranscript,
		});
		active = { session, auth, temp };
		if (!session.setAdvisorEnabled(true)) throw new Error("Expected advisor runtime");
		if (planMode) session.setPlanModeState({ enabled: true, planFilePath: temp.join("PLAN.md") });
		if (abortDuringReview) {
			// The advise tool has run: its note is with the boundary, which has not closed yet.
			session.getAdvisorAgent()?.subscribe(event => {
				if (event.type === "tool_execution_end") agent.abort();
			});
		}

		const nextQuestion = () => agent.steer({ role: "user", content: "a new request", timestamp: Date.now() });
		if (interruption === "withdraw" || interruption === "mixed") {
			const unsubscribe = agent.onQueueChange(() => {
				if (
					!agent.peekSteeringQueue().some(message => message.role === "custom" && message.customType === "advisor")
				)
					return;
				unsubscribe();
				if (interruption === "withdraw") agent.clearSteeringQueue();
				else nextQuestion();
			});
		}

		const draftReleased = Promise.withResolvers<void>();
		const run: HeldAnswerRun = { log: [], advisorCards: [], draftHolds: [], startHolds: [], primaryCalls: 0 };
		let draft: AgentMessage | undefined;
		session.subscribe(event => {
			if (event.type === "agent_end") {
				run.log.push("run:agent_end");
			}
			if (event.type === "advisor_answer_review") {
				run.log.push(`review:${event.state}`);
				run.draftHolds.push(`${event.state}:${draft ? session.getAdvisorAnswerHold(draft) : "no-draft"}`);
				if (event.state === "released") draftReleased.resolve();
				if (event.state === "reviewing" && interruption === "review" && primaryCalls === 1) nextQuestion();
				if (event.state === "revised" && interruption === "rewrite") nextQuestion();
				if (showDraft && event.state === "reviewing") {
					run.log.push(`show:${session.showAdvisorDraft()}`, `show:${session.showAdvisorDraft()}`);
				}
			}
			if (event.type === "message_start" && event.message.role === "assistant") {
				run.startHolds.push(session.isAdvisorAnswerHoldActive());
				if (steerWhileDrafting && primaryCalls === 1) {
					agent.steer({
						role: "custom",
						customType: "advisor",
						content: "STREAM_NOTE",
						display: true,
						attribution: "agent",
						details: { notes: [{ note: "STREAM_NOTE", severity: "blocker", advisor: "Watch" }] },
						timestamp: Date.now(),
					});
				}
			}
			if (event.type !== "message_end") return;
			const { message } = event;
			if (message.role === "assistant") {
				const text = contentText(message.content).trim();
				run.log.push(`assistant:${text}`);
				if (text === "draft answer") {
					draft = message;
					run.draftKey = sessionMessagePersistenceKey(message);
				}
			}
			if (message.role === "custom" && message.customType === "advisor") {
				const content = contentText(message.content);
				run.log.push(`advisor:${content}`);
				run.advisorCards.push({ content, details: message.details });
			}
		});

		if (interruptAndSend) {
			const running = session.prompt("answer question 1").catch(() => {});
			await parked.promise;
			await session.prompt("a new request", { streamingBehavior: "steer" });
			await session.resume();
			await session.waitForIdle();
			await running;
		} else {
			for (let index = 0; index < prompts; index++) {
				await session.prompt(`answer question ${index + 1}`);
				await session.waitForIdle();
			}
		}
		run.primaryCalls = primaryCalls;
		return run;
	}

	it("reviews the held answer after its message_end and steers one rewrite under the held guidance", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern" });

		const reviews = run.log.filter(entry => entry.startsWith("review:"));
		// The rewrite is an advisor-started continuation: nothing reviews it, so it is not held.
		expect(reviews).toEqual(["review:reviewing", "review:revised", "review:completed"]);
		const draftEnd = run.log.indexOf("assistant:draft answer");
		const rewriteEnd = run.log.indexOf("assistant:rewritten answer");
		expect(draftEnd).toBeGreaterThanOrEqual(0);
		expect(draftEnd).toBeLessThan(run.log.indexOf("review:reviewing"));
		expect(run.log.indexOf("review:revised")).toBeLessThan(rewriteEnd);
		expect(run.primaryCalls).toBe(2);
		expect(run.startHolds).toEqual([true, false]);

		expect(run.advisorCards).toHaveLength(1);
		const card = run.advisorCards[0];
		expect(card?.content).toContain("HELD_NOTE");
		expect(card?.details).toMatchObject({ revisedHeldAnswer: run.draftKey });
		expect(run.draftHolds).toEqual(["reviewing:held", "revised:revised", "completed:undefined"]);
	});

	// With a numeric catch-up policy the boundary normally stops waiting once
	// the backlog is under the threshold — before the answer's own review ran.
	it("waits for the held answer's own review under a numeric catch-up policy", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", settings: { "advisor.syncBacklog": "3" } });

		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual([
			"review:reviewing",
			"review:revised",
			"review:completed",
		]);
		expect(run.advisorCards[0]?.details).toMatchObject({ revisedHeldAnswer: run.draftKey });
		expect(run.primaryCalls).toBe(2);
	});

	// Left in the queue, the note would wait for the loop's final poll: the draft
	// would show first and the note would get a second, separate answer.
	it("sends the draft back for an advisor note steered while it streamed", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "nit", steerWhileDrafting: true });

		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual([
			"review:reviewing",
			"review:revised",
			"review:completed",
		]);
		expect(run.advisorCards).toHaveLength(1);
		expect(run.advisorCards[0]?.content).toContain("STREAM_NOTE");
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
		expect(run.advisorCards[0]?.details).toMatchObject({ revisedHeldAnswer: run.draftKey });
		expect(run.primaryCalls).toBe(2);
	});

	// The interrupt marks the run as stopped by the user after the message was queued.
	// Delivering that message ends the mark, so its answer is reviewed like any other.
	it("holds the answer to a queued message that an interrupt sent", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", interruptAndSend: true });

		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual([
			"review:reviewing",
			"review:revised",
			"review:completed",
		]);
		expect(run.advisorCards).toHaveLength(1);
		expect(run.advisorCards[0]?.details).toMatchObject({ revisedHeldAnswer: run.draftKey });
	});

	it("releases a withdrawn draft without suppressing the next request's review", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", interruption: "withdraw", prompts: 2 });
		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual([
			"review:reviewing",
			"review:released",
			"review:reviewing",
			"review:revised",
			"review:completed",
		]);
		expect(run.primaryCalls).toBe(3);
	});

	it.each(["review", "mixed"] as const)(
		"keeps advice ordinary when user input races the %s queue",
		async interruption => {
			const run = await runHeldAnswer({ hold: true, severity: "concern", interruption });
			expect(run.log).toContain("review:released");
			expect(run.log).not.toContain("review:revised");
			expect(run.primaryCalls).toBe(2);
			const card = active!.session.messages.find(
				message =>
					message.role === "custom" &&
					message.customType === "advisor" &&
					contentText(message.content).includes("HELD_NOTE"),
			);
			if (card?.role !== "custom") throw new Error("Missing advisor finding");
			expect(card.details).not.toHaveProperty("revisedHeldAnswer");
		},
	);

	it.each(["failed", "rewrite"] as const)(
		"restores the draft instead of counting a different answer after %s interruption",
		async interruption => {
			const run = await runHeldAnswer({ hold: true, severity: "concern", interruption });
			expect(run.log).toContain("review:revised");
			expect(run.log).toContain("review:restored");
			expect(run.log).not.toContain("review:completed");
			if (interruption === "rewrite") expect(run.log).toContain("assistant:second draft");
		},
	);

	it("does not hide the next answer when the reviewer has exhausted its quota", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", prompts: 2, exhaustQuota: true });
		expect(run.startHolds).toEqual([true, false]);
		expect(run.primaryCalls).toBe(2);
	});

	it("waits for the main final reviewer even when the turn reviewer and global policy are asynchronous", async () => {
		const run = await runHeldAnswer({
			hold: true,
			severity: "concern",
			mixedReviewers: true,
			settings: { "advisor.syncBacklog": "off" },
		});
		expect(run.startHolds).toEqual([true, false]);
		expect(run.log).toContain("review:completed");
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
	});

	it.each([
		{ name: "no review is scheduled for the answer", settings: { "advisor.reviewInterval": 2 }, planMode: false },
		{ name: "plan mode keeps every rewrite request as a card", settings: {}, planMode: true },
	])("does not hold an answer when $name", async ({ settings, planMode }) => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", settings, planMode });

		expect(run.startHolds[0]).toBe(false);
		expect(run.log.some(entry => entry.startsWith("review:"))).toBe(false);
		expect(run.advisorCards.some(card => (card.details as AdvisorMessageDetails).revisedHeldAnswer)).toBe(false);
	});

	// The reveal timer shows the draft while the review goes on; its note then
	// arrives as an ordinary correction, because the user has read the draft.
	// Fake timers would stall the session's own run loop, so only the reveal
	// timer is shortened; the review itself waits on the release event.
	it("shows a held answer when its review outlasts the reveal timer", async () => {
		const setTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...args: unknown[]) =>
			setTimer(handler, ms === HELD_ANSWER_REVEAL_MS ? 50 : ms, ...args)) as typeof globalThis.setTimeout);
		const run = await runHeldAnswer({ hold: true, severity: "concern", advisorWaitsForRelease: true });

		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual(["review:reviewing", "review:released"]);
		expect(run.draftHolds).toEqual(["reviewing:held", "released:undefined"]);
		expect(run.advisorCards).toHaveLength(1);
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
		expect(run.advisorCards[0]?.details).not.toHaveProperty("revisedHeldAnswer");
	});

	it("reveals the draft once without cancelling the review or hiding a late correction", async () => {
		const run = await runHeldAnswer({
			hold: true,
			severity: "concern",
			advisorWaitsForRelease: true,
			showDraft: true,
		});

		expect(run.log.filter(entry => entry.startsWith("show:"))).toEqual(["show:true", "show:false"]);
		expect(run.draftHolds).toEqual(["reviewing:held", "released:undefined"]);
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
		expect(run.advisorCards[0]?.details).not.toHaveProperty("revisedHeldAnswer");
		expect(run.primaryCalls).toBe(2);
	});

	// The draft ends the run with a tool call the loop never ran: it is not a
	// final answer the UI could hold, so its boundary takes the normal path.
	it("does not hold a terminal turn that carries a tool call", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", draftWithSettledToolCall: true });

		// Neither the draft nor the advisor-started correction is a held final answer.
		expect(run.log.some(entry => entry.startsWith("review:"))).toBe(false);
		expect(run.draftHolds).toEqual([]);
		expect(run.primaryCalls).toBe(2);
		expect(run.advisorCards).toHaveLength(1);
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
		expect(run.advisorCards[0]?.details).not.toHaveProperty("revisedHeldAnswer");
	});

	it("releases the held answer unchanged when the review stays below advisor.continueSeverity", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "nit" });

		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual(["review:reviewing", "review:released"]);
		expect(run.log.indexOf("assistant:draft answer")).toBeLessThan(run.log.indexOf("review:reviewing"));
		expect(run.primaryCalls).toBe(1);
		expect(run.draftHolds).toEqual(["reviewing:held", "released:undefined"]);
		const cards = active?.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "advisor",
		);
		expect(cards).toHaveLength(1);
		const card = cards?.[0];
		if (card?.role !== "custom") throw new Error("Expected preserved advisor card");
		expect(contentText(card.content)).toContain("HELD_NOTE");
		expect(card.details).not.toHaveProperty("revisedHeldAnswer");
	});

	// A `pause_turn` stop is text only, so the UI held it at message_start, but
	// the loop re-samples instead of ending: its boundary must show it at once.
	it("releases a paused text-only turn at its turn end, before the next answer", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "nit", pausedDraft: true });

		const firstRelease = run.log.indexOf("review:released");
		expect(firstRelease).toBeGreaterThan(run.log.indexOf("assistant:draft answer"));
		expect(firstRelease).toBeLessThan(run.log.indexOf("assistant:rewritten answer"));
		expect(run.log.indexOf("review:reviewing")).toBeGreaterThan(run.log.indexOf("assistant:rewritten answer"));
		expect(run.primaryCalls).toBe(2);
	});

	it.each([
		{ name: "the setting is off", hold: false, tuiTranscript: true, agentKind: "main" },
		{ name: "the session is not shown in the interactive TUI", hold: true, tuiTranscript: false, agentKind: "main" },
		{ name: "an advised subagent has a TUI attached", hold: true, tuiTranscript: true, agentKind: "sub" },
	] as const)(
		"emits no review events and keeps the correction flow when $name",
		async ({ hold, tuiTranscript, agentKind }) => {
			const run = await runHeldAnswer({ hold, severity: "concern", tuiTranscript, agentKind });

			expect(run.log.some(entry => entry.startsWith("review:"))).toBe(false);
			expect(run.startHolds).toEqual([false, false]);
			expect(run.primaryCalls).toBe(2);
			expect(run.advisorCards).toHaveLength(1);
			expect(run.advisorCards[0]?.details).not.toHaveProperty("revisedHeldAnswer");
		},
	);

	// An aborted boundary writes no replacement, so its draft must be released, not revised.
	it("releases the held answer when its boundary is aborted during review", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", abortDuringReview: true });

		expect(run.log.filter(entry => entry.startsWith("review:")).slice(0, 2)).toEqual([
			"review:reviewing",
			"review:released",
		]);
		expect(run.draftHolds.slice(0, 2)).toEqual(["reviewing:held", "released:undefined"]);
		// An aborted boundary isn't a user stop. The ordinary correction remains eligible.
		expect(run.advisorCards[0]?.content).toContain("HELD_NOTE");
		expect(run.advisorCards.some(card => (card.details as AdvisorMessageDetails).revisedHeldAnswer)).toBe(false);
		expect(run.log).toContain("assistant:rewritten answer");
	});

	it("respects the concern cooldown on the next held answer", async () => {
		const run = await runHeldAnswer({ hold: true, severity: "concern", prompts: 2 });
		expect(run.log.filter(entry => entry.startsWith("review:"))).toEqual([
			"review:reviewing",
			"review:revised",
			"review:completed",
			"review:reviewing",
			"review:released",
		]);
		expect(run.primaryCalls).toBe(3);
		expect(
			active!.session.messages.some(
				message =>
					message.role === "custom" &&
					message.customType === "advisor" &&
					contentText(message.content).includes("SECOND_NOTE"),
			),
		).toBe(true);
	});
});
