import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getTestModel } from "./helpers/model-fixtures";

const copilotModel = getTestModel("github-copilot", model => model.api === "openai-responses" && model.reasoning);

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
});

/** A Copilot final reply carrying connection-bound native replay history, as a live turn persists it. */
function copilotDraft(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{
				type: "thinking",
				thinking: "Reasoning summary",
				thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_stale", encrypted_content: "enc_stale" }),
			},
			{ type: "text", text: "Draft the advisor replaced" },
		],
		api: copilotModel.api,
		provider: copilotModel.provider,
		model: copilotModel.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		providerPayload: createOpenAIResponsesHistoryPayload(copilotModel.provider, [
			{ type: "reasoning", encrypted_content: "enc_stale" },
		]),
	};
}

describe("replaced drafts on resume", () => {
	it("strips a Copilot draft's stale native replay metadata before it re-enters the model context", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-replaced-draft-replay-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const sm = SessionManager.create(dir, dir);
		sm.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
		sm.appendReplacedDraft(copilotDraft());
		// The rewrite, a plain reply without native history.
		sm.appendMessage({ ...copilotDraft(), content: [{ type: "text", text: "Rewrite" }], providerPayload: undefined });
		await sm.flush();
		const file = sm.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await sm.close();

		const opened = await SessionManager.open(file, dir);
		try {
			const entry = opened.getEntries().find(candidate => candidate.type === "replaced_draft");
			if (entry?.type !== "replaced_draft") throw new Error("Expected the replaced draft entry");
			expect(entry.message.providerPayload).toBeUndefined();
			const thinking = entry.message.content.find(block => block.type === "thinking");
			expect(thinking?.type === "thinking" ? thinking.thinkingSignature : "missing").toBeUndefined();

			const draft = opened.buildSessionContext().messages.find(message => message.role === "assistant");
			expect(draft?.role === "assistant" ? draft.providerPayload : "missing").toBeUndefined();
		} finally {
			await opened.close();
		}
	});
});
