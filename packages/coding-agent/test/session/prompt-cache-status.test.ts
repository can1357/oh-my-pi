import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type StreamFn, ThinkingLevel, wireModelKey } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgProvidersCacheRetention, cfgProvidersCacheWarming } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { useSessionHarness } from "../helpers/agent-session-9";

const SHORT_TTL_MS = 300_000;
/** 90% of the 5-minute lifetime: when the warmer refreshes. */
const REFRESH_DELAY_MS = 270_000;
const sonnet = () => getBundledModel("anthropic", "claude-sonnet-4-5") as Model;
const expired = (at: number) => ({ state: "cold", reason: { kind: "expired", at } });

function usage({ cacheRead = 0, cacheWrite = 0, cttl }: Partial<Pick<Usage, "cacheRead" | "cacheWrite" | "cttl">>) {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	return { input: 1, output: 1, cacheRead, cacheWrite, totalTokens: 2 + cacheRead + cacheWrite, cost, cttl } as Usage;
}

const reply = (model: Model, usage: Usage): AssistantMessage => {
	const { api, provider, id } = model;
	return { ...createAssistantMessage("done"), api, provider, model: id, usage };
};

const LOOKUP_TOOL = {
	name: "lookup",
	label: "Lookup",
	description: "Look up a value",
	parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
	execute: async () => ({ content: [], details: {} }),
};

