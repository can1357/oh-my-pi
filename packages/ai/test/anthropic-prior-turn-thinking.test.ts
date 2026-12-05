import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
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
	options?: AnthropicConversionOptions,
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
	return assistantBlocks(messages, target, options);
}

const ofType = (blocks: WireBlock[], type: string) => blocks.filter(b => b.type === type);
const toolUseId = (blocks: WireBlock[]) => ofType(blocks, "tool_use")[0]?.id;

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

	it("demotes foreign thinking and drops redacted_thinking when the target is official Anthropic", () => {
		const target = official();
		const blocks = toolTurnBlocks(
			target,
			[thinking("visible reasoning", "sig_custom"), redacted("foreign-encrypted-blob")],
			{ model: "reasoning-model-v1" },
			{ provider: "anthropic", model: target.id },
		);
		expect(ofType(blocks, "text")[0]?.text).toBe(renderDemotedThinking(target.id, "visible reasoning"));
		expect(ofType(blocks, "thinking")).toEqual([]);
		expect(ofType(blocks, "redacted_thinking")).toEqual([]);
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
		const conversation = (turn: AssistantMessage): Message[] => [user("Plan the migration"), turn, user("Continue")];
		const codexTurn = assistant(
			[thinking("codex private plan", '{"encrypted_content":"blob"}'), text("Codex answer")],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "stop",
				credentialId: OTHER_CREDENTIAL,
			},
		);
		const kimiTurn = (overrides: Partial<AssistantMessage>) =>
			assistant([thinking("kimi private plan", "kimi-signature"), redacted("kimi-redacted"), text("Kimi answer")], {
				provider: "kimi-code",
				model: "k3",
				stopReason: "stop",
				...overrides,
			});
		const otherTurn = (reasoning: string, answer: string, overrides: Partial<AssistantMessage>) =>
			assistant([thinking(reasoning, "sig_other"), text(answer)], {
				stopReason: "stop",
				credentialId: OTHER_CREDENTIAL,
				...overrides,
			});
		const blocksFor = (messages: Message[], opts: AnthropicConversionOptions = {}) =>
			assistantBlocks(messages, target, { credentialId: TARGET_CREDENTIAL, ...opts });
		const demoted = (reasoning: string, answer: string) => [
			{ type: "text", text: renderDemotedThinking(target.id, reasoning) },
			{ type: "text", text: answer },
		];

		it("replays another provider's reasoning under another credential or before a compaction as demoted text", () => {
			expect(blocksFor(conversation(codexTurn))).toEqual(demoted("codex private plan", "Codex answer"));
			expect(blocksFor(conversation(kimiTurn({ credentialId: OTHER_CREDENTIAL })))).toEqual(
				demoted("kimi private plan", "Kimi answer"),
			);
			const compacted = [user("Compacted session summary", 100), kimiTurn({ timestamp: 50 }), user("Continue")];
			expect(blocksFor(compacted)).toEqual(demoted("kimi private plan", "Kimi answer"));
		});

		it("keeps a non-Claude model's reasoning from before a compaction on the same gateway", () => {
			const gatewayTarget = makeModel({ provider: "openrouter", id: "anthropic/claude-fable-5-1" });
			expect(gatewayTarget.thinking?.prefixBinding).toBe(true);
			const messages: Message[] = [
				user("Compacted session summary", 100),
				kimiTurn({ api: "openai-completions", provider: "openrouter", model: "moonshotai/kimi-k3", timestamp: 50 }),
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
			expect(blocksFor(conversation(otherTurn("private plan", "Answer", source)))).toEqual([
				{ type: "text", text: "Answer" },
			]);
		});

		it("leaves the restored reasoning out under omitDemotedReasoning", () => {
			const opts = { omitDemotedReasoning: true };
			expect(blocksFor(conversation(codexTurn), opts)).toEqual([{ type: "text", text: "Codex answer" }]);
			expect(blocksFor(conversation(kimiTurn({ credentialId: OTHER_CREDENTIAL })), opts)).toEqual([
				{ type: "text", text: "Kimi answer" },
			]);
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
		const blocks = toolTurnBlocks(
			makeModel({ provider, id, baseUrl }),
			[thinking("prior reasoning", "sig_prior")],
			{ provider, model: source },
			{ provider, model: id },
		);
		expect(ofType(blocks, "thinking")).toEqual([]);
		expect(ofType(blocks, "text")[0]?.text).toContain("prior reasoning");
		expect(JSON.stringify(blocks)).not.toContain("sig_prior");
	});
});

describe("Latest-turn foreign thinking signatures (model switch mid tool-loop)", () => {
	// A kimi-code turn (foreign signing scheme) left as the LATEST assistant of a tool
	// loop must not replay its signature to official Anthropic. The strip keys on the
	// issuer (source provider ≠ target provider).
	const fable = official("claude-fable-5");
	const KIMI_SIG = "kimi-issued-foreign-signature";

	it.each(["toolUse", "stop"] as const)(
		"demotes a foreign-signed latest tool-use turn for official Anthropic (stopReason %s)",
		stopReason => {
			const blocks = toolTurnBlocks(fable, [thinking("kimi reasoning", KIMI_SIG), text("visible nit")], {
				provider: "kimi-code",
				model: "k3",
				stopReason,
			});
			expect(ofType(blocks, "thinking")).toEqual([]);
			expect(JSON.stringify(blocks)).not.toContain(KIMI_SIG);
			expect(ofType(blocks, "text").map(b => b.text)).toEqual([
				renderDemotedThinking(fable.id, "kimi reasoning"),
				"visible nit",
			]);
			expect(toolUseId(blocks)).toBe("toolu_prior");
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

	it("demotes unsigned thinking beside signed thinking in one message and omits it on request (#21745)", () => {
		// A gateway that fails over inside one stream: the failed attempt's thinking closes
		// unsigned, and the next upstream's signed thinking follows in the same message. The
		// target is a non-signing proxy, so the block reaches this encoder (transformMessages
		// already drops same-model unsigned thinking on signing targets).
		const target = makeModel({ provider: "claude-gateway", id: "claude-opus-4-8" });
		const content = [
			thinking("ABANDONED_THINKING_7341"),
			thinking("COMPLETED_THINKING_9256", "sig_9256"),
			text("Checking the file."),
		];
		const blocks = toolTurnBlocks(target, content, { provider: "claude-gateway", model: "claude-opus-4-8" });
		// Without the opt-out it still replays as demoted text, now counted for recovery.
		expect(ofType(blocks, "thinking")).toEqual([
			{ type: "thinking", thinking: "COMPLETED_THINKING_9256", signature: "sig_9256" },
		]);
		expect(ofType(blocks, "text").map(b => b.text)).toContain(
			renderDemotedThinking(target.id, "ABANDONED_THINKING_7341"),
		);
		const omitted = toolTurnBlocks(
			target,
			content,
			{ provider: "claude-gateway", model: "claude-opus-4-8" },
			undefined,
			{ omitDemotedReasoning: true },
		);
		expect(JSON.stringify(omitted)).not.toContain("ABANDONED_THINKING_7341");
		expect(ofType(omitted, "thinking")).toEqual([
			{ type: "thinking", thinking: "COMPLETED_THINKING_9256", signature: "sig_9256" },
		]);
	});
});
