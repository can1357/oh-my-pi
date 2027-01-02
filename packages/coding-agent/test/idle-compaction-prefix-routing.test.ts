import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { convertMessageToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	DEFAULT_IDLE_COMPACTION_METHOD_ORDER,
	resolveIdleCompactionPlan,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { IdleMaintenance } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SHAKE_DELTA_TYPE } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	isIdleCompactionMarkerInfo,
} from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import * as spotlightAccess from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { type SpotlightSessionAccess, spotlightSessionAccess } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { appendTrimmableTurn, assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const IDLE_TIMEOUT_MS = 60_000;
function flushSettlingCheck(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("prefix-aware idle compaction routing", () => {
	const harness = useSessionHarness();
	afterEach(() => {
		harness.modelRegistry.authStorage.keys.removeRuntime("stencil");
		harness.modelRegistry.authStorage.keys.removeRuntime("openai");
		vi.useRealTimers();
	});

	it("partitions idleMethodOrder into idle-timer (warm-prefix) vs cold-resumption (prefix-free) plans", () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;

		// Default: spotlight -> shake (both prefix-free -> no idle timer, runs on cold resumption).
		const defaultSettings = cfgCompaction.get(Settings.isolated({}));
		const defaultPlan = resolveIdleCompactionPlan(sonnet, defaultSettings);
		expect(defaultPlan.usable).toEqual(DEFAULT_IDLE_COMPACTION_METHOD_ORDER);
		expect(defaultPlan.armsIdleTimer).toBe(false);
		expect(defaultPlan.warmPrefixMethods).toEqual([]);
		expect(defaultPlan.coldResumeMethods).toEqual(["spotlight", "shake"]);

		// Warm-prefix primary + prefix-free fallback: arms idle timer for warm-prefix, keeps prefix-free for cold resume.
		const mixedSettings = cfgCompaction.get(
			Settings.isolated({ "compaction.idleMethodOrder": ["handoff", "spotlight", "smolscan"] }),
		);
		const mixedPlan = resolveIdleCompactionPlan(sonnet, mixedSettings);
		expect(mixedPlan.armsIdleTimer).toBe(true);
		expect(mixedPlan.warmPrefixMethods).toEqual(["handoff"]);
		expect(mixedPlan.coldResumeMethods).toEqual(["spotlight", "smolscan"]);
	});

	it("does NOT arm the idle timer for prefix-free default idleMethodOrder (spotlight -> shake), but DOES arm it for warm-prefix methods", async () => {
		const { session: prefixFreeSession } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(prefixFreeSession, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		const runIdleDefault = vi.spyOn(prefixFreeSession, "runIdleCompaction").mockResolvedValue();
		const m1 = new IdleMaintenance(prefixFreeSession, {});

		const { session: warmPrefixSession } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["soft"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(warmPrefixSession, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		const runIdleWarm = vi.spyOn(warmPrefixSession, "runIdleCompaction").mockResolvedValue();
		const m2 = new IdleMaintenance(warmPrefixSession, {});

		try {
			vi.useFakeTimers();
			prefixFreeSession.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			warmPrefixSession.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await flushSettlingCheck();

			vi.advanceTimersByTime(IDLE_TIMEOUT_MS * 2);
			expect(runIdleDefault).not.toHaveBeenCalled();
			expect(runIdleWarm).toHaveBeenCalledTimes(1);
			expect(runIdleWarm).toHaveBeenCalledWith({ methods: ["soft"], trigger: "idle-timer" });
		} finally {
			m1.dispose();
			m2.dispose();
		}
	});

	it("defers a cross-provider switch until the next user submission and cancels a switch back before submission", async () => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["soft", "spotlight"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 3600,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		harness.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		// Spotlight is known to serve the account; an unknown one would send a real access probe.
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});
		const original = session.model!;
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		await session.setModel(other);
		await session.setModel(original);
		await session.prompt("still on the original model");
		expect(shake).not.toHaveBeenCalled();

		await session.setModel(other);
		await session.promptCustomMessage({ customType: "agent-notice", content: "system update", display: false });
		await session.prompt("delegated continuation", { attribution: "agent" });
		expect(shake).not.toHaveBeenCalled();
		await session.prompt("new model followup");
		expect(shake).toHaveBeenCalledTimes(1);
		expect(shake).toHaveBeenCalledWith(
			"elide",
			expect.objectContaining({ useSpotlight: true, query: "new model followup" }),
		);
		await session.setModel(other);
		await session.prompt("same model again");
		expect(shake).toHaveBeenCalledTimes(1);
	});

	it("exposes and cancels pending cold-resume and model-switch compaction before submission", async () => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 3600,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		harness.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		// Spotlight is known to serve the account; an unknown one would send a real access probe.
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});

		const original = session.model!;
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(session.cancelPendingColdCompaction()).toBe(false);

		// Switching to another model exposes spotlight with the configured target.
		await session.setModel(other);
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "spotlight",
			methods: ["spotlight", "shake"],
			reason: "model-switch",
			targetTokens: 200,
		});

		// Switching back to the original model clears the pending preview.
		await session.setModel(original);
		expect(session.getPendingColdCompaction()).toBeUndefined();

		// Without Spotlight access, the preview falls back to shake.
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(false);
		await session.setModel(other);
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			methods: ["shake"],
			reason: "model-switch",
			targetTokens: 200,
		});

		// Cancelling clears the pending preview and prevents the next user turn from compacting.
		expect(session.cancelPendingColdCompaction()).toBe(true);
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(session.cancelPendingColdCompaction()).toBe(false);
		await session.prompt("send without shaking");
		expect(shake).not.toHaveBeenCalled();

		// A fresh switch afterwards arms it again and runs when left uncancelled.
		await session.setModel(original);
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "model-switch",
			targetTokens: 200,
		});
		await session.prompt("run shake on this switch");
		expect(shake).toHaveBeenCalledTimes(1);
		expect(session.getPendingColdCompaction()).toBeUndefined();
	});

	describe("a submission queued after a model switch", () => {
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		const switchShake = expect.objectContaining({
			idleMarker: expect.objectContaining({ method: "shake", trigger: "model-switch" }),
		});

		/** A session whose next submission after a switch owes the model-switch shake the composer previews. */
		function startSession(responses: MockResponse[]) {
			const sessionManager = SessionManager.inMemory(harness.cwd);
			appendTrimmableTurn(sessionManager);
			const created = harness.create({
				sessionManager,
				mock: { responses },
				settings: {
					"compaction.idleEnabled": true,
					"compaction.idleMethodOrder": ["shake"],
					"compaction.idleThresholdTokens": 1,
					"compaction.idleTimeoutSeconds": 3600,
					"compaction.spotlightTargetTokens": 200,
				},
			});
			created.session.agent.replaceMessages(created.session.buildDisplaySessionContext().messages);
			harness.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
			const shake = vi.spyOn(created.session, "shake").mockResolvedValue({
				mode: "elide",
				toolResultsDropped: 1,
				blocksDropped: 0,
				tokensFreed: 100,
			});
			return { ...created, shake };
		}

		const sentText = (messages: readonly AgentMessage[]) => JSON.stringify(messages);

		it("runs the model-switch pass before the queue drains it", async () => {
			const { session, mock, shake } = startSession([{ content: ["answered"] }]);
			const ended = Promise.withResolvers<void>();
			session.subscribe(event => {
				if (event.type === "agent_end") ended.resolve();
			});
			await session.setModel(other);
			expect(session.getPendingColdCompaction()?.method).toBe("shake");

			await session.steer("queued after the switch");
			await withTimeout(ended.promise, 2_000, "the queued submission never ran");
			await session.waitForIdle();

			expect(shake).toHaveBeenCalledTimes(1);
			expect(shake).toHaveBeenCalledWith("elide", switchShake);
			expect(mock.calls).toHaveLength(1);
			expect(sentText(mock.calls[0]!.context.messages)).toContain("queued after the switch");
			expect(session.getPendingColdCompaction()).toBeUndefined();
		});

		it("runs the model-switch pass before a running turn delivers a steer", async () => {
			const { session, mock, shake } = startSession([
				{ content: [{ type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
				{ content: ["answered"] },
			]);
			const started = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const schema = type({});
			const tool: AgentTool<typeof schema> = {
				name: "pause",
				label: "Pause",
				description: "Wait for release",
				parameters: schema,
				async execute() {
					started.resolve();
					await released.promise;
					return { content: [{ type: "text", text: "released" }], details: {} };
				},
			};
			session.agent.setTools([tool]);

			const run = session.prompt("start");
			await withTimeout(started.promise, 2_000, "tool did not start");
			await session.setModel(other);
			await session.steer("steered after the switch");
			expect(shake).not.toHaveBeenCalled();
			released.resolve();
			await run;
			await session.waitForIdle();

			expect(shake).toHaveBeenCalledTimes(1);
			expect(shake).toHaveBeenCalledWith("elide", switchShake);
			expect(mock.calls).toHaveLength(2);
			expect(sentText(mock.calls[1]!.context.messages)).toContain("steered after the switch");
		});
	});

	it.each([
		{ managed: true, source: "server", tokens: 500, pending: false },
		{ managed: true, source: "server", tokens: 25_000, pending: true },
		{ managed: true, source: "estimate", tokens: 500, pending: true },
		{ managed: false, source: "server", tokens: 500, pending: true },
	] as const)("checks idle pressure on cache expiry: %o", async ({ managed, source, tokens, pending }) => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const timestamp = Date.now() - 86_400_000;
		sessionManager.appendMessage({ ...userMessage("old task"), timestamp });
		sessionManager.appendMessage(
			assistantMessage([{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "list" } }], {
				timestamp,
				stopReason: "toolUse",
			}),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bash",
			content: [{ type: "text", text: "old task ".repeat(20_000) }],
			isError: false,
			timestamp,
		});
		const answer = assistantMessage("old reply", { timestamp: timestamp + 1_000 });
		answer.usage.contextTokens = tokens;
		answer.usage.contextTokensSource = source;
		sessionManager.appendMessage(answer);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["shake"],
				"compaction.idleThresholdTokens": 20_000,
				"compaction.idleTimeoutSeconds": 300,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.providerSessionState.set("stateful", { close() {}, managesServerContext: () => managed });
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
		});
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		expect(session.getPendingColdCompaction()?.method).toBe(pending ? "shake" : undefined);
		await session.prompt("resume");
		expect(shake).toHaveBeenCalledTimes(pending ? 1 : 0);
	});

	it("surfaces and cancels pending cold-resume compaction on a resumed old session without any model switch", async () => {
		const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		appendTrimmableTurn(sessionManager, tenDaysAgo);
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": 300,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		harness.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		// Spotlight is known to serve the account; an unknown one would send a real access probe.
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		const shake = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
			usedSpotlight: true,
		});

		// Immediately pending on the resumed old session before switching models.
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "spotlight",
			methods: ["spotlight", "shake"],
			reason: "idle-timeout",
			targetTokens: 200,
		});

		// Cancelling suppresses the cold-resume pass on the next user turn.
		expect(session.cancelPendingColdCompaction()).toBe(true);
		expect(session.getPendingColdCompaction()).toBeUndefined();
		await session.prompt("continue without compacting");
		expect(shake).not.toHaveBeenCalled();
	});

	describe("Spotlight access not yet known", () => {
		const resumedSession = () => {
			const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60_000;
			const sessionManager = SessionManager.inMemory(harness.cwd);
			appendTrimmableTurn(sessionManager, tenDaysAgo);
			const { session } = harness.create({
				sessionManager,
				settings: {
					"compaction.idleEnabled": true,
					"compaction.idleMethodOrder": ["spotlight", "shake"],
					"compaction.idleThresholdTokens": 1,
					"compaction.idleTimeoutSeconds": 300,
					"compaction.spotlightTargetTokens": 200,
				},
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			harness.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
			vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			const shake = vi.spyOn(session, "shake").mockResolvedValue({
				mode: "elide",
				toolResultsDropped: 1,
				blocksDropped: 0,
				tokensFreed: 100,
				usedSpotlight: true,
			});
			// The login exists but no verdict stands for the account until its probe answers.
			let access: SpotlightSessionAccess = "unknown";
			const accessSpy = vi.spyOn(spotlightAccess, "spotlightSessionAccess").mockImplementation(() => access);
			const answer = Promise.withResolvers<void>();
			const probeSpy = vi.spyOn(SpotlightClient.prototype, "probeAccess").mockImplementation(() => answer.promise);
			return {
				session,
				shake,
				probeSpy,
				answer: (verdict: SpotlightSessionAccess) => {
					access = verdict;
					answer.resolve();
				},
				restore: () => {
					accessSpy.mockRestore();
					probeSpy.mockRestore();
				},
			};
		};

		it("previews the next method while probing, then Spotlight once the probe grants access", async () => {
			const { session, probeSpy, answer, restore } = resumedSession();
			try {
				expect(session.getPendingColdCompaction()).toMatchObject({ method: "shake", methods: ["shake"] });
				const probe = session.spotlightAccessProbe();
				expect(probe).toBeDefined();
				answer("granted");
				await probe;
				expect(session.getPendingColdCompaction()).toMatchObject({
					method: "spotlight",
					methods: ["spotlight", "shake"],
				});
				expect(probeSpy).toHaveBeenCalledTimes(1);
			} finally {
				restore();
			}
		});

		it("a submission probes access itself, waits for the answer and runs what it answers", async () => {
			for (const verdict of ["granted", "unavailable"] as const) {
				const { session, shake, answer, restore } = resumedSession();
				try {
					// No composer preview primed the probe (print, RPC and ACP hosts have none).
					const submitted = session.prompt("continue");
					// The submission reaches the cold-resume gate and holds there for the probe's answer.
					await flushSettlingCheck();
					expect(shake).not.toHaveBeenCalled();
					answer(verdict);
					await submitted;
					expect(shake).toHaveBeenCalledTimes(1);
					expect(shake).toHaveBeenCalledWith(
						"elide",
						expect.objectContaining({ useSpotlight: verdict === "granted" }),
					);
				} finally {
					restore();
				}
			}
		});
	});

	it("runs prefix-free idle compaction on cold resumption (passing followup query) and skips when cache is warm", async () => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendMessage({ ...userMessage("old task"), timestamp: twoHoursAgo });
		sessionManager.appendMessage(
			assistantMessage([{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "list" } }], {
				timestamp: twoHoursAgo + 500,
				stopReason: "toolUse",
			}),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bash",
			content: [{ type: "text", text: "old noisy log line ".repeat(600) }],
			isError: false,
			timestamp: twoHoursAgo + 1_000,
		});
		sessionManager.appendMessage(assistantMessage("done with old task", { timestamp: twoHoursAgo + 2_000 }));
		sessionManager.appendMessage({ ...userMessage("protected tail ".repeat(3_000)), timestamp: twoHoursAgo + 3_000 });

		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
				"compaction.idleTimeoutSeconds": 300,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		// Spotlight is known to serve the account; an unknown one would send a real access probe.
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		session.agent.getApiKey = () => "test-key";
		// Prevent actual LLM network calls after pre-prompt compaction runs.
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		const shakeSpy = vi.spyOn(session, "shake");
		vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(async req => ({
			scores: { followup: req.items.map(() => 0.1), state: req.items.map(() => 0.1) },
			inputTokens: 100,
			costUsd: 0,
			ms: 1,
			requestId: "cold-resume",
		}));
		const rendered: AgentMessage[] = [];
		session.subscribe(event => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE
			) {
				rendered.push(event.message);
			}
		});

		const runUntilNetwork = async (text: string) => {
			try {
				await session.prompt(text);
			} catch (err) {
				if (!(err instanceof Error) || !err.message.includes("stop-before-network")) throw err;
			}
		};

		// 1) Warm cache: cold-resumption compaction MUST NOT fire.
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "warm",
			inferred: false,
			tier: "long",
			touchedAt: Date.now() - 10_000,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		await runUntilNetwork("warm followup");
		expect(shakeSpy).not.toHaveBeenCalled();

		// 2) Cold (expired) cache with Stencil auth: runs Spotlight with the user's followup query and emits a display-only marker.
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		await runUntilNetwork("cold followup after 2h");
		expect(shakeSpy).toHaveBeenCalledTimes(1);
		expect(shakeSpy).toHaveBeenCalledWith(
			"elide",
			expect.objectContaining({
				useSpotlight: true,
				requireSpotlight: true,
				query: "cold followup after 2h",
			}),
		);

		const deltas = sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE);
		expect(deltas).toHaveLength(1);
		const markers = session
			.buildTranscriptSessionContext()
			.messages.filter(m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE);
		expect(markers).toHaveLength(1);
		const marker = markers[0]!;
		if (marker.role !== "custom" || !isIdleCompactionMarkerInfo(marker.details)) {
			throw new Error("expected shake marker");
		}
		expect(marker).toMatchObject({
			display: true,
			excludeFromContext: true,
			details: { method: "spotlight", trigger: "cold-resume" },
		});
		expect(marker.details.tokensFreed).toBeGreaterThan(0);
		expect(rendered).toEqual([marker]);
		expect(convertMessageToLlm(marker)).toBeUndefined();
		expect(
			session.messages.some(m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE),
		).toBe(false);
	});

	it.each([
		{
			name: "leaves history alone when a cold shake would free a sliver of the context",
			contextTokens: 60_000,
			shakes: 0,
		},
		{
			name: "shakes on a cold cache when the same output is a large share of the context",
			contextTokens: 6_000,
			shakes: 1,
		},
		{
			// 8.8K above the 51.2K recovery band, but a pass must free 12K to run.
			name: "shortens old answers on a cold cache between the recovery band and the trigger",
			contextTokens: 60_000,
			longAnswers: 15,
			shakes: 1,
		},
		{
			name: "keeps old answers whole on a cold cache within the recovery band",
			contextTokens: 50_000,
			longAnswers: 15,
			shakes: 0,
		},
	])("$name", async ({ contextTokens, longAnswers = 0, shakes }) => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		if (longAnswers === 0) appendTrimmableTurn(sessionManager, twoHoursAgo);
		for (let index = 0; index < longAnswers; index++) {
			sessionManager.appendMessage({ ...userMessage(`question ${index}`), timestamp: twoHoursAgo });
			const answer = `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`;
			sessionManager.appendMessage(assistantMessage(answer, { timestamp: twoHoursAgo }));
		}

		const { session } = harness.create({
			sessionManager,
			settings: {
				"spotlight.experiment.enabled": true,
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
				"compaction.thresholdTokens": 64_000,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		vi.spyOn(session, "offersSpotlightCompaction").mockReturnValue(true);
		session.agent.getApiKey = () => "test-key";
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: contextTokens,
			contextWindow: 200_000,
			percent: contextTokens / 2_000,
		});
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: contextTokens,
			nextTokens: contextTokens,
		});
		const rank = vi.spyOn(SpotlightClient.prototype, "rank").mockImplementation(async req => ({
			scores: { followup: req.items.map(() => 0.1), state: req.items.map(() => 0.1) },
			inputTokens: 100,
			costUsd: 0,
			ms: 1,
			requestId: "savings-share",
		}));
		const warnings: string[] = [];
		const ended: string[] = [];
		session.subscribe(event => {
			if (event.type !== "auto_compaction_end") return;
			ended.push(event.action);
			if (event.errorMessage) warnings.push(event.errorMessage);
		});

		// The composer announces exactly what the send then does.
		expect(session.getPendingColdCompaction()?.method).toBe(shakes > 0 ? "spotlight" : undefined);
		try {
			await session.prompt("cold followup");
		} catch (err) {
			if (!(err instanceof Error) || !err.message.includes("stop-before-network")) throw err;
		}

		const deltas = sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE);
		expect(deltas).toHaveLength(shakes);
		// A pass that cannot pay off never buys a ranking, and is no fault to warn about.
		expect(rank.mock.calls.length > 0).toBe(shakes > 0);
		expect(ended).toEqual(shakes > 0 ? ["spotlight"] : []);
		expect(warnings).toEqual([]);
	});

	it("previews a cold shake once the branch holds something worth trimming", () => {
		const tenDaysAgo = Date.now() - 10 * 24 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendMessage({ ...userMessage("old task"), timestamp: tenDaysAgo });
		sessionManager.appendMessage(assistantMessage("old reply", { timestamp: tenDaysAgo }));
		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["shake"],
				"compaction.idleThresholdTokens": 1,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		expect(session.getPendingColdCompaction()).toBeUndefined();

		appendTrimmableTurn(sessionManager, tenDaysAgo);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		expect(session.getPendingColdCompaction()?.method).toBe("shake");
	});

	it("skips spotlight when Stencil auth or Spotlight privileges (403 waitlisted) are absent and advances cleanly to the next method", async () => {
		const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendMessage({ ...userMessage("old task"), timestamp: twoHoursAgo });
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bash",
			content: [{ type: "text", text: "old noisy log line ".repeat(600) }],
			isError: false,
			timestamp: twoHoursAgo + 1_000,
		});
		sessionManager.appendMessage(assistantMessage("done with old task", { timestamp: twoHoursAgo + 2_000 }));

		const { session } = harness.create({
			sessionManager,
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "shake"],
				"compaction.idleThresholdTokens": 500,
				"compaction.spotlightTargetTokens": 200,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.agent.getApiKey = () => "test-key";
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		// Without Stencil auth (no env var, no stencil authStorage entry, not in Tern), Spotlight is unavailable.
		const spotlightOn = { "spotlight.experiment.enabled": true };
		expect(spotlightSessionAccess(Settings.isolated(spotlightOn), undefined, "anthropic", {})).toBe("unavailable");
		expect(
			spotlightSessionAccess(
				Settings.isolated({ ...spotlightOn, "models.noSpotlight": true }),
				undefined,
				"anthropic",
				{ STENCIL_API_KEY: "valid-token" },
			),
		).toBe("unavailable");
		// A credential alone does not turn Spotlight on: with the setting off, nothing may call it.
		const credentialed = { "spotlight.url": "http://disabled-compaction.test/v1/spotlight" };
		const credentialEnv = { STENCIL_API_KEY: "valid-token" };
		expect(spotlightSessionAccess(Settings.isolated(credentialed), undefined, "anthropic", credentialEnv)).toBe(
			"unavailable",
		);
		expect(
			spotlightSessionAccess(
				Settings.isolated({ ...credentialed, ...spotlightOn }),
				undefined,
				"anthropic",
				credentialEnv,
			),
		).toBe("unknown");
		vi.spyOn(session, "isSpotlightCompactionAvailable").mockReturnValue(false);
		vi.spyOn(session, "getPromptCacheStatus").mockReturnValue({
			state: "cold",
			reason: { kind: "expired", at: Date.now() - 60_000 },
			inferred: false,
			tier: "long",
			touchedAt: twoHoursAgo,
			ttlMs: 3_600_000,
			cachedTokens: 250_000,
			nextTokens: 250_000,
		});
		const shakeSpy = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 400,
		});

		try {
			await session.prompt("cold followup without stencil auth");
		} catch (err) {
			if (!(err instanceof Error) || !err.message.includes("stop-before-network")) throw err;
		}
		// Never called with useSpotlight: true; went straight to shake.
		expect(shakeSpy).toHaveBeenCalledTimes(1);
		expect(shakeSpy).toHaveBeenCalledWith("elide", expect.objectContaining({ useSpotlight: false }));

		// Verify 403 waitlisted denial immediately disables Spotlight availability for that Stencil account.
		const deniedUrl = "http://waitlisted-compaction.test/v1/spotlight";
		const waitlistedSettings = Settings.isolated({ ...spotlightOn, "spotlight.url": deniedUrl });
		const deniedToken = "waitlisted-compaction-token";
		expect(spotlightSessionAccess(waitlistedSettings, undefined, "anthropic", { STENCIL_API_KEY: deniedToken })).toBe(
			"unknown",
		);
		const client = new SpotlightClient({
			url: deniedUrl,
			timeoutMs: 5_000,
			credential: { resolve: async () => deniedToken, close() {} } as never,
			fetch: (async () =>
				new Response(JSON.stringify({ error: "waitlisted", message: "No Spotlight access yet." }), {
					status: 403,
					headers: { "content-type": "application/json" },
				})) as unknown as typeof fetch,
		});
		await expect(
			client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } }),
		).rejects.toThrow();
		expect(spotlightSessionAccess(waitlistedSettings, undefined, "anthropic", { STENCIL_API_KEY: deniedToken })).toBe(
			"unavailable",
		);
		// Another account on the same URL remains eligible, and is granted once Spotlight answers it.
		const entitledToken = "other-entitled-token";
		const entitledEnv = { STENCIL_API_KEY: entitledToken };
		expect(spotlightSessionAccess(waitlistedSettings, undefined, "anthropic", entitledEnv)).toBe("unknown");
		const entitled = new SpotlightClient({
			url: deniedUrl,
			timeoutMs: 5_000,
			credential: { resolve: async () => entitledToken, close() {} } as never,
			fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
		});
		await entitled.probeAccess();
		expect(spotlightSessionAccess(waitlistedSettings, undefined, "anthropic", entitledEnv)).toBe("granted");
	});

	it("arms the idle timer for the next warm-prefix method when spotlight is 1st pref but unavailable", async () => {
		const { session } = harness.create({
			settings: {
				"compaction.idleEnabled": true,
				"compaction.idleMethodOrder": ["spotlight", "soft"],
				"compaction.idleThresholdTokens": 1,
				"compaction.idleTimeoutSeconds": IDLE_TIMEOUT_MS / 1000,
			},
		});
		vi.spyOn(session, "getContextUsage").mockReturnValue({
			tokens: 250_000,
			contextWindow: 400_000,
			percent: 62,
		});
		vi.spyOn(session, "isSpotlightCompactionAvailable").mockReturnValue(false);
		const runIdle = vi.spyOn(session, "runIdleCompaction").mockResolvedValue();
		const maintenance = new IdleMaintenance(session, {});
		try {
			vi.useFakeTimers();
			session.agent.emitExternalEvent({ type: "agent_end", messages: [] });
			await flushSettlingCheck();
			vi.advanceTimersByTime(IDLE_TIMEOUT_MS);
			expect(runIdle).toHaveBeenCalledTimes(1);
			expect(runIdle).toHaveBeenCalledWith({ methods: ["soft"], trigger: "idle-timer" });
		} finally {
			maintenance.dispose();
		}
	});
});
