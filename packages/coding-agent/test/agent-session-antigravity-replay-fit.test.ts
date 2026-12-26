/**
 * End-to-end session coverage for Antigravity CLI's 150,000-byte conversation
 * replay limit across retry fallback selection, cooldown-expiry primary
 * restoration, work-boundary asides, @file mentions, queue batching, context
 * promotion, saved checkpoint verification, and advisor fallback/promotion.
 */
import { constants, Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, Context, Model, ToolCall } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import {
	conversationStorePath,
	deleteConversation,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { AgyHost, type AgyConnection } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { PromptResponse } from "@oh-my-pi/pi-utils/acp";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import {
	bundled,
	errorStream,
	GPT4O,
	lastAssistant,
	MINI,
	type Reply,
	type RetryFallbackHarness,
	scriptedAgent,
	sel,
	SONNET,
	textStream,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const REPLAY_TEXT_LIMIT = 150_000;
const AGY_CARBON = "antigravity-cli/gemini-4-carbon";
const RATE_LIMITED = { throw: "rate limit exceeded retry-after-ms=200" };
const OVERSIZED_TEXT = "x".repeat(REPLAY_TEXT_LIMIT + 10_000);

function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

function growAndWaitTool(advance: (ms: number) => void, onExecute?: () => Promise<void> | void): AgentTool {
	const toolSchema = type({ ms: type("number"), bytes: type("number") });
	return {
		name: "step_work",
		label: "StepWork",
		description: "Advance clock and emit payload",
		parameters: toolSchema,
		async execute(_toolCallId, rawParams) {
			const params = toolSchema.assert(rawParams);
			advance(params.ms);
			await onExecute?.();
			return { content: [{ type: "text", text: "w".repeat(params.bytes) }], details: params };
		},
	};
}

function stepCall(id: string, ms: number, bytes: number): ToolCall {
	return { type: "toolCall", id, name: "step_work", arguments: { ms, bytes } };
}

function createAgySqliteStore(geminiDir: string, id: string): void {
	const file = conversationStorePath(geminiDir, id);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const db = new Database(file);
	db.run("PRAGMA journal_mode = wal");
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
		db.run(`INSERT INTO ${table} VALUES (0, '${table} 0'), (1, '${table} 1')`);
	}
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
	db.close();
}

/** Drive a real `AgyHost.step()` with a typed ACP stub that writes SQLite stores for checkpoints. */
function runAgyStep(
	host: AgyHost,
	geminiDir: string,
	model: Model<Api>,
	context: Context,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const writer = new StepWriter(model, stream);
	void host.step(model, context, { geminiDir, credentialVersion: "v1" }, writer).catch(async error => {
		writer.fail(await AIError.finalize(error, { api: model.api, provider: model.provider, model: model.id }));
	});
	return stream;
}

function createFakeAgyHost(geminiDir: string, nextReply: () => string): AgyHost {
	const abort = new AbortController();
	const exited = Promise.withResolvers<number>();
	let pendingPrompt: PromiseWithResolvers<PromptResponse> | undefined;
	const host = new AgyHost({
		schedule: () => ({ cancel: () => {} }),
		startTransport: async input => {
			let currentId = "";
			const connection: AgyConnection = {
				signal: abort.signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					currentId = crypto.randomUUID();
					createAgySqliteStore(geminiDir, currentId);
					return { sessionId: currentId, configOptions: [] };
				},
				loadSession: async params => {
					currentId = params.sessionId;
					return { configOptions: [] };
				},
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				cancel: async () => {
					pendingPrompt?.resolve({ stopReason: "cancelled" });
				},
				prompt: () => {
					const response = Promise.withResolvers<PromptResponse>();
					pendingPrompt = response;
					const text = nextReply();
					queueMicrotask(() => {
						input.onUpdate({
							sessionId: currentId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text },
							},
						});
						response.resolve({ stopReason: "end_turn" });
					});
					return response.promise;
				},
			};
			return {
				exited: exited.promise,
				close: () => {
					abort.abort();
					pendingPrompt?.reject(new Error("closed"));
					exited.resolve(0);
				},
				connection,
			};
		},
	});
	return host;
}

