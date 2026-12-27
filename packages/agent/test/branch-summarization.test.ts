import { afterEach, describe, expect, test, vi } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	prepareBranchEntries,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, OptionsForApi, StreamFunction } from "@oh-my-pi/pi-ai";
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

afterEach(() => {
	vi.restoreAllMocks();
});

const MODEL: Model = buildModel({
	id: "mock-model",
	name: "mock-model",
	api: "mock",
	provider: "mock",
	baseUrl: "mock://",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_768,
});

/** Message entries linked parent-to-child, one millisecond apart. */
const chain = (...messages: AgentMessage[]): SessionEntry[] =>
	messages.map((message, i) => ({
		type: "message",
		id: `entry-${i}`,
		parentId: i === 0 ? null : `entry-${i - 1}`,
		timestamp: new Date(i).toISOString(),
		message,
	}));

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
const call = (id: string, name: string, args: Record<string, unknown>) =>
	createAssistantMessage([{ type: "toolCall", id, name, arguments: args }], "toolUse");
const result = (toolCallId: string, toolName: string, text: string, useless?: boolean): AgentMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	useless,
	timestamp: 0,
});

/** A summarizer that records each request's messages and answers with `reply`. */
function recordingSummarizer(reply: (model: Model) => AssistantMessage = summaryReply) {
	const prompts: string[] = [];
	let calls = 0;
	const completeImpl: GenerateBranchSummaryOptions["completeImpl"] = async (model, ctx) => {
		calls++;
		prompts.push(JSON.stringify(ctx.messages));
		return reply(model);
	};
	return { prompts, completeImpl, calls: () => calls };
}

function summaryReply(model: Model): AssistantMessage {
	return { ...createAssistantMessage([{ type: "text", text: "branch summary text" }]), model: model.id };
}

const summarize = (entries: SessionEntry[], options: Partial<GenerateBranchSummaryOptions>) =>
	generateBranchSummary(entries, {
		model: MODEL,
		apiKey: "test-api-key",
		signal: new AbortController().signal,
		...options,
	});

