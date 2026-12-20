/**
 * Contract: after a deliberate user interrupt the advisor must not auto-resume
 * the run, but its concerns must survive as visible, persisted transcript cards
 * so they re-enter context when the user resumes. Internal (non-user) aborts keep
 * the prior behavior — advisor advice stays in the auto-continue path.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { hold, recordedUserMessages, requestsCarrying } from "./helpers/queued-message-fixtures";

const ADVISOR_TYPE = "advisor";
const BACKGROUND_TYPE = "test-background";
const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const SILENT: MockResponse = { content: [], stopReason: "stop" };

type Severity = "nit" | "concern" | "blocker";

interface AdvisorTestExtensionRunner {
	hasHandlers(eventType: string): boolean;
	emitBeforeAgentStart(): Promise<undefined>;
	emit(event: { type: string; message?: AgentMessage }): Promise<void>;
	emitSessionStop?(): Promise<undefined>;
}

interface SessionOptions {
	mock?: MockModelOptions;
	advisor?: MockModelOptions;
	tools?: AgentTool[];
	advisorTools?: AgentTool[];
	/** Hands the advisor's tools their loop call context. */
	advisorToolContext?: boolean;
	settings?: Record<string, unknown>;
	extensionRunner?: AdvisorTestExtensionRunner;
}

const yieldParameters = type({ data: "unknown" });
const yieldTool: AgentTool<typeof yieldParameters> = {
	name: "yield",
	label: "Yield",
	description: "Mock yield tool",
	parameters: yieldParameters,
	execute: async (_toolCallId, params) => ({
		content: [{ type: "text", text: "Result submitted." }],
		details: { status: "success", data: params.data },
	}),
};

function yieldResponse(data: unknown): MockResponse {
	return {
		content: [{ type: "toolCall", id: `call_yield_${Snowflake.next()}`, name: "yield", arguments: { data } }],
		stopReason: "toolUse",
	};
}

function adviseCall(note: string, severity: Severity) {
	return { type: "toolCall" as const, name: "advise", arguments: { note, severity } };
}

function advisorCard(content: string) {
	return {
		customType: ADVISOR_TYPE,
		content,
		display: true,
		attribution: "agent" as const,
		details: { notes: [{ note: content, severity: "concern" as const }] },
	};
}

function isAdvisorCard(message: AgentMessage): message is AgentMessage & { role: "custom"; content: string } {
	return message.role === "custom" && "customType" in message && message.customType === ADVISOR_TYPE;
}

function customMessages(session: AgentSession, customType: string): AgentMessage[] {
	return session.agent.state.messages.filter(
		m => m.role === "custom" && "customType" in m && m.customType === customType,
	);
}

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

function ircPing(session: AgentSession, id: string, body = "ping") {
	return session.deliverIrcMessage({ id, from: "peer", to: "me", body, ts: Date.now() });
}

async function deliverBackground(session: AgentSession, text: string): Promise<void> {
	await session.yieldQueue.enqueueWithReceipt(BACKGROUND_TYPE, text);
	await session.waitForIdle();
}

