import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	createHarmonyAuditEvent,
	detectHarmonyLeak,
	detectHarmonyLeakInAssistantMessage,
	extractHarmonyRemoved,
	isHarmonyLeakMitigationTarget,
	recoverHarmonyToolCall,
	signalListLabel,
} from "@oh-my-pi/pi-ai/utils/harmony-leak";
import corpus from "./fixtures/harmony-leak-corpus.json" with { type: "json" };
import { assistantMessage, testModel } from "./helpers/uai2";

interface CorpusPositive {
	id: string;
	kind: "edit_dsl" | "edit_json" | "eval";
	expectation: "recover" | "abort";
	input: string | null;
	argJson: string | null;
}
interface CorpusNegative {
	name: string;
	input: string;
}
const positives = corpus.positives as CorpusPositive[];
const negatives = corpus.negatives as CorpusNegative[];

// Mitigation is a provider-wide rule (`providers/openai-codex.kdl`), so any
// Codex id resolves it; a bare spec keeps this independent of the bundled roster.
const codexModel = testModel("openai-codex-responses", "openai-codex", "gpt-5.5", {
	baseUrl: "https://chatgpt.com/backend-api/codex",
});
const anthropicModel = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", {
	baseUrl: "https://api.anthropic.com",
});

function makeToolCallMessage(toolName: string, input: string | null, argJson: string | null = null): AssistantMessage {
	const args = input !== null ? { input } : argJson !== null ? (JSON.parse(argJson) as Record<string, unknown>) : {};
	return assistantMessage([{ type: "toolCall", id: "call_test", name: toolName, arguments: args }]);
}

/** Detect (with a whole-payload-trailing boundary) and recover; `detection` must exist. */
function detectAndRecover(message: AssistantMessage) {
	const detection = detectHarmonyLeakInAssistantMessage(message, wholePayloadTrailing);
	expect(detection).toBeDefined();
	return { detection: detection!, recovered: recoverHarmonyToolCall(message, detection!) };
}

/** Cleaned `input` of a recovered tool call: ends with the *** Abort sentinel and no longer carries the marker. */
function expectAbortSentinel(recovered: AssistantMessage | undefined): string {
	const block = recovered?.content[0];
	if (block?.type !== "toolCall" || typeof block.arguments.input !== "string")
		throw new Error("expected toolCall input");
	expect(block.arguments.input).toMatch(/\n\*\*\* Abort\n$/);
	expect(block.arguments.input).not.toContain("to=functions.");
	return block.arguments.input;
}

// Corpus tool-arg entries are wholly-contaminated args captured from real
// production leaks. detectHarmonyLeakInAssistantMessage keeps the tool_arg
// surface inert without a parse boundary (the production default), so these
// tests inject a boundary at 0 — the entire payload is treated as trailing
// garbage past the valid parse — to exercise tool-arg detection and recovery.
const wholePayloadTrailing = () => 0;

it("isHarmonyLeakMitigationTarget follows the resolved compatibility policy", () => {
	expect(codexModel.compat).toMatchObject({ harmonyLeakMitigation: true });
	expect(isHarmonyLeakMitigationTarget(codexModel)).toBe(true);
	expect(isHarmonyLeakMitigationTarget(anthropicModel)).toBe(false);
});

describe("detectHarmonyLeak", () => {
	// Base content guards (co-signal requirement, fence exemption) are surface-independent; the extra `tool_arg`
	// `T`-gate would mask them, so negatives run on a surface without it. User-message exemption is the caller's.
	it.each([
		...negatives.map(neg => [neg.name, neg.input] as const),
		["user prose mentioning the marker", "I read about to=functions.edit in the docs."] as const,
	])("does not trip on %s", (_name, input) => {
		expect(detectHarmonyLeak(input, "assistant_text")).toBeUndefined();
	});

	it("does not trip on a partial marker split at a streaming chunk boundary", () => {
		expect(detectHarmonyLeak("...to=funct", "tool_arg")).toBeUndefined();
		expect(detectHarmonyLeak("...to=functions.", "tool_arg")).toBeUndefined();
	});

	it.each(positives.filter(pos => (pos.input ?? pos.argJson) !== null).map(pos => [pos.id, pos] as const))(
		"%s trips with M plus a co-signal",
		(_id, pos) => {
			const detection = detectHarmonyLeak((pos.input ?? pos.argJson)!, "tool_arg", {
				toolName: pos.kind === "eval" ? "eval" : "edit",
				parsedEnd: 0,
			});
			expect(detection?.signals.length).toBeGreaterThan(0);
			for (const signal of detection!.signals) {
				expect(signal.classes.length).toBeGreaterThanOrEqual(2);
				expect(signal.classes).toContain("M");
			}
		},
	);

	it("gates tool_arg detection on the marker trailing the parse boundary", () => {
		// The strongest co-signals a legitimate edit of these very fixtures would carry inside its `input`.
		const embedded = "header line one\nanalysis to=functions.edit code 大发官网";
		// No boundary (production default) or marker before it: no false hard-abort.
		expect(detectHarmonyLeak(embedded, "tool_arg")).toBeUndefined();
		expect(detectHarmonyLeak(embedded, "tool_arg", { parsedEnd: embedded.length })).toBeUndefined();
		// The gate is tool_arg-specific.
		expect(detectHarmonyLeak(embedded, "assistant_text")?.signals.some(s => s.classes.includes("M"))).toBe(true);
		const trailing = detectHarmonyLeak(embedded, "tool_arg", { parsedEnd: embedded.indexOf("analysis") });
		expect(trailing?.signals.length).toBeGreaterThan(0);
		expect(trailing!.signals.every(s => s.classes.includes("T"))).toBe(true);
	});
});

