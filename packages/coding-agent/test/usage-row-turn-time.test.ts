import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import {
	cfgDisplayShowRequestCost,
	cfgDisplayShowTokenUsage,
	cfgDisplayShowTurnTime,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { usageMetrics } from "../src/ui/overlays/panels/usage-row";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

// 60s of elapsed: 30s between the prompt and the final response's creation,
// plus a 30s provider request — formatDuration renders this as "1m".
const PROMPT_AT = new Date(2026, 0, 2, 3, 4, 5).getTime();
const RESPONSE_CREATED_AT = PROMPT_AT + 30_000;
const REQUEST_DURATION_MS = 30_000;
const USAGE_LABEL = "4.2K";
const TURN_ELAPSED_LABEL = "Δ 1m";

type AssistantFixture = Extract<AgentMessage, { role: "assistant" }>;

function assistantMessage(overrides: Partial<AssistantFixture> = {}): AssistantFixture {
	const message = createAssistantMessage("done");
	return {
		...message,
		usage: { ...message.usage, input: 4242, output: 7, totalTokens: 4249 },
		timestamp: RESPONSE_CREATED_AT,
		duration: REQUEST_DURATION_MS,
		completedAt: PROMPT_AT + 60_000,
		...overrides,
	};
}

function assistantMessageWithCost(overrides: Partial<AssistantFixture> = {}): AssistantFixture {
	const message = assistantMessage(overrides);
	return {
		billingMode: "metered",
		...message,
		usage: {
			...message.usage,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
			...overrides.usage,
		},
	};
}

const userMessage = (): AgentMessage => ({ role: "user", content: "build it", timestamp: PROMPT_AT });
const developer = (synthetic: boolean, userInitiated?: boolean): AgentMessage => ({
	role: "developer",
	content: "continue",
	synthetic,
	userInitiated,
	timestamp: userInitiated ? PROMPT_AT : RESPONSE_CREATED_AT + 5_000,
});
const userPrompt = (customType: "skill-prompt" | "collab-prompt"): AgentMessage => ({
	role: "custom",
	customType,
	attribution: "user",
	content: "build it",
	display: customType === "collab-prompt",
	timestamp: PROMPT_AT,
});
const elapsedRows = (text: string): string[] => text.match(/Δ [^\s]+/g) ?? [];

const transcriptText = (ctx: InteractiveModeContext): string => renderTranscript(ctx).join("\n");

describe("usage row turn elapsed", () => {
	const { usage } = assistantMessage();

	it("puts the bare-delta prompt→yield time right after the timestamp, apart from the ttft", () => {
		const metrics = usageMetrics({
			usage,
			durationMs: REQUEST_DURATION_MS,
			ttftMs: 6_700,
			timestamp: PROMPT_AT,
			turnElapsedMs: 60_000,
		});
		expect(metrics.slice(0, 2)).toEqual([{ value: "2026-01-02 03:04:05" }, { value: TURN_ELAPSED_LABEL }]);
		expect(metrics).toContainEqual({ icon: "icon.time", value: "6.7s" });
	});

	it("omits the delta when no elapsed is supplied", () => {
		expect(usageMetrics({ usage }).some(metric => metric.value.includes("Δ"))).toBe(false);
	});

	it("rounds fractional elapsed so the label never prints a raw float", () => {
		// `message.duration` comes from performance.now(); the combined value must
		// not leak the fraction into the label (roboomp: unstable oversized text).
		const values = usageMetrics({
			usage,
			turnElapsedMs: 347.28381699998863,
		}).map(metric => metric.value);
		expect(values).toContain("Δ 347ms");
		expect(values.join(" ")).not.toContain("347.28381699998863");
	});
});

describe("transcript replay turn elapsed", () => {
	/** Replay `messages` with token usage shown and the turn time on or off; returns the transcript text. */
	function replay(messages: AgentMessage[], turnTime = true, showRequestCost?: boolean): string {
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated({
				"display.showTokenUsage": true,
				"display.showTurnTime": turnTime,
				...(showRequestCost === undefined ? {} : { "display.showRequestCost": showRequestCost }),
			}),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages } as SessionContext);
		return transcriptText(ctx);
	}

	const user = userMessage();
	const reply = assistantMessage();
	it.each([
		["enabled", [user, reply], true, 1],
		["disabled", [user, reply], false, 0],
		["missing anchor", [reply], true, 0],
		["missing provider duration", [user, assistantMessage({ duration: undefined })], true, 1],
		["legacy reply without local completion", [user, assistantMessage({ completedAt: undefined })], true, 0],
		["automatic synthetic run clears anchor", [user, reply, developer(true), reply], true, 1],
		["same-turn reminder keeps anchor", [user, reply, developer(false), reply], true, 2],
		["operator continue supplies an anchor", [developer(true, true), reply], true, 1],
		["user-invoked skill supplies an anchor", [userPrompt("skill-prompt"), reply], true, 1],
		["peer prompt supplies an anchor", [userPrompt("collab-prompt"), reply], true, 1],
		[
			"agent redirect keeps anchor",
			[
				user,
				reply,
				{
					role: "user",
					content: "stop looping",
					synthetic: true,
					attribution: "agent",
					timestamp: RESPONSE_CREATED_AT + 5_000,
				},
				reply,
			],
			true,
			2,
		],
	] satisfies Array<[string, AgentMessage[], boolean, number]>)("%s", (_name, messages, enabled, count) => {
		const rendered = replay(messages, enabled);
		if (_name === "enabled") expect(rendered).toContain(USAGE_LABEL);
		expect(elapsedRows(rendered)).toEqual(Array.from({ length: count }, () => TURN_ELAPSED_LABEL));
	});

	it("shows request costs by default in replayed usage rows", () => {
		expect(replay([user, assistantMessageWithCost()])).toContain("$0.250");
	});

	it("hides request costs when disabled in replayed usage rows", () => {
		expect(replay([user, assistantMessageWithCost()], true, false)).not.toContain("$0.250");
	});
});

