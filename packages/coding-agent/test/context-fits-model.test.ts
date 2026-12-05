/**
 * Contract: `SessionMaintenance.contextFitsModel(model)` judges the request `model` itself would receive.
 * Native Responses reasoning replays only to its producing model while its session replays native history,
 * so a different retry candidate is not charged the active model's replayed reasoning. Images likewise: a
 * candidate whose requests carry text in place of each image is not charged the pixels the active model's
 * request carried. The status count is the active model's figure, so it judges only the active model, and
 * only when that model produced the usage it anchors on; any other candidate is judged by its own count,
 * including the native content its request replays.
 */
import { describe, expect, it } from "bun:test";
import { Agent, type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const active = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
// Same encoding, another model: it gets the turns re-encoded without their reasoning.
const candidate: Model<"openai-codex-responses"> = {
	...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6-sol"),
	contextWindow: 2_000,
};
const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };

function responsesTurn(producer: Model, text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: producer.api,
		provider: producer.provider,
		model: producer.id,
		providerPayload: {
			type: "openaiResponsesHistory",
			provider: producer.provider,
			dt: true,
			items: [reasoningItem, { type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
		},
		usage: {
			input: 0,
			output: 6_000,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 6_000,
			reasoningTokens: 5_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

const codexTurn = (text: string, timestamp: number) => responsesTurn(active, text, timestamp);

/**
 * A context window whose fit budget is at least `budgetTokens`: a window this
 * size reserves 15% of itself, more than the configured 200 tokens.
 */
function windowFor(budgetTokens: number): number {
	return Math.ceil(budgetTokens / 0.85);
}

/**
 * Maintenance over `messages`; `usageTokens` adds provider usage anchored to the active model's last request.
 * `activeModel` defaults to the Codex model; `imagePlaceholder` is the agent's image policy (none: every
 * request carries its images).
 */
function maintenance(
	messages: AgentMessage[],
	options: {
		usageTokens?: number;
		providerSessionState?: Map<string, ProviderSessionState>;
		sessionManager?: SessionManager;
		activeModel?: Model;
		imagePlaceholder?: (model: Model) => string | undefined;
	} = {},
): SessionMaintenance {
	const activeModel = options.activeModel ?? active;
	const agent = new Agent({
		initialState: { model: activeModel, systemPrompt: [], tools: [], messages },
		imagePlaceholder: options.imagePlaceholder,
	});
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const host = {
		agent,
		settings: Settings.isolated({ "compaction.reserveTokens": 200 }),
		model: () => activeModel,
		messages: () => agent.state.messages,
		nonMessageTokenSource: () => ({}),
		providerSessionState: options.providerSessionState,
		sessionManager,
		buildDisplaySessionContext: (model: Model = activeModel) => sessionManager.buildSessionContext({ model }),
		getContextUsage: ({ contextWindow }: { contextWindow: number }) =>
			options.usageTokens === undefined
				? undefined
				: { tokens: options.usageTokens, contextWindow, percent: (options.usageTokens / contextWindow) * 100 },
	} as unknown as SessionMaintenanceHost;
	return new SessionMaintenance(host);
}

const user = (content: string, timestamp = 0) => ({ role: "user" as const, content, timestamp });
const smallActive = { ...active, contextWindow: 2_000 };
const claude = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };

/** A session holding a remote compaction kept at the entry `beforeKept` returns. */
function remoteCompacted(beforeKept: (sessionManager: SessionManager) => string): SessionManager {
	const sessionManager = SessionManager.inMemory();
	const keptId = beforeKept(sessionManager);
	const compactionItem = { type: "compaction", encrypted_content: "native-state" };
	sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
		preserveData: {
			openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
		},
	});
	return sessionManager;
}

const unreported: AssistantMessage = {
	...codexTurn("Important conclusion.", 1),
	content: [
		{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
		{ type: "text", text: "Important conclusion." },
	],
};
delete unreported.usage.reasoningTokens;

describe("SessionMaintenance.contextFitsModel", () => {
	it("fits a candidate whose request drops the active model's replayed reasoning", () => {
		const turn = codexTurn("Important conclusion.", 1);
		expect(convertCodexResponsesMessages(candidate, { messages: [turn] }).some(i => i.type === "reasoning")).toBe(
			false,
		);
		expect(maintenance([turn]).contextFitsModel(candidate)).toBe(true);
		// Control: the producing model replays the 5,000 reasoning tokens, so the same window cannot hold them.
		expect(maintenance([turn]).contextFitsModel(smallActive)).toBe(false);
	});

	it.each([
		[
			"judges a candidate by its own count, not the usage that carried the active model's replayed reasoning",
			codexTurn("Important conclusion.", 1),
		],
		["judges a candidate by its own count when the active model's replay reported no reasoning tokens", unreported],
	])("%s", (_label, turn) => {
		// The active model's last prompt replayed the turn's ~5,000 reasoning tokens.
		const retained = [user("Question?"), turn, user("And then?", 2)];
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(retained, { usageTokens: 5_100 }).contextFitsModel(smallActive)).toBe(false);
	});

	it("does not charge a candidate whose cold session rebuilds its own reasoning out of the request", () => {
		const copilot = { ...getBundledModel<"openai-responses">("github-copilot", "gpt-5.2"), contextWindow: 2_000 };
		const turn = responsesTurn(copilot, "Important conclusion.", 1);
		// A connection-bound host starts cold until its first response; a warm one replays the reasoning.
		expect(maintenance([turn], { providerSessionState: new Map() }).contextFitsModel(copilot)).toBe(true);
		expect(maintenance([turn]).contextFitsModel(copilot)).toBe(false);
	});

	it("takes a failed turn off the candidate's floor at the candidate's own count", () => {
		// 1,900 tokens of retained text (bytes/4) overflow the candidate's 1,800-token budget either way.
		const failed = codexTurn("Partial answer.", 1);
		expect(maintenance([user("x".repeat(7_600)), failed]).contextFitsModel(candidate, failed)).toBe(false);
	});

	it("judges a candidate that cannot replay a remote compaction on the history behind it", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("x".repeat(16_000)));
			return sm.appendMessage(codexTurn("Compacted answer.", 1));
		});
		sessionManager.appendMessage(user("After compaction.", 2));
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		// The codex candidate replays the payload; Claude reads the ~4,000-token history behind it.
		expect(maintenance(live, { sessionManager }).contextFitsModel(candidate)).toBe(true);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
	});

	it("drops only the failed turn from a candidate's rebuilt history, not an earlier reply sharing its millisecond", () => {
		const sessionManager = remoteCompacted(sm => {
			sm.appendMessage(user("Question?"));
			// ~4,000 tokens of earlier reply, stamped the same millisecond as the failed turn.
			sm.appendMessage(responsesTurn(active, "x".repeat(16_000), 5));
			return sm.appendMessage(user("And then?", 6));
		});
		const failed: AssistantMessage = { ...responsesTurn(active, "Partial answer.", 5), stopReason: "error" };
		sessionManager.appendMessage(failed);
		// The failed turn is live in the agent; the rebuilt context leaves a trailing error turn out.
		const live = [...sessionManager.buildSessionContext({ model: active }).messages, failed];
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude)).toBe(false);
		expect(maintenance(live, { sessionManager }).contextFitsModel(claude, failed)).toBe(false);
	});

	it("counts the snapcompact archive behind a remote compaction as the text a reader of text in place of frames gets", () => {
		// DeepSeek V4.1 Flash cannot replay the remote compaction, so it reads the older archive, as text
		// (catalog `snapcompact-text-archive`).
		const deepseek = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash"), contextWindow: 60_000 };
		const sessionManager = SessionManager.inMemory();
		const archivedId = sessionManager.appendMessage(user("Archived turn."));
		// ~33,000 tokens of kept source behind one frame; the reader takes 60% of its threshold of it.
		const text = "archived history line\n".repeat(6_000);
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		sessionManager.appendCompaction("Archived onto frames.", undefined, archivedId, 40_000, {
			method: "snapcompact",
			preserveData: {
				snapcompact: {
					frames: [frame],
					text,
					textHead: text.slice(0, 100),
					textTail: text.slice(-100),
					totalChars: 216,
					truncatedChars: 0,
				},
			},
		});
		// ~25,000 tokens the remote compaction summarized and the archive's readers still read.
		sessionManager.appendMessage(user("y".repeat(100_000), 1));
		const keptId = sessionManager.appendMessage(user("Kept question.", 2));
		const compactionItem = { type: "compaction", encrypted_content: "native-state" };
		sessionManager.appendCompaction("Remote compaction placeholder", undefined, keptId, 4_000, {
			preserveData: {
				openaiRemoteCompaction: { provider: active.provider, replacementHistory: [compactionItem], compactionItem },
			},
		});
		const live = sessionManager.buildSessionContext({ model: active }).messages;
		expect(maintenance(live, { sessionManager }).contextFitsModel(deepseek)).toBe(false);
		// Control: a reader of the frames fits the same window.
		expect(maintenance(live, { sessionManager }).contextFitsModel({ ...claude, contextWindow: 60_000 })).toBe(true);
	});

	it("does not charge a text-only candidate the pixels the active model's usage paid for", () => {
		const vision = getBundledModel("anthropic", "claude-sonnet-4-5");
		const notice = "[image omitted: the active model does not support image input]";
		// The SDK's policy: a model that cannot read images gets a notice in place of each.
		const imagePlaceholder = (model: Model) => (model.input.includes("image") ? undefined : notice);
		// Unreadable dimensions: each is charged at the reader's full image rate.
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const answer: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Two screenshots of the build log." }],
			api: vision.api,
			provider: vision.provider,
			model: vision.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "What do these show?" }, screenshot, screenshot],
				timestamp: 0,
			},
			answer,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// The vision model's last prompt carried both screenshots' pixels.
		const usageTokens = new Tokenizer(vision).countMessages(retained);
		const options = { usageTokens, activeModel: vision, imagePlaceholder };
		// A text-only fallback is another model than the active one.
		const textOnly: Model = { ...vision, id: `${vision.id}-text-only`, input: ["text"], contextWindow: 2_000 };

		expect(maintenance(retained, options).contextFitsModel(textOnly)).toBe(true);
		// Control: a vision model with the same window is sent the pixels, which its 1,700-token budget cannot hold.
		expect(maintenance(retained, options).contextFitsModel({ ...vision, contextWindow: 2_000 })).toBe(false);
	});

	// After a switch to a cheaper vision model with no reply since, the status
	// count still anchored on the dearer model's usage. That figure is neither
	// model's request: the model that produced the usage is no longer active,
	// and the active one did not produce it, so each is judged by its own count.
	it("judges each model by its own count after a switch away from the model that produced the usage", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		expect(new Tokenizer(opus).imageTokens(null)).toBeGreaterThan(new Tokenizer(sonnet).imageTokens(null));
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const retained: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "What do these show?" }, screenshot, screenshot],
				timestamp: 0,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "Two screenshots of the build log." }],
				api: opus.api,
				provider: opus.provider,
				model: opus.id,
				usage: {
					input: 1_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1,
			},
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		// Opus answered last, so the usage prices both screenshots at its rate; then Sonnet took over.
		const opusTokens = new Tokenizer(opus).countMessages(retained);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		const options = { usageTokens: opusTokens, activeModel: sonnet };
		const fits = (model: Model, budgetTokens: number) =>
			maintenance(retained, options).contextFitsModel({ ...model, contextWindow: windowFor(budgetTokens) });

		expect(fits(opus, opusTokens + 50)).toBe(true);
		expect(fits(sonnet, sonnetTokens + 50)).toBe(true);
		// Controls: 100 tokens short, each model's own count still rules it out.
		expect(fits(opus, opusTokens - 100)).toBe(false);
		expect(fits(sonnet, sonnetTokens - 100)).toBe(false);
	});

	// The status count prices everything after the usage it anchors on at the
	// active model's rate. Opus failed and Sonnet answered; Opus took back over,
	// was sent two screenshots and failed again. Anchored on Sonnet's reply, the
	// figure priced the screenshots as Opus does and kept Sonnet out of a window
	// its own count fits.
	it("judges a candidate that is not the active model by its own count, even when it produced the usage", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const question: AgentMessage = { role: "user", content: "Why does the build fail?", timestamp: 0 };
		const sonnetReply: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "Send me the build log." }],
			api: sonnet.api,
			provider: sonnet.provider,
			model: sonnet.id,
			usage: {
				input: 1_000,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const screenshots: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: "Here is the log." }, screenshot, screenshot],
			timestamp: 2,
		};
		const retained = [question, sonnetReply, screenshots];
		// Sonnet's usage covers its own reply; the active model, Opus, counted the screenshots after it.
		const usageTokens =
			new Tokenizer(sonnet).countMessages([question, sonnetReply]) + new Tokenizer(opus).countMessage(screenshots);
		const sonnetTokens = new Tokenizer(sonnet).countMessages(retained);
		expect(usageTokens).toBeGreaterThan(sonnetTokens + 50);
		const options = { usageTokens, activeModel: opus };

		expect(
			maintenance(retained, options).contextFitsModel({ ...sonnet, contextWindow: windowFor(sonnetTokens + 50) }),
		).toBe(true);
		// Control: 100 tokens short, Sonnet's own count rules it out.
		expect(
			maintenance(retained, options).contextFitsModel({ ...sonnet, contextWindow: windowFor(sonnetTokens - 100) }),
		).toBe(false);
	});

	// A sibling Claude model on the same deployment replays the active model's
	// signed reasoning, billed at that turn's output size. Judged by the local
	// floor, which leaves such reasoning to provider usage, the sibling was
	// reported to fit a window that the replayed reasoning overflows.
	it("charges a sibling Claude candidate the signed reasoning it replays", () => {
		const opus = getBundledModel("anthropic", "claude-opus-5");
		const sibling = { ...getBundledModel("anthropic", "claude-opus-5-5"), contextWindow: 2_000 };
		const signed: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Check the call sites first.", thinkingSignature: "c2lnbmF0dXJl" },
				{ type: "text", text: "Done." },
			],
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
			usage: {
				input: 100,
				output: 5_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{ role: "user", content: "Question?", timestamp: 0 },
			signed,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		const options = { usageTokens: 5_200, activeModel: opus };

		expect(maintenance(retained, options).contextFitsModel(sibling)).toBe(false);
		// Control: a candidate on another API gets the reasoning as visible text, which the same window holds.
		expect(maintenance(retained, options).contextFitsModel(candidate)).toBe(true);
	});

	// An Anthropic model on the same provider is sent the active model's native
	// server-tool blocks unchanged; another provider drops them. The local
	// floor leaves those blocks to provider usage, so a large search result was
	// free and the fallback request overflowed the candidate's window.
	it("charges a same-provider Anthropic candidate the server-tool results it replays", () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-8");
		const sonnet = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), contextWindow: 2_000 };
		const search: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "anthropicServerTool",
					block: {
						type: "server_tool_use",
						id: "srvtoolu_1",
						name: "web_search",
						input: { query: "release notes" },
					},
				},
				{
					type: "anthropicServerTool",
					block: {
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						// About 2,000 tokens: more than the candidate's 1,700-token budget.
						content: [{ type: "web_search_result", encrypted_content: "c".repeat(8_000) }],
					},
				},
				{ type: "text", text: "The release notes list three fixes." },
			],
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
			usage: {
				input: 2_100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2_110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: AgentMessage[] = [
			{ role: "user", content: "What changed?", timestamp: 0 },
			search,
			{ role: "user", content: "And then?", timestamp: 2 },
		];
		const options = { usageTokens: 2_200, activeModel: opus };

		expect(maintenance(retained, options).contextFitsModel(sonnet)).toBe(false);
		// Control: a candidate on another provider is not sent the blocks, so the same window holds the rest.
		expect(maintenance(retained, options).contextFitsModel(candidate)).toBe(true);
	});

	// A candidate that filters reasoning history has no native reasoning reader,
	// so its count charged every turn's redacted thinking, though the request
	// drops another model's. Judged by that count, a Muse Spark fallback was
	// rejected for a thinking-heavy Claude history its request leaves out.
	it("does not charge a filtering candidate another model's redacted thinking, which its request drops", () => {
		const opus = getBundledModel("anthropic", "claude-opus-5");
		// OpenRouter's Muse Spark route filters reasoning history.
		const muse = { ...getBundledModel("openrouter", "meta/muse-spark-1.3"), contextWindow: 2_000 };
		const sibling = { ...getBundledModel("anthropic", "claude-opus-5-5"), contextWindow: 2_000 };
		const redacted: AssistantMessage = {
			role: "assistant",
			content: [
				// About 2,000 tokens: more than the candidate's 1,700-token budget.
				{ type: "redactedThinking", data: "r".repeat(8_000) },
				{ type: "text", text: "Done." },
			],
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
			usage: {
				input: 100,
				output: 5_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const retained: Message[] = [user("Question?"), redacted, user("And then?", 2)];
		const sendsRedacted = (model: Model) =>
			transformMessages(retained, model).some(
				message => message.role === "assistant" && message.content.some(block => block.type === "redactedThinking"),
			);
		const options = { usageTokens: 5_200, activeModel: opus };

		expect(sendsRedacted(muse)).toBe(false);
		expect(maintenance(retained, options).contextFitsModel(muse)).toBe(true);
		// Control: a sibling Claude model is sent the block, so the turn counts at its 5,000 output tokens.
		expect(sendsRedacted(sibling)).toBe(true);
		expect(maintenance(retained, options).contextFitsModel(sibling)).toBe(false);
	});
});
