import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { compact, prepareCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, createAssistantMessageEventStream, type Message } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { reportPromptResult, RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions, initializeRunnerForTest } from "./helpers/sdk-bare-session";
import { archiveResult, latestArchive } from "./helpers/t-agent-session-6";

const provider = "provider-recovery-test";
const api = "provider-recovery-test-api";
const primary = "primary";
const larger = "larger";
const fallback = "fallback";
const rejectedPrompt = "Continue the work";
const followUp = "Queued independent work";
const seedError = (steps: number) =>
	`Rebuilding this conversation would require ${steps} hidden seed steps, exceeding the configured limit of 6.`;

function providerFailures(messages: readonly AgentMessage[]) {
	return messages.filter(message => message.role === "assistant" && message.stopReason === "error");
}

async function expectPersistedFailure(sessionManager: SessionManager, steps: number) {
	const file = sessionManager.getSessionFile()!;
	const entries = Bun.JSONL.parse(await Bun.file(file).text());
	expect(entries).toContainEqual(
		expect.objectContaining({
			type: "message",
			message: expect.objectContaining({
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: seedError(steps),
			}),
		}),
	);
}

function text(message: Message): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("");
}

describe("SDK provider-directed recovery", () => {
	const cleanup: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		for (const dispose of cleanup.splice(0).reverse()) await dispose();
		vi.restoreAllMocks();
	});

	async function create(
		options: {
			replies?: readonly (number | "hard-error" | "success")[];
			beforeReply?: (session: AgentSession, call: number) => void | Promise<void>;
			stopHook?: "continue" | "block";
			compaction?: boolean;
			history?: boolean;
			activeGoal?: boolean;
			keepRecentTokens?: number;
			staleArchive?: boolean;
			errorText?: string;
		} = {},
	) {
		const dir = TempDir.createSync("omp-provider-recovery-");
		cleanup.push(() => dir.remove());
		const auth = createInMemoryAuthStorage();
		cleanup.push(() => auth.close());
		const modelRegistry = new ModelRegistry(auth, path.join(dir.path(), "models.json"));
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const settings = Settings.isolated({
			"compaction.enabled": options.compaction ?? true,
			"compaction.asyncEnabled": false,
			"compaction.autoContinue": true,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": options.keepRecentTokens ?? 128,
			...(options.staleArchive ? { "compaction.thresholdTokens": 24_000 } : {}),
			"contextPromotion.enabled": true,
			"retry.enabled": true,
			"retry.fallbackOn": "any",
			"retry.baseDelayMs": 1,
			"retry.fallbackRevertPolicy": "cooldown-expiry",
			"retry.fallbackChains": { default: [`${provider}/${fallback}`] },
			"todo.enabled": false,
			"features.unexpectedStopDetection": "none",
		});
		settings.setModelRole("default", `${provider}/${primary}`);
		const requests: Array<{ model: string; messages: string[] }> = [];
		const stopErrors: string[] = [];
		const compactions: string[] = [];
		const notices: string[] = [];
		const extension: ExtensionFactory = pi => {
			pi.registerProvider(provider, {
				baseUrl: "https://provider-recovery.invalid",
				apiKey: "test-key",
				api,
				models: [primary, larger, fallback].map(id => ({
					id,
					name: id,
					reasoning: false,
					input: options.staleArchive ? ["text", "image"] : ["text"],
					contextWindow: id === primary ? 128_000 : 256_000,
					maxTokens: 4096,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				})),
				streamSimple: (model, context) => {
					const call = requests.length;
					requests.push({
						model: model.id,
						messages: context.messages.map(text),
					});
					const stream = createAssistantMessageEventStream();
					const message: AssistantMessage = {
						...createAssistantMessage("Done."),
						api,
						provider,
						model: model.id,
					};
					void Promise.resolve(options.beforeReply?.(session, call)).then(() => {
						const reply = options.replies?.[call];
						if (typeof reply === "number" || reply === "hard-error") {
							message.content =
								typeof reply === "number" && options.errorText
									? [{ type: "text", text: options.errorText }]
									: [];
							message.stopReason = "error";
							message.errorMessage =
								typeof reply === "number" ? seedError(reply) : "The endpoint rejected the request.";
							if (typeof reply === "number") message.errorRequiresCompaction = true;
							stream.push({ type: "error", reason: "error", error: message });
						} else {
							stream.push({ type: "start", partial: message });
							stream.push({ type: "done", reason: "stop", message });
						}
					});
					return stream;
				},
			});
			pi.on("session_before_compact", event => ({
				compaction: {
					summary: "The prior conversation is summarized here.",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
			pi.on("auto_compaction_start", event => {
				compactions.push(event.reason);
			});
			pi.on("session_stop", event => {
				const last = event.last_assistant_message;
				const error = last?.role === "assistant" ? last.errorMessage : undefined;
				if (!error) return;
				stopErrors.push(error);
				if (options.stopHook === "continue") return { continue: true, additionalContext: "Keep going" };
				if (options.stopHook === "block") return { decision: "block", reason: "Must continue" };
			});
		};
		if (options.history) {
			for (let turn = 0; turn < 3; turn++) {
				sessionManager.appendMessage({
					role: "user",
					timestamp: 2 * turn + 1,
					content: turn < 2 ? "Old work. ".repeat(1_000) : "Question about the latest task",
				});
				sessionManager.appendMessage({
					...createAssistantMessage("Previous answer"),
					api,
					provider,
					model: primary,
					timestamp: 2 * turn + 2,
				});
			}
		}
		if (options.staleArchive) {
			const userId = sessionManager.appendMessage({ role: "user", content: "Previous task", timestamp: 1 });
			const archive = archiveResult(userId, 80);
			sessionManager.appendCompaction(archive.summary, archive.shortSummary, userId, archive.tokensBefore, {
				method: "snapcompact",
				preserveData: {
					snapcompact: {
						...archive.preserveData.snapcompact,
						text: "¶user: Archived task.\n¶ai: Archived answer.",
					},
				},
			});
			vi.spyOn(snapcompact, "compact").mockResolvedValue(archiveResult(userId, 1));
		}
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry,
			sessionManager,
			settings,
			extensions: [extension],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: [],
		});
		cleanup.push(
			() => modelRegistry.clearSourceRegistrations("<inline-0>"),
			() => session.dispose(),
		);
		initializeRunnerForTest(session.extensionRunner);
		session.agent.setModel({ ...session.model!, contextPromotionTarget: `${provider}/${larger}` });
		if (options.staleArchive) {
			// Leave the archive in place before dispatch. A stateful provider can consider
			// it warm at preflight, then reject the request when a cold rebuild is needed.
			session.providerSessionState.set(provider, { close() {}, managesServerContext: () => true });
		}
		if (options.activeGoal) {
			const now = Date.now();
			session.setGoalModeState({
				enabled: true,
				mode: "active",
				goal: {
					id: "provider-recovery",
					objective: "Finish the task",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
		}
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "warning" && event.source === "compaction") {
				notices.push(event.message);
			}
		});
		return { session, sessionManager, modelRegistry, requests, stopErrors, compactions, notices };
	}

	it("recovers an exact 429-step rejection on the same model without promotion or transport retry", async () => {
		const { session, requests, compactions } = await create({ replies: [429], history: true });
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow"]);
		expect(requests.map(request => request.model)).toEqual([primary, primary]);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	it("keeps a real fallback selected when the primary's cooldown expires during compaction recovery", async () => {
		const realNow = Date.now.bind(Date);
		let wallClockOffset = 0;
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + wallClockOffset);
		const selector = `${provider}/${primary}`;
		const { session, modelRegistry, requests, compactions } = await create({
			replies: ["hard-error", 429],
			history: true,
			beforeReply: (_session, call) => {
				if (call !== 1) return;
				expect(modelRegistry.isSelectorSuppressed(selector)).toBe(true);
				wallClockOffset = 60 * 60 * 1000;
				expect(modelRegistry.isSelectorSuppressed(selector)).toBe(false);
			},
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow"]);
		expect(requests.map(request => request.model)).toEqual([primary, fallback, fallback]);
		await session.prompt("Start a fresh task");
		expect(requests.at(-1)?.model).toBe(primary);
	});

	it.each([
		{ stopHook: "continue", activeGoal: false },
		{ stopHook: "block", activeGoal: false },
		{ stopHook: "continue", activeGoal: true },
	] as const)("caps at two attempts ($stopHook hook, goal: $activeGoal)", async ({ stopHook, activeGoal }) => {
		const { session, sessionManager, requests, stopErrors, compactions, notices } = await create({
			replies: [429, 500, 503],
			history: true,
			keepRecentTokens: 512,
			stopHook,
			activeGoal,
			// Input steered during the first attempt stays in the same recovery budget.
			// It leaves history for the second compaction to reclaim.
			beforeReply: (session, call) =>
				call === 0 ? session.steer("Add this clarification. ".repeat(200)) : undefined,
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow", "overflow"]);
		expect(requests.map(request => request.model)).toEqual([primary, primary, primary]);
		expect(session.getLastAssistantMessage()?.errorMessage).toBe(seedError(503));
		await expectPersistedFailure(sessionManager, 503);
		expect(providerFailures(session.agent.state.messages)).toEqual([]);
		expect(stopErrors).toEqual([]);
		expect(notices).toEqual([expect.stringContaining("2 attempts")]);
	});

	it("caps at two attempts even when errorRequiresCompaction carries text content", async () => {
		const errorText = "Cold rebuild exceeded step limit; compact history before retrying.";
		const { session, sessionManager, requests, compactions, notices } = await create({
			replies: [429, 500, 503],
			history: true,
			keepRecentTokens: 512,
			errorText,
			beforeReply: (session, call) =>
				call === 0 ? session.steer("Add this clarification. ".repeat(200)) : undefined,
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow", "overflow"]);
		expect(requests.map(request => request.model)).toEqual([primary, primary, primary]);
		expect(session.getLastAssistantMessage()?.errorMessage).toBe(seedError(503));
		expect(notices).toEqual([expect.stringContaining("2 attempts")]);

		// Reopening from JSONL keeps the diagnostic visible in the transcript,
		// while excluding the rejected turn from model-facing context and `/compact` summaries.
		const reopened = await SessionManager.open(sessionManager.getSessionFile()!);
		const reopenedTranscript = reopened.buildSessionContext({ transcript: true });
		expect(providerFailures(reopenedTranscript.messages)).toContainEqual(
			expect.objectContaining({
				errorMessage: seedError(503),
				errorRequiresCompaction: true,
				content: [{ type: "text", text: errorText }],
			}),
		);
		const reopenedModelContext = reopened.buildSessionContext();
		expect(providerFailures(reopenedModelContext.messages)).toEqual([]);

		// Real compaction preparation and summary serialization must also exclude the diagnostic,
		// whether it sits in the summarized history or the kept tail.
		reopened.appendMessage({
			role: "user",
			content: "Proceed after reading the terminal notice.",
			timestamp: Date.now(),
		});
		const preparation = prepareCompaction(reopened.getBranch(), {
			enabled: true,
			reserveTokens: 128,
			keepRecentTokens: 16,
		});
		expect(preparation).toBeDefined();
		const summaryPrompts: string[] = [];
		await compact(preparation!, session.model!, "test-key", undefined, undefined, {
			oneshotRetry: false,
			completeImpl: async (model, ctx) => {
				summaryPrompts.push(ctx.messages.map(text).join("\n"));
				return { ...createAssistantMessage("Clean summary."), api, provider, model: model.id };
			},
		});
		expect(summaryPrompts).toHaveLength(2);
		expect(summaryPrompts[0]).toContain("Add this clarification.");
		expect(summaryPrompts[1]).toContain("Proceed after reading the terminal notice.");
		for (const prompt of summaryPrompts) {
			expect(prompt).not.toContain(errorText);
			expect(prompt).not.toContain(seedError(503));
		}
	});

	it.each([
		{ activeGoal: false, compaction: true },
		{ activeGoal: true, compaction: true },
		{ activeGoal: false, compaction: false },
		{ activeGoal: true, compaction: false },
	])("persists the rejection (compaction: $compaction, goal: $activeGoal)", async ({ activeGoal, compaction }) => {
		const { session, sessionManager, requests, compactions, notices, stopErrors } = await create({
			replies: [500],
			activeGoal,
			compaction,
			keepRecentTokens: 8_000,
			stopHook: "continue",
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(compaction ? ["overflow"] : []);
		expect(requests.map(request => request.model)).toEqual([primary]);
		expect(session.getLastAssistantMessage()?.errorMessage).toBe(seedError(500));
		await expectPersistedFailure(sessionManager, 500);
		expect(providerFailures(session.agent.state.messages)).toEqual([]);
		expect(stopErrors).toEqual([]);
		expect(notices).toHaveLength(1);
	});

	it("stops after frame rescue rewrites history without a genuine retry or a waiting follow-up", async () => {
		const { session, sessionManager, requests, compactions, notices, stopErrors } = await create({
			replies: [429],
			staleArchive: true,
			stopHook: "continue",
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow"]);
		expect(latestArchive(session)?.frames).toHaveLength(1);
		expect(requests.map(request => request.model)).toEqual([primary]);
		expect(session.getLastAssistantMessage()?.errorMessage).toBe(seedError(429));
		await expectPersistedFailure(sessionManager, 429);
		expect(providerFailures(session.agent.state.messages)).toEqual([]);
		expect(stopErrors).toEqual([]);
		expect(notices).toHaveLength(1);
	});

	it("drains a waiting follow-up after no-progress recovery without replaying the rejected prompt", async () => {
		const { session, sessionManager, requests, compactions, notices, stopErrors } = await create({
			replies: [429],
			stopHook: "continue",
			beforeReply: (session, call) => (call === 0 ? session.followUp(followUp) : undefined),
		});
		const continueCall = vi.spyOn(session.agent, "continue");
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();

		expect(compactions).toEqual(["overflow"]);
		expect(requests.map(request => request.model)).toEqual([primary, primary]);
		expect(requests[0].messages.at(-1)).toContain(rejectedPrompt);
		expect(requests[1].messages.at(-1)).toContain(followUp);
		expect(continueCall.mock.calls.map(([, options]) => options?.queuedOnly)).toEqual([true]);
		await expectPersistedFailure(sessionManager, 429);
		expect(providerFailures(session.agent.state.messages)).toEqual([]);
		expect(stopErrors).toEqual([]);
		expect(notices).toHaveLength(1);
	});

	it.each([
		{ submit: "prompt", outcome: "cap" },
		{ submit: "followUp", outcome: "cap" },
		{ submit: "followUp", outcome: "success" },
	] as const)("gives a new $submit both attempts after $outcome", async ({ submit, outcome }) => {
		const capped = outcome === "cap";
		const firstReplies = capped ? ([429, 500, 503] as const) : ([429, "success"] as const);
		const { session, requests, compactions, notices } = await create({
			replies: [...firstReplies, 429, 500],
			history: true,
			keepRecentTokens: 512,
			beforeReply: (session, call) =>
				(capped && call === 0) || call === firstReplies.length
					? session.steer("Add this clarification. ".repeat(200))
					: undefined,
		});
		await session.prompt(rejectedPrompt);
		await session.waitForIdle();
		expect(requests).toHaveLength(capped ? 3 : 2);
		expect(notices).toEqual(capped ? [expect.stringContaining("2 attempts")] : []);

		await session[submit]("Start different work with these requirements. ".repeat(150));
		await session.waitForIdle();

		expect(compactions).toEqual(Array.from({ length: capped ? 4 : 3 }, () => "overflow"));
		expect(requests.map(request => request.model)).toEqual(Array.from({ length: capped ? 6 : 5 }, () => primary));
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		expect(notices).toHaveLength(capped ? 1 : 0);
	});

	it.each([429, 500])("reports an RPC terminal %i-step rejection as non-retryable", async steps => {
		const { session } = await create({ replies: [steps], compaction: false });
		const reported = Promise.withResolvers<RpcPromptResultFrame>();
		const results = new RpcPromptResults(session, reported.resolve);
		cleanup.push(session.subscribe(event => results.observe(event)));
		reportPromptResult({
			ticket: results.begin("provider-recovery"),
			prompt: session.prompt(rejectedPrompt),
			results,
			onError: reported.reject,
		});
		const frame = await withTimeout(reported.promise, 2000, "Missing RPC prompt result");
		expect(frame).toMatchObject({
			status: "error",
			agentInvoked: true,
			error: { message: seedError(steps), provider, model: primary, retryable: false },
		});
	});
});