describe("branch summarization", () => {
	test("includes informative tool results and drops useless ones", async () => {
		const entries = chain(
			user("Inspect the branch-only state."),
			call("call-read", "read", { path: "config.txt" }),
			result("call-read", "read", "BRANCH_ONLY_FACT_4076=enabled"),
			call("call-search", "search", { pattern: "absent" }),
			result("call-search", "search", "NO_MATCH_SENTINEL_4076", true),
		);
		const { prompts, completeImpl } = recordingSummarizer();

		await summarize(entries, { completeImpl });

		expect(prompts[0]).toContain("BRANCH_ONLY_FACT_4076=enabled");
		expect(prompts[0]).not.toContain("NO_MATCH_SENTINEL_4076");
	});

	test("excludes display-only errorRequiresCompaction diagnostics while keeping ordinary branch dialogue", async () => {
		const diagnosticText = "PROVIDER_REBUILD_DIAGNOSTIC_ONLY_DO_NOT_SUMMARIZE";
		const ordinaryErrorText = "ORDINARY_ERROR_TEXT_KEPT_IN_BRANCH_SUMMARY";
		const compactionRejection: AssistantMessage = {
			...createAssistantMessage([{ type: "text", text: diagnosticText }], "error"),
			errorMessage: "Rebuilding this conversation would require 503 hidden seed steps.",
			errorRequiresCompaction: true,
		};
		const ordinaryError: AssistantMessage = {
			...createAssistantMessage([{ type: "text", text: ordinaryErrorText }], "error"),
			errorMessage: "Upstream stream interrupted after partial reply.",
		};
		const entries = chain(
			user("Check the branch decision."),
			createAssistantMessage([{ type: "text", text: "BRANCH_DECISION_KEEP_ME" }]),
			compactionRejection,
			ordinaryError,
		);
		const { prompts, completeImpl } = recordingSummarizer();

		await summarize(entries, { completeImpl });

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Check the branch decision.");
		expect(prompts[0]).toContain("BRANCH_DECISION_KEEP_ME");
		expect(prompts[0]).toContain(ordinaryErrorText);
		expect(prompts[0]).not.toContain(diagnosticText);
	});

	test("a Claude summarizer reads a compaction summary without its archived reasoning", async () => {
		const summary = [
			"- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.",
			"HISTORY",
			"¶user: fix the build",
			"¶think: PRIVATE-REASONING plan",
			"",
			"PRIVATE-REASONING continued",
			"¶ai: BUILD_FIXED_4076",
		].join("\n");
		const entries: SessionEntry[] = [
			{
				type: "compaction",
				id: "compaction-1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				summary,
				firstKeptEntryId: "user-1",
				tokensBefore: 1000,
			},
			{
				type: "message",
				id: "user-1",
				parentId: "compaction-1",
				timestamp: new Date(1).toISOString(),
				message: { role: "user", content: "Next step.", timestamp: 1 },
			},
		];
		const { prompts, completeImpl } = recordingSummarizer();

		for (const id of ["claude-opus-5-5", "gpt-5.4"])
			await summarize(entries, { model: { ...MODEL, id }, completeImpl });

		const [claude, gpt] = prompts;
		expect(claude).toContain("BUILD_FIXED_4076");
		expect(claude).not.toContain("¶think:");
		expect(claude).not.toContain("PRIVATE-REASONING");
		expect(gpt).toContain("PRIVATE-REASONING");
	});

	test("useless tool results do not consume the token budget", () => {
		const entries = chain(
			user("OLDER_USEFUL_FACT_4076"),
			call("call-search", "search", { pattern: "absent" }),
			result("call-search", "search", "USELESS_".repeat(4000), true),
		);
		// Budget tight enough that the useless blob alone would blow it out.
		const { messages } = prepareBranchEntries(entries, new Tokenizer(), 100);
		expect(messages.map(m => m.role)).toEqual(["user", "assistant"]);
		expect(messages[0]).toMatchObject({ content: "OLDER_USEFUL_FACT_4076" });
	});

	test("large informative tool results are budgeted after summary truncation", () => {
		const entries = chain(
			call("call-read", "read", { path: "big.txt" }),
			result("call-read", "read", `IMPORTANT_LARGE_TOOL_FACT_4112\n${"x".repeat(20_000)}`),
		);
		const { messages } = prepareBranchEntries(entries, new Tokenizer(), 700);
		expect(messages.some(m => m.role === "toolResult")).toBe(true);
	});

	// Contract: the summarizer receives the branch as plain text, so a Codex turn's native
	// reasoning, charged at its reported tokens when the same model replays it, never takes
	// up the selection budget.
	const codex = getBundledModel("openai-codex", "gpt-6.1-sol");
	const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };
	const conclusion = "BRANCH_CONCLUSION_5000: keep the retry loop.";
	// Signed, and payload-only as `/shake thinking` leaves it.
	test.each<[string, AssistantMessage["content"]]>([
		[
			"signed",
			[
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) },
				{ type: "text", text: conclusion },
			],
		],
		["payload only", [{ type: "text", text: conclusion }]],
	])("replayed %s reasoning does not consume the text-only summary budget", async (_name, content) => {
		const base = createAssistantMessage(content);
		const entries = chain({
			...base,
			api: codex.api,
			provider: codex.provider,
			model: codex.id,
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: codex.provider,
				dt: true,
				items: [
					reasoningItem,
					{
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: conclusion, annotations: [] }],
					},
				],
			},
			usage: { ...base.usage, output: 6_000, totalTokens: 6_000, reasoningTokens: 5_000 },
		});
		const { prompts, completeImpl } = recordingSummarizer();

		// 1,000 tokens for the branch: room for the conclusion, not for the reasoning.
		const summary = await summarize(entries, {
			model: { ...codex, contextWindow: 2_000 },
			reserveTokens: 1_000,
			completeImpl,
		});

		// The failure mode is "No content to summarize" without a summarizer call.
		expect(summary.summary).toContain("branch summary text");
		expect(prompts[0]).toContain("BRANCH_CONCLUSION_5000");
	});

	test("returns an aborted result when cancelled during transient retry backoff", async () => {
		const reason = new Error("user cancelled branch summary");
		let aborted = false;
		// Aborts as soon as the retry backoff subscribes to it.
		const signal = {
			get aborted() {
				return aborted;
			},
			get reason() {
				return aborted ? reason : undefined;
			},
			addEventListener(type: string, listener: ((event: Event) => void) | { handleEvent(event: Event): void }) {
				if (type !== "abort") return;
				aborted = true;
				const event = new Event("abort");
				if (typeof listener === "function") listener(event);
				else listener.handleEvent(event);
			},
			removeEventListener() {},
		} as unknown as AbortSignal;
		const summarizer = recordingSummarizer(() => ({
			...createAssistantMessage([], "error"),
			errorStatus: 529,
			errorMessage: "overloaded_error: Overloaded",
		}));

		const outcome = await summarize(chain(user("Summarize this branch.")), {
			signal,
			completeImpl: summarizer.completeImpl,
		});

		expect(summarizer.calls()).toBe(1);
		expect(outcome).toEqual({ aborted: true });
	});

	test("returns an error for a summary that hit the output limit, without another call", async () => {
		const summarizer = recordingSummarizer(() =>
			createAssistantMessage([{ type: "text", text: "The branch still needs" }], "length"),
		);
		const outcome = await summarize(chain(user("Summarize this branch.")), { completeImpl: summarizer.completeImpl });
		expect(outcome).toEqual({ error: "Summarization failed: model output ended incomplete (stopReason: length)" });
		expect(summarizer.calls()).toBe(1);
	});

	test("marks Antigravity CLI branch summaries oneOff while keeping the minted sessionId", async () => {
		const seen: OptionsForApi<"antigravity-acp">[] = [];
		const stub: StreamFunction<"antigravity-acp"> = (_model, _context, options) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: createAssistantMessage([{ type: "text", text: "branch summary" }]),
			});
			return stream;
		};
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(stub);
		const agyModel = buildModel({
			id: "test-model",
			name: "Test Model",
			api: "antigravity-acp",
			provider: "antigravity-cli",
			baseUrl: "https://antigravity.invalid",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
		});

		const summary = await summarize(chain(user("branch fact")), { model: agyModel });

		expect(summary.summary).toContain("branch summary");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.oneOff).toBe(true);
		expect(seen[0]?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
	});
});
