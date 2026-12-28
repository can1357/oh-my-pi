import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel, wireModelKey } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, Model, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { COMMITTED_HEAD_CUSTOM_TYPE, type ModelUsageRecord } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

	function buildWarmer(): CacheWarmer {
		return new CacheWarmer({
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
	}

	function createSession(sessionModel: Model): void {
		warmer?.cancel();
		model = sessionModel;
		refreshUsage = usage({ cacheRead: 100_000 });
		refreshStopReason = "stop";
		refreshGate = responseGate = undefined;
		settings = Settings.isolated();
		warmer = buildWarmer();
		session = harness.create({ model, settings, cacheWarmer: warmer }).session;
	}

	/** One main-loop request to `model` whose response wrote the prompt cache. */
	function send(): number {
		const sentAt = Date.now();
		session.startCacheWarming(model, { messages: [] }, { cacheRetention: "short" });
		warmer.onResponse(reply(model, usage({ cacheWrite: 50_000 })));
		return sentAt;
	}

	/** Advances fake time and lets any warm refresh it fired run to its end. */
	async function tick(ms = REFRESH_DELAY_MS): Promise<void> {
		vi.advanceTimersByTime(ms);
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

	/** Records a side turn of the conversation, sent now. */
	function recordSideTurn(sideUsage: Usage, overrides: Partial<ModelUsageRecord> = {}): number {
		const { api, provider, id } = model;
		const sm = session.sessionManager;
		const conversationReadAt = Date.now();
		sm.appendModelUsage(
			{
				purpose: "recap",
				api,
				provider,
				model: id,
				usage: sideUsage,
				stopReason: "stop",
				conversationReadAt,
				...overrides,
			},
			{ sessionId: sm.getSessionId(), parentId: sm.getLeafId() },
		);
		return conversationReadAt;
	}

	it("restarts the lifetime when a side turn reads the whole entry, from its send, live and reopened", async () => {
		// The host sleeps while the recap is in flight, so it settles long after it was sent.
		session = harness.create({
			model,
			settings,
			cacheWarmer: warmer,
			sideStreamFn: sideModel => {
				const stream = new AssistantMessageEventStream();
				const message = { ...reply(sideModel, usage({ cacheRead: 50_000 })), timestamp: Date.now() };
				vi.advanceTimersByTime(1_200_000);
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		}).session;
		session.setCacheWarmingMode("off");
		const sentAt = send();
		append(usage({ cacheWrite: 50_000 }));
		vi.advanceTimersByTime(200_000);
		// An output cap can give the request a cache entry of its own.
		await session.runEphemeralTurn({ promptText: "Summarize", purpose: "extension", maxTokens: 100 });
		expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
		const readAt = Date.now();
		await session.runEphemeralTurn({ promptText: "Recap", purpose: "recap" });
		for (const inferred of [false, true]) {
			expectStatus(sentAt + SHORT_TTL_MS, { state: "warm", inferred, touchedAt: readAt });
			expectStatus(readAt + SHORT_TTL_MS, expired(readAt + SHORT_TTL_MS));
			warmer.cancel();
		}
	});

	it.each<{ name: string; replyUsage?: Usage; fallback?: boolean; record: () => void }>([
		{ name: "part of the entry", record: () => recordSideTurn(usage({ cacheRead: 45_000 })) },
		{
			name: "all a reply reported cached but little of its prompt",
			replyUsage: { ...usage({ cacheRead: 20_000 }), input: 180_000 },
			record: () => recordSideTurn(usage({ cacheRead: 20_000 })),
		},
		{
			name: "another conversation's prompt",
			record: () => recordSideTurn(usage({ cacheRead: 50_000 }), { conversationReadAt: undefined }),
		},
		{
			name: "another model's entry",
			record: () => recordSideTurn(usage({ cacheRead: 50_000 }), { model: "claude-other" }),
		},
		...(
			[
				["a thinking level", sm => sm.appendThinkingLevelChange("low")],
				["a speed", sm => sm.appendServiceTierChange(null)],
				["a model", sm => sm.appendModelChange("anthropic/claude-other")],
			] satisfies [string, (sm: SessionManager) => void][]
		).map(([setting, change]) => ({
			name: `the entry of ${setting} switched to after the reply`,
			record: () => {
				change(session.sessionManager);
				recordSideTurn(usage({ cacheRead: 50_000 }));
			},
		})),
		{
			name: "the entry an earlier side turn wrote",
			record: () => {
				recordSideTurn(usage({ cacheWrite: 50_000 }));
				recordSideTurn(usage({ cacheRead: 50_000 }));
			},
		},
		{
			name: "the served model's entry after a server-side fallback",
			fallback: true,
			record: () => recordSideTurn(usage({ cacheRead: 50_000 }), { model: "claude-unlisted-fallback" }),
		},
		{ name: "an unreported amount", record: () => recordSideTurn(undefined as unknown as Usage) },
	])("keeps the lifetime when a side request reads $name", ({ replyUsage, fallback, record }) => {
		const sentAt = Date.now();
		const saved = reply(model, replyUsage ?? usage({ cacheWrite: 50_000 }));
		if (fallback) {
			const to = "claude-unlisted-fallback";
			saved.model = to;
			saved.content.unshift({ type: "fallback", from: { model: model.id }, to: { model: to } });
		}
		session.sessionManager.appendMessage(saved);
		vi.advanceTimersByTime(200_000);
		record();
		expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
	});

	it("counts a side turn that settles after the live branch advances past its initiating leaf", async () => {
		// File-backed so the same journal can reopen and replay its entries.
		const manager = SessionManager.create(harness.dir.path(), path.join(harness.dir.path(), "sessions"));
		session = harness.create({ model, settings, cacheWarmer: warmer, sessionManager: manager }).session;
		session.setCacheWarmingMode("off");
		const replyId = append(usage({ cacheWrite: 50_000 }));
		vi.advanceTimersByTime(200_000);
		// The side turn reads the conversation now; a tool result then advances the leaf.
		const readAt = Date.now();
		const sm = session.sessionManager;
		const owner = { sessionId: sm.getSessionId(), parentId: replyId };
		const toolResultId = sm.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: Date.now(),
		});
		// It settles long after it read, as a sibling of the tool result, not on the active branch.
		vi.advanceTimersByTime(30_000);
		sm.appendModelUsage(
			{
				purpose: "recap",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: usage({ cacheRead: 50_000 }),
				stopReason: "stop",
				conversationReadAt: readAt,
			},
			owner,
		);
		expect(sm.getLeafId()).toBe(toolResultId);
		// The lifetime restarts from the request's send, not the receipt's append.
		const expectSendDeadline = (target: AgentSession) => {
			expect(target.getPromptCacheStatus(readAt + SHORT_TTL_MS - 1)).toMatchObject({
				state: "warm",
				touchedAt: readAt,
			});
			expect(target.getPromptCacheStatus(readAt + SHORT_TTL_MS)).toMatchObject(expired(readAt + SHORT_TTL_MS));
		};
		expectSendDeadline(session);

		// Another off-branch record rebuilds the branch view: the side turn still counts.
		sm.appendModelUsage(
			{
				purpose: "title",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: usage({}),
				stopReason: "stop",
			},
			{ sessionId: sm.getSessionId(), parentId: replyId },
		);
		expectStatus(readAt + SHORT_TTL_MS - 1, { state: "warm", touchedAt: readAt });

		// Reopened, the journal replays the leaf onto the tool result and the scan
		// rebuilds from the persisted entries: the send-based deadline holds.
		const sessionFile = sm.getSessionFile()!;
		await sm.close();
		const reopenedManager = await SessionManager.open(sessionFile);
		const reopened = harness.create({
			model,
			settings,
			cacheWarmer: buildWarmer(),
			sessionManager: reopenedManager,
		}).session;
		expect(reopened.sessionManager.getLeafId()).toBe(toolResultId);
		expectSendDeadline(reopened);
	});

	it("orders an off-branch cache write after an earlier on-branch renewal of the same reply", () => {
		session.setCacheWarmingMode("off");
		const replyId = append(usage({ cacheWrite: 50_000 }));
		vi.advanceTimersByTime(200_000);
		const sm = session.sessionManager;
		const owner = { sessionId: sm.getSessionId(), parentId: replyId };
		// Two side turns start from the cached reply; the renewal reads it first.
		const hitReadAt = Date.now();
		vi.advanceTimersByTime(5_000);
		const writeReadAt = Date.now();
		vi.advanceTimersByTime(30_000);
		// The renewal settles first, while the leaf is still the reply: it lands on the branch.
		sm.appendModelUsage(
			{
				purpose: "recap",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: usage({ cacheRead: 50_000 }),
				stopReason: "stop",
				conversationReadAt: hitReadAt,
			},
			owner,
		);
		// The miss settles after it, anchored to the same reply as a sibling off the active branch.
		sm.appendModelUsage(
			{
				purpose: "recap",
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: usage({ cacheWrite: 50_000 }),
				stopReason: "stop",
				conversationReadAt: writeReadAt,
			},
			owner,
		);
		// Folded at their shared parent, the write replays ahead of the renewal; the
		// renewal is the earlier read and still restarts the lifetime.
		expectStatus(hitReadAt + SHORT_TTL_MS - 1, { state: "warm", touchedAt: hitReadAt });
		expectStatus(hitReadAt + SHORT_TTL_MS, expired(hitReadAt + SHORT_TTL_MS));
	});

	it("counts off-branch side turns after switching to a new session", async () => {
		session.setCacheWarmingMode("off");
		const recordOffBranchSideTurn = () => {
			const sm = session.sessionManager;
			const sentAt = Date.now();
			const replyId = append(usage({ cacheWrite: 50_000 }));
			vi.advanceTimersByTime(200_000);
			sm.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			});
			const readAt = Date.now();
			sm.appendModelUsage(
				{
					purpose: "recap",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: usage({ cacheRead: 50_000 }),
					stopReason: "stop",
					conversationReadAt: readAt,
				},
				{ sessionId: sm.getSessionId(), parentId: replyId },
			);
			return { readAt, sentAt };
		};

		// The first session's scan reaches past the entries of the next session.
		for (let i = 0; i < 5; i++) user();
		const first = recordOffBranchSideTurn();
		expectStatus(first.readAt + SHORT_TTL_MS - 1, { state: "warm", touchedAt: first.readAt });

		await session.sessionManager.newSession();
		const second = recordOffBranchSideTurn();
		expectStatus(second.sentAt + SHORT_TTL_MS, { state: "warm", touchedAt: second.readAt });
		expectStatus(second.readAt + SHORT_TTL_MS - 1, { state: "warm", touchedAt: second.readAt });
		expectStatus(second.readAt + SHORT_TTL_MS, expired(second.readAt + SHORT_TTL_MS));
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

		it("keeps a model's own entry expiring after a side turn on another upstream of it", () => {
			const pinned = (upstream: string) => {
				const base = getBundledModel("openrouter", "anthropic/claude-sonnet-4.5") as Model<"openai-completions">;
				const compat = { ...base.compat, openRouterRouting: { only: [upstream] } };
				return { ...base, promptCache: { short: 300 }, compat } as Model;
			};
			const turn = (upstream: string) => {
				model = pinned(upstream);
				session.agent.setModel(model);
				append(usage({ cacheWrite: 50_000 }));
				return send();
			};
			const sentAt = turn("anthropic");
			vi.advanceTimersByTime(60_000);
			turn("amazon-bedrock");
			vi.advanceTimersByTime(180_000);
			recordSideTurn(usage({ cacheRead: 50_000 }));

			session.agent.setModel(pinned("anthropic"));
			expectStatus(sentAt + SHORT_TTL_MS, expired(sentAt + SHORT_TTL_MS));
		});

		it("reports a model's own entry after a switch to another model and back", () => {
			const sentAt = send();
			vi.advanceTimersByTime(10_000);
			session.agent.setModel(opus());
			session.startCacheWarming(opus(), { messages: [] }, { cacheRetention: "short" });
			warmer.onResponse(reply(opus(), usage({ cacheWrite: 50_000 })));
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

		it("keeps a logged-in Codex entry warm across any gap, reporting what the newest reply read", async () => {
			createSession(getBundledModel("openai-codex", "gpt-5.6-sol") as Model);
			session.setCacheWarmingMode("off");
			const later = send() + 24 * 3_600_000;
			append(usage({ cacheRead: 40_000 }));
			const status = session.getPromptCacheStatus(later);
			expect(status).toMatchObject({ state: "warm", lastReply: { cachedTokens: 40_000, promptTokens: 40_001 } });
			expect(status?.expiresAt).toBeUndefined();

			// A reply after the gap that read nothing is reported as such; the warm state the idle gate reads stays.
			append(usage({}));
			expectStatus(later, { state: "warm", lastReply: { cachedTokens: 0, promptTokens: 1 } });

			session.sessionManager.appendMessage({ ...reply(model, usage({ cacheRead: 768 })), stopReason: "error" });
			expectStatus(later, { lastReply: { cachedTokens: 768, promptTokens: 769 } });
			append({ ...usage({}), cacheReadMissing: true });
			expect(session.getPromptCacheStatus(later)?.lastReply).toBeUndefined();

			// A reply that reported no usage leaves nothing to report.
			session.sessionManager.appendMessage({ ...reply(model, { ...usage({}), input: 0 }), stopReason: "aborted" });
			expect(session.getPromptCacheStatus(later)?.lastReply).toBeUndefined();
		});

		it("reports a Codex branch whose replies never read the cache as cold without a reason", () => {
			createSession(getBundledModel("openai-codex", "gpt-5.6-sol") as Model);
			expect(session.getPromptCacheStatus(Date.now())).toBeUndefined();
			append(usage({}));
			const status = session.getPromptCacheStatus(Date.now());
			expect(status).toMatchObject({ state: "cold", lastReply: { cachedTokens: 0, promptTokens: 1 } });
			expect(status?.reason).toBeUndefined();

			// Another provider keeps main's outcome: nothing used the cache, so nothing is shown.
			createSession(sonnet());
			append(usage({}));
			expect(session.getPromptCacheStatus(Date.now())).toBeUndefined();
		});

		it("shows the new Codex miss instead of the previous model's cache tier", () => {
			append(usage({ cacheRead: 50_000 }));
			model = getBundledModel("openai-codex", "gpt-5.6-sol") as Model;
			session.agent.setModel(model);
			append({ ...usage({}), input: 1200, totalTokens: 1201 });
			const status = session.getPromptCacheStatus(Date.now());
			expect(status?.lastReply).toEqual({ cachedTokens: 0, promptTokens: 1200 });
			expect(status?.ttlMs).toBeUndefined();
			expect(status?.reason).toBeUndefined();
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

			refresh(usage({}), { sentAt: Date.now(), hit: false });
			expectStatus(Date.now(), { state: "cold", reason: { kind: "refresh-missed" } });
			// Only the next reply shows it cached again.
			recordSideTurn(usage({ cacheRead: 50_000 }));
			expectStatus(Date.now(), { state: "cold", reason: { kind: "refresh-missed" } });
		});
	});
});
