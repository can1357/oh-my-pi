import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { initTheme } from "../../../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

function entry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message } as SessionEntry;
}

const prompt = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const answer = (timestamp: number) =>
	({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp }) as unknown as AgentMessage;

/** In-place navigation a rewind asks for: picker/turn-action defaults, never a summary, as the person's request. */
const REWIND = {
	summarize: false,
	customInstructions: undefined,
	allowAskReopen: true,
	requireIdle: true,
	origin: "outside",
};

/** u1 (t=10) → a1 (t=11) → u2 (t=20) → a2 (t=21), the leaf at a2. */
function harness(draft = "") {
	const branch = [
		entry("u1", null, prompt("first prompt", 10)),
		entry("a1", "u1", answer(11)),
		entry("u2", "a1", prompt("second prompt", 20)),
		entry("a2", "u2", answer(21)),
	];
	const prompts: Record<string, string> = { u1: "first prompt", u2: "second prompt" };
	const editor = { text: draft, submitted: [] as string[] };
	const statuses: string[] = [];
	let leaf = "a2";
	// A user prompt rewinds past itself and hands its draft back; any other entry becomes the leaf.
	const navigateTree = vi.fn(async (id: string, _options?: object) => {
		const target = branch.find(e => e.id === id)!;
		leaf = id in prompts ? (target.parentId ?? "") : id;
		return { cancelled: false, editorText: prompts[id] };
	});
	/** "rewind resolved" when the promise `withRewind` returned resolves, "submit" when the composer sends. */
	const order: string[] = [];
	const withRewind = vi.fn((_abort: boolean, move: () => Promise<unknown>) => {
		const rewound = move();
		void rewound.then(() => order.push("rewind resolved"));
		return rewound;
	});
	const ctx = {
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => branch.find(e => e.id === id),
			getLeafId: () => leaf,
		},
		session: { navigateTree, isBusyForSnapshot: false, withRewind },
		eventController: { resetTranscriptAnchors: () => {} },
		statusLine: { refresh: () => {} },
		cancelGoalContinuation: () => {},
		cancelPendingSubmission: () => false,
		updatePendingMessagesDisplay: () => {},
		clearTransientSessionUi: () => {},
		composer: {
			text: () => editor.text,
			richText: () => [editor.text],
			pendingImages: [],
			pendingImageLinks: [],
			setRichText: (rich: unknown[]) => {
				editor.text = rich
					.flat(Infinity)
					.filter(part => typeof part === "string")
					.join("");
			},
			setDraft: (text: string) => {
				editor.text = text;
			},
			submit: () => {
				editor.submitted.push(editor.text);
				editor.text = "";
				order.push("submit");
			},
		},
		truncateTranscriptFromMessage: () => false,
		renderInitialMessages: vi.fn(async () => {}),
		reloadTodos: vi.fn(async () => {}),
		showStatus: (message: string) => {
			statuses.push(message);
		},
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { controller: new SelectorController(ctx), navigateTree, withRewind, editor, statuses, order };
}

describe("SelectorController turn actions", () => {
	it("retries an answer's turn: rewinds past its prompt and sends that prompt again", async () => {
		const h = harness();

		await h.controller.runTurnAction("retry", { role: "assistant", at: 21 });

		expect(h.navigateTree).toHaveBeenCalledWith("u2", REWIND);
		// A turn's rewind stops the run first, also on an idle session.
		expect(h.withRewind).toHaveBeenCalledWith(true, expect.any(Function));
		expect(h.editor.submitted).toEqual(["second prompt"]);
		expect(h.statuses).toEqual([]);
	});

	it("keeps an unsent draft: retry refuses instead of sending over it", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("retry", { role: "user", at: 10 });

		expect(h.navigateTree).not.toHaveBeenCalled();
		expect(h.editor).toMatchObject({ text: "half-typed", submitted: [] });
	});

	it("edits a prompt into the editor in place, without a status toast", async () => {
		const h = harness("half-typed");

		await h.controller.runTurnAction("edit", { role: "user", at: 10 });

		expect(h.navigateTree).toHaveBeenCalledWith("u1", REWIND);
		expect(h.withRewind).toHaveBeenCalledWith(true, expect.any(Function));
		expect(h.editor).toMatchObject({ text: "first prompt", submitted: [] });
		expect(h.statuses).toEqual([]);
	});

	// Failure mode: the prompt is sent while the rewind still holds queue drains, before the deliveries it held go out.
	it("retries a prompt cancelled before dispatch: sends it again only after the rewind resolved", async () => {
		const h = harness();

		await h.controller.runTurnAction(
			"retry",
			{ role: "user", at: 30 },
			{ text: "cancelled prompt", submittedAt: 30, cancelled: false, started: false },
		);

		expect(h.navigateTree).not.toHaveBeenCalled();
		expect(h.editor.submitted).toEqual(["cancelled prompt"]);
		expect(h.order).toEqual(["rewind resolved", "submit"]);
	});
});
