import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Byte-limit 413s may be recoverable when older live history can be compacted. */

const PAYLOAD_ERROR_MESSAGE =
	"413 request body exceeds the configured payload limit (type=invalid_request_error param=request_too_large)";
const NO_PROGRESS_FRAGMENT = "Compaction freed too little context to make progress";
const BARE_413 = "413 status code (no body)";
const PRIMARY = "anthropic/claude-sonnet-4-5";
const RECOVERED = "recovered on configured fallback";
const NOTICE_SOURCE = "compaction";

const fallbackModel = getBundledModel("openai", "gpt-4o-mini");
if (!fallbackModel) throw new Error("Expected bundled openai fallback model to exist");
const FALLBACK = `${fallbackModel.provider}/${fallbackModel.id}`;
const CHAIN_SETTINGS = {
	"retry.baseDelayMs": 5,
	"retry.modelFallback": true,
	"retry.fallbackChains": { default: [FALLBACK] },
};
/** History that sits far above a tiny window, so local occupancy is high. */
const HIGH_OCCUPANCY = { window: 2_000, seed: "x".repeat(40_000) };
const NO_RECOVERY = { "compaction.enabled": false, "contextPromotion.enabled": false };

type ExtraSettings = Parameters<typeof Settings.isolated>[0];
type Notice = { level: string; message: string; source?: string };