async function usePromotionRegistry(
	h: RetryFallbackHarness,
	miniWindow = 16_000,
): Promise<(selector: string) => Model<Api>> {
	const configPath = path.join(h.tempDir.path(), `agy-promotion-models-${miniWindow}.json`);
	const providers = {
		openai: {
			modelOverrides: {
				"gpt-4o-mini": { contextWindow: miniWindow, contextPromotionTarget: AGY_CARBON },
			},
		},
	};
	await Bun.write(configPath, JSON.stringify({ providers }));
	const registry = new ModelRegistry(h.authStorage, configPath);
	registry.clearSuppressedSelectors();
	h.registry = registry;
	return selector => {
		const slash = selector.indexOf("/");
		const model = registry.find(selector.slice(0, slash), selector.slice(slash + 1));
		if (!model) throw new Error(`Expected model ${selector}`);
		return model;
	};
}

describe("AgentSession Antigravity CLI replay fit", () => {
	const h = useRetryFallbackHarness();
	beforeEach(() => {
		h.authStorage.keys.setRuntime("antigravity-cli", "test-token");
	});

	it("keeps a continuing tool loop and subsequent prompts on the fallback past cooldown once replay exceeds REPLAY_TEXT_LIMIT, then restores after compaction", async () => {
		const advance = frozenClock();
		const tool = growAndWaitTool(advance);
		const cooldownMs = 5 * 60 * 1000;
		const { session, requested } = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"retry.maxRetries": 1,
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			},
			agent: { state: { tools: [tool] } },
			session: {
				toolRegistry: new Map([[tool.name, tool]]),
				sideStreamFn: model => textStream(model, "Concise summary of the fallback tool loop."),
			},
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) {
						return errorStream(model, {
							errorMessage: "Antigravity backend unavailable",
							errorStatus: 503,
						});
					}
					replayPrompt(context.messages);
					return { content: [`restored:${sel(model)}`] };
				}
				if (attempt === 0) return { content: [stepCall("c1", 1_000, 90_000)] };
				if (attempt === 1) return { content: [stepCall("c2", cooldownMs, 80_000)] };
				return { content: [`served:${sel(model)}`] };
			},
		});

		await turn(session, "Run the tool loop across the 5-minute primary cooldown");

		expect(requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.servingModel).toMatchObject({ selector: SONNET, isFallback: true });

		advance(cooldownMs);
		await turn(session, "Follow-up while transcript still exceeds REPLAY_TEXT_LIMIT");
		expect(requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);

		await session.compact();
		await turn(session, "Prompt after compaction");
		expect(sel(session.model!)).toBe(AGY_CARBON);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: `restored:${AGY_CARBON}` }]);
	});

	it("stays on the fallback mid-tool-loop when a work-boundary aside delivery pushes the assembled request past REPLAY_TEXT_LIMIT", async () => {
		const advance = frozenClock();
		const cooldownMs = 5 * 60 * 1000;
		const tool = growAndWaitTool(advance, async () => {
			await run.session.sendUserMessage("a".repeat(40_000), { deliverAs: "aside" });
		});
		const run = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: new Map([[tool.name, tool]]) },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) {
						return errorStream(model, {
							errorMessage: "Antigravity backend unavailable",
							errorStatus: 503,
						});
					}
					replayPrompt(context.messages);
					return { content: [`restored:${sel(model)}`] };
				}
				if (attempt === 0) return { content: [stepCall("c1", cooldownMs, 120_000)] };
				return { content: [`served:${sel(model)}`] };
			},
		});

		await turn(run.session, "Tool result fits alone, but work-boundary aside pushes request past 150 KB");

		expect(run.session.agent.peekSteeringQueue()).toHaveLength(0);
		expect(run.requested).toEqual([AGY_CARBON, SONNET, SONNET]);
		expect(sel(run.session.model!)).toBe(SONNET);
	});

	it("stays on the fallback when an incoming prompt or its @file attachment pushes the replay past REPLAY_TEXT_LIMIT", async () => {
		const advance = frozenClock();
		const cwdDir = await TempDir.create("agy-file-mention-");
		try {
			await Bun.write(path.join(cwdDir.path(), "oversized.txt"), "f".repeat(40_000));
			await Bun.write(path.join(cwdDir.path(), "small.txt"), "s".repeat(2_000));
			const { session, requested } = h.fallback({
				model: AGY_CARBON,
				chains: [SONNET],
				settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
				session: { sessionManager: SessionManager.inMemory(cwdDir.path()) },
				respond: (model, { attempt, context }) => {
					if (sel(model) === AGY_CARBON) {
						if (attempt === 0) return RATE_LIMITED;
						replayPrompt(context.messages);
						return { content: ["agy-ok"] };
					}
					if (attempt === 0) return { content: ["x".repeat(120_000)] };
					return { content: ["fallback-ok"] };
				},
			});

			await turn(session, "First turn falls back and writes 120 KB");
			expect(requested).toEqual([AGY_CARBON, SONNET]);

			// Literal prompt fits, but expanded @oversized.txt attachment crosses 150 KB.
			advance(60_000);
			await turn(session, "Summarize @oversized.txt");
			expect(requested).toEqual([AGY_CARBON, SONNET, SONNET]);
			expect(sel(session.model!)).toBe(SONNET);

			// Literal prompt itself exceeds remaining budget on a fresh 120 KB fallback session.
			const directRun = h.fallback({
				model: AGY_CARBON,
				chains: [SONNET],
				settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
				session: { sessionManager: SessionManager.inMemory(cwdDir.path()) },
				respond: (model, { attempt, context }) => {
					if (sel(model) === AGY_CARBON) {
						if (attempt === 0) return RATE_LIMITED;
						replayPrompt(context.messages);
						return { content: ["restored-small-mention"] };
					}
					return { content: ["x".repeat(120_000)] };
				},
			});
			await turn(directRun.session, "First turn falls back and writes 120 KB");
			advance(60_000);
			await turn(directRun.session, "y".repeat(40_000));
			expect(directRun.requested).toEqual([AGY_CARBON, SONNET, SONNET]);

			// Control: when history + @small.txt fits 150 KB, cooldown expiry restores AGY_CARBON.
			const controlRun = h.fallback({
				model: AGY_CARBON,
				chains: [SONNET],
				settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
				session: { sessionManager: SessionManager.inMemory(cwdDir.path()) },
				respond: (model, { attempt, context }) => {
					if (sel(model) === AGY_CARBON) {
						if (attempt === 0) return RATE_LIMITED;
						replayPrompt(context.messages);
						return { content: ["restored-small-mention"] };
					}
					return { content: ["x".repeat(120_000)] };
				},
			});
			await turn(controlRun.session, "First turn falls back and writes 120 KB");
			advance(60_000);
			await turn(controlRun.session, "Summarize @small.txt");
			expect(controlRun.requested).toEqual([AGY_CARBON, SONNET, AGY_CARBON]);
			expect(sel(controlRun.session.model!)).toBe(AGY_CARBON);
		} finally {
			await cwdDir.remove();
		}
	});

	it("restores across an oversized prefix when a saved checkpoint store is usable, and stays on the fallback when the store is missing (matching AgyHost.step)", async () => {
		const advance = frozenClock();
		const agyRoot = await TempDir.create("agy-session-ckpt-");
		const accountDir = path.join(agyRoot.path(), "acct");
		vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(agyRoot.path());

		const seedHost = createFakeAgyHost(accountDir, () => OVERSIZED_TEXT);
		const restoreHost = createFakeAgyHost(accountDir, () => "restored-via-checkpoint");
		const missingStoreHost = createFakeAgyHost(accountDir, () => "unreachable");
		try {
			// Scenario 1: usable saved checkpoint store on disk allows cooldown restoration across an oversized prefix,
			// while an oversized post-checkpoint followUp stays on SONNET.
			const run1 = h.fallback({
				model: AGY_CARBON,
				chains: [SONNET],
				settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
				respond: (model, { attempt, context }) => {
					if (sel(model) === AGY_CARBON) {
						if (attempt === 0) return runAgyStep(seedHost, accountDir, model, context);
						if (attempt === 1) return RATE_LIMITED;
						return runAgyStep(restoreHost, accountDir, model, context);
					}
					return { content: ["short-fallback-reply"] };
				},
			});
			await turn(run1.session, "Seed oversized turn with real saved checkpoint");
			// Close the live process so subsequent turns rely on the saved checkpoint store rather than an in-memory host.
			seedHost.close();

			await turn(run1.session, "Trigger fallback after checkpoint");
			expect(run1.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET]);

			// An oversized follow-up after the checkpoint still stays on SONNET.
			advance(60_000);
			await run1.session.followUp("z".repeat(REPLAY_TEXT_LIMIT + 5_000));
			await run1.session.waitForIdle();
			expect(run1.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET, SONNET]);

			// Scenario 2: a small follow-up with the saved checkpoint store intact restores AGY_CARBON and forks cleanly.
			const seedHost2 = createFakeAgyHost(accountDir, () => OVERSIZED_TEXT);
			try {
				const run2 = h.fallback({
					model: AGY_CARBON,
					chains: [SONNET],
					settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
					respond: (model, { attempt, context }) => {
						if (sel(model) === AGY_CARBON) {
							if (attempt === 0) return runAgyStep(seedHost2, accountDir, model, context);
							if (attempt === 1) return RATE_LIMITED;
							return runAgyStep(restoreHost, accountDir, model, context);
						}
						return { content: ["short-fallback-reply"] };
					},
				});
				await turn(run2.session, "Seed oversized turn with intact store");
				const seeded2 = lastAssistant(run2.session);
				seedHost2.close();

				await turn(run2.session, "Trigger fallback");
				expect(run2.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET]);

				advance(60_000);
				await run2.session.followUp("Small follow-up after intact checkpoint");
				await run2.session.waitForIdle();
				expect(run2.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET, AGY_CARBON]);
				expect(sel(run2.session.model!)).toBe(AGY_CARBON);
				expect(lastAssistant(run2.session).content).toEqual([{ type: "text", text: "restored-via-checkpoint" }]);

				// Scenario 3: once the native checkpoint store is swept/deleted, cooldown expiry stays on SONNET,
				// matching AgyHost.step()'s refusal when the missing store forces a full fresh replay.
				const seedHost3 = createFakeAgyHost(accountDir, () => OVERSIZED_TEXT);
				try {
					const run3 = h.fallback({
						model: AGY_CARBON,
						chains: [SONNET],
						settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
						respond: (model, { attempt, context }) => {
							if (sel(model) === AGY_CARBON) {
								if (attempt === 0) return runAgyStep(seedHost3, accountDir, model, context);
								if (attempt === 1) return RATE_LIMITED;
								return runAgyStep(missingStoreHost, accountDir, model, context);
							}
							return { content: ["short-fallback-reply"] };
						},
					});
					await turn(run3.session, "Seed oversized turn whose store will be swept");
					const seeded3 = lastAssistant(run3.session);
					if (seeded3.providerPayload?.type !== "antigravityCli") {
						throw new Error("Expected antigravityCli checkpoint payload");
					}
					const sweptId = seeded3.providerPayload.conversationId;
					seedHost3.close();
					await deleteConversation(accountDir, sweptId);

					await turn(run3.session, "Trigger fallback after sweep");
					expect(run3.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET]);

					advance(60_000);
					await run3.session.followUp("Small follow-up after checkpoint store was swept");
					await run3.session.waitForIdle();
					expect(run3.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET, SONNET]);
					expect(sel(run3.session.model!)).toBe(SONNET);

					// Proves AgyHost.step() itself fails on this missing-store transcript.
					const directResult = await runAgyStep(missingStoreHost, accountDir, bundled(AGY_CARBON), {
						messages: [
							{ role: "user", content: "Seed oversized turn whose store will be swept", timestamp: 0 },
							seeded3,
							{ role: "user", content: "Small follow-up", timestamp: 2 },
						],
					}).result();
					expect(directResult.stopReason).toBe("error");
					expect(directResult.errorMessage).toContain("above the 150000-byte limit");
				} finally {
					await seedHost3.dispose();
				}
				expect(seeded2.providerPayload?.type).toBe("antigravityCli");
			} finally {
				await seedHost2.dispose();
			}
		} finally {
			await seedHost.dispose();
			await restoreHost.dispose();
			await missingStoreHost.dispose();
			await agyRoot.remove();
		}
	});

	it("matches Agent.continue queue selection for non-assistant tails and one-at-a-time follow-up batches", async () => {
		const advance = frozenClock();

		// 1. With a non-assistant tail and empty steering, queuedOnly followUp still delivers the followUp,
		// so an oversized followUp must keep SONNET instead of checking the empty steering queue.
		const nonAssistantTailRun = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) return RATE_LIMITED;
					replayPrompt(context.messages);
					return { content: ["should-not-restore"] };
				}
				return { content: ["fallback-reply"] };
			},
		});
		await turn(nonAssistantTailRun.session, "Initial fallback turn");
		nonAssistantTailRun.session.agent.appendMessage({
			role: "user",
			content: [{ type: "text", text: "Trailing non-assistant context note" }],
			timestamp: Date.now(),
		});
		advance(60_000);
		await nonAssistantTailRun.session.followUp(OVERSIZED_TEXT);
		await nonAssistantTailRun.session.waitForIdle();
		expect(nonAssistantTailRun.requested).toEqual([AGY_CARBON, SONNET, SONNET]);
		expect(sel(nonAssistantTailRun.session.model!)).toBe(SONNET);

		// 2. Default one-at-a-time follow-up mode sends only the first queued submission in the next request:
		// a fitting first follow-up restores AGY_CARBON even when a later queued follow-up would push the combined queue past 150 KB.
		const batchedRun = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) return RATE_LIMITED;
					if (attempt === 1) {
						replayPrompt(context.messages);
						return { content: ["restored-first-followup"] };
					}
					return { content: ["served-second-followup"] };
				}
				return { content: ["x".repeat(10_000)] };
			},
		});
		await turn(batchedRun.session, "Trigger fallback");
		advance(60_000);
		await Promise.all([
			batchedRun.session.followUp("a".repeat(50_000)),
			batchedRun.session.followUp("b".repeat(110_000)),
		]);
		await batchedRun.session.waitForIdle();
		expect(batchedRun.requested).toEqual([AGY_CARBON, SONNET, AGY_CARBON, AGY_CARBON]);
		expect(sel(batchedRun.session.model!)).toBe(AGY_CARBON);
	});

	it("skips an antigravity-acp fallback candidate whose replay would exceed REPLAY_TEXT_LIMIT", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			chains: [AGY_CARBON, GPT4O],
			settings: { "retry.maxRetries": 1 },
			respond: {
				[SONNET]: [RATE_LIMITED],
				[AGY_CARBON]: [{ throw: "should not be selected for oversized replay" }],
				[GPT4O]: [{ content: ["recovered on fitting fallback"] }],
			},
		});

		await turn(session, OVERSIZED_TEXT);

		expect(requested).toEqual([SONNET, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it("checks incoming prompt size during pre-prompt context promotion and promotes an advisor independently of an oversized primary transcript", async () => {
		const primaryPromoModel = await usePromotionRegistry(h, 15_000);

		// 1. Primary pre-prompt promotion: seeded history (~130 KB) fits REPLAY_TEXT_LIMIT alone, while the triggering
		// prompt (~32 KB) pushes tokens past MINI's 15K window AND replay bytes past 150 KB -> pre-prompt maintenance
		// must compact on MINI instead of promoting to AGY_CARBON.
		const miniModel = primaryPromoModel(MINI);
		const seededMessages = [
			{ role: "user" as const, content: [{ type: "text" as const, text: "Seed 130 KB history" }], timestamp: 1 },
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "h".repeat(130_000) }],
				api: miniModel.api,
				provider: miniModel.provider,
				model: miniModel.id,
				usage: {
					input: 10,
					output: 8_200,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 8_210,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: 2,
			},
			{ role: "user" as const, content: [{ type: "text" as const, text: "Recent tail" }], timestamp: 3 },
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "Tail reply." }],
				api: miniModel.api,
				provider: miniModel.provider,
				model: miniModel.id,
				usage: {
					input: 8_220,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 8_230,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: 4,
			},
		];
		const seededSm = SessionManager.inMemory();
		for (const msg of seededMessages) seededSm.appendMessage(msg);
		let primaryCompactions = 0;
		const primaryPromo = h.fallback({
			model: miniModel,
			settings: {
				"contextPromotion.enabled": true,
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.reserveTokens": 2_000,
				"compaction.keepRecentTokens": 100,
			},
			agent: { state: { messages: seededMessages } },
			session: {
				sessionManager: seededSm,
				sideStreamFn: model => {
					primaryCompactions++;
					return textStream(model, "Compacted primary summary.");
				},
			},
			respond: model => {
				if (sel(model) === AGY_CARBON) return { throw: "must not promote into oversized antigravity replay" };
				return { content: [`served:${sel(model)}`] };
			},
		});

		await turn(primaryPromo.session, "p ".repeat(16_000));
		expect(primaryCompactions).toBeGreaterThan(0);
		expect(primaryPromo.requested).toEqual([MINI]);
		expect(sel(primaryPromo.session.model!)).toBe(MINI);

		// Control: on the same 130 KB seeded history, a fitting prompt (~6 KB) promotes MINI -> AGY_CARBON without compacting.
		const controlSm = SessionManager.inMemory();
		for (const msg of seededMessages) controlSm.appendMessage(msg);
		let controlCompactions = 0;
		const controlPromo = h.fallback({
			model: miniModel,
			settings: {
				"contextPromotion.enabled": true,
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["soft"],
				"compaction.reserveTokens": 2_000,
				"compaction.keepRecentTokens": 100,
			},
			agent: { state: { messages: seededMessages } },
			session: {
				sessionManager: controlSm,
				sideStreamFn: model => {
					controlCompactions++;
					return textStream(model, "Unused summary.");
				},
			},
			respond: (model, { context }) => {
				if (sel(model) === AGY_CARBON) replayPrompt(context.messages);
				return { content: [`promoted:${sel(model)}`] };
			},
		});
		await turn(controlPromo.session, "p ".repeat(3_000));
		expect(controlCompactions).toBe(0);
		expect(controlPromo.requested).toEqual([AGY_CARBON]);
		expect(sel(controlPromo.session.model!)).toBe(AGY_CARBON);

		await usePromotionRegistry(h, 12_000);
		// 2. Advisor promotion independence: primary transcript already exceeds 150 KB on SONNET before the advisor is
		// enabled, while the advisor's own transcript (~60 KB < 150 KB, >12K tokens) fits AGY_CARBON -> promotes cleanly.
		const advisorIndependent = scriptedAgent(bundled(MINI), (model, { context }): Reply => {
			if (sel(model) === AGY_CARBON) replayPrompt(context.messages);
			return { content: [`advisor:${sel(model)}`] };
		});
		const runIndependent = h.fallback({
			model: SONNET,
			roles: { advisor: MINI },
			settings: {
				"advisor.syncBacklog": "1",
				"advisor.evictStaleResults": false,
				"contextPromotion.enabled": true,
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.reserveTokens": 2_000,
			},
			session: {
				advisorStreamFn: advisorIndependent.agent.streamFn,
			},
			respond: {
				[SONNET]: [{ content: ["p".repeat(REPLAY_TEXT_LIMIT + 15_000)] }, { content: [" word".repeat(2_000)] }],
			},
		});
		await turn(runIndependent.session, "Primary accumulates >150 KB before advisor starts");
		runIndependent.session.setAdvisorEnabled(true);
		runIndependent.session.getAdvisorAgent()!.state.messages.push({
			role: "user",
			content: [{ type: "text", text: " word".repeat(10_500) }],
			timestamp: Date.now(),
		});
		await turn(runIndependent.session, "Turn reviewed by advisor whose own transcript fits 150 KB");
		expect(await runIndependent.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(sel(runIndependent.session.getAdvisorAgent()!.requireModel())).toBe(AGY_CARBON);
		expect(advisorIndependent.requested).toEqual([AGY_CARBON]);

		// 3. Advisor pre-turn promotion includes the incoming review delta: advisor history after turn 1 (~115 KB, ~30K tokens)
		// fits both 150 KB and MINI's 32K-token threshold (0.8 * 40K); turn 2's incoming review delta (~40 KB, ~10K tokens)
		// crosses both 32K tokens and 150 KB -> advisor refuses promotion to AGY_CARBON and stays on MINI, whereas a
		// smaller turn 2 delta (~12 KB, ~3K tokens) on the same setup promotes MINI -> AGY_CARBON.
		await usePromotionRegistry(h, 36_000);
		const advisorPreTurn = scriptedAgent(bundled(MINI), (model): Reply => {
			if (sel(model) === AGY_CARBON) return { throw: "must not promote advisor into oversized replay" };
			return { content: [`advisor:${sel(model)}`] };
		});
		const runAdvisorPreTurn = h.fallback({
			model: SONNET,
			roles: { advisor: MINI },
			settings: {
				"advisor.syncBacklog": "1",
				"advisor.evictStaleResults": false,
				"contextPromotion.enabled": true,
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.reserveTokens": 2_000,
			},
			session: {
				advisorStreamFn: advisorPreTurn.agent.streamFn,
			},
			respond: {
				[SONNET]: [{ content: ["h".repeat(115_000)] }, { content: ["d".repeat(40_000)] }],
			},
		});
		runAdvisorPreTurn.session.setAdvisorEnabled(true);
		await turn(runAdvisorPreTurn.session, "First turn leaves advisor history at ~115 KB under 32K tokens");
		expect(await runAdvisorPreTurn.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(sel(runAdvisorPreTurn.session.getAdvisorAgent()!.requireModel())).toBe(MINI);

		await turn(runAdvisorPreTurn.session, "Second turn delta pushes advisor past both 32K tokens and 150 KB");
		expect(await runAdvisorPreTurn.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(sel(runAdvisorPreTurn.session.getAdvisorAgent()!.requireModel())).toBe(MINI);
		expect(advisorPreTurn.requested).not.toContain(AGY_CARBON);

		// Control: when turn 2's delta crosses 32K tokens while keeping total advisor replay under 150 KB, it promotes.
		const advisorPreTurnFit = scriptedAgent(bundled(MINI), (model, { context }): Reply => {
			if (sel(model) === AGY_CARBON) replayPrompt(context.messages);
			return { content: [`advisor:${sel(model)}`] };
		});
		const runAdvisorPreTurnFit = h.fallback({
			model: SONNET,
			roles: { advisor: MINI },
			settings: {
				"advisor.syncBacklog": "1",
				"advisor.evictStaleResults": false,
				"contextPromotion.enabled": true,
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.reserveTokens": 2_000,
			},
			session: {
				advisorStreamFn: advisorPreTurnFit.agent.streamFn,
			},
			respond: {
				[SONNET]: [{ content: ["h".repeat(115_000)] }, { content: ["d".repeat(16_000)] }],
			},
		});
		runAdvisorPreTurnFit.session.setAdvisorEnabled(true);
		await turn(runAdvisorPreTurnFit.session, "First turn leaves advisor history at ~115 KB under 32K tokens");
		expect(await runAdvisorPreTurnFit.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(sel(runAdvisorPreTurnFit.session.getAdvisorAgent()!.requireModel())).toBe(MINI);

		await turn(runAdvisorPreTurnFit.session, "Second turn delta crosses 32K tokens while fitting 150 KB");
		expect(await runAdvisorPreTurnFit.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(sel(runAdvisorPreTurnFit.session.getAdvisorAgent()!.requireModel())).toBe(AGY_CARBON);
		expect(advisorPreTurnFit.requested).toEqual([MINI, AGY_CARBON]);
	});

	it("keeps an advisor on its fallback past cooldown and skips antigravity-acp advisor fallbacks when replay exceeds REPLAY_TEXT_LIMIT", async () => {
		const advance = frozenClock();
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const quota1s =
			"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";
		const readSchema = type({ bytes: type("number") });
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read payload",
			parameters: readSchema,
			async execute(_id, rawParams) {
				const params = readSchema.assert(rawParams);
				advance(2_000);
				return { content: [{ type: "text", text: "r".repeat(params.bytes) }], details: params };
			},
		};
		const advisor = scriptedAgent(bundled(AGY_CARBON), (model, { attempt }): Reply => {
			if (sel(model) === AGY_CARBON && attempt === 0) return { throw: quota1s };
			if (sel(model) === SONNET && attempt === 0) {
				return {
					content: [
						{ type: "toolCall", id: "adv-r1", name: "read", arguments: { bytes: REPLAY_TEXT_LIMIT + 5_000 } },
					],
				};
			}
			return { content: [`advisor:${sel(model)}`] };
		});
		const run = h.fallback({
			model: MINI,
			chains: { advisor: [SONNET] },
			roles: { advisor: `${AGY_CARBON}:high` },
			settings: { "advisor.syncBacklog": "1", "retry.fallbackRevertPolicy": "cooldown-expiry" },
			session: {
				advisorStreamFn: advisor.agent.streamFn,
				advisorTools: fixedAdvisorTools(readTool),
			},
		});
		run.session.setAdvisorEnabled(true);

		await turn(run.session, "First primary turn triggers advisor fallback and oversized advisor tool result");
		expect(await run.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		advance(5_000);
		await turn(run.session, "Second primary turn runs after advisor cooldown expired");
		expect(await run.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor.requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET]);
		expect(sel(run.session.getAdvisorAgent()!.requireModel())).toBe(SONNET);

		// Also verify advisor fallback selection skips an antigravity-acp candidate on an oversized history.
		const advisor2 = scriptedAgent(bundled(SONNET), (model, { attempt }): Reply => {
			if (sel(model) === SONNET && attempt === 0) {
				return {
					content: [
						{ type: "toolCall", id: "adv2-r1", name: "read", arguments: { bytes: REPLAY_TEXT_LIMIT + 5_000 } },
					],
				};
			}
			if (sel(model) === SONNET && attempt === 2) return { throw: quota1s };
			if (sel(model) === AGY_CARBON) return { throw: "should not select antigravity-acp advisor fallback" };
			return { content: [`advisor2:${sel(model)}`] };
		});
		const run2 = h.fallback({
			model: MINI,
			chains: { advisor: [AGY_CARBON, GPT4O] },
			roles: { advisor: SONNET },
			settings: { "advisor.syncBacklog": "1" },
			session: {
				advisorStreamFn: advisor2.agent.streamFn,
				advisorTools: fixedAdvisorTools(readTool),
			},
		});
		run2.session.setAdvisorEnabled(true);

		await turn(run2.session, "Grow advisor history past REPLAY_TEXT_LIMIT");
		expect(await run2.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		await turn(run2.session, "Trigger advisor fallback on oversized advisor history");
		expect(await run2.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor2.requested).toEqual([SONNET, SONNET, SONNET, GPT4O]);
		expect(sel(run2.session.getAdvisorAgent()!.requireModel())).toBe(GPT4O);
	});
});