const editDsl = positives.filter(p => p.kind === "edit_dsl");
const editJson = positives.filter(p => p.kind === "edit_json");

describe("recoverHarmonyToolCall", () => {
	it.each(editDsl.map(fix => [fix.id, fix] as const))(
		"%s: edit DSL truncates args to the *** Abort sentinel",
		(_id, fix) => {
			const message = makeToolCallMessage("edit", fix.input, fix.argJson);
			const { recovered } = detectAndRecover(message);
			// The cleaned input is a strict prefix of the original (plus the sentinel).
			expect(expectAbortSentinel(recovered?.message).length).toBeLessThan(fix.input!.length + 16);
			// Encrypted reasoning blob is dropped (we cannot validate it isn't contaminated).
			expect(recovered!.message.providerPayload).toBeUndefined();
			expect(recovered!.removed).toContain("to=functions.");
			// Idempotent: the cleaned message no longer trips.
			expect(detectHarmonyLeakInAssistantMessage(recovered!.message, wholePayloadTrailing)).toBeUndefined();
		},
	);

	it.each(positives.filter(p => p.kind === "eval").map(fix => [fix.id, fix] as const))(
		"%s: eval cleaned input ends with the *** Abort sentinel",
		(_id, fix) => {
			expectAbortSentinel(detectAndRecover(makeToolCallMessage("eval", fix.input, fix.argJson)).recovered?.message);
		},
	);

	it.each([
		// argJson cases lack a string `input`, or their `input` doesn't start with `@<path>`.
		...editJson.map(
			fix => [`${fix.id} (edit JSON-schema)`, makeToolCallMessage("edit", fix.input, fix.argJson)] as const,
		),
		// Apply_patch envelope: its parser doesn't recognize *** Abort, so abort-and-retry instead.
		[
			"apply_patch-shaped edit input",
			makeToolCallMessage(
				"edit",
				"*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch\n analysis to=functions.edit code 大发官网",
			),
		] as const,
		// `read` trips (`G` changedFiles + `M`) but is not in the recovery registry.
		[
			"a tool outside the recovery registry",
			makeToolCallMessage(
				"read",
				'{"path":"src/foo.ts","sel":"raw"} \tchangedFiles to=functions.read code  天天中彩票',
			),
		] as const,
	])("detects but refuses to recover %s", (_label, message) => {
		expect(detectAndRecover(message).recovered).toBeUndefined();
	});
});

describe("extractHarmonyRemoved", () => {
	it("returns the contaminated tail of a tool argument or an assistant text block", () => {
		const fix = editJson[0];
		const toolMessage = makeToolCallMessage("edit", fix.input, fix.argJson);
		const toolDetection = detectHarmonyLeakInAssistantMessage(toolMessage, wholePayloadTrailing)!;
		expect(extractHarmonyRemoved(toolMessage, toolDetection)).toStartWith("to=functions.");

		const textMessage = assistantMessage([
			{ type: "text", text: "Some prose. analysis to=functions.edit code 大发官网" },
		]);
		const textDetection = detectHarmonyLeakInAssistantMessage(textMessage)!;
		expect(extractHarmonyRemoved(textMessage, textDetection)).toContain("to=functions.");
	});
});

describe("createHarmonyAuditEvent", () => {
	it("captures sha + redacted preview by default; raw blob hidden", () => {
		const fix = editDsl[0];
		const { detection, recovered } = detectAndRecover(makeToolCallMessage("edit", fix.input, fix.argJson));
		const event = createHarmonyAuditEvent({
			action: "truncate_resume",
			detection,
			model: codexModel,
			retryN: 0,
			removed: recovered!.removed,
		});
		expect(event.removedLen).toBe(recovered!.removed.length);
		expect(event.removedSha8).toMatch(/^[0-9a-f]{8}$/);
		expect(event.removedBlob).toBeUndefined();
		// Junk-only redaction: every non-junk char becomes `·`; marker tokens are kept verbatim.
		expect(event.removedPreview.length).toBeGreaterThan(0);
		expect(event.signal).toBe(signalListLabel(detection.signals));
	});
});
