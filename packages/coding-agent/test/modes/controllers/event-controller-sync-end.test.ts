import { describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { SyncEndUpdate } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "../../helpers/t-coding-agen-1";

useEventControllerEnv();

function fixture() {
	let notify: ((update: SyncEndUpdate) => void) | undefined;
	const ctx = createInteractiveModeContext({
		session: {
			onSyncEnd: listener => {
				notify = listener;
				return () => {};
			},
		},
	});
	const workingRow = vi.spyOn(ctx, "setWorkingMessage");
	const controller = new EventController(ctx);
	controller.subscribeToAgent();
	return { ctx, controller, workingRow, notify: (update: SyncEndUpdate) => notify!(update) };
}

/** The user's prompt, the draft a review replaced, then the rewrite streamed as the visible reply. */
async function replacedReply(draftText: string, rewriteText: string) {
	const f = fixture();
	f.ctx.presentMessage({ role: "user", content: "ship it?", timestamp: 0 } as AgentMessage);
	f.notify({ phase: "revising", replacedDraft: assistant(draftText) });
	await f.controller.runSerialized(async () => {});
	const rewrite = assistant(rewriteText, { timestamp: 2 });
	await emit(f.controller, "message_start", { message: assistant([], { timestamp: 2 }) });
	await emit(f.controller, "message_end", { message: rewrite });
	f.notify({ phase: undefined });
	return { ...f, transcript: () => renderTranscript(f.ctx).join("\n") };
}

describe("EventController advisor.syncEnd", () => {
	it("names each phase of a held reply and gives the row back when the reply shows", () => {
		const { workingRow, notify } = fixture();
		notify({ phase: "writing" });
		notify({ phase: "reviewing" });
		notify({ phase: undefined });
		expect(workingRow.mock.calls).toEqual([["Writing reply…"], ["Reviewing reply…"], []]);
	});

	it("folds a replaced draft to its label, opens it with the transcript's expansion, and shows the rewrite", async () => {
		const { ctx, transcript } = await replacedReply("Draft body to fold away.", "Rewritten answer.");

		const folded = transcript();
		expect(folded).toContain("Draft replaced after review");
		expect(folded).not.toContain("Draft body to fold away.");
		expect(folded).toContain("Rewritten answer.");

		contextDisplay(ctx).toolOutputExpanded.set(true);
		const open = transcript();
		expect(open).toContain("Draft body to fold away.");
		expect(open).toContain("Rewritten answer.");
		// The draft reads before the rewrite that replaced it.
		expect(open.indexOf("Draft body to fold away.")).toBeLessThan(open.indexOf("Rewritten answer."));
	});

	it("leaves the prompt's reaction to the rewrite, not the unseen draft", async () => {
		const { transcript } = await replacedReply("👎 Draft that frowns.", "🚀 Shipping now.");
		const rows = transcript().split("\n");
		// The reaction badges the prompt bubble's top row; the rewrite's prose loses its opening emoji.
		expect(rows[0]).toEndWith("🚀");
		expect(rows.join("\n")).not.toContain("👎");
		expect(rows.some(row => row.includes("Shipping now.") && !row.includes("🚀"))).toBe(true);
	});
});
