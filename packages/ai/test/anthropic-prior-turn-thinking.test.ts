import { describe, expect, it } from "bun:test";
import { type AnthropicConversionOptions, convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

/**
 * Cross-model `anthropic-messages` continuations must preserve prior turns'
 * reasoning (Anthropic's all-or-none thinking contract, #2257). Signatures are
 * kept within one deployment and stripped across deployment boundaries (#2265).
 */
type Block = AssistantMessage["content"][number];
type WireBlock = { type: string; [key: string]: unknown };

const makeModel = (overrides: Partial<ModelSpec<"anthropic-messages">> = {}) =>
	testModel("anthropic-messages", "custom-anthropic", "reasoning-model", {
		baseUrl: "https://llm.example.com/anthropic",
		...overrides,
	});

const official = (id = "claude-sonnet-4-6") =>
	makeModel({ provider: "anthropic", id, baseUrl: "https://api.anthropic.com" });

const user = (content: string, historyRewriteAt?: number): Message => ({
	role: "user",
	content,
	timestamp: historyRewriteAt ?? 0,
	historyRewriteAt,
});

const assistant = (content: Block[], overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(content, { provider: "custom-anthropic", model: "reasoning-model", ...overrides });

const thinking = (text: string, thinkingSignature?: string): Block => ({
	type: "thinking",
	thinking: text,
	thinkingSignature,
});
const redacted = (data: string): Block => ({ type: "redactedThinking", data });
const text = (value: string): Block => ({ type: "text", text: value });
const toolResult = toolResultMessage("toolu_prior");

function assistantBlocks(
	messages: Message[],
	target: Model<"anthropic-messages">,
	options?: AnthropicConversionOptions,
	index = 0,
): WireBlock[] {
	const assistants = convertAnthropicMessages(messages, target, false, options).filter(p => p.role === "assistant");
	const content = assistants[index]?.content;
	if (!Array.isArray(content)) throw new Error("expected assistant content blocks");
	return content as WireBlock[];
}

/**
 * Tool-use turn from `source`, its result, an optional `latest` turn, then a
 * user follow-up. Returns the tool-use turn's wire blocks.
 */
function toolTurnBlocks(
	target: Model<"anthropic-messages">,
	content: Block[],
	source: Partial<AssistantMessage>,
	latest?: Partial<AssistantMessage>,
): WireBlock[] {
	const messages: Message[] = [
		user("go"),
		assistant([...content, { type: "toolCall", id: "toolu_prior", name: "read", arguments: {} }], source),
		toolResult,
		...(latest
			? [assistant([thinking("latest", "sig_latest"), text("summary")], { stopReason: "stop", ...latest })]
			: []),
		user("next"),
	];
	return assistantBlocks(messages, target);
}

const ofType = (blocks: WireBlock[], type: string) => blocks.filter(b => b.type === type);
const toolUseId = (blocks: WireBlock[]) => ofType(blocks, "tool_use")[0]?.id;

function toolResultTexts(
	messages: Message[],
	target: Model<"anthropic-messages">,
	opts: AnthropicConversionOptions = {},
): string[] {
	const wire = convertAnthropicMessages(messages, target, false, { relocateDemotedReasoning: true, ...opts });
	const texts: string[] = [];
	for (const message of wire) {
		if (message.role !== "user" || !Array.isArray(message.content)) continue;
		for (const block of message.content as Array<{ type?: string; content?: unknown }>) {
			if (block.type !== "tool_result") continue;
			if (typeof block.content === "string") texts.push(block.content);
			else if (Array.isArray(block.content)) {
				for (const part of block.content as Array<{ type?: string; text?: string }>) {
					if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
				}
			}
		}
	}
	return texts;
}

describe("Anthropic prior-turn thinking preservation (#2257, #2265)", () => {
	it.each(["reasoning-model-v1", "reasoning-model-v2"])(
		"keeps prior 3p thinking, signature and redacted siblings natively (source %s)",
		sourceModel => {
			const target = makeModel({ id: "reasoning-model-v2" });
			const blocks = toolTurnBlocks(
				target,
				[thinking("plan", "sig_prior"), redacted("encrypted-blob")],
				{ model: sourceModel },
				{ model: target.id },
			);
			expect(ofType(blocks, "thinking")).toEqual([{ type: "thinking", thinking: "plan", signature: "sig_prior" }]);
			expect(ofType(blocks, "redacted_thinking")).toEqual([{ type: "redacted_thinking", data: "encrypted-blob" }]);
			expect(toolUseId(blocks)).toBe("toolu_prior");
		},
	);

	it("relocates structured foreign thinking into tool_result and drops redacted_thinking for official Anthropic", () => {
		const target = official();
		const structured = "- `src/core.ts:12`: `parseHeader()` rejects zero-length frames";
		const messages: Message[] = [
			user("go"),
			assistant(
				[
					thinking(structured, "sig_custom"),
					redacted("foreign-encrypted-blob"),
					{ type: "toolCall", id: "toolu_prior", name: "read", arguments: {} },
				],
				{ model: "reasoning-model-v1" },
			),
			toolResult,
			assistant([thinking("latest", "sig_latest"), text("summary")], {
				stopReason: "stop",
				provider: "anthropic",
				model: target.id,
			}),
			user("next"),
		];
		const blocks = assistantBlocks(messages, target);
		expect(ofType(blocks, "text")).toEqual([]);
		expect(ofType(blocks, "thinking")).toEqual([]);
		expect(ofType(blocks, "redacted_thinking")).toEqual([]);
		expect(toolResultTexts(messages, target).join("\n")).toContain(structured);
	});

	it.each(["claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-fable-5", "claude-mythos-5"])(
		"preserves official Anthropic prior signatures across a same-deployment switch to %s",
		id => {
			const sourceModel = id === "claude-sonnet-4-6" ? "claude-opus-4-8" : "claude-sonnet-4-6";
			const blocks = toolTurnBlocks(
				official(id),
				[thinking("preserve the plan", "sig_source")],
				{ provider: "anthropic", model: sourceModel },
				{ provider: "anthropic", model: id, content: [text("I found the relevant notes.")] },
			);
			expect(ofType(blocks, "thinking")).toEqual([
				{ type: "thinking", thinking: "preserve the plan", signature: "sig_source" },
			]);
			expect(ofType(blocks, "text")).toEqual([]);
		},
	);

	it("strips retained-tail thinking produced before a client-side compaction", () => {
		const target = official("claude-fable-5-1");
		const turn = (reasoning: string, sig: string, answer: string, timestamp: number) =>
			assistant([thinking(reasoning, sig), text(answer)], {
				provider: "anthropic",
				model: target.id,
				stopReason: "stop",
				timestamp,
			});
		const messages: Message[] = [
			user("Compacted session summary", 100),
			turn("old prefix", "sig_old", "Retained visible answer.", 50),
			user("Continue after compaction."),
			turn("new prefix", "sig_new", "New answer.", 200),
			user("One more step."),
		];
		expect(assistantBlocks(messages, target)).toEqual([{ type: "text", text: "Retained visible answer." }]);
		expect(ofType(assistantBlocks(messages, target, {}, 1), "thinking")).toEqual([
			{ type: "thinking", thinking: "new prefix", signature: "sig_new" },
		]);
	});

	describe("other models' reasoning past a credential or prefix boundary", () => {
		const target = official("claude-fable-5-1");
		const TARGET_CREDENTIAL = 3;
		const OTHER_CREDENTIAL = 7;
		const CODEX_SPEC = "- `src/migrate.ts:14`: `runMigration()` is idempotent";
		const KIMI_SPEC = "- `src/schema.ts:88`: `version = 4` drops legacy index";
		const readCall: Block = { type: "toolCall", id: "toolu_prior", name: "read", arguments: {} };
		const toolConversation = (turn: AssistantMessage): Message[] => [
			user("Plan the migration"),
			turn,
			toolResult,
			user("Continue"),
		];
		const codexTurn = assistant(
			[thinking(CODEX_SPEC, '{"encrypted_content":"blob"}'), text("Codex answer"), readCall],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "toolUse",
				credentialId: OTHER_CREDENTIAL,
			},
		);
		const kimiTurn = (overrides: Partial<AssistantMessage>) =>
			assistant([thinking(KIMI_SPEC, "kimi-signature"), redacted("kimi-redacted"), text("Kimi answer"), readCall], {
				provider: "kimi-code",
				model: "k3",
				stopReason: "toolUse",
				...overrides,
			});
		const otherTurn = (reasoning: string, answer: string, overrides: Partial<AssistantMessage>) =>
			assistant([thinking(reasoning, "sig_other"), text(answer), readCall], {
				stopReason: "toolUse",
				credentialId: OTHER_CREDENTIAL,
				...overrides,
			});
		const resultFor = (messages: Message[], opts: AnthropicConversionOptions = {}) =>
			toolResultTexts(messages, target, { credentialId: TARGET_CREDENTIAL, ...opts }).join("\n");

		it("relocates another provider's structured reasoning past another credential or compaction into tool_result", () => {
			expect(resultFor(toolConversation(codexTurn))).toContain(CODEX_SPEC);
			expect(resultFor(toolConversation(kimiTurn({ credentialId: OTHER_CREDENTIAL })))).toContain(KIMI_SPEC);
			const compacted = [
				user("Compacted session summary", 100),
				kimiTurn({ timestamp: 50 }),
				toolResult,
				user("Continue"),
			];
			expect(resultFor(compacted)).toContain(KIMI_SPEC);
			// Assistant blocks carry only the visible answer and tool_use, never raw reasoning.
			expect(
				ofType(assistantBlocks(toolConversation(codexTurn), target, { credentialId: TARGET_CREDENTIAL }), "text"),
			).toEqual([{ type: "text", text: "Codex answer" }]);
		});

		it("keeps a non-Claude model's reasoning from before a compaction on the same gateway", () => {
			const gatewayTarget = makeModel({ provider: "openrouter", id: "anthropic/claude-fable-5-1" });
			expect(gatewayTarget.thinking?.prefixBinding).toBe(true);
			const messages: Message[] = [
				user("Compacted session summary", 100),
				assistant(
					[thinking("kimi private plan", "kimi-signature"), redacted("kimi-redacted"), text("Kimi answer")],
					{
						api: "openai-completions",
						provider: "openrouter",
						model: "moonshotai/kimi-k3",
						stopReason: "stop",
						timestamp: 50,
					},
				),
				user("Continue"),
			];
			expect(assistantBlocks(messages, gatewayTarget)).toEqual([
				{ type: "thinking", thinking: "kimi private plan", signature: "" },
				{ type: "text", text: "Kimi answer" },
			]);
		});

		it.each([
			["Claude from another provider", { provider: "claude-proxy", model: "claude-opus-4-5" }],
			// The catalog classes this distill by its Claude teacher, though its id names Gemma.
			[
				"a model the catalog classes as Claude",
				{
					api: "openai-completions",
					provider: "nanogpt",
					model: "Gemma-4-31B-Claude-4.6-Opus-Reasoning-Distilled",
				},
			],
			// An opaque proxy id may serve Claude, so only a known non-Claude class keeps its reasoning.
			["a model the catalog cannot classify", { provider: "team-proxy", model: "house-default" }],
		] as const)("drops the reasoning of %s under another credential", (_, source) => {
			const msgs = toolConversation(otherTurn(CODEX_SPEC, "Answer", source));
			expect(ofType(assistantBlocks(msgs, target, { credentialId: TARGET_CREDENTIAL }), "text")).toEqual([
				{ type: "text", text: "Answer" },
			]);
			expect(resultFor(msgs)).not.toContain(CODEX_SPEC);
		});

		it("leaves the relocated reasoning out under omitDemotedReasoning", () => {
			const opts = { omitDemotedReasoning: true };
			expect(resultFor(toolConversation(codexTurn), opts)).not.toContain(CODEX_SPEC);
			expect(resultFor(toolConversation(kimiTurn({ credentialId: OTHER_CREDENTIAL })), opts)).not.toContain(
				KIMI_SPEC,
			);
		});
	});

	// Same-model Anthropic replay is not a dialect transition: unsigned (empty or
	// undefined, regression for 018b3dc61) thinking is dropped with its redacted
	// siblings, never demoted to text (which trips the reasoning-extraction classifier).
	it.each(
		["claude-sonnet-4-6", "claude-fable-5"].flatMap(id => [
			{ id, sig: "" },
			{ id, sig: undefined },
		]),
	)("drops same-model unsigned official Anthropic thinking ($id, signature $sig)", ({ id, sig }) => {
		const blocks = toolTurnBlocks(official(id), [thinking("private reasoning", sig), redacted("encrypted-sibling")], {
			provider: "anthropic",
			model: id,
		});
		expect(blocks.map(b => b.type)).toEqual(["tool_use"]);
		expect(toolUseId(blocks)).toBe("toolu_prior");
	});

	it("keeps redacted siblings when signed same-model thinking survives beside a discarded final block", () => {
		const messages: Message[] = [
			user("Fix the layout"),
			assistant(
				[
					thinking("Completed signed reasoning.", "sig_complete"),
					redacted("encrypted-complete-sibling"),
					text("Visible anchor."),
					thinking("Partial final reasoning.", "sig_partial"),
				],
				{ provider: "anthropic", model: "claude-sonnet-4-6", stopReason: "error" },
			),
			user("Continue."),
		];
		const blocks = assistantBlocks(messages, official());
		expect(ofType(blocks, "thinking")).toEqual([
			{ type: "thinking", thinking: "Completed signed reasoning.", signature: "sig_complete" },
		]);
		expect(ofType(blocks, "redacted_thinking")).toEqual([
			{ type: "redacted_thinking", data: "encrypted-complete-sibling" },
		]);
	});

	it.each([
		[
			"official Anthropic (signature stripped)",
			{ provider: "anthropic", model: "claude-sonnet-4-6" },
			"sig_anthropic",
		],
		["a non-anthropic API", { api: "openai-responses", provider: "openai", model: "o1-preview" }, ""],
	] as const)("replays prior thinking from %s unsigned on an unsigned-replay 3p target", (_, source, sig) => {
		const target = makeModel({ id: "reasoning-model-v2" });
		const blocks = toolTurnBlocks(target, [thinking("prior reasoning", sig)], source, { model: target.id });
		expect(ofType(blocks, "thinking")).toEqual([{ type: "thinking", thinking: "prior reasoning", signature: "" }]);
	});

	// Gateways forwarding to signature-enforcing Anthropic resolve `officialEndpoint: false`;
	// stripping must key off `signingEndpoint` or the stale signature 400s.
	it.each([
		{
			provider: "cloudflare-ai-gateway",
			id: "cf-anthropic/claude-opus-4-8",
			source: "cf-anthropic/claude-sonnet-4-6",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gate/anthropic",
		},
		{
			provider: "google-vertex",
			id: "claude-opus-4-8@20260215",
			source: "claude-sonnet-4-6@20260101",
			baseUrl:
				"https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/anthropic/models/claude-opus-4-8@20260215:streamRawPredict",
		},
	])("strips stale cross-model signatures on $provider (#4297)", ({ provider, id, source, baseUrl }) => {
		const target = makeModel({ provider, id, baseUrl });
		const note = "- `src/gateway.ts:42`: `retryBudget = 3`";
		const messages: Message[] = [
			user("go"),
			assistant(
				[thinking(note, "sig_prior"), { type: "toolCall", id: "toolu_prior", name: "read", arguments: {} }],
				{
					provider,
					model: source,
				},
			),
			toolResult,
			assistant([thinking("latest", "sig_latest"), text("summary")], { stopReason: "stop", provider, model: id }),
			user("next"),
		];
		const blocks = assistantBlocks(messages, target);
		expect(ofType(blocks, "thinking")).toEqual([]);
		expect(JSON.stringify(blocks)).not.toContain("sig_prior");
		expect(toolResultTexts(messages, target).join("\n")).toContain(note);
	});
});

describe("Latest-turn foreign thinking signatures (model switch mid tool-loop)", () => {
	// A kimi-code turn (foreign signing scheme) left as the LATEST assistant of a tool
	// loop must not replay its signature to official Anthropic. The strip keys on the
	// issuer (source provider ≠ target provider).
	const fable = official("claude-fable-5");
	const KIMI_SIG = "kimi-issued-foreign-signature";

	it.each(["toolUse", "stop"] as const)(
		"strips foreign signatures and relocates structured reasoning on latest tool-use turn (stopReason %s)",
		stopReason => {
			const note = "- `src/loop.ts:7`: `maxTurns = 8`";
			const messages: Message[] = [
				user("go"),
				assistant(
					[
						thinking(note, KIMI_SIG),
						text("visible nit"),
						{ type: "toolCall", id: "toolu_prior", name: "read", arguments: {} },
					],
					{ provider: "kimi-code", model: "k3", stopReason },
				),
				toolResult,
				user("next"),
			];
			const blocks = assistantBlocks(messages, fable);
			expect(ofType(blocks, "thinking")).toEqual([]);
			expect(JSON.stringify(blocks)).not.toContain(KIMI_SIG);
			expect(ofType(blocks, "text").map(b => b.text)).toEqual(["visible nit"]);
			expect(toolUseId(blocks)).toBe("toolu_prior");
			expect(toolResultTexts(messages, fable).join("\n")).toContain(note);
		},
	);

	it.each(["toolUse", "stop"] as const)(
		"keeps the latest same-model official Anthropic turn byte-for-byte (stopReason %s)",
		stopReason => {
			const blocks = toolTurnBlocks(fable, [thinking("own reasoning", "sig_fable")], {
				provider: "anthropic",
				model: fable.id,
				stopReason,
			});
			expect(ofType(blocks, "thinking")).toEqual([
				{ type: "thinking", thinking: "own reasoning", signature: "sig_fable" },
			]);
		},
	);

	it("drops a foreign redacted_thinking sibling on the latest turn for signing targets", () => {
		const blocks = toolTurnBlocks(fable, [thinking("visible", KIMI_SIG), redacted("foreign-blob")], {
			provider: "kimi-code",
			model: "k3",
		});
		expect(ofType(blocks, "redacted_thinking")).toEqual([]);
		expect(ofType(blocks, "thinking")).toEqual([]);
	});

	it("strips the latest official Anthropic signature when replaying to an unsigned-replay 3p target", () => {
		const blocks = toolTurnBlocks(makeModel(), [thinking("fable reasoning", "sig_fable")], {
			provider: "anthropic",
			model: "claude-fable-5",
		});
		expect(ofType(blocks, "thinking")).toEqual([{ type: "thinking", thinking: "fable reasoning", signature: "" }]);
	});
});
