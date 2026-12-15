import { afterEach, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import {
	createMockModel,
	type MockHandler,
	type MockModelOptions,
	type MockResponse,
} from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

interface AdvisorSessionOptions {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings: Record<string, unknown>;
	/** Runs once, after the session's own hook, at the first primary turn end that will not continue. */
	onTerminalTurnEnd: () => Promise<unknown>;
}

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
	return { session, agent, advise, contexts, primaryMock, advisorMock, adviceAccepted: adviceAccepted.promise };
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

const LIVE_STOP = {
	TASK: "ADVISOR_STOP_TASK",
	P2: "ADVISOR_STOP_P2",
	P3: "ADVISOR_STOP_P3",
	P4: "ADVISOR_STOP_P4",
	P5: "ADVISOR_STOP_P5",
	BLOCKER: "ADVISOR_STOP_BLOCKER",
	NIT1: "ADVISOR_STOP_NIT1",
	NIT2: "ADVISOR_STOP_NIT2",
	FOLLOWUP: "ADVISOR_STOP_FOLLOWUP",
	NEXT: "ADVISOR_STOP_NEXT_ANSWER",
	NEXT_PROMPT: "ADVISOR_STOP_NEXT_PROMPT",
} as const;

function messageText(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const part of content as readonly unknown[]) {
		if (typeof part === "string") texts.push(part);
		else if (part && typeof part === "object" && "text" in part && typeof part.text === "string")
			texts.push(part.text);
	}
	return texts.join("\n");
}

function countMarker(messages: readonly unknown[], marker: string): number {
	let total = 0;
	for (const message of messages) total += messageText(message).split(marker).length - 1;
	return total;
}

async function runLiveAdvisorStopScenario(options: { mixed: boolean; toolStep?: boolean; nextPrompt?: string }) {
	const blockerAccepted = Promise.withResolvers<void>();
	const blockerQueued = Promise.withResolvers<void>();
	const nitAccepted = Promise.withResolvers<void>();
	const p2Started = Promise.withResolvers<void>();
	const p3Started = Promise.withResolvers<void>();
	const p4Started = Promise.withResolvers<void>();
	let primaryRequests = 0;
	let reviewPrompts = 0;
	let p5Occurred = false;
	let nextPromptActive = false;
	const sessionRef: { session?: AgentSession } = {};

	const primaryHandler: MockHandler = async () => {
		const request = ++primaryRequests;
		if (request === 1) {
			return { content: [{ type: "toolCall", id: "advisor-stop-step", name: "step", arguments: {} }] };
		}
		if (request === 2) {
			p2Started.resolve();
			await blockerAccepted.promise;
			await blockerQueued.promise;
			if (!(await sessionRef.session!.waitForAdvisorCatchup(2_000))) throw new Error("P2 catchup did not settle");
			return { content: [LIVE_STOP.P2] };
		}
		if (request === 3) {
			p3Started.resolve();
			await nitAccepted.promise;
			if (options.mixed) await sessionRef.session!.followUp(LIVE_STOP.FOLLOWUP);
			if (!(await sessionRef.session!.waitForAdvisorCatchup(2_000))) throw new Error("P3 catchup did not settle");
			if (options.toolStep) {
				return { content: [{ type: "toolCall", id: "advisor-stop-step-2", name: "step", arguments: {} }] };
			}
			return { content: [LIVE_STOP.P3] };
		}
		if (request === 4) {
			p4Started.resolve();
			if (!(await sessionRef.session!.waitForAdvisorCatchup(2_000))) throw new Error("P4 catchup did not settle");
			return { content: [LIVE_STOP.P4] };
		}
		if (nextPromptActive && (request === 5 || request === 6)) return { content: [LIVE_STOP.NEXT] };
		if (request === 5) {
			p5Occurred = true;
			return { content: [LIVE_STOP.P5] };
		}
		throw new Error(`unexpected primary request ${request}`);
	};

	const advisorHandler: MockHandler = async context => {
		const last = context.messages.at(-1);
		if (last?.role !== "user") return { content: ["advisor quiet"] };
		const review = ++reviewPrompts;
		if (review === 1) {
			await p2Started.promise;
			return {
				content: [
					{
						type: "toolCall",
						id: "advisor-stop-r0",
						name: "advise",
						arguments: { note: LIVE_STOP.BLOCKER, severity: "blocker" },
					},
				],
			};
		}
		if (review === 2) {
			await p3Started.promise;
			return {
				content: [
					{
						type: "toolCall",
						id: "advisor-stop-r1",
						name: "advise",
						arguments: { note: LIVE_STOP.NIT1, severity: "nit" },
					},
				],
			};
		}
		if (review === 3 && !options.mixed && !options.toolStep && !options.nextPrompt) {
			await p4Started.promise;
			return {
				content: [
					{
						type: "toolCall",
						id: "advisor-stop-r2",
						name: "advise",
						arguments: { note: LIVE_STOP.NIT2, severity: "nit" },
					},
				],
			};
		}
		return { content: ["advisor quiet"] };
	};

	const harness = advisorSession({
		settings: {},
		primary: { handler: primaryHandler },
		advisor: { handler: advisorHandler },
		onTerminalTurnEnd: async () => {},
	});
	sessionRef.session = harness.session;
	const originalExecute = harness.advise.execute.bind(harness.advise);
	harness.advise.execute = async (...args) => {
		const result = await originalExecute(...args);
		const ack = JSON.stringify(result);
		if (!ack.includes("Delivered.")) throw new Error(`advisor note was not delivered: ${ack}`);
		const params = JSON.stringify(args[1]);
		if (params.includes(LIVE_STOP.BLOCKER)) blockerAccepted.resolve();
		if (params.includes(LIVE_STOP.NIT1)) nitAccepted.resolve();
		return result;
	};
	const originalSteer = harness.agent.steer.bind(harness.agent);
	harness.agent.steer = message => {
		if (
			message.role === "custom" &&
			message.customType === "advisor" &&
			JSON.stringify(message).includes(LIVE_STOP.BLOCKER)
		) {
			blockerQueued.resolve();
		}
		originalSteer(message);
	};

	await harness.session.prompt(LIVE_STOP.TASK);
	await harness.session.waitForIdle();
	expect(await harness.session.waitForAdvisorCatchup(2_000)).toBe(true);
	await harness.session.waitForIdle();
	const reviewsBeforeNextPrompt = reviewPrompts;
	const advisorMessagesBeforeNextPrompt = harness.advisorMock.calls.at(-1)?.context.messages.length ?? 0;
	let lastReviewDelta = "";
	if (options.nextPrompt) {
		nextPromptActive = true;
		await harness.session.prompt(options.nextPrompt);
		await harness.session.waitForIdle();
		expect(await harness.session.waitForAdvisorCatchup(2_000)).toBe(true);
		await harness.session.waitForIdle();
		const reviewMessages =
			harness.advisorMock.calls.at(-1)?.context.messages.slice(advisorMessagesBeforeNextPrompt) ?? [];
		lastReviewDelta = reviewMessages.map(messageText).join("\n");
	}
	return {
		primaryRequests,
		reviewPrompts,
		reviewsAfterNextPrompt: reviewPrompts - reviewsBeforeNextPrompt,
		lastReviewDelta,
		p5Occurred,
		primaryMock: harness.primaryMock,
		advisorMock: harness.advisorMock,
		agent: harness.agent,
	};
}