describe("focus-attach mid-turn keeps the prompt→yield delta", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		cfgDisplayShowTokenUsage.set(settings, true);
		cfgDisplayShowTurnTime.set(settings, true);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	function createFixture() {
		const streamState = { isStreaming: false };
		const ctx = createInteractiveModeContext({
			session: {
				get isStreaming() {
					return streamState.isStreaming;
				},
			},
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		ctx.eventController = controller;
		return { ctx, controller, helpers, streamState };
	}

	async function driveAssistantTurn(
		controller: EventController,
		input?: AgentMessage,
		reply = assistantMessage(),
	): Promise<void> {
		if (input) await controller.handleEvent({ type: "message_start", message: input });
		const message = reply;
		await controller.handleEvent({ type: "message_start", message });
		await controller.handleEvent({ type: "message_end", message });
	}

	it("hands the replayed user timestamp to the controller during a streaming attach", async () => {
		const { ctx, controller, helpers, streamState } = createFixture();
		streamState.isStreaming = true;
		controller.resetTranscriptAnchors();
		helpers.renderSessionContext({ messages: [userMessage(), assistantMessage()] } as SessionContext);
		await driveAssistantTurn(controller);
		expect(transcriptText(ctx)).toContain(TURN_ELAPSED_LABEL);
		expect(transcriptText(ctx)).toContain(USAGE_LABEL);
	});

	it("hides request costs in live usage rows when disabled", async () => {
		const { ctx, controller } = createFixture();
		cfgDisplayShowRequestCost.set(settings, false);
		await driveAssistantTurn(controller, userMessage(), assistantMessageWithCost());
		expect(transcriptText(ctx)).not.toContain("$0.250");
	});

	it("retains live cost-only rows with zero token counts when request costs are enabled", async () => {
		const { ctx, controller } = createFixture();
		const costOnly = assistantMessageWithCost({
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
			},
		});
		await driveAssistantTurn(controller, userMessage(), costOnly);
		expect(transcriptText(ctx)).toContain("$0.250");
	});

	it("shows `$` live for a metered override even when the provider has a stored subscription", async () => {
		const auth = createInMemoryAuthStorage();
		try {
			await auth.credentials.set("anthropic", {
				type: "oauth",
				access: "oauth-tok",
				refresh: "oauth-ref",
				expires: Date.now() + 60_000,
			});
			const streamState = { isStreaming: false };
			const ctx = createInteractiveModeContext({
				viewSession: { modelRegistry: { authStorage: auth } },
				session: {
					get isStreaming() {
						return streamState.isStreaming;
					},
				},
			});
			const controller = new EventController(ctx);
			await driveAssistantTurn(controller, userMessage(), assistantMessageWithCost({ billingMode: "metered" }));
			const rendered = transcriptText(ctx);
			expect(rendered).toContain("$0.250");
			expect(rendered).not.toContain("S0.250");
		} finally {
			auth.close();
		}
	});

	it.each(["next run", "same run"])("clears a stale live prompt anchor in the %s", async when => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await driveAssistantTurn(controller, userMessage());
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
		if (when === "next run") {
			await controller.handleEvent({ type: "agent_end", messages: [] });
			await controller.handleEvent({ type: "agent_start" });
		}
		await driveAssistantTurn(controller, when === "same run" ? developer(true) : undefined);
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});

	it("seeds the delta from a user-invoked skill prompt in the live path", async () => {
		const { ctx, controller } = createFixture();
		controller.resetTranscriptAnchors();
		await driveAssistantTurn(controller, userPrompt("skill-prompt"));
		expect(elapsedRows(transcriptText(ctx))).toEqual([TURN_ELAPSED_LABEL]);
	});
});

