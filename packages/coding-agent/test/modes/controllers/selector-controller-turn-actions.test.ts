import { beforeAll, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { initTheme } from "../../../src/ui/theme/service";
import { useSessionHarness } from "../../helpers/agent-session-9";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(() => {
	initTheme();
});

function entry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message } as SessionEntry;
}

const prompt = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp }) as AgentMessage;
const answer = (timestamp: number) =>
	({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp }) as unknown as AgentMessage;

/** In-place navigation a rewind asks for: picker/turn-action defaults, never a summary. */
const REWIND = { summarize: false, customInstructions: undefined, allowAskReopen: true, requireIdle: true };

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
	const ctx = {
		sessionManager: {
			getBranch: () => branch,
			getEntry: (id: string) => branch.find(e => e.id === id),
			getLeafId: () => leaf,
		},
		session: { navigateTree, isBusyForSnapshot: false, abortForRewind: async () => {} },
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
	return { controller: new SelectorController(ctx), navigateTree, editor, statuses };
}

describe("SelectorController turn actions", () => {
	it("retries an answer's turn: rewinds past its prompt and sends that prompt again", async () => {
		const h = harness();

		await h.controller.runTurnAction("retry", { role: "assistant", at: 21 });

		expect(h.navigateTree).toHaveBeenCalledWith("u2", REWIND);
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
		expect(h.editor).toMatchObject({ text: "first prompt", submitted: [] });
		expect(h.statuses).toEqual([]);
	});
});

describe("SelectorController turn actions on a prompt with a missing recording", () => {
	const sessions = useSessionHarness();

	/** An older rewind kept this prompt's audio chip and dropped the recording behind it. */
	const damaged = (timestamp: number): UserMessage => ({
		role: "user",
		richText: ["same words ", { type: "audio", n: 1, link: "local://lost.wav" }],
		content: [{ type: "text", text: "same words " }],
		timestamp,
	});

	/** A real session whose requests wait in the mock until they are aborted. */
	function setup() {
		const { session } = sessions.create({ mock: { handler: { content: ["late"], delayMs: 60_000 } } });
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			eventController: { resetTranscriptAnchors: () => {} },
			cancelPendingSubmission: vi.fn(() => false),
			cancelGoalContinuation: vi.fn(),
		});
		return { session, sessionManager: session.sessionManager, ctx, controller: new SelectorController(ctx) };
	}

	/** Prompts and returns once the prompt is on the branch, its turn still unanswered. */
	async function start(session: AgentSession, text: string, richText?: UserMessage["richText"]) {
		const recorded = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") recorded.resolve();
		});
		const run = session.prompt(text, { richText });
		await recorded.promise;
		await session.settleInFlightMessagePersistence();
		return { run };
	}

	it("refuses to edit it before touching the running turn, queued input or the draft", async () => {
		const { session, sessionManager, ctx, controller } = setup();
		sessionManager.appendMessage(damaged(10));
		const { run } = await start(session, "running");
		try {
			await session.steer("queued steer");
			await session.followUp("queued follow-up");
			ctx.compactionQueuedMessages = [{ text: "held for compaction", mode: "followUp" }];
			ctx.composer.setText("typed later");
			const queued = session.getQueuedMessages();
			const leaf = sessionManager.getLeafId();

			await controller.runTurnAction("edit", { role: "user", at: 10 });

			expect(ctx.showError).toHaveBeenCalledTimes(1);
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("audio #1"));
			expect(session.isStreaming).toBe(true);
			expect(session.getQueuedMessages()).toEqual(queued);
			expect(ctx.compactionQueuedMessages).toHaveLength(1);
			expect(ctx.cancelPendingSubmission).not.toHaveBeenCalled();
			expect(ctx.cancelGoalContinuation).not.toHaveBeenCalled();
			expect(ctx.composer.text()).toBe("typed later");
			expect(sessionManager.getLeafId()).toBe(leaf);
		} finally {
			await session.abort();
			session.clearQueue();
			await run;
		}
	});

	it("still stops the unanswered turn on Esc when its own prompt is damaged", async () => {
		const { session, ctx, controller } = setup();
		const { run } = await start(session, "same words ", damaged(10).richText);
		try {
			await controller.restoreUnstartedTurn();
			expect(session.isStreaming).toBe(false);
			expect(ctx.showError).toHaveBeenCalledTimes(1);
			expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("audio #1"));
		} finally {
			await session.abort();
			await run;
		}
	});

	it("refuses one recorded only as the abort unwinds, found by its exact submission time", async () => {
		const { session, sessionManager, ctx, controller } = setup();
		// Same words in another turn: never this action's target.
		sessionManager.appendMessage({ role: "user", content: "same words ", timestamp: 10 });
		vi.spyOn(session, "abortForRewind").mockImplementation(async () => {
			sessionManager.appendMessage(damaged(50));
		});
		const pending = { text: "same words ", submittedAt: 50, started: true, cancelled: false };

		await controller.runTurnAction("edit", { role: "user", at: 50 }, pending);

		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("audio #1"));
		expect(sessionManager.getBranch().at(-1)).toMatchObject({ message: { timestamp: 50 } });
		expect(ctx.composer.text()).toBe("");
	});
});