it("reviews only original work when live advice starts an advisor-only continuation", async () => {
	const result = await runLiveAdvisorStopScenario({ mixed: false });
	expect(result.primaryRequests).toBe(4);
	expect(result.reviewPrompts).toBe(2);
	expect(result.p5Occurred).toBe(false);
	expect(countMarker(result.primaryMock.calls[2]!.context.messages, LIVE_STOP.BLOCKER)).toBe(1);
	expect(countMarker(result.primaryMock.calls[3]!.context.messages, LIVE_STOP.NIT1)).toBe(1);
	expect(countMarker(result.primaryMock.calls[3]!.context.messages, LIVE_STOP.NIT2)).toBe(0);
});

it("does not suppress review when a live advisor note is mixed with a user follow-up", async () => {
	const result = await runLiveAdvisorStopScenario({ mixed: true });
	expect(result.primaryRequests).toBe(4);
	expect(result.p5Occurred).toBe(false);
	expect(countMarker(result.primaryMock.calls[3]!.context.messages, LIVE_STOP.NIT1)).toBe(1);
	expect(countMarker(result.primaryMock.calls[3]!.context.messages, LIVE_STOP.FOLLOWUP)).toBe(1);
	expect(
		result.advisorMock.calls.filter(call => call.context.messages.at(-1)?.role === "user").length,
	).toBeGreaterThan(2);
	expect(JSON.stringify(result.advisorMock.calls.at(-1)?.context.messages)).toContain(LIVE_STOP.P4);
});

it("keeps holding an advisor-only continuation across its tool steps", async () => {
	const result = await runLiveAdvisorStopScenario({ mixed: false, toolStep: true });
	expect(result.primaryRequests).toBe(4);
	expect(result.reviewPrompts).toBe(2);
	expect(result.p5Occurred).toBe(false);
});

it("reviews held work after a later user prompt following an advisor-only continuation", async () => {
	const result = await runLiveAdvisorStopScenario({ mixed: false, nextPrompt: LIVE_STOP.NEXT_PROMPT });
	expect(result.primaryRequests).toBe(5);
	expect(result.reviewPrompts).toBe(3);
	expect(result.reviewsAfterNextPrompt).toBe(1);
	expect(result.p5Occurred).toBe(false);
	expect(result.lastReviewDelta.split(LIVE_STOP.P3)).toHaveLength(2);
	expect(result.lastReviewDelta.split(LIVE_STOP.P4)).toHaveLength(2);
	expect(result.lastReviewDelta.split(LIVE_STOP.NEXT_PROMPT)).toHaveLength(2);
	expect(result.lastReviewDelta.split(LIVE_STOP.NEXT)).toHaveLength(2);
	expect(result.lastReviewDelta).not.toContain(LIVE_STOP.BLOCKER);
	expect(result.lastReviewDelta).not.toContain(LIVE_STOP.NIT1);
});