describe("AgentSession prompt-cache status", () => {
	const harness = useSessionHarness();
	let settings: Settings;
	let session: AgentSession;
	let warmer: CacheWarmer;
	let model: Model;
	/** What a warm refresh reads back: a hit by default. */
	let refreshUsage: Usage;
	let refreshStopReason: StopReason;
	/** Holds a warm refresh back before the provider sends it (a wait for a provider slot). */
	let refreshGate: Promise<void> | undefined;
	/** Holds a sent warm refresh's response back. */
	let responseGate: Promise<void> | undefined;

	/** What a side turn's request reports. */
	let sideUsage: Usage;
	let sideContent: AssistantMessage["content"] | undefined;
	/** Holds a side turn before it is sent, and its response after. */
	let sideGate: Promise<void> | undefined;
	let sideResponseGate: Promise<void> | undefined;

	function createSession(sessionModel: Model, sessionManager?: SessionManager): void {
		warmer?.cancel();
		model = sessionModel;
		refreshUsage = usage({ cacheRead: 100_000 });
		refreshStopReason = "stop";
		sideContent = undefined;
		refreshGate = responseGate = sideGate = sideResponseGate = undefined;
		settings = Settings.isolated();
		warmer = new CacheWarmer({
			getMode: () => cfgProvidersCacheWarming.get(settings),
			getPromptTokens: () => 100_000,
			stream: async (_model, _context, options) => {
				await refreshGate;
				await options?.onPayload?.({});
				await responseGate;
				const message: AssistantMessage = { ...reply(model, refreshUsage), stopReason: refreshStopReason };
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "done" as const, reason: "stop" as const, message };
					},
					result: () => Promise.resolve(message),
				};
			},
		});
		const sideStreamFn: StreamFn = (sideModel, _context, options) => {
			const stream = new AssistantMessageEventStream();
			const answer = reply(sideModel, sideUsage);
			const message = { ...answer, content: sideContent ?? answer.content, timestamp: Date.now() };
			const [sendGate, answerGate] = [sideGate, sideResponseGate];
			void (async () => {
				await sendGate;
				await options?.onPayload?.({}, sideModel);
				await answerGate;
				stream.push({ type: "done", reason: "stop", message });
			})();
			return stream;
		};
		session = harness.create({ model, settings, cacheWarmer: warmer, sideStreamFn, sessionManager }).session;
	}

	/** A new process's session on the same transcript. */
	const reopen = () => createSession(model, session.sessionManager);

	/** One main-loop request to `model` whose response wrote the prompt cache. */
	function send(): number {
		const sentAt = Date.now();
		session.startCacheWarming(model, { messages: [] }, { cacheRetention: "short" });
		warmer.onResponse(reply(model, usage({ cacheWrite: 50_000 })));
		return sentAt;
	}

	/** One recap of the live conversation whose request read `cacheRead` tokens of the prompt cache. */
	async function recap(cacheRead: number): Promise<number> {
		const sentAt = Date.now();
		sideUsage = usage({ cacheRead, cacheWrite: 400 });
		await session.runEphemeralTurn({ promptText: "Recap", purpose: "recap" });
		return sentAt;
	}

	/** Advances fake time and lets any warm refresh it fired run to its end. */
	async function tick(ms = REFRESH_DELAY_MS): Promise<void> {
		// Advancing by 0 still moves the clock 1 ms.
		if (ms > 0) vi.advanceTimersByTime(ms);
		for (let i = 0; i < 100; i++) await Promise.resolve();
	}

	const expectStatus = (at: number, expected: object) =>
		expect(session.getPromptCacheStatus(at)).toMatchObject(expected);
	const user = () => session.agent.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	const append = (replyUsage: Usage) => session.sessionManager.appendMessage(reply(model, replyUsage));
	const compactAfter = (replyUsage: Usage) =>
		session.sessionManager.appendCompaction("summary", undefined, append(replyUsage), 50_000);

	beforeEach(() => {
		vi.useFakeTimers();
		createSession({ ...sonnet(), promptCache: { short: 300 } } as Model);
	});

	afterEach(() => {
		warmer.cancel();
		vi.useRealTimers();
	});

	describe("for a request this process sent", () => {
		const opus = () => getBundledModel("anthropic", "claude-opus-4-5") as Model;
		// Tool specs reach the wire only when a head is committed.
		const toolChange = (change: object) => ({
			name: `a same-name tool with ${Object.keys(change)[0]} changed`,
			before: () => {
				session.agent.setTools([LOOKUP_TOOL]);
				session.agent.commitWireTools();
			},
			after: () => {
				session.agent.setTools([{ ...LOOKUP_TOOL, ...change }]);
				session.agent.commitWireTools();
			},
			expected: () => ({ state: "cold", reason: { kind: "tools" } }),
		});
		it.each([
			{
				name: "another model",
				after: () => session.agent.setModel(opus()),
				expected: () => ({ state: "cold", reason: { kind: "model", from: model.name, to: opus().name } }),
			},
			{
				name: "another thinking level",
				before: () => session.setThinkingLevel(ThinkingLevel.Low),
				after: () => session.setThinkingLevel(ThinkingLevel.High),
				expected: () => ({ state: "cold", reason: { kind: "thinking", from: "low", to: "high" } }),
			},
			toolChange({ strict: true }),
			// Examples reach the wire through the rendered description.
			toolChange({ examples: [{ caption: "Find a user", call: { query: "user:42" } }] }),
			{
				name: "another cache retention setting",
				after: () => cfgProvidersCacheRetention.override(settings, "long"),
				expected: () => ({ state: "cold", reason: { kind: "retention" } }),
			},
			{
				name: "a compaction, read off the branch",
				before: user,
				after: () => {
					compactAfter(usage({ cacheWrite: 50_000 }));
					session.agent.replaceMessages([]);
				},
				expected: () => ({ state: "cold", reason: { kind: "compaction" } }),
			},
			{
				// Switching away and back rebuilds the same transcript from new message objects.
				name: "the same transcript rebuilt, read off the branch",
				before: user,
				after: () => {
					append(usage({ cacheWrite: 50_000 }));
					session.agent.replaceMessages(session.messages.map(message => ({ ...message })));
				},
				expected: () => ({ state: "warm", inferred: true }),
			},
		])("after $name", ({ before, after, expected }) => {
			session.setCacheWarmingMode("off");
			before?.();
			const sentAt = send();
			after();
			expectStatus(sentAt + 1, expected());
		});

		it("follows a refresh that hits past the first lifetime, and turns cold when one misses", async () => {
			session.setCacheWarmingMode("idle");
			const sentAt = send();
			await tick();
			const refreshedAt = sentAt + REFRESH_DELAY_MS;
			expectStatus(sentAt + SHORT_TTL_MS, {
				state: "warm",
				touchedAt: refreshedAt,
				warming: { state: "scheduled", nextWarmAt: refreshedAt + REFRESH_DELAY_MS },
			});
			// The persisted outcome is what a reopened session counts from.
			expect(session.sessionManager.getEntries().find(entry => entry.type === "model_usage")).toMatchObject({
				cacheRefresh: { sentAt: refreshedAt, hit: true },
			});

			refreshUsage = usage({});
			await tick();
			expectStatus(Date.now(), { state: "cold", reason: { kind: "refresh-missed" } });

			// A side turn that then reads the whole entry shows it is cached after all.
			vi.advanceTimersByTime(1_000);
			const readAt = await recap(100_000);
			expectStatus(readAt, { state: "warm", touchedAt: readAt });
		});

		it("restarts the lifetime when a side turn reads all the entry holds, also once the session is reopened", async () => {
			const sentAt = send();
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(200_000);
			await recap(20_000);
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));

			const readAt = await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: false, touchedAt: readAt });
			expectStatus(readAt + SHORT_TTL_MS, expired(readAt + SHORT_TTL_MS));

			// Without the warmer's entry the branch answers.
			warmer.cancel();
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: true, touchedAt: readAt });
		});

		it("keeps a refresh miss when a side turn sent before it settles after it", async () => {
			session.setCacheWarmingMode("idle");
			const sentAt = send();
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(REFRESH_DELAY_MS - 1_000);
			const response = Promise.withResolvers<void>();
			sideResponseGate = response.promise;
			const side = recap(50_000);
			await tick(0);
			refreshUsage = usage({});
			await tick(1_000);
			response.resolve();
			await side;
			const missed = { state: "cold", reason: { kind: "refresh-missed" } };
			expectStatus(Date.now(), missed);

			reopen();
			expectStatus(sentAt + REFRESH_DELAY_MS, missed);
		});

		it("counts overlapping side turns, the later settling off the branch, once the session is reopened", async () => {
			const sentAt = send();
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(200_000);
			const response = Promise.withResolvers<void>();
			sideResponseGate = response.promise;
			const full = recap(50_000);
			await tick(0);
			sideResponseGate = undefined;
			await recap(20_000);
			response.resolve();
			const readAt = await full;

			reopen();
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: true, touchedAt: readAt });
		});

		it("measures a side turn against the transcript on screen after a branch switch", async () => {
			const sentAt = Date.now();
			append(usage({ cacheWrite: 100_000 }));
			// Live entry of 50K tokens for a transcript the session then leaves.
			user();
			send();
			session.agent.replaceMessages(session.messages.map(message => ({ ...message })));
			vi.advanceTimersByTime(200_000);
			await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
			const readAt = await recap(100_000);
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: true, touchedAt: readAt });
		});

		it("credits no entry when the transcript and another request setting both changed", async () => {
			user();
			const sentAt = send();
			session.agent.replaceMessages(session.messages.map(message => ({ ...message })));
			cfgProvidersCacheRetention.override(settings, "none");
			vi.advanceTimersByTime(200_000);
			await recap(100_000);
			cfgProvidersCacheRetention.override(settings, "short");
			expect(warmer.confirmedEntry?.touchedAt).toBe(sentAt);
		});

		it("lets a miss stand against a side turn sent at the same moment", async () => {
			session.setCacheWarmingMode("idle");
			send();
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(REFRESH_DELAY_MS - 1_000);
			const response = Promise.withResolvers<void>();
			const slot = Promise.withResolvers<void>();
			sideGate = slot.promise;
			sideResponseGate = response.promise;
			const side = recap(50_000);
			refreshUsage = usage({});
			await tick(0);
			vi.advanceTimersByTime(1_000);
			slot.resolve();
			await tick(0);
			response.resolve();
			await side;
			const missed = { state: "cold", reason: { kind: "refresh-missed" } };
			expectStatus(Date.now(), missed);
			reopen();
			expectStatus(Date.now(), missed);
		});

		it("measures a side turn against the saved reply when the first request confirmed nothing", async () => {
			const sentAt = Date.now();
			append(usage({ cacheWrite: 50_000 }));
			session.startCacheWarming(model, { messages: [] }, { cacheRetention: "short" });
			warmer.onResponse({ ...reply(model, usage({})), stopReason: "error" });
			vi.advanceTimersByTime(200_000);
			const readAt = await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: true, touchedAt: readAt });
		});

		it("ignores a side turn a server-side fallback answered under the requested model's name", async () => {
			const sentAt = send();
			vi.advanceTimersByTime(200_000);
			sideContent = [
				{ type: "fallback", from: { model: model.id }, to: { model: "claude-unlisted-fallback" } },
				{ type: "text", text: "done" },
			];
			await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
		});

		it("counts a side turn's lifetime from its dispatch, past a slot wait", async () => {
			send();
			const slot = Promise.withResolvers<void>();
			sideGate = slot.promise;
			const side = recap(50_000);
			await tick(0);
			await tick(30_000);
			slot.resolve();
			await side;
			expectStatus(Date.now(), { state: "warm", touchedAt: Date.now() });
		});

		it("records no refresh outcome for a failed refresh or one the conversation moved on from", async () => {
			session.setCacheWarmingMode("idle");
			user();
			// A paid error that still read part of the cache.
			send();
			refreshStopReason = "error";
			await tick();
			// A hit that lands after the transcript was replaced.
			send();
			refreshStopReason = "stop";
			const slot = Promise.withResolvers<void>();
			refreshGate = slot.promise;
			await tick();
			session.agent.replaceMessages(session.messages.map(message => ({ ...message })));
			slot.resolve();
			await tick(0);

			const refreshes = session.sessionManager.getEntries().flatMap(e => (e.type === "model_usage" ? [e] : []));
			expect(refreshes.map(entry => entry.cacheRefresh)).toEqual([undefined, undefined]);
		});

		// Both change the model's view after cache warming was armed for the original prefix.
		it.each([
			{
				name: "/drop-images",
				message: (): Message => ({
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
					],
					timestamp: Date.now(),
				}),
				rewrite: () => session.dropImages(),
			},
			{
				name: "a thinking shake",
				message: (): Message => ({
					...reply(model, usage({ cacheWrite: 50_000 })),
					content: [
						{ type: "thinking", thinking: "plan", thinkingSignature: "sig" },
						{ type: "text", text: "done" },
					],
				}),
				rewrite: () => session.shake("thinking"),
			},
		])("stops refreshing the sent prefix after $name changes model history", async ({ message, rewrite }) => {
			session.setCacheWarmingMode("idle");
			session.sessionManager.appendMessage(message());
			session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);
			send();
			await rewrite();

			expect(session.cacheWarmingStatus).toMatchObject({
				state: "inactive",
				reason: "conversation context changed",
			});
			await tick();
			expect(session.sessionManager.getEntries().some(entry => entry.type === "model_usage")).toBe(false);
		});

		it("reports a model's own entry after a switch to another model and back", async () => {
			const sentAt = send();
			vi.advanceTimersByTime(10_000);
			session.agent.setModel(opus());
			session.startCacheWarming(opus(), { messages: [] }, { cacheRetention: "short" });
			warmer.onResponse(reply(opus(), usage({ cacheWrite: 50_000 })));
			await recap(50_000);
			session.agent.setModel(model);

			// The other model's newer entry would read cold with a model change; the switch-back
			// compaction gate takes a confirmed warm entry as its veto.
			expectStatus(sentAt + 20_000, { state: "warm", inferred: false, touchedAt: sentAt });
		});

		it("counts the lifetime and the next refresh from when the provider sent the request, past a slot wait", () => {
			session.setCacheWarmingMode("idle");
			const context = { messages: [] };
			session.startCacheWarming(model, context, { cacheRetention: "short" });
			vi.advanceTimersByTime(30_000);
			const sentAt = Date.now();
			session.markPromptCacheDispatched(context);
			warmer.onResponse(reply(model, usage({ cacheWrite: 50_000 })));
			expectStatus(sentAt, {
				state: "warm",
				inferred: false,
				touchedAt: sentAt,
				warming: { state: "scheduled", nextWarmAt: sentAt + REFRESH_DELAY_MS },
			});
		});

		it("holds expiry off only for a refresh the provider sent before the entry lapsed", async () => {
			session.setCacheWarmingMode("idle");
			const response = Promise.withResolvers<void>();
			responseGate = response.promise;
			let sentAt = send();
			await tick();
			expectStatus(sentAt + SHORT_TTL_MS + 1_000, { state: "warm", warming: { state: "refreshing" } });
			response.resolve();
			await tick(0);

			// Queued for a provider slot, the refresh holds nothing off; sent after the lapse, it revives nothing.
			const slot = Promise.withResolvers<void>();
			refreshGate = slot.promise;
			const late = Promise.withResolvers<void>();
			responseGate = late.promise;
			sentAt = send();
			await tick();
			expectStatus(sentAt + SHORT_TTL_MS, { ...expired(sentAt + SHORT_TTL_MS), warming: { state: "scheduled" } });
			vi.advanceTimersByTime(SHORT_TTL_MS - REFRESH_DELAY_MS + 1_000);
			slot.resolve();
			await tick(0);
			expectStatus(Date.now(), { ...expired(sentAt + SHORT_TTL_MS), warming: { state: "refreshing" } });
			late.resolve();
			await tick(0);
		});

		it("keeps a logged-in Codex entry warm across any gap", async () => {
			createSession(getBundledModel("openai-codex", "gpt-5.6-sol") as Model);
			session.setCacheWarmingMode("off");
			const status = session.getPromptCacheStatus(send() + 24 * 3_600_000);
			expect(status?.state).toBe("warm");
			expect(status?.expiresAt).toBeUndefined();
		});

		it("assumes a five-minute lifetime for a model that declares none", () => {
			model = { ...model, promptCache: undefined } as Model;
			session.agent.setModel(model);
			session.setCacheWarmingMode("off");
			const sentAt = send();
			expectStatus(sentAt + SHORT_TTL_MS - 1, { state: "warm", expiresAt: sentAt + SHORT_TTL_MS });
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
		});

		it("shows nothing for another session's entry or after /clear", async () => {
			session.setCacheWarmingMode("off");
			user();
			const sentAt = send();
			append(usage({ cacheWrite: 50_000 }));
			expect(await session.resetSessionContext()).toBeTruthy();
			expect(session.getPromptCacheStatus(sentAt + 1)).toBeUndefined();

			send();
			await session.sessionManager.newSession();
			expect(session.getPromptCacheStatus(Date.now())).toBeUndefined();
		});
	});

	describe("for a transcript this process has not sent (a reopened session)", () => {
		// The bundled model declares both tiers.
		beforeEach(() => createSession(sonnet()));

		it.each([
			{
				name: "a compaction after the cached reply",
				setup: () => compactAfter(usage({ cacheRead: 50_000 })),
				expected: { state: "cold", reason: { kind: "compaction" } },
			},
			{
				name: "a retention setting that no longer asks for the tier written",
				setup: () => {
					append(usage({ cacheWrite: 50_000, cttl: { ephemeral1h: 50_000 } }));
					cfgProvidersCacheRetention.override(settings, "none");
				},
				expected: { state: "cold", tier: "long", reason: { kind: "retention" } },
			},
			{
				// The served model is retagged on the reply; the entry is the requested one's.
				name: "a server-side fallback reply",
				setup: () =>
					session.sessionManager.appendMessage({
						...reply(model, usage({ cacheWrite: 50_000 })),
						model: "claude-unlisted-fallback",
						content: [
							{ type: "fallback", from: { model: model.id }, to: { model: "claude-unlisted-fallback" } },
							{ type: "text", text: "done" },
						],
					}),
				expected: { state: "warm", inferred: true },
			},
		])("reads $name", ({ setup, expected }) => {
			setup();
			expectStatus(Date.now() + 1, expected);
		});

		it("judges the system prompt by the head persisted before the cached reply, unless the entry lapsed", () => {
			const persistHead = (systemPrompt: string[]) =>
				session.sessionManager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
					modelKey: wireModelKey(model),
					systemPrompt,
					wire: session.agent.wireTools,
				});
			persistHead([...session.agent.state.systemPrompt]);
			append(usage({ cacheRead: 50_000 }));
			expectStatus(Date.now() + 1, { state: "warm", inferred: true });

			// The branch was last sent another prompt than the live head.
			persistHead(["another prompt"]);
			const sentAt = Date.now();
			append(usage({ cacheRead: 50_000, cttl: { ephemeral5m: 50_000 } }));
			expectStatus(sentAt + 1, { state: "cold", reason: { kind: "system-prompt" } });
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
		});

		it("is read off the newest cached reply's send time and lifetime, then persisted refresh outcomes", () => {
			const sentAt = Date.now();
			append(usage({ cacheWrite: 50_000, cttl: { ephemeral5m: 50_000 } }));
			// A newer reply that used no cache does not replace it.
			append(usage({}));
			expectStatus(sentAt + SHORT_TTL_MS - 1, {
				state: "warm",
				inferred: true,
				tier: "short",
				touchedAt: sentAt,
				cachedTokens: 50_001,
			});
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
			const sm = session.sessionManager;
			const refresh = (refreshUsage: Usage, cacheRefresh?: { sentAt: number; hit: boolean }) => {
				const { api, provider, id } = model;
				sm.appendModelUsage(
					{
						purpose: "cache-warm",
						api,
						provider,
						model: id,
						usage: refreshUsage,
						stopReason: "stop",
						cacheRefresh,
					},
					{ sessionId: sm.getSessionId(), parentId: sm.getLeafId() },
				);
			};
			// Sent at 90% of the lifetime, recorded once it completed seconds later.
			vi.advanceTimersByTime(REFRESH_DELAY_MS + 5_000);
			const refreshedAt = sentAt + REFRESH_DELAY_MS;
			refresh(usage({ cacheRead: 50_000 }), { sentAt: refreshedAt, hit: true });
			refresh(usage({ cacheWrite: 50_000 }));
			expectStatus(Date.now(), { state: "warm", touchedAt: refreshedAt });

			// A refresh that wrote the prefix again left it cached from its send.
			const rewrittenAt = Date.now();
			refresh(usage({ cacheWrite: 50_000 }), { sentAt: rewrittenAt, hit: false });
			expectStatus(Date.now(), { state: "warm", touchedAt: rewrittenAt });

			// A refresh sent earlier but recorded later does not move the lifetime back.
			refresh(usage({ cacheRead: 50_000 }), { sentAt: refreshedAt, hit: true });
			expectStatus(Date.now(), { state: "warm", touchedAt: rewrittenAt });

			refresh(usage({}), { sentAt: Date.now(), hit: false });
			expectStatus(Date.now(), { state: "cold", reason: { kind: "refresh-missed" } });
		});

		const recordRefresh = (refreshed: Usage, cacheRefresh: { sentAt: number; hit: boolean }) => {
			const { api, provider, id } = model;
			const sm = session.sessionManager;
			sm.appendModelUsage(
				{ purpose: "cache-warm", api, provider, model: id, usage: refreshed, stopReason: "stop", cacheRefresh },
				{ sessionId: sm.getSessionId(), parentId: sm.getLeafId() },
			);
		};

		it.each([
			{ name: "read", refreshed: usage({ cacheRead: 100_000 }), hit: true, sentAgo: 0 },
			{ name: "wrote", refreshed: usage({ cacheRead: 50_000, cacheWrite: 50_000 }), hit: false, sentAgo: 0 },
			// Settled after a newer outcome, so it sets the size but not the time.
			{ name: "wrote before a newer hit", refreshed: usage({ cacheWrite: 100_000 }), hit: false, sentAgo: 10_000 },
		])("measures a side turn against what a later refresh $name", async ({ refreshed, hit, sentAgo }) => {
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(20_000);
			const lastAt = Date.now();
			if (sentAgo) await recap(50_000);
			recordRefresh(refreshed, { sentAt: lastAt - sentAgo, hit });
			vi.advanceTimersByTime(200_000);
			await recap(50_000);
			expectStatus(lastAt + SHORT_TTL_MS, expired(lastAt + SHORT_TTL_MS));
		});

		it("still counts a miss recorded behind a hit after moving back to the reply", async () => {
			append(usage({ cacheWrite: 50_000 }));
			const replyId = session.sessionManager.getLeafId()!;
			vi.advanceTimersByTime(200_000);
			await recap(50_000);
			vi.advanceTimersByTime(70_000);
			recordRefresh(usage({}), { sentAt: Date.now(), hit: false });
			session.sessionManager.branch(replyId);
			expectStatus(Date.now() + 1, { state: "cold", reason: { kind: "refresh-missed" } });
		});

		it("counts a side turn sent before the first main request", async () => {
			const sentAt = Date.now();
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(200_000);
			await recap(20_000);
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
			const readAt = await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred: true, touchedAt: readAt });
		});

		it("applies a refresh to the newest reply when a server-side fallback served it", async () => {
			append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(10_000);
			const sentAt = Date.now();
			session.sessionManager.appendMessage({
				...reply(model, usage({ cacheRead: 50_000 })),
				model: "claude-unlisted-fallback",
				content: [
					{ type: "fallback", from: { model: model.id }, to: { model: "claude-unlisted-fallback" } },
					{ type: "text", text: "done" },
				],
			});
			vi.advanceTimersByTime(200_000);
			const readAt = await recap(50_000);
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", touchedAt: readAt });
		});
	});
});