describe("AgentSession payload-rejection 413 handling", () => {
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	});

	beforeEach(() => {
		sessionManager = SessionManager.inMemory();
	});

	afterEach(async () => {
		await session?.dispose();
		modelRegistry.clearSuppressedSelectors();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage?.close();
	});

	async function createSession(
		contextWindow: number | null,
		options: {
			seed?: string;
			streamFn?: NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"];
			initialMessages?: AgentMessage[];
			settings?: ExtraSettings;
		} = {},
	): Promise<void> {
		const extensionRunner = {
			hasHandlers: (type: string) => type === "session_before_compact",
			emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
				if (event.type !== "session_before_compact" || !event.preparation) return undefined;
				const { firstKeptEntryId, tokensBefore } = event.preparation;
				return { compaction: { summary: "compacted", firstKeptEntryId, tokensBefore, details: {} } };
			},
			emitBeforeAgentStart: async () => undefined,
		};
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		const model = {
			...bundled,
			contextWindow,
			maxTokens: contextWindow ? Math.min(64_000, Math.floor(contextWindow / 2)) : bundled.maxTokens,
		};
		const now = Date.now();
		const messages: AgentMessage[] = [
			{ role: "user", content: "hello", timestamp: now },
			...(options.seed === undefined
				? []
				: [
						{
							role: "toolResult",
							toolCallId: "call-big",
							toolName: "bash",
							content: [{ type: "text", text: options.seed }],
							isError: false,
							timestamp: now,
						} as AgentMessage,
					]),
			...(options.initialMessages ?? []),
		];
		for (const message of messages) sessionManager.appendMessage(message as never);
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages },
			...(options.streamFn ? { streamFn: options.streamFn } : {}),
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.autoContinue": true,
				"contextPromotion.enabled": false,
				...options.settings,
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
	}

	function observe() {
		const o = {
			notices: [] as Notice[],
			starts: [] as Extract<AgentSessionEvent, { type: "auto_compaction_start" }>[],
			ends: 0,
			fallbacks: [] as string[],
			compacted: Promise.withResolvers<void>(),
		};
		session.subscribe(event => {
			if (event.type === "notice")
				o.notices.push({ level: event.level, message: event.message, source: event.source });
			else if (event.type === "auto_compaction_start") o.starts.push(event);
			else if (event.type === "auto_compaction_end") {
				o.ends++;
				o.compacted.resolve();
			} else if (event.type === "retry_fallback_applied") o.fallbacks.push(event.to);
		});
		return o;
	}

	const payload413 = (notices: Notice[]) =>
		notices.filter(n => n.source === NOTICE_SOURCE && n.message.includes("413"));
	const lastActiveIsError = () => {
		const last = session.agent.state.messages.at(-1);
		return last?.role === "assistant" && last.stopReason === "error";
	};

	function failure(
		errorMessage: string,
		{ input = 1000, errorStatus }: { input?: number; errorStatus?: number } = {},
	) {
		const message = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "error",
			...(errorStatus === undefined ? {} : { errorStatus }),
			errorMessage,
			usage: {
				input,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		} as AssistantMessage;
		message.errorId = AIError.classifyMessage(message);
		return message;
	}

	/** Feeds a failed turn straight into the session (no provider call) and summarizes maintenance's reaction. */
	async function emitFailure(message: AssistantMessage, { awaitCompaction = false } = {}) {
		const checkSpy = vi.spyOn(SessionMaintenance.prototype, "checkCompaction");
		const prepareSpy = vi.spyOn(compactionModule, "prepareCompaction");
		const resumeSpies = [
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined as never),
			vi.spyOn(session.agent, "continue").mockResolvedValue(),
		];
		const o = observe();
		session.agent.emitExternalEvent({ type: "message_end", message });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
		if (awaitCompaction) await o.compacted.promise;
		await session.waitForIdle();
		const checks = await Promise.all(
			checkSpy.mock.results.map(r => r.value as { automaticContinuationBlocked?: boolean }),
		);
		return {
			...o,
			prepared: prepareSpy.mock.calls.length > 0,
			resumed: resumeSpies.some(spy => spy.mock.calls.length > 0),
			blocked: checks.some(r => r.automaticContinuationBlocked === true),
		};
	}

	/** Drives a real prompt through mock providers: primary replays `replies` (last one repeats), fallback recovers. */
	async function runPrompt(
		replies: MockResponse[],
		opts: {
			window?: number;
			seed?: string;
			settings?: ExtraSettings;
			initialMessages?: AgentMessage[];
			goal?: boolean;
			images?: { type: "image"; mimeType: string; data: string }[];
		} = {},
	) {
		const requested: string[] = [];
		const primaryMock = createMockModel({ id: "claude-sonnet-4-5", provider: "anthropic" });
		const fallbackMock = createMockModel({ id: fallbackModel.id, provider: fallbackModel.provider });
		await createSession(opts.window ?? 200_000, {
			seed: opts.seed,
			initialMessages: opts.initialMessages,
			settings: opts.settings,
			streamFn: (model, context, options) => {
				const isPrimary = model.provider === "anthropic";
				const mock = isPrimary ? primaryMock : fallbackMock;
				mock.push(isPrimary ? replies[Math.min(requested.length, replies.length - 1)] : { content: [RECOVERED] });
				requested.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
		});
		if (opts.goal) {
			const now = Date.now();
			session.setGoalModeState({
				enabled: true,
				mode: "active",
				goal: {
					id: "goal-413",
					objective: "finish the ongoing work",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
		}
		const o = observe();
		await session.prompt("work on it", opts.images ? { images: opts.images } : undefined);
		await session.waitForIdle();
		return { ...o, requested };
	}

	const MEDIA_LIMITS = [
		"request_too_large: too many images",
		"request_too_large: maximum of 20 images allowed",
		"request_too_large: the number of images exceeds the maximum",
		"request_too_large: image is too large",
		"request_too_large: image dimensions exceed 8000 pixels",
		// Also trips the generic numeric-limit pattern, so it is dual-flagged with ContextOverflow.
		"request_too_large: image count exceeds the limit of 20",
	];

	it.each<{
		name: string;
		window: number | null;
		error: string;
		status?: number;
		seed?: string;
		settings?: ExtraSettings;
	}>([
		{ name: "an irreducible payload 413 with no droppable old turn", window: 200_000, error: PAYLOAD_ERROR_MESSAGE },
		{
			name: "a payload-only 413 with unknown window and compaction disabled (#11479)",
			window: null,
			error: PAYLOAD_ERROR_MESSAGE,
			settings: { "compaction.enabled": false },
		},
		{
			// `handoff` refuses reason "overflow", so it must not count as available compaction.
			name: "a payload-only 413 with unknown window when only handoff is configured (#11482)",
			window: null,
			error: PAYLOAD_ERROR_MESSAGE,
			settings: { "compaction.methodOrder": ["handoff"] },
		},
		{
			name: "a status-only Content Too Large with unknown window and compaction disabled",
			window: null,
			error: "Content Too Large",
			status: 413,
			settings: { "compaction.enabled": false },
		},
		{
			name: "a media-budget numeric-limit rejection with token headroom",
			window: 200_000,
			error: "request_too_large: image count exceeds the limit of 20",
		},
		{
			name: "an explicit media rejection on a known window without local headroom (#11482)",
			window: 8_000,
			error: "request_too_large: too many images",
			seed: "y".repeat(60_000),
		},
		...MEDIA_LIMITS.map(error => ({
			name: `explicit media evidence '${error}' with unknown window and compaction available (#11482)`,
			window: null,
			error,
		})),
	])("keeps $name terminal and blocks continuation", async ({ window, error, status, seed, settings }) => {
		await createSession(window, { seed, settings });
		const r = await emitFailure(failure(error, { errorStatus: status }));

		expect(r).toMatchObject({ ends: 0, prepared: false, resumed: false, blocked: true });
		expect(r.starts).toHaveLength(0);
		const notices = payload413(r.notices);
		expect(notices).toHaveLength(1);
		expect(notices[0].level).toBe("warning");
		expect(notices[0].message).not.toContain(NO_PROGRESS_FRAGMENT);
		if (window === null) expect(notices[0].message).not.toContain("headroom");
	});

	it.each<{ name: string; window: number | null; error: string; seed?: string }>([
		{
			name: "a payload 413 when the local gauge shows no headroom",
			window: 8_000,
			error: PAYLOAD_ERROR_MESSAGE,
			seed: "y".repeat(60_000),
		},
		{
			name: "a genuine token-worded overflow",
			window: 200_000,
			error: "prompt is too long: 300000 tokens > 200000 maximum",
		},
		{
			name: "a payload-only 413 with unknown window and compaction available (#11479)",
			window: null,
			error: PAYLOAD_ERROR_MESSAGE,
		},
		{
			// Bare "vision" in a model name is not media-limit evidence.
			name: "a payload-only 413 that merely names a vision model (#11482)",
			window: null,
			error: `${PAYLOAD_ERROR_MESSAGE} for model llava-vision`,
		},
	])("routes $name to overflow compaction", async ({ window, error, seed }) => {
		await createSession(window, { seed });
		const r = await emitFailure(failure(error), { awaitCompaction: true });

		expect(r.starts.length).toBeGreaterThanOrEqual(1);
		expect(r).toMatchObject({ prepared: true, resumed: false });
		expect(payload413(r.notices)).toHaveLength(0);
	});

	it("compacts old live screenshot history on a generic byte-limit 413 with token headroom", async () => {
		const screenshot = { type: "image" as const, mimeType: "image/png", data: "A".repeat(534_000) };
		await createSession(200_000, {
			settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			initialMessages: [
				{ role: "user", content: [{ type: "text", text: "old screenshot" }, screenshot], timestamp: Date.now() },
				{
					role: "assistant",
					content: [{ type: "text", text: "Old screen recorded." }],
					timestamp: Date.now(),
				} as AgentMessage,
				{ role: "user", content: "Review the current screen.", timestamp: Date.now() },
			],
		});
		const r = await emitFailure(failure(PAYLOAD_ERROR_MESSAGE), { awaitCompaction: true });

		expect(r.starts).toHaveLength(1);
		expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
		const live = sessionManager.buildSessionContext().messages;
		const hasImage = live.some(
			m =>
				(m.role === "user" || m.role === "developer" || m.role === "toolResult") &&
				Array.isArray(m.content) &&
				m.content.some(part => part.type === "image"),
		);
		expect(hasImage).toBe(false);
		expect(live.some(m => m.role === "user" && m.content === "Review the current screen.")).toBe(true);
		expect(r.notices.some(n => n.message.includes("413"))).toBe(false);
	});

	it("skips snapcompact and lands on soft for a payload-rejection compaction attempt (#11482)", async () => {
		// The bundled model accepts images, so an unfixed selection loop would pick snapcompact first.
		await createSession(null, { settings: { "compaction.methodOrder": ["snapcompact", "soft"] } });
		const r = await emitFailure(failure(PAYLOAD_ERROR_MESSAGE), { awaitCompaction: true });

		const actions = r.starts.map(s => s.action);
		expect(actions.length).toBeGreaterThanOrEqual(1);
		expect(actions).not.toContain("snapcompact");
		expect(actions).toContain("context-full");
	});

	it("blocks and drops the restored turn when a usable method reclaims nothing on an unknown window (#11482)", async () => {
		// `shake` passes the usability check but has nothing to elide; the no-progress result must
		// become the payload dead end and remove the re-appended failed turn from active context.
		await createSession(null, { settings: { "compaction.methodOrder": ["shake"] } });
		const r = await emitFailure(failure(PAYLOAD_ERROR_MESSAGE));

		expect(r).toMatchObject({ resumed: false, blocked: true });
		expect(payload413(r.notices)).toHaveLength(1);
		expect(lastActiveIsError()).toBe(false);
	});

	it.each<{ name: string; settings: ExtraSettings }>([
		{ name: "no compaction is available", settings: { "compaction.enabled": false } },
		{ name: "a configured method reclaims nothing (#11482)", settings: { "compaction.methodOrder": ["shake"] } },
		{
			// Usage proving token overflow does not negate the simultaneous image-count rejection.
			name: "snapcompact is excluded by co-occurring media evidence (#11482)",
			settings: { "compaction.methodOrder": ["snapcompact"] },
		},
	])("reports a usage-backed media dead end as a token-context problem when $name", async ({ settings }) => {
		await createSession(200_000, { settings });
		const r = await emitFailure(
			failure("request_too_large: image count exceeds the limit of 20", { input: 250_000 }),
		);

		expect(r).toMatchObject({ prepared: false, resumed: false, blocked: true });
		expect(r.starts.map(s => s.action)).not.toContain("snapcompact");
		const deadEnds = r.notices.filter(n => n.source === NOTICE_SOURCE && n.level === "warning");
		expect(deadEnds).toHaveLength(1);
		expect(deadEnds[0].message).toContain("IS a token-context problem");
		expect(deadEnds[0].message).not.toContain("NOT a token-context problem");
	});

	it("removes the restored turn when runAutoCompaction itself blocks without rewriting history (#11482)", async () => {
		// Usage-backed so the up-front dead-end check does not intercept before compaction runs.
		await createSession(200_000, { settings: { "compaction.methodOrder": ["soft"] } });
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const r = await emitFailure(failure(PAYLOAD_ERROR_MESSAGE, { input: 250_000 }));

		expect(r.resumed).toBe(false);
		expect(r.notices.some(n => n.message.includes(NO_PROGRESS_FRAGMENT))).toBe(true);
		expect(lastActiveIsError()).toBe(false);
	});

	it("does not exclude snapcompact from a usage-backed plain payload rejection with a known window (#11482)", async () => {
		await createSession(200_000, { settings: { "compaction.methodOrder": ["snapcompact"] } });
		const r = await emitFailure(failure(PAYLOAD_ERROR_MESSAGE, { input: 250_000 }), { awaitCompaction: true });

		expect(r.starts.map(s => s.action)).toContain("snapcompact");
		expect(r.notices.filter(n => n.message.includes("automatic compaction is unavailable"))).toHaveLength(0);
	});

	it.each<{
		name: string;
		reply: MockResponse;
		goal: boolean;
		window?: number;
		seed?: string;
		settings?: ExtraSettings;
	}>([
		{ name: "a payload 413 in goal mode", reply: { throw: PAYLOAD_ERROR_MESSAGE }, goal: true },
		{ name: "a dual-flag bare 413 in goal mode", reply: { throw: BARE_413 }, goal: true },
		{
			name: "a transient failure in goal mode",
			reply: { throw: "503 Service Unavailable: upstream connect error" },
			goal: true,
		},
		...[false, true].map(goal => ({
			// oMLX memory-guard rejection: overflow wording, but the prompt is tiny.
			name: `overflow wording on a context that fits (goal mode: ${goal})`,
			reply: {
				throw: "oMLX prefill memory guard rejected this prompt: Prefill context too large for available memory (pre-chunk guard at 0 tokens, kv_len=10620). Free system memory, or reduce context length.",
			},
			goal,
		})),
		{
			name: "a high-occupancy payload 413 before overflow maintenance absorbs it",
			reply: { throw: PAYLOAD_ERROR_MESSAGE },
			goal: true,
			...HIGH_OCCUPANCY,
			settings: { "contextPromotion.enabled": true, "compaction.enabled": false },
		},
	])("consults the configured fallback chain for $name", async ({ reply, goal, window, seed, settings }) => {
		const r = await runPrompt([reply], { goal, window, seed, settings: { ...CHAIN_SETTINGS, ...settings } });

		expect(r.requested).toEqual([PRIMARY, FALLBACK]);
		expect(r.fallbacks).toEqual([FALLBACK]);
		expect(session.model?.provider).toBe(fallbackModel.provider);
		expect(r.starts).toHaveLength(0);
		expect(r.ends).toBe(0);
		expect(r.notices.filter(n => n.source === NOTICE_SOURCE)).toHaveLength(0);
		const last = session.getLastAssistantMessage();
		expect(last?.stopReason).not.toBe("error");
		expect(last?.content).toContainEqual(expect.objectContaining({ text: RECOVERED }));
	});

	it.each<{ name: string; failed: MockResponse; goal: boolean; settings?: ExtraSettings }>([
		{
			name: "a usage-backed media overflow stays off the configured chain",
			failed: {
				stopReason: "error",
				errorMessage: "request_too_large: image count exceeds the limit of 20",
				usage: { input: 250_000 },
			},
			goal: true,
			settings: CHAIN_SETTINGS,
		},
		{
			name: "provider usage contradicting a payload-only body is believed",
			failed: { stopReason: "error", errorMessage: PAYLOAD_ERROR_MESSAGE, usage: { input: 250_000 } },
			goal: false,
		},
	])("treats usage-backed overflow as overflow: $name", async ({ failed, goal, settings }) => {
		const r = await runPrompt([failed, { content: ["made progress after compaction"] }], {
			goal,
			seed: "seed",
			settings,
		});

		expect(r.fallbacks).toHaveLength(0);
		expect(r.requested.every(m => m.startsWith("anthropic/"))).toBe(true);
		expect(r.starts.filter(s => s.reason === "overflow").length).toBeGreaterThanOrEqual(1);
		expect(payload413(r.notices)).toHaveLength(0);
	});

	it.each<{
		name: string;
		error: string;
		goal?: boolean;
		window?: number;
		seed?: string;
		settings?: ExtraSettings;
		initialMessages?: AgentMessage[];
		images?: { type: "image"; mimeType: string; data: string }[];
	}>([
		{ name: "a live 413 in goal mode, without goal reminders", error: PAYLOAD_ERROR_MESSAGE, goal: true },
		{
			name: "a live 413 after configured shake reclaims nothing",
			error: PAYLOAD_ERROR_MESSAGE,
			settings: { "compaction.methodOrder": ["shake"] },
		},
		{
			name: "an explicit single-image limit even with summary compaction configured",
			error: "request_too_large: image is too large (413)",
			settings: { "compaction.methodOrder": ["soft"], "compaction.keepRecentTokens": 1 },
			initialMessages: [
				{ role: "user", content: "Prior turn with reclaimable history.", timestamp: Date.now() },
				{
					role: "assistant",
					content: [{ type: "text", text: "Prior turn completed." }],
					timestamp: Date.now(),
				} as AgentMessage,
			],
			images: [
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
				},
			],
		},
		{
			name: "a transient-wrapped payload rejection without a blind resend",
			error: "Provider returned error: 413 Payload Too Large",
			seed: "seed",
			settings: { "retry.baseDelayMs": 5 },
		},
		{
			name: "a high-occupancy payload 413 with no runnable recovery in goal mode",
			error: PAYLOAD_ERROR_MESSAGE,
			goal: true,
			...HIGH_OCCUPANCY,
			settings: NO_RECOVERY,
		},
		{
			name: "a dual-flag bare 413 dead end in goal mode despite overflow evidence",
			error: BARE_413,
			goal: true,
			...HIGH_OCCUPANCY,
			settings: NO_RECOVERY,
		},
		{ name: "a blocked dual-flag 413 outside goal mode", error: BARE_413, ...HIGH_OCCUPANCY, settings: NO_RECOVERY },
	])("persists and surfaces $name as terminal", async ({ error, ...opts }) => {
		const r = await runPrompt([{ throw: error }], opts);

		expect(r.requested).toEqual([PRIMARY]);
		expect(r.starts).toHaveLength(0);
		const notices = payload413(r.notices);
		expect(notices).toHaveLength(1);
		expect(notices[0].level).toBe("warning");
		expect(r.notices.every(n => !n.message.includes("archived image frames"))).toBe(true);
		const terminal = session.getLastAssistantMessage();
		expect(terminal?.stopReason).toBe("error");
		expect(terminal?.errorMessage).toContain(error.includes("image") ? "image is too large" : "413");
		expect(lastActiveIsError()).toBe(false);
		const persistedErrors = sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? [entry.message] : []))
			.filter(m => m.role === "assistant" && m.stopReason === "error");
		expect(persistedErrors).toHaveLength(1);
		expect(
			sessionManager.buildSessionContext().messages.some(m => m.role === "assistant" && m.stopReason === "error"),
		).toBe(false);
	});
});
