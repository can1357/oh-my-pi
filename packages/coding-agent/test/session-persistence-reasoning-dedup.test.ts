import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ProviderPayload } from "@oh-my-pi/pi-ai";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "./utilities";

const TRUNCATION_NOTICE = "[Session persistence truncated large content]";
const BIG = 600_000;

/** Persist one assistant entry and return the message as it would be re-read from the JSONL line. */
function persist(content: AssistantMessage["content"], providerPayload?: ProviderPayload): AssistantMessage {
	using tempDir = TempDir.createSync("@pi-session-reasoning-");
	const entry: SessionMessageEntry = {
		type: "message",
		id: "entry-1",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			...assistantMsg(""),
			content,
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-5.2-codex",
			providerPayload,
		},
	};
	const persisted = JSON.parse(JSON.stringify(prepareEntryForPersistence(entry, new BlobStore(tempDir.path()))));
	return (persisted as SessionMessageEntry).message as AssistantMessage;
}

const reasoningItem = (id: string, encrypted_content: string) => ({ type: "reasoning", id, encrypted_content });

// The happy path (duplicate dropped, durable copy reloaded) lives in signature-persistence.test.ts;
// these pin the safety branches.
describe("session reasoning-signature dedup", () => {
	it("drops only signatures the payload covers, keeping orphans", () => {
		const covered = reasoningItem("rs_covered", "ENC_COVERED");
		const orphanSignature = JSON.stringify(reasoningItem("rs_orphan", "ENC_ORPHAN"));

		const message = persist(
			[
				{ type: "thinking", thinking: "covered", thinkingSignature: JSON.stringify(covered) },
				{ type: "thinking", thinking: "orphan", thinkingSignature: orphanSignature },
			],
			{ type: "openaiResponsesHistory", provider: "openai-codex", items: [covered] },
		);

		const signatures = message.content.map(block =>
			block.type === "thinking" ? block.thinkingSignature : block.type,
		);
		expect(signatures).toEqual([undefined, orphanSignature]);
	});

	it("leaves thinkingSignatures untouched when there is no provider payload", () => {
		const signature = JSON.stringify(reasoningItem("rs_1", "ENC"));
		const message = persist([{ type: "thinking", thinking: "reasoning", thinkingSignature: signature }]);
		expect(message.content).toMatchObject([{ type: "thinking", thinkingSignature: signature }]);
	});
});

describe("session atomic reasoning persistence", () => {
	it("keeps oversized signed thinking and redactedThinking verbatim but truncates unsigned blocks", () => {
		const [signed, redacted, unsigned, text] = persist([
			{ type: "thinking", thinking: "x".repeat(BIG), thinkingSignature: "sig-abc" },
			{ type: "redactedThinking", data: "r".repeat(BIG) },
			{ type: "thinking", thinking: "y".repeat(BIG) },
			{ type: "text", text: "z".repeat(BIG) },
		]).content;

		if (signed?.type !== "thinking" || redacted?.type !== "redactedThinking") {
			throw new Error("Expected signed thinking then redactedThinking");
		}
		expect(signed.thinking).toBe("x".repeat(BIG));
		expect(signed.thinkingSignature).toBe("sig-abc");
		expect(redacted.data).toBe("r".repeat(BIG));
		for (const block of [unsigned, text]) {
			const body = block?.type === "thinking" ? block.thinking : block?.type === "text" ? block.text : "";
			expect(body.length).toBeLessThan(BIG);
			expect(body.endsWith(TRUNCATION_NOTICE)).toBe(true);
		}
	});
});
