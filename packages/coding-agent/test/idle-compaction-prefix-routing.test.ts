import { afterEach, describe, expect, it, vi } from "bun:test";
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
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	isIdleCompactionMarkerInfo,
} from "@oh-my-pi/pi-coding-agent/session/transcript/idle-compaction-marker";
import { spotlightSessionAccess } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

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

	it("runs prefix-free idle compaction on cold resumption (passing followup query) and skips when cache is warm", async () => {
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
				"compaction.idleTimeoutSeconds": 300,
			},
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		session.modelRegistry.authStorage.keys.setRuntime(session.model!.provider, "test-key");
		session.modelRegistry.authStorage.keys.setRuntime("stencil", "test-stencil-token");
		session.agent.getApiKey = () => "test-key";
		// Prevent actual LLM network calls after pre-prompt compaction runs.
		session.agent.streamFn = () => {
			throw new Error("stop-before-network");
		};

		const shakeSpy = vi.spyOn(session, "shake").mockResolvedValue({
			mode: "elide",
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 400,
			usedSpotlight: true,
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

		const markerEntry = sessionManager
			.getBranch()
			.find(entry => entry.type === "custom_message" && entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE);
		expect(markerEntry).toBeDefined();
		if (markerEntry?.type !== "custom_message") throw new Error("expected custom_message marker");
		expect(markerEntry.display).toBe(true);
		expect(markerEntry.excludeFromContext).toBe(true);
		expect(isIdleCompactionMarkerInfo(markerEntry.details)).toBe(true);
		if (isIdleCompactionMarkerInfo(markerEntry.details)) {
			expect(markerEntry.details.method).toBe("spotlight");
			expect(markerEntry.details.trigger).toBe("cold-resume");
			expect(markerEntry.details.tokensFreed).toBe(400);
		}
		// Display-only marker must never leak into provider LLM messages.
		const liveMarker = session.messages.find(
			m => m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
		);
		expect(liveMarker).toBeDefined();
		expect(convertMessageToLlm(liveMarker!)).toBeUndefined();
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
		expect(spotlightSessionAccess(session.settings, undefined, "anthropic", {})).toBe("unavailable");
		expect(
			spotlightSessionAccess(Settings.isolated({ "models.noSpotlight": true }), undefined, "anthropic", {
				STENCIL_API_KEY: "valid-token",
			}),
		).toBe("unavailable");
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
		const waitlistedSettings = Settings.isolated({ "spotlight.url": deniedUrl });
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
			fetch: (async () =>
				Response.json({
					answers: { q: { scores: [0.5] } },
					usage: { input_tokens: 1 },
				})) as unknown as typeof fetch,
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