describe("AgentSession synthetic follow-up marking", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(() => {
		dir = TempDir.createSync("@pi-turn-time-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	});
	afterAll(async () => {
		authStorage.close();
		await dir.remove();
	});

	function createSession(delay = 0) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({
			handler: async () => {
				if (delay) await Bun.sleep(delay);
				return { content: ["Done"] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		const sessionManager = SessionManager.inMemory();
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			extensionRunner: {
				emit: async () => undefined,
				emitBeforeAgentStart: async () => undefined,
				hasHandlers: () => false,
				emitSessionStop: async () => undefined,
			} as unknown as ExtensionRunner,
		});
		return { agent, session, sessionManager };
	}

	it("marks a queued synthetic follow-up as a run-initiating developer message", async () => {
		const { agent, session } = createSession();
		try {
			// The approved-plan execution path queues the hidden directive this way
			// (plan approval racing a busy turn); the queued developer message must
			// carry the run-initiating synthetic marker so replay clears the
			// preceding user prompt's anchor.
			await session.followUp("approved plan", undefined, { synthetic: true });
			const developer = agent.peekFollowUpQueue().find(message => message.role === "developer");
			expect(developer?.synthetic).toBe(true);
		} finally {
			await session.dispose();
		}
	});
	it("persists a user-attributed custom prompt with its original submission timestamp", async () => {
		// Separate the submission instant from the post-provider emission.
		const { session, sessionManager } = createSession(150);
		const submittedAt = Date.now();
		try {
			await session.promptCustomMessage({
				customType: "collab-prompt",
				content: "hello from the peer",
				display: true,
				attribution: "user",
			});
			await session.waitForIdle();
			const entry = sessionManager.getEntries().find(entry => entry.type === "custom_message");
			const entryMs = Date.parse(entry?.timestamp ?? "");
			// The entry carries the submission instant, not the post-run emission.
			expect(entryMs - submittedAt).toBeLessThan(50);
		} finally {
			await session.dispose();
		}
	});
});
