import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type ConvertToLlm,
	defaultConvertToLlm,
	type GenerateBranchSummaryOptions,
	generateBranchSummary,
	prepareBranchEntries,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createAssistantMessage } from "./helpers";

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

/**
 * The `<conversation>` the summarizer is sent for `entries`, with `budget`
 * tokens for the branch; empty when no request is made.
 */
async function sentConversation(entries: SessionEntry[], budget: number, convertToLlm?: ConvertToLlm): Promise<string> {
	let conversation = "";
	await summarize(entries, {
		model: { ...MODEL, contextWindow: budget + 1_000 },
		reserveTokens: 1_000,
		convertToLlm,
		completeImpl: async (model, ctx) => {
			const [request] = ctx.messages;
			const prompt =
				request?.role === "user" && typeof request.content !== "string"
					? request.content.map(block => (block.type === "text" ? block.text : "")).join("")
					: "";
			const open = "<conversation>\n";
			conversation = prompt.slice(open.length, prompt.indexOf("\n</conversation>\n\n"));
			return summaryReply(model);
		},
	});
	return conversation;
}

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

	// Contract: when the summary request replaces an image with its description
	// (a host whose summarizer cannot see images), the budget counts the
	// description. Charged as a short `[Image: …]` marker, it left room for
	// older entries the description had filled, and the summarizer's input
	// overran the budget.
	test("budgets an image as the description the summary request carries in its place", async () => {
		const description = `<image path="screenshot.png">${"Each line reports a passing test. ".repeat(100)}</image>`;
		const screenshot: ImageContent = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };
		const entries = chain(user(`OLDER_BRANCH_FACT_20834 ${"context ".repeat(200)}`), {
			role: "user",
			content: [{ type: "text", text: "What does this show?" }, screenshot],
			timestamp: 1,
		});
		// What a host that describes images sends: each image block replaced by its description.
		const describeImages: ConvertToLlm = messages =>
			defaultConvertToLlm(messages).map(message => {
				if (message.role !== "user" || typeof message.content === "string") return message;
				const content = message.content.map(block =>
					block.type === "image" ? { type: "text" as const, text: description } : block,
				);
				return { ...message, content };
			});
		/** The summarizer's prompt for `entries` under `convertToLlm`, with 1,000 tokens for the branch. */
		async function summarizedPrompt(convertToLlm: ConvertToLlm): Promise<string> {
			const { prompts, completeImpl } = recordingSummarizer();
			await summarize(entries, {
				model: { ...MODEL, contextWindow: 2_000 },
				reserveTokens: 1_000,
				convertToLlm,
				completeImpl,
			});
			return prompts[0] ?? "";
		}

		// The description takes most of the budget: the older entry no longer fits beside it.
		const described = await summarizedPrompt(describeImages);
		expect(described).toContain("Each line reports a passing test.");
		expect(described).not.toContain("OLDER_BRANCH_FACT_20834");
		// Control: the same image sent as a marker leaves room for the older entry.
		const marked = await summarizedPrompt(defaultConvertToLlm);
		expect(marked).toContain("OLDER_BRANCH_FACT_20834");
	}, 15_000);

	// Contract: the request converts the selected rows together, and a
	// converter can send text there that no row converts to alone (the
	// coding-agent's saved `live-ended` notice, sent only once the delegation it
	// closes is selected too). Counted row by row, that text was free and the
	// summarizer's input overran the budget.
	test("drops the oldest rows until the branch fits as its conversion sends it", async () => {
		const notice = `CALL_ENDED_NOTICE ${"The voice call has ended. ".repeat(120)}`;
		// Like the coding-agent's converter: the closing row goes out only to close a call the same conversion opened.
		const convertWithNotice: ConvertToLlm = messages => {
			let open = false;
			return defaultConvertToLlm(messages).flatMap(message => {
				if (message.role !== "user" || typeof message.content !== "string") return [message];
				if (message.content === "CALL_OPENED") open = true;
				if (message.content !== "CALL_CLOSED") return [message];
				const closes = open;
				open = false;
				return closes ? [{ ...message, content: notice }] : [];
			});
		};
		const entries = chain(
			user(`OLDER_BRANCH_FACT_20834 ${"context ".repeat(200)}`),
			{ role: "user", content: "CALL_OPENED", timestamp: 1 },
			{ role: "user", content: "CALL_CLOSED", timestamp: 2 },
		);

		const sent = await sentConversation(entries, 1_000, convertWithNotice);

		expect(sent).toContain("CALL_ENDED_NOTICE");
		expect(sent).not.toContain("OLDER_BRANCH_FACT_20834");
		expect(new Tokenizer(MODEL).countTokens(sent)).toBeLessThanOrEqual(1_000);
		// Control: without the notice, the older row fits beside the call rows.
		const withoutNotice: ConvertToLlm = messages =>
			defaultConvertToLlm(messages).filter(message => message.role !== "user" || message.content !== "CALL_CLOSED");
		expect(await sentConversation(entries, 1_000, withoutNotice)).toContain("OLDER_BRANCH_FACT_20834");
	}, 15_000);

	// Contract: the budget holds the transcript the summarizer is sent. Its
	// turn labels and the separators between turns belong to no row's fields,
	// so a branch of short turns, counted by those fields, sent a transcript
	// several times the budget.
	test("budgets the transcript the summarizer reads, turn labels and separators included", async () => {
		const entries = chain(
			...Array.from({ length: 300 }, (_, index): AgentMessage => ({
				role: "user",
				content: `R${index}`,
				timestamp: index,
			})),
		);

		const sent = await sentConversation(entries, 400);

		expect(new Tokenizer(MODEL).countTokens(sent)).toBeLessThanOrEqual(400);
		// The newest turns are the ones kept.
		expect(sent).toContain("R299");
	}, 15_000);

	// Contract: a converter may send a row shorter beside the newer row that
	// follows it. This one drops an assistant's unfinished reasoning only when an
	// `interrupted-thinking` row follows (the coding-agent already strips a
	// user-interrupted turn's unfinished reasoning on its own). Measured alone, the
	// reasoning filled the budget, so the walk stopped and the answer and the
	// history before it never reached the summarizer, though they fit as sent.
	test("keeps a row its converter shortens for the newer row that follows it", async () => {
		const marker = "interrupted-thinking";
		const stripBeforeMarker: ConvertToLlm = rows =>
			defaultConvertToLlm(
				rows.flatMap((row, index): AgentMessage[] => {
					if (row.role === "custom" && row.customType === marker) return [];
					const next = rows[index + 1];
					if (row.role !== "assistant" || next?.role !== "custom" || next.customType !== marker) return [row];
					return [{ ...row, content: row.content.filter(block => block.type !== "thinking") }];
				}),
			);
		const entries: SessionEntry[] = [
			...chain(
				user("OLDER_BRANCH_FACT_20892"),
				createAssistantMessage(
					[
						{ type: "text", text: "VISIBLE_ANSWER_20892" },
						// About 1,650 tokens: more than the 1,000-token budget.
						{ type: "thinking", thinking: "Unfinished reasoning. ".repeat(300) },
					],
					"aborted",
				),
			),
			{
				type: "custom_message",
				id: "marker-1",
				parentId: "entry-1",
				timestamp: new Date(2).toISOString(),
				customType: marker,
				content: "The reasoning above was interrupted.",
				display: false,
			},
		];

		const sent = await sentConversation(entries, 1_000, stripBeforeMarker);

		expect(sent).toContain("VISIBLE_ANSWER_20892");
		expect(sent).toContain("OLDER_BRANCH_FACT_20892");
		// Control: with no marker after it, the converter sends the reasoning, which does not fit.
		expect(await sentConversation(entries.slice(0, 2), 1_000, stripBeforeMarker)).not.toContain(
			"VISIBLE_ANSWER_20892",
		);
	}, 15_000);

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
});