describe("AgentSession advisor auto-resume suppression", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-advisor-suppress-");
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			for (const authStorage of authStorages.splice(0)) authStorage.close();
			vi.restoreAllMocks();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	async function createSession(opts: SessionOptions = {}) {
		const mock = createMockModel(opts.mock);
		const advisorMock = opts.advisor ? createMockModel(opts.advisor) : undefined;
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...opts.settings });
		if (advisorMock) settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: MODEL, systemPrompt: ["Test"], tools: opts.tools ?? [] },
				streamFn: mock.stream,
				convertToLlm,
			}),
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			advisorStreamFn: advisorMock?.stream,
			advisorTools: opts.advisorTools ? fixedAdvisorTools(...opts.advisorTools) : undefined,
			advisorGetToolContext: opts.advisorToolContext ? toolCall => ({ toolCall }) as AgentToolContext : undefined,
			extensionRunner: opts.extensionRunner as never,
		});
		// Stands in for a background job result delivered by the yield queue's idle flush.
		session.yieldQueue.register<string>(BACKGROUND_TYPE, {
			build: entries => ({
				role: "custom",
				customType: BACKGROUND_TYPE,
				content: entries.join("\n"),
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const persisted: string[] = [];
		sessionManager.onEntryAppended = entry => {
			if (entry.type === "custom_message" && entry.customType === ADVISOR_TYPE) {
				persisted.push(typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content));
			}
		};
		return { session, sessionManager, mock, advisorMock, persisted };
	}

	/** First turn parks open (a 60s delay abort cancels); resolves once it is genuinely streaming. */
	async function startParked(...tail: MockResponse[]) {
		const started = Promise.withResolvers<void>();
		const harness = await createSession({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["working"], delayMs: 60_000 };
					},
					...tail,
				],
			},
		});
		const running = harness.session.prompt("do the thing").catch(() => {});
		await started.promise;
		return { ...harness, running };
	}

	async function userInterrupt({ session, running }: { session: AgentSession; running: Promise<unknown> }) {
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await running;
	}

	/** Completed one-answer session whose advisor raises one `severity` note. */
	function completedAdvisorSession(
		severity: Severity = "nit",
		settings: Record<string, unknown> = {},
		extensionRunner?: AdvisorTestExtensionRunner,
	) {
		return createSession({
			mock: {
				responses: [
					{ content: ["EXACT VERDICT"], stopReason: "stop" },
					{ content: ["CHANGED VERDICT"], stopReason: "stop" },
				],
			},
			advisor: {
				responses: [{ content: [adviseCall("Fixture verdict confirmed", severity)] }],
				handler: () => SILENT,
			},
			settings,
			extensionRunner,
		});
	}

	it("preserves a final-yield blocker without starting a hidden post-yield turn", async () => {
		const { session, mock, advisorMock } = await createSession({
			mock: { responses: [yieldResponse("FINAL RESULT"), { content: ["must not run"], stopReason: "stop" }] },
			advisor: {
				responses: [{ content: [adviseCall("Final yield needs correction", "blocker")] }],
				handler: () => SILENT,
			},
			tools: [yieldTool],
			settings: { "advisor.syncBacklog": "1" },
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("yield the final result");
		expect(await session.waitForAdvisorCatchup(1000)).toBe(true);

		expect(advisorMock?.calls).toHaveLength(1);
		expect(mock.calls).toHaveLength(1);
		const cards = session.agent.state.messages.filter(isAdvisorCard);
		expect(cards).toHaveLength(1);
		expect(cards[0].content).toContain("Final yield needs correction");
	});

	const lateAdviceCases: Array<{
		name: string;
		severity?: Severity;
		continueSeverity?: Severity;
		prepare?: (session: AgentSession) => void;
		calls: number;
		cards: number;
	}> = [
		{
			name: "preserves a concern below continueSeverity",
			severity: "concern",
			continueSeverity: "blocker",
			calls: 1,
			cards: 1,
		},
		{ name: "steers a concern at the default continueSeverity", severity: "concern", calls: 2, cards: 1 },
		{
			name: "steers a blocker at continueSeverity",
			severity: "blocker",
			continueSeverity: "blocker",
			calls: 2,
			cards: 1,
		},
		{
			name: "preserves another note after an existing advisor card",
			prepare: session => {
				session.agent.state.messages.push({
					role: "custom",
					...advisorCard("first late concern"),
					timestamp: Date.now(),
				});
			},
			calls: 1,
			cards: 2,
		},
		{
			name: "preserves a note after terminal text with provider metadata blocks",
			prepare: session => {
				const answer = session.agent.state.messages.at(-1);
				if (answer?.role !== "assistant") throw new Error("Expected terminal assistant answer");
				answer.content.push(
					{ type: "redactedThinking", data: "opaque provider reasoning" },
					{ type: "fallback", from: { model: "first" }, to: { model: "second" } },
				);
			},
			calls: 1,
			cards: 1,
		},
	];

	it.each(lateAdviceCases)(
		"late advice after a terminal answer: $name",
		async ({ severity, continueSeverity, prepare, calls, cards }) => {
			const settings = continueSeverity ? { "advisor.continueSeverity": continueSeverity } : {};
			const { session, mock, persisted } = await completedAdvisorSession(severity, settings);
			await session.prompt("answer with exactly one line");
			await session.waitForIdle();
			prepare?.(session);
			expect(session.setAdvisorEnabled(true)).toBe(true);
			await session.getAdvisorAgent()!.prompt("inspect the completed turn");
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(calls);
			expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(cards);
			expect(persisted.at(-1)).toContain("Fixture verdict confirmed");
		},
	);

	it.each([
		{ hookEvent: "message_start", persistedWhileHeld: 0 },
		{ hookEvent: "message_end", persistedWhileHeld: 1 },
	])(
		"holds advisor catch-up until the preserved card's $hookEvent hooks settle",
		async ({ hookEvent, persistedWhileHeld }) => {
			const hookStarted = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const { session, mock, persisted } = await completedAdvisorSession(
				"nit",
				{},
				{
					hasHandlers: eventType => eventType === hookEvent,
					emitBeforeAgentStart: async () => undefined,
					emit: async event => {
						if (event.type !== hookEvent || !event.message || !isAdvisorCard(event.message)) return;
						hookStarted.resolve();
						await releaseHook.promise;
					},
				},
			);
			expect(session.setAdvisorEnabled(true)).toBe(true);
			await session.prompt("answer with exactly one line");
			await hookStarted.promise;

			// Persistence happens at message_end and never waits on its listeners; catch-up does.
			expect(persisted).toHaveLength(persistedWhileHeld);
			expect(await session.waitForAdvisorCatchup(0)).toBe(false);
			const catchup = session.waitForAdvisorCatchup(1000);
			releaseHook.resolve();
			expect(await catchup).toBe(true);
			expect(persisted).toEqual([expect.stringContaining("Fixture verdict confirmed")]);
			expect(mock.calls).toHaveLength(1);
		},
	);

	it("preserves an advisor concern steered before the user interrupt, without auto-resuming", async () => {
		const parked = await startParked();
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("breaks the build"), { deliverAs: "steer", triggerTurn: true });
		expect(session.agent.peekSteeringQueue().some(isAdvisorCard)).toBe(true);

		await userInterrupt(parked);

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted).toEqual(["breaks the build"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("reclaims an advisor concern parked hidden during abort cleanup so it is not lost", async () => {
		const parked = await startParked();
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("parked mid-abort"), { deliverAs: "nextTurn", triggerTurn: false });
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(0);
		expect(persisted).toEqual([]);

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted).toEqual(["parked mid-abort"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("keeps advisor auto-resume for a non-user (internal) abort", async () => {
		const { session, mock, running } = await startParked({ content: ["resumed after advice"] });
		await session.sendCustomMessage(advisorCard("keep going"), { deliverAs: "steer", triggerTurn: true });

		await session.abort();
		await session.waitForIdle();
		await running;

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(mock.calls).toHaveLength(2);
	});

	it("reclaims a stranded advisor steer on settle while suppressed, instead of auto-resuming the stopped run", async () => {
		// A concern can land in the steer queue past the loop's final boundary poll; the
		// steer queue bypasses the suppression latch, so the settle drain must reclaim it.
		// (A non-user abort is just a deterministic settle trigger: it does not clear the latch.)
		const parked = await startParked({ content: ["must not auto-resume"] });
		const { session, mock, persisted } = parked;
		await userInterrupt(parked);

		session.agent.steer({ role: "custom", ...advisorCard("stranded tail concern"), timestamp: Date.now() });
		await session.abort();
		await session.waitForIdle();

		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted).toEqual(["stranded tail concern"]);
		expect(mock.calls).toHaveLength(1);
	});

	it("resumes a queued user steer stranded behind a preserved advisor card", async () => {
		const parked = await startParked({ content: ["resumed on the steer"] });
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("breaks the build"), { deliverAs: "steer", triggerTurn: true });
		await session.prompt("also rename the helper", { streamingBehavior: "steer" });

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted).toEqual(["breaks the build"]);
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(mock.calls).toHaveLength(2);
		expect(userTexts(session.agent.state.messages)).toContain("also rename the helper");
	});

	it("keeps a queued user follow-up on hold after a deliberate user interrupt", async () => {
		// Continuing from the preserved card (which converts to `developer`) would send an invalid tail.
		const parked = await startParked({ content: ["must not run"] });
		const { session, mock, persisted } = parked;
		await session.sendCustomMessage(advisorCard("missing a guard"), { deliverAs: "steer", triggerTurn: true });
		await session.prompt("then add the test", { streamingBehavior: "followUp" });

		await userInterrupt(parked);

		expect(session.agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
		expect(persisted).toEqual(["missing a guard"]);
		expect(userTexts(session.agent.peekFollowUpQueue())).toContain("then add the test");
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(mock.calls).toHaveLength(1);
	});

	it("releases a strict final-review wait on user stop and preserves its blocker without restarting the run", async () => {
		const reviewParked = Promise.withResolvers<void>();
		const releaseReview = Promise.withResolvers<void>();
		// The advise-only turn would end the review, so a sibling tool that waits for the advise
		// call holds it open after the blocker is already buffered at the open boundary.
		const parkTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Parks until released",
			parameters: type({ "path?": "string" }),
			execute: async (_id, _params, _signal, _onUpdate, context) => {
				await context!.toolCall!.earlierSettled!(() => true);
				reviewParked.resolve();
				await releaseReview.promise;
				return { content: [{ type: "text" as const, text: "audit.sql" }] };
			},
		};
		const { session, mock } = await createSession({
			mock: {
				responses: [
					{ content: ["FINAL ANSWER"], stopReason: "stop" },
					{ content: ["must not run"], stopReason: "stop" },
				],
			},
			advisor: {
				responses: [
					{
						content: [
							adviseCall("shipped code deletes the audit table", "blocker"),
							{ type: "toolCall", name: "read", arguments: { path: "audit.sql" } },
						],
					},
					SILENT,
				],
			},
			advisorTools: [parkTool],
			advisorToolContext: true,
			settings: { "advisor.syncBacklog": "strict" },
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const running = session.prompt("finish the task").catch(() => {});
		await reviewParked.promise;

		await userInterrupt({ session, running });

		expect(mock.calls).toHaveLength(1);
		const cards = session.agent.state.messages.filter(isAdvisorCard);
		expect(cards.some(card => card.content.includes("deletes the audit table"))).toBe(true);
		releaseReview.resolve();
		expect(await session.waitForAdvisorCatchup(1000)).toBe(true);
		expect(mock.calls).toHaveLength(1);
	});

	/** A final answer whose advisor review parks on a tool until `release`; records the run's event order. */
	async function finalAnswerWithParkedReview(syncBacklog: string) {
		const reviewParked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const parkTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Parks until released",
			parameters: type({ "path?": "string" }),
			execute: async () => {
				reviewParked.resolve();
				await release.promise;
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const harness = await createSession({
			mock: { responses: [{ content: ["FINAL ANSWER"], stopReason: "stop" }] },
			advisor: {
				responses: [{ content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }] }],
				handler: () => SILENT,
			},
			advisorTools: [parkTool],
			settings: { "advisor.syncBacklog": syncBacklog },
		});
		const events: string[] = [];
		const catchupStarted = Promise.withResolvers<void>();
		harness.session.subscribe(event => {
			if (event.type === "advisor_catchup_start") catchupStarted.resolve();
			if (
				event.type === "advisor_catchup_start" ||
				event.type === "advisor_catchup_end" ||
				event.type === "agent_end" ||
				(event.type === "message_end" && event.message.role === "assistant")
			)
				events.push(event.type);
		});
		expect(harness.session.setAdvisorEnabled(true)).toBe(true);
		const running = harness.session.prompt("finish the task").catch(() => {});
		await reviewParked.promise;
		return { ...harness, running, release, events, catchupStarted: catchupStarted.promise };
	}

	it("announces a strict final-review wait after the answer and ends it before the run settles", async () => {
		const { session, running, release, events, catchupStarted } = await finalAnswerWithParkedReview("strict");
		await catchupStarted;
		expect(events).toEqual(["message_end", "advisor_catchup_start"]);
		// A view returning mid-wait reads the parked wait from here; the default advisor has no name.
		expect(session.advisorCatchup).toEqual([]);

		release.resolve();
		await session.waitForIdle();
		await running;
		expect(events).toEqual(["message_end", "advisor_catchup_start", "advisor_catchup_end", "agent_end"]);
		expect(session.advisorCatchup).toBeUndefined();
	});

	it("ends the announced review wait when the user stops the run", async () => {
		const harness = await finalAnswerWithParkedReview("strict");
		await harness.catchupStarted;

		await userInterrupt(harness);
		harness.release.resolve();
		expect(harness.events).toEqual(["message_end", "advisor_catchup_start", "advisor_catchup_end", "agent_end"]);
	});

	it("announces no review wait when the primary does not wait on its advisors", async () => {
		const { session, running, release, events } = await finalAnswerWithParkedReview("off");
		await session.waitForIdle();
		await running;
		release.resolve();
		expect(events).toEqual(["message_end", "agent_end"]);
	});

	it("wakes a turn for an IRC aside stranded across a user interrupt", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		await ircPing(parked.session, "m1");

		await userInterrupt(parked);

		expect(customMessages(parked.session, "irc:incoming")).not.toHaveLength(0);
		expect(parked.mock.calls).toHaveLength(2);
	});

	it("stops an idle IRC wake after a terminal yield", async () => {
		let providerCalls = 0;
		const { session } = await createSession({
			mock: {
				handler: () => {
					if (++providerCalls > 1) throw new Error("terminal yield must not start a second provider call");
					return yieldResponse({ ok: true });
				},
			},
			tools: [yieldTool],
		});

		expect(await ircPing(session, "m-yield", "status?")).toBe("woken");
		await session.waitForIdle();
		expect(providerCalls).toBe(1);
	});

	it("flushes an accepted IRC aside on dispose instead of dropping it", async () => {
		const { session } = await startParked();
		await ircPing(session, "m1");
		session.beginDispose();
		expect(customMessages(session, "irc:incoming")).not.toHaveLength(0);
	});

	it("responds to a stranded IRC aside while keeping a blocked follow-up queued", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		const { session, mock } = parked;
		await session.prompt("then add the test", { streamingBehavior: "followUp" });
		await ircPing(session, "m2");

		await userInterrupt(parked);

		expect(customMessages(session, "irc:incoming")).not.toHaveLength(0);
		expect(userTexts(session.agent.peekFollowUpQueue())).toContain("then add the test");
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(mock.calls).toHaveLength(2);
	});

	it("keeps a follow-up the editor took back while parked behind an IRC wake turn out of the queue", async () => {
		const parked = await startParked({ content: ["replying to peer"] });
		const { session } = parked;
		await session.prompt("then add the test", { streamingBehavior: "followUp" });
		const followUp = session.agent.peekFollowUpQueue().at(-1);
		if (!followUp) throw new Error("follow-up not queued");
		await ircPing(session, "m3");
		// The wake turn starts with the blocked follow-up parked aside; the editor takes it back then.
		const withdrawn: boolean[] = [];
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start" && withdrawn.length === 0 && session.agent.peekFollowUpQueue().length === 0) {
				withdrawn.push(session.withdrawQueuedMessage(followUp));
			}
		});
		await userInterrupt(parked);
		unsubscribe();

		expect(withdrawn).toEqual([true]);
		expect(session.agent.peekFollowUpQueue()).not.toContain(followUp);
		expect(userTexts(session.agent.state.messages)).not.toContain("then add the test");
		expect(session.withdrawQueuedMessage(followUp)).toBe(false);
	});

	it("folds a background completion into context after a user interrupt instead of restarting the run", async () => {
		const parked = await startParked({ content: ["must not auto-resume"] });
		const { session, sessionManager, mock } = parked;
		await userInterrupt(parked);

		await deliverBackground(session, "subagent finished");

		expect(mock.calls).toHaveLength(1);
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(1);
		expect(
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom_message" && entry.customType === BACKGROUND_TYPE),
		).toHaveLength(1);
	});

	it("wakes on a background completion when the user interrupt stopped nothing", async () => {
		const { session, mock } = await createSession({
			mock: { responses: [{ content: ["reading the background result"] }] },
		});
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		await deliverBackground(session, "hourly job finished");

		expect(mock.calls).toHaveLength(1);
		expect(session.agent.state.messages.map(m => ("customType" in m ? m.customType : m.role))).toEqual([
			BACKGROUND_TYPE,
			"assistant",
		]);
	});

	it("resumes background wakes once a turn has run and ended since the user interrupt", async () => {
		const parked = await startParked(
			{ content: ["replying to peer"] },
			{ content: ["reading the background result"] },
		);
		const { session, mock } = parked;
		await userInterrupt(parked);

		await deliverBackground(session, "first job finished");
		expect(mock.calls).toHaveLength(1);
		await ircPing(session, "m1");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		await deliverBackground(session, "second job finished");
		expect(mock.calls).toHaveLength(3);
		expect(session.agent.state.messages.at(-1)?.role).toBe("assistant");
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(2);
	});

	it("keeps background wakes after an interrupt that lands while the finished turn still settles", async () => {
		// The session reports streaming through the post-turn unwind (stop hooks, compaction,
		// advisor drain); an Esc there stops nothing a background completion could restart.
		const settling = Promise.withResolvers<void>();
		const releaseSettle = Promise.withResolvers<void>();
		const { session, mock } = await createSession({
			mock: { responses: [{ content: ["done"] }, { content: ["reading the background result"] }] },
			extensionRunner: {
				hasHandlers: () => true,
				emitBeforeAgentStart: async () => undefined,
				emit: async () => {},
				emitSessionStop: async () => {
					settling.resolve();
					await releaseSettle.promise;
					return undefined;
				},
			},
		});
		const running = session.prompt("do the thing").catch(() => {});
		await settling.promise;
		expect(session.isStreaming).toBe(true);
		expect(session.agent.state.isStreaming).toBe(false);

		// Arming reads the session synchronously, before abort's first await.
		const aborting = session.abort({ reason: USER_INTERRUPT_LABEL });
		releaseSettle.resolve();
		await aborting;
		await running;
		await session.waitForIdle();

		await deliverBackground(session, "hourly job finished");

		expect(mock.calls).toHaveLength(2);
		expect(session.agent.state.messages.at(-1)?.role).toBe("assistant");
	});

	// The unrelated wake is automatic: while the refusal's hold stands it starts no run, so neither the advisor's note
	// nor the refused steering reaches the model until the next explicit request carries both, once.
	it.each(["streaming delivery", "queued custom message", "custom prompt"] as const)(
		"delivers real advisor input through %s during an unrelated wake without releasing refused steering",
		async route => {
			const advice = hold();
			const routed = Promise.withResolvers<void>();
			const retained = "refused steering task";
			const { session, mock, advisorMock } = await createSession({
				mock: {
					responses: [{ content: ["seeded"] }],
					handler: { content: ["answered"] },
				},
				advisor: {
					responses: [
						async () => {
							await advice.wait();
							return { content: [adviseCall("actual advisor note", "concern")] };
						},
					],
					handler: () => SILENT,
				},
				settings: { "advisor.syncBacklog": "off", "advisor.immuneTurns": 0 },
			});
			await session.prompt("seed");
			refuseFirstPreparation(session.agent, new RangeError("steering preparation refused"));
			await session.steer(retained, undefined, { origin: "outside" });
			await session.waitForIdle();
			expect(session.agent.hasDeliverableQueuedMessages()).toBe(false);
			const callsBeforeWake = mock.calls.length;
			await session.sendCustomMessage(
				{
					customType: "unrelated-wake",
					content: "background wake",
					display: false,
					attribution: "agent",
				},
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(callsBeforeWake);

			const send = session.sendCustomMessage.bind(session);
			vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
				if (typeof message === "string" || message.customType !== ADVISOR_TYPE) return send(message, options);
				if (message.content === undefined) throw new Error("advisor message content missing");
				// The payload comes from the real advisor's advise tool, not a hand-built test card.
				const result =
					route === "streaming delivery"
						? await send(message, options)
						: await session.promptCustomMessage(
								{
									customType: message.customType,
									content: message.content,
									display: message.display ?? false,
									details: message.details,
									attribution: message.attribution,
								},
								{ streamingBehavior: "steer" },
							);
				routed.resolve();
				return result;
			});
			expect(session.setAdvisorEnabled(true)).toBe(true);
			const reviewing = session.getAdvisorAgent()!.prompt("review this unrelated wake");
			await advice.reached;
			advice.release();
			await reviewing;
			await routed.promise;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(callsBeforeWake);
			expect(advisorMock?.calls.length).toBeGreaterThan(0);
			expect(recordedUserMessages(session.messages, retained)).toBe(0);
			expect(session.agent.hasQueuedMessages()).toBe(true);
			expect(session.agent.hasDeliverableQueuedMessages()).toBe(false);
			session.setAdvisorEnabled(false);
			await session.followUp("explicit release", undefined, { origin: "outside" });
			await session.waitForIdle();
			const released = JSON.stringify(mock.calls.at(-1)?.context.messages ?? []);
			const at = released.indexOf("explicit release");
			expect(
				["actual advisor note", retained].map(text => ({
					text,
					count: released.split(text).length - 1,
					behind: released.indexOf(text) > at,
				})),
			).toEqual([
				{ text: "actual advisor note", count: 1, behind: true },
				{ text: retained, count: 1, behind: true },
			]);
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			expect(customMessages(session, ADVISOR_TYPE)).toHaveLength(1);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		},
	);

	// While the refusal's hold stands, eligible queued input and the later background completion are automatic: they
	// are held, and the explicit release carries them.
	it.each([
		{ name: "only withheld input", eligible: false },
		{ name: "eligible input as well", eligible: true },
	])("idle Esc distinguishes withheld custody from eligible work: $name", async ({ eligible }) => {
		const retained = "withheld idle input";
		const { session, mock } = await createSession({
			mock: { handler: { content: ["answered"] } },
		});
		await session.prompt("seed");
		refuseFirstPreparation(session.agent, new RangeError("preparation refused"));
		await session.followUp(retained, undefined, { origin: "outside" });
		await session.waitForIdle();
		let background: Promise<unknown> | undefined;
		await session.withQueueDrainPaused(async () => {
			if (eligible)
				session.agent.replaceQueue("followUp", [
					{ role: "user", content: "eligible idle input", timestamp: Date.now() },
					...session.agent.peekFollowUpQueue(),
				]);
			expect(session.agent.hasQueuedMessages()).toBe(true);
			expect(session.agent.hasDeliverableQueuedMessages()).toBe(eligible);
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			background = session.yieldQueue.enqueueWithReceipt(BACKGROUND_TYPE, "later background completion");
			await session.waitForIdle();
		});
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(recordedUserMessages(session.messages, retained)).toBe(0);
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(0);
		await session.followUp("explicit release", undefined, { origin: "outside" });
		await session.waitForIdle();
		await background;
		expect(customMessages(session, BACKGROUND_TYPE)).toHaveLength(1);
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		if (eligible) expect(recordedUserMessages(session.messages, "eligible idle input")).toBe(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it.each([
		{ name: "only withheld input", eligible: false },
		{ name: "eligible input as well", eligible: true },
	])("classifies late advisor concerns using delivery eligibility: $name", async ({ eligible }) => {
		const retained = "withheld advisor input";
		const { session, mock, persisted } = await completedAdvisorSession("concern", {
			"advisor.continueSeverity": "blocker",
			"advisor.syncBacklog": "off",
		});
		await session.prompt("seed");
		refuseFirstPreparation(session.agent, new RangeError("preparation refused"));
		await session.followUp(retained, undefined, { origin: "outside" });
		await session.waitForIdle();
		await session.withQueueDrainPaused(async () => {
			if (eligible)
				session.agent.replaceQueue("followUp", [
					{ role: "user", content: "eligible advisor input", timestamp: Date.now() },
					...session.agent.peekFollowUpQueue(),
				]);
			expect(session.agent.hasQueuedMessages()).toBe(true);
			expect(session.agent.hasDeliverableQueuedMessages()).toBe(eligible);
			expect(session.setAdvisorEnabled(true)).toBe(true);
			await session.getAdvisorAgent()!.prompt("review the completed answer");
			await session.waitForIdle();
		});
		await session.waitForIdle();

		// The eligible input is automatic: the refusal's hold keeps it, and the advisor's concern, out of any request.
		expect(mock.calls).toHaveLength(1);
		expect(persisted).toEqual([expect.stringContaining("Fixture verdict confirmed")]);
		expect(recordedUserMessages(session.messages, retained)).toBe(0);
		if (eligible) expect(recordedUserMessages(session.messages, "eligible advisor input")).toBe(0);
		session.setAdvisorEnabled(false);
		await session.followUp("explicit release", undefined, { origin: "outside" });
		await session.waitForIdle();
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		if (eligible) {
			const released = JSON.stringify(mock.calls.at(-1)?.context.messages ?? []);
			expect(released.split("eligible advisor input").length - 1).toBe(1);
			expect(released.indexOf("eligible advisor input")).toBeGreaterThan(released.indexOf("explicit release"));
			expect(recordedUserMessages(session.messages, "eligible advisor input")).toBe(1);
		}
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	// Failure mode: a next-turn item that stays held after its hold ended counts as queued work, so an advisor note
	// against the primary's final answer is routed as if work waited: one at `advisor.continueSeverity` wakes nothing
	// and one below it wakes the primary. While the hold stands, its gate keeps the wake from starting a run.
	it.each([
		{
			name: "a note at continueSeverity wakes the primary once the hold ended",
			severity: "nit",
			continueSeverity: "nit",
			holdStands: false,
			wakes: true,
		},
		{
			name: "a note below continueSeverity stays a card once the hold ended",
			severity: "concern",
			continueSeverity: "blocker",
			holdStands: false,
			wakes: false,
		},
		{
			name: "a note at continueSeverity starts no run while the hold stands",
			severity: "nit",
			continueSeverity: "nit",
			holdStands: true,
			wakes: false,
		},
	] as const)("routes an advisor note beside a held next-turn item: $name", async row => {
		const note = "Advisor note on the final answer";
		const heldContext = "next-turn context a refusal holds";
		let kept: Promise<boolean> | undefined;
		const keepContext = () => {
			kept = session.promptCustomMessage({ customType: "held-next-turn", content: heldContext, display: false });
		};
		const { mock, persisted } = await createSession({
			mock: {
				responses: [
					{ content: ["EXACT VERDICT"], stopReason: "stop" },
					() => {
						// The release's request already took the held input it carries, and until the provider accepts it the
						// refusal still holds input without authority: this context stays held after the hold ends.
						keepContext();
						return { content: ["released answer"], stopReason: "stop" };
					},
				],
				handler: { content: ["acted on the advice"], stopReason: "stop" },
			},
			advisor: { responses: [{ content: [adviseCall(note, row.severity)] }], handler: () => SILENT },
			settings: { "advisor.continueSeverity": row.continueSeverity, "advisor.syncBacklog": "off" },
		});
		await session.prompt("seed");
		refuseFirstPreparation(session.agent, new RangeError("preparation refused"));
		await session.followUp("withheld follow-up", undefined, { origin: "outside" });
		await session.waitForIdle();
		if (row.holdStands) keepContext();
		else {
			await session.followUp("explicit release", undefined, { origin: "outside" });
			await session.waitForIdle();
			expect(recordedUserMessages(session.messages, "withheld follow-up")).toBe(1);
		}
		expect(await kept).toBe(false);
		const sent = mock.calls.map(call => call.context);
		expect(requestsCarrying(sent, heldContext)).toBe(0);

		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.getAdvisorAgent()!.prompt("review the final answer");
		await session.waitForIdle();

		const after = mock.calls.slice(sent.length).map(call => call.context);
		expect({ requests: after.length, carrying: requestsCarrying(after, note) }).toEqual(
			row.wakes ? { requests: 1, carrying: 1 } : { requests: 0, carrying: 0 },
		);
		expect(persisted.some(card => card.includes(note))).toBe(!row.holdStands);
	});

	// Failure mode: an advisor review is a model call; the advisor reviews the work of a run whose next request was
	// refused, after the refusal, although nobody asked for another request.
	it("starts no advisor review while the primary's last run stands refused, until the next explicit request", async () => {
		const noopTool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Does nothing",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
		};
		const { session, mock, advisorMock } = await createSession({
			mock: {
				responses: [
					{ content: [{ type: "toolCall", id: "call_noop", name: "noop", arguments: {} }], stopReason: "toolUse" },
					{ content: ["answered after the refusal"], stopReason: "stop" },
				],
			},
			advisor: {
				responses: [{ content: [adviseCall("Review of the tool call", "nit")] }],
				handler: () => SILENT,
			},
			tools: [noopTool],
			settings: { "advisor.syncBacklog": "off", "advisor.immuneTurns": 0 },
		});
		let modelCalls = 0;
		session.agent.addBeforeModelCallHook(async (_signal, _context, onRefusal) => {
			// The run's request after its tool call is refused.
			if (++modelCalls !== 2) return;
			const refusal = new RangeError("refused before the request");
			onRefusal?.(refusal);
			throw refusal;
		});
		expect(session.setAdvisorEnabled(true)).toBe(true);

		await session.prompt("first request", { origin: "outside" });
		await session.waitForIdle();
		await session.waitForAdvisorCatchup(500);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", errorDispatchRefused: true });
		expect(mock.calls).toHaveLength(1);
		expect(advisorMock?.calls).toHaveLength(0);

		await session.prompt("next request", { origin: "outside" });
		await session.waitForIdle();
		await session.waitForAdvisorCatchup(1000);
		expect(mock.calls).toHaveLength(2);
		expect(advisorMock?.calls.length).toBeGreaterThan(0);
	});
});
