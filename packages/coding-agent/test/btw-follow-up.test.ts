import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { SPACE_HOLD_RELEASE_MS, type SpaceHoldHandler } from "@oh-my-pi/pi-coding-agent/config/keybindings/space-hold";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { type BtwHistoryRecord, BtwHistoryStore, getBtwTurns } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DictationTarget } from "@oh-my-pi/pi-coding-agent/stt";
import { BtwHistoryModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/btw-history-panel-model";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import * as atomicFile from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { BtwHistoryPanel } from "../src/ui/overlays/panels/btw-history-panel";
import { btwShellMembers, historySheet, inlineText } from "./helpers/btw-ui";
import { keyEvent } from "./helpers/input-harness";
import { assistantMessage } from "./helpers/ucodingagen12";

interface TurnArgs {
	promptText: string;
	history?: readonly Message[];
	conversationKey?: string;
	onTextDelta?: (delta: string) => void;
	signal?: AbortSignal;
}

interface TurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
}

interface PendingTurn extends PromiseWithResolvers<TurnResult> {
	args: TurnArgs;
}

function answer(text: string): TurnResult {
	return { replyText: text, assistantMessage: assistantMessage([{ type: "text", text }], { timestamp: Date.now() }) };
}

async function drain(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

/** An async hook that blocks at `pass` until `release`. */
function barrier() {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: () => released.resolve(),
		pass: async () => {
			entered.resolve();
			await released.promise;
		},
	};
}

/** Plain text, `~` for home, no control characters, within `width` columns. */
function expectSafe(message: string, width?: number): void {
	expect(message).toContain("EACCES");
	expect(message).not.toContain(os.homedir());
	expect(message).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
	if (width) expect(Bun.stringWidth(message)).toBeLessThanOrEqual(width);
}

const hostileError = (file: string) =>
	new Error(`\x1b[2JEACCES: open '${os.homedir()}/${file}'\r\n\t${"detail ".repeat(100)}`);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function records(manager: SessionManager): Promise<readonly BtwHistoryRecord[]> {
	const artifacts = manager.getArtifactsDir();
	if (!artifacts) throw new Error("Expected persisted session artifacts");
	return (await BtwHistoryStore.open(artifacts)).getRecords();
}

async function harness() {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-follow-up-"));
	const manager = SessionManager.create(directory, directory);
	const managers = [manager];
	const requests: PendingTurn[] = [];
	const runEphemeralTurn = vi.fn((args: TurnArgs) => {
		const pending = { ...Promise.withResolvers<TurnResult>(), args };
		requests.push(pending);
		return pending.promise;
	});
	const speech = { start: vi.fn((_target: DictationTarget) => {}), end: vi.fn((_target: DictationTarget) => {}) };
	const handleImagePathPaste = vi.fn(async (_path: string) => {});
	const ctx = {
		...btwShellMembers(new Shell()),
		session: { model: { provider: "anthropic", id: "claude-sonnet-4-5" }, isStreaming: false, runEphemeralTurn },
		settings: Settings.isolated(),
		keybindings: KeybindingsManager.inMemory(),
		sessionManager: manager,
		showStatus: vi.fn(),
		showError: vi.fn(),
		handleBtwBranch: vi.fn(async () => {}),
		handleImagePaste: vi.fn(async () => false),
		handleImagePathPaste,
		// Push-to-talk as the interactive mode wires it: what a recognized hold starts, dictating into `target`.
		dictationSpaceHold: (target: DictationTarget): SpaceHoldHandler => ({
			enabled: () => true,
			onStart: () => speech.start(target),
			onEnd: () => speech.end(target),
		}),
	} as unknown as InteractiveModeContext;
	const controller = new BtwController(ctx);
	cleanups.push(async () => {
		await controller.dispose();
		for (const item of managers) await item.flush();
		await fs.rm(directory, { recursive: true, force: true });
	});
	manager.appendMessage({ role: "user", content: "Main task remains untouched", timestamp: Date.now() });
	await manager.ensureOnDisk();

	const last = () => requests.at(-1)!;
	const settle = async () => {
		await drain();
		await controller.flush();
	};
	const complete = async (text: string) => {
		last().resolve(answer(text));
		await settle();
	};
	const fail = async (error: Error) => {
		last().reject(error);
		await settle();
	};
	const root = async (question: string, text: string): Promise<BtwHistoryRecord> => {
		await controller.start(question);
		await complete(text);
		return (await records(ctx.sessionManager)).find(item => item.question === question)!;
	};
	const history = async () => {
		await controller.start("");
		return historySheet(ctx.shell);
	};
	/** Collects every `startFollowUp` result, including ones the panel starts. */
	const watchStarts = () => {
		const results: Promise<boolean>[] = [];
		const start = controller.startFollowUp.bind(controller);
		vi.spyOn(controller, "startFollowUp").mockImplementation((...args) => {
			results.push(start(...args));
			return results.at(-1)!;
		});
		return results;
	};
	const copyFromHistory = async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		(await history()).press("c");
		await drain();
		return copy;
	};
	const switchSession = (next: SessionManager) => {
		managers.push(next);
		ctx.sessionManager = next;
	};
	const moveRefused = async () => {
		const operation = vi.fn(async () => true);
		expect(await controller.withSessionMove(operation)).toBe(false);
		expect(operation).not.toHaveBeenCalled();
		return operation;
	};

	return {
		directory,
		manager,
		ctx,
		controller,
		requests,
		runEphemeralTurn,
		speech,
		handleImagePathPaste,
		last,
		settle,
		complete,
		fail,
		root,
		history,
		watchStarts,
		copyFromHistory,
		switchSession,
		moveRefused,
	};
}

describe("BTW follow-up lifecycle", () => {
	it("keeps a question's images in BTW history and sends them again with every follow-up", async () => {
		const h = await harness();
		const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
		await h.controller.start("What is wrong here? [Image #1]", { images: [screenshot] });
		await h.complete("The button covers the title.");
		const topic = (await records(h.manager))[0]!;
		expect(topic.images).toEqual([screenshot]);
		expect(await h.controller.startFollowUp(topic.id, "How do I fix it?")).toBe(true);
		expect(h.last().args.history?.[0]?.content).toContainEqual(screenshot);
	});

	it("blocks flushing, relocation, branching and disposal after a terminal CAS failure without losing the answer", async () => {
		const h = await harness();
		await h.controller.start("Keep the final answer");
		const topic = (await records(h.manager))[0]!;
		const recordPath = path.join(h.manager.getArtifactsDir()!, "btw-history", `entry-${topic.id}.json`);
		const originalBytes = await Bun.file(recordPath).text();
		const failed = Promise.withResolvers<void>();
		vi.spyOn(h.ctx, "showError").mockImplementation(() => failed.resolve());
		try {
			const externalBytes = JSON.stringify({ ...JSON.parse(originalBytes), answer: "External content" });
			await Bun.write(recordPath, externalBytes);
			h.last().resolve(answer("Unsaved final answer"));
			await failed.promise;
			await expect(h.controller.flush()).rejects.toThrow("BTW history could not be saved");
			await expect(h.controller.flush()).rejects.toThrow("BTW history could not be saved");
			const operation = await h.moveRefused();
			expect(await h.controller.handleBranch()).toBe(false);
			expect(h.ctx.handleBtwBranch).not.toHaveBeenCalled();
			await expect(h.controller.dispose()).rejects.toThrow("BTW history could not be saved");
			const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
			expect(await h.controller.handleCopy()).toBe(true);
			expect(copy).toHaveBeenCalledWith("Unsaved final answer");
			expect(await Bun.file(recordPath).text()).toBe(externalBytes);

			// Restoring the exact revision repairs this synthetic conflict without
			// letting recovery silently rebase over another writer's contents.
			await Bun.write(recordPath, originalBytes);
			await h.controller.flush();
			expect((await records(h.manager))[0]?.answer).toBe("Unsaved final answer");
			expect(await h.controller.withSessionMove(operation)).toBe(true);
			expect(operation).toHaveBeenCalledTimes(1);
		} finally {
			// Keep teardown safe even if an earlier assertion fails before repair.
			if ((await Bun.file(recordPath).text()).includes("External content")) {
				await Bun.write(recordPath, originalBytes);
				await h.controller.flush();
			}
		}
	});

	it("retries a failed terminal I/O checkpoint after storage recovers before allowing a move", async () => {
		const h = await harness();
		await h.controller.start("Survive a storage error");
		const failed = Promise.withResolvers<void>();
		const writeFileAtomically = atomicFile.writeFileAtomically;
		const storageError = hostileError("blocked directory/btw.json");
		const shown = vi.spyOn(h.ctx, "showError");
		let unavailable = true;
		vi.spyOn(atomicFile, "writeFileAtomically").mockImplementation(async (file, content, mode) => {
			if (unavailable && file.startsWith(h.directory) && file.endsWith(".json")) {
				failed.resolve();
				throw storageError;
			}
			return writeFileAtomically(file, content, mode);
		});
		try {
			h.last().resolve(answer("Retained answer"));
			await failed.promise;
			const failure = await h.controller.flush().catch((error: unknown) => error);
			if (!(failure instanceof Error)) throw new Error("Expected storage failure to block flushing");
			expect(failure.cause).toBe(storageError);
			expect(failure.message).toContain("~/blocked directory/btw.json");
			expectSafe(failure.message, TRUNCATE_LENGTHS.RECAP);
			expect((await records(h.manager))[0]?.answer).toBe("");
			const operation = await h.moveRefused();
			for (const [message] of shown.mock.calls) expectSafe(message, TRUNCATE_LENGTHS.LINE);
			unavailable = false;
			expect(await h.controller.withSessionMove(operation)).toBe(true);
			expect(operation).toHaveBeenCalledTimes(1);
			expect((await records(h.manager))[0]?.answer).toBe("Retained answer");
		} finally {
			unavailable = false;
			await h.controller.flush();
		}
	});

	it("renders safe provider errors inline and from durable history while preserving raw diagnostics", async () => {
		const h = await harness();
		await h.controller.start("Provider failure");
		const error = hostileError("private/file");
		await h.fail(error);
		const inline = inlineText(h.ctx.shell, 160);
		expect((await records(h.manager))[0]!.error).toBe(error.message);
		const history = (await h.history()).text(160);
		for (const rendered of [inline, history]) {
			expect(rendered).not.toContain("\x1b[2J");
			expect(Bun.stripANSI(rendered)).toContain("~/private/file");
			expectSafe(Bun.stripANSI(rendered));
		}
	});

	it("rejects a stale topic before model dispatch and retries with refreshed history", async () => {
		const h = await harness();
		const topic = await h.root("Topic", "Original answer");
		const panel = await h.history();
		const external = await BtwHistoryStore.open(h.manager.getArtifactsDir()!);
		await external.upsert({
			...topic,
			followUps: [
				{
					question: "Other process question",
					answer: "Other process answer",
					status: "complete",
					createdAt: 3,
					updatedAt: 4,
				},
			],
		});
		expect(await h.controller.startFollowUp(topic.id, "Stale question")).toBe(false);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(1);
		expect((await records(h.manager))[0]?.followUps?.map(turn => turn.question)).toEqual(["Other process question"]);

		const starts = h.watchStarts();
		panel.press("f");
		panel.paste("Retry with latest history");
		panel.press("enter");
		expect(await starts.at(-1)).toBe(true);
		expect(JSON.stringify(h.last().args.history)).toContain("Other process answer");
		await h.complete("Retried answer");
	});

	it("copies the preceding answer when the last follow-up fails without text", async () => {
		const h = await harness();
		const topic = await h.root("Original question", "Useful original answer");
		expect(await h.controller.startFollowUp(topic.id, "Fail without output")).toBe(true);
		await h.fail(new Error("Provider unavailable"));
		expect(await h.copyFromHistory()).toHaveBeenCalledWith("Useful original answer");
	});

	it("refuses a busy move without cancellation and clears BTW only after successful relocation", async () => {
		const h = await harness();
		await h.controller.start("Keep working");
		const running = h.last();
		await h.moveRefused();
		expect(running.args.signal?.aborted).toBe(false);
		await h.complete("Preserved answer");
		expect(await h.controller.withSessionMove(async () => false)).toBe(false);
		expect(h.controller.canCopy()).toBe(true);
		const sourceFile = h.manager.getSessionFile()!;
		const targetCwd = path.join(h.directory, "target");
		await fs.mkdir(targetCwd);
		const moved = await h.controller.withSessionMove(async () => {
			await h.manager.moveTo(targetCwd, path.join(h.directory, "moved-sessions"));
			return true;
		});
		expect(moved).toBe(true);
		expect(h.manager.getCwd()).toBe(targetCwd);
		expect(await Bun.file(sourceFile).exists()).toBe(false);
		expect((await records(h.manager))[0]?.answer).toBe("Preserved answer");
		expect(h.controller.hasActiveRequest()).toBe(false);
	});

	it("refuses relocation on a stalled write without executing it later after timeout", async () => {
		const h = await harness();
		await h.controller.start("Save before moving");
		const gate = barrier();
		const writeFileAtomically = atomicFile.writeFileAtomically;
		let hold = true;
		vi.spyOn(atomicFile, "writeFileAtomically").mockImplementation(async (file, content, mode) => {
			if (hold && file.startsWith(h.directory) && file.endsWith(".json")) {
				hold = false;
				await gate.pass();
			}
			return writeFileAtomically(file, content, mode);
		});
		const flush = h.controller.flush.bind(h.controller);
		vi.spyOn(h.controller, "flush").mockImplementation(() => flush(25));
		try {
			h.last().resolve(answer("Unsaved until the gate opens"));
			await gate.entered;
			const operation = await h.moveRefused();
			expect(h.controller.canCopy()).toBe(true);
			gate.release();
			await flush();
			expect(operation).not.toHaveBeenCalled();
			expect((await records(h.manager))[0]?.answer).toBe("Unsaved until the gate opens");
		} finally {
			gate.release();
			await flush();
		}
	});

	it("cancels the selected running history entry on Escape and closes only on the next Escape", async () => {
		const h = await harness();
		await h.controller.start("Cancelable question");
		const running = h.last();
		running.args.onTextDelta?.("Retained partial answer");
		const panel = await h.history();
		panel.press("x");
		expect(running.args.signal?.aborted).toBe(false);
		panel.press("escape");
		expect(running.args.signal?.aborted).toBe(true);
		expect(panel.closed).toBe(false);
		expect(panel.text(100)).toContain("Retained partial answer");
		await h.controller.flush();
		expect((await records(h.manager))[0]).toMatchObject({ answer: "Retained partial answer", status: "cancelled" });
		panel.press("escape");
		expect(panel.closed).toBe(true);
		await h.complete("Late final answer");
		expect((await records(h.manager))[0]?.answer).toBe("Retained partial answer");
	});

	it("returns to the active follow-up when closing a different completed history entry", async () => {
		const h = await harness();
		const activeTopic = await h.root("Older topic", "Earlier answer");
		const completedTopic = await h.root("Completed topic", "Completed answer");
		const panel = await h.history();
		// Select the completed topic explicitly, independent of timestamp ties.
		expect(panel.model.openFollowUp(completedTopic.id)).toBe(true);
		panel.press("escape");
		expect(await h.controller.startFollowUp(activeTopic.id, "Keep this visible")).toBe(true);
		const running = h.last();
		running.args.onTextDelta?.("Visible partial follow-up");

		panel.press("escape");
		expect(running.args.signal?.aborted).toBe(false);
		expect(h.controller.hasActiveRequest()).toBe(true);
		expect(inlineText(h.ctx.shell, 100)).toContain("Visible partial follow-up");
		expect(h.controller.handleEscape()).toBe(true);
		expect(running.args.signal?.aborted).toBe(true);
		expect(h.controller.hasActiveRequest()).toBe(true);
		await h.complete("Ignored late answer");
		expect((await records(h.manager)).find(record => record.id === activeTopic.id)?.followUps?.[0]).toMatchObject({
			answer: "Visible partial follow-up",
			status: "cancelled",
		});
	});

	it.each(["flush", "session checkpoint", "BTW checkpoint"] as const)(
		"cancels a submitted composer during %s without dispatching a model request",
		async boundary => {
			const h = await harness();
			const topic = await h.root("Topic", "Original answer");
			const panel = await h.history();
			const gate = barrier();
			const starts = h.watchStarts();
			if (boundary === "flush") {
				const flush = h.controller.flush.bind(h.controller);
				vi.spyOn(h.controller, "flush").mockImplementationOnce(async () => {
					await gate.pass();
					await flush();
				});
			} else if (boundary === "session checkpoint") {
				const ensureOnDisk = h.manager.ensureOnDisk.bind(h.manager);
				vi.spyOn(h.manager, "ensureOnDisk").mockImplementationOnce(async () => {
					await gate.pass();
					await ensureOnDisk();
				});
			} else {
				const upsert = BtwHistoryStore.prototype.upsert;
				vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(async function (
					this: BtwHistoryStore,
					record,
				) {
					await gate.pass();
					await upsert.call(this, record);
				});
			}
			try {
				panel.press("f");
				panel.paste("Cancel this follow-up");
				panel.press("enter");
				await gate.entered;
				panel.press("escape");
				gate.release();
				expect(await starts.at(-1)).toBe(false);
				await h.controller.flush();
				expect(h.runEphemeralTurn).toHaveBeenCalledTimes(1);
				const saved = (await records(h.manager))[0]!;
				expect(saved.answer).toBe("Original answer");
				expect(saved.followUps).toEqual(
					boundary === "BTW checkpoint"
						? [expect.objectContaining({ question: "Cancel this follow-up", status: "cancelled" })]
						: undefined,
				);

				// A fresh composer must not inherit cancellation or a stranded topic lease.
				await drain();
				expect(panel.model.openFollowUp(topic.id)).toBe(true);
				panel.paste("Accepted follow-up");
				panel.press("enter");
				expect(await starts.at(-1)).toBe(true);
				expect(h.runEphemeralTurn).toHaveBeenCalledTimes(2);
				expect(h.last().args.signal?.aborted).toBe(false);
				await h.complete("Accepted answer");
				expect((await records(h.manager))[0]!.followUps?.at(-1)).toMatchObject({
					question: "Accepted follow-up",
					answer: "Accepted answer",
					status: "complete",
				});
			} finally {
				gate.release();
			}
		},
	);

	it("dictates into the history follow-up on a held Space: the transcription at the caret, the mic glyph, committed on release", async () => {
		const h = await harness();
		await h.root("Topic", "Answer");
		const panel = await h.history();
		panel.press("f");
		panel.paste("Why ");
		h.speech.start.mockImplementation(target => {
			target.setCaretGlyph("🎙");
			target.setVolatileText("is the sky");
		});
		h.speech.end.mockImplementation(target => {
			target.commitVolatileText("is the sky blue");
			target.setCaretGlyph(undefined);
		});

		vi.useFakeTimers();
		try {
			// Auto-repeat: steady fast presses become a hold; the spaces typed before it was recognized go.
			for (let i = 0; i < 4; i++) panel.press("space");
			expect(h.speech.start).toHaveBeenCalledTimes(1);
			expect(h.speech.start.mock.calls[0]![0]).toBe(panel.model);
			expect(panel.text(120)).toContain("Follow up: Why is the sky🎙");
			// Repeats keep the hold without typing.
			panel.press("space");
			expect(panel.model.composer?.draft.text).toBe("Why is the sky");
			// Release: the repeats stop.
			vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS);
		} finally {
			vi.useRealTimers();
		}
		expect(h.speech.end).toHaveBeenCalledTimes(1);
		expect(panel.model.composer?.draft).toEqual({ text: "Why is the sky blue", cursor: 19 });
		expect(panel.text(120)).toContain("Follow up: Why is the sky blue");
		expect(panel.text(120)).not.toContain("🎙");
	});

	it("attaches an image path pasted into the history follow-up and types what it hands back", async () => {
		const h = await harness();
		await h.root("Topic", "Answer");
		const panel = await h.history();
		panel.press("f");
		// An unreadable path comes back as typed text, as the interactive mode's image sink does.
		h.handleImagePathPaste.mockImplementation(async path => h.ctx.promptPasteTarget!.insertText(path));
		panel.paste("/tmp/btw-shot.png");
		await drain();
		expect(h.handleImagePathPaste.mock.calls).toEqual([["/tmp/btw-shot.png"]]);
		expect(panel.model.composer?.draft.text).toBe("/tmp/btw-shot.png");
	});

	it("keeps a follow-up visible if history closes during its asynchronous start", async () => {
		const h = await harness();
		const topic = await h.root("Topic", "Answer");
		const panel = await h.history();
		const gate = barrier();
		vi.spyOn(h.manager, "ensureOnDisk").mockImplementation(gate.pass);
		const starting = h.controller.startFollowUp(topic.id, "Started from history");
		await gate.entered;
		panel.press("escape");
		gate.release();
		expect(await starting).toBe(true);
		expect(h.controller.hasActiveRequest()).toBe(true);
		await h.complete("Visible completed answer");
		expect(h.controller.canCopy()).toBe(true);
		expect(h.controller.canBranch()).toBe(false);
	});

	it("opens the just-completed inline topic directly for follow-up without launching a request", async () => {
		const h = await harness();
		await h.root("Earlier topic", "Earlier answer");
		await h.controller.start("Current topic");
		expect(h.controller.canFollowUp()).toBe(false);
		expect(h.controller.handleFollowUp()).toBe(false);
		await h.complete("Current answer");
		expect(h.controller.canFollowUp()).toBe(true);
		expect(h.controller.handleFollowUp()).toBe(true);
		expect(h.controller.hasActiveRequest()).toBe(false);
		const panel = historySheet(h.ctx.shell);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(2);
		const starts = h.watchStarts();
		panel.paste("Continue this topic");
		panel.press("enter");
		expect(await starts.at(-1)).toBe(true);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(3);
		const history = JSON.stringify(h.last().args.history);
		expect(history).toContain("Current answer");
		expect(history).not.toContain("Earlier answer");
		await h.complete("Continued answer");
		const topics = await records(h.manager);
		expect(topics.find(topic => topic.question === "Current topic")?.followUps?.[0]?.answer).toBe("Continued answer");
	});

	it("resumes only the selected chronological conversation, including cancelled partial output, without promoting it into main chat", async () => {
		const h = await harness();
		const file = h.manager.getSessionFile()!;
		const journal = await Bun.file(file).text();
		const leaf = h.manager.getLeafId();
		const context = JSON.stringify(h.manager.buildSessionContext());
		const root = await h.root("Selected root question", "Selected root answer");
		const { promptText: originalPrompt, conversationKey: originalKey } = h.requests[0]!.args;
		await h.root("Unrelated private question", "Unrelated private answer");
		expect(h.last().args.conversationKey).not.toBe(originalKey);

		expect(await h.controller.startFollowUp(root.id, "First follow-up question")).toBe(true);
		expect(h.last().args.conversationKey).toBe(originalKey);
		await h.complete("First follow-up answer");
		expect(await h.controller.startFollowUp(root.id, "Cancelled follow-up question")).toBe(true);
		const cancelled = h.last();
		cancelled.args.onTextDelta?.("Cancelled partial answer");
		expect(h.controller.handleCancel()).toBe(true);
		expect(cancelled.args.signal?.aborted).toBe(true);
		await h.complete("Ignored cancellation result");
		const rows = (record: BtwHistoryRecord) => getBtwTurns(record).map(t => [t.question, t.answer, t.status]);
		const earlier = [
			["Selected root question", "Selected root answer", "complete"],
			["First follow-up question", "First follow-up answer", "complete"],
			["Cancelled follow-up question", "Cancelled partial answer", "cancelled"],
		];
		expect(rows((await records(h.manager)).find(item => item.id === root.id)!)).toEqual(earlier);

		await h.controller.dispose();
		const reopened = await SessionManager.open(file);
		h.switchSession(reopened);
		expect(await h.controller.startFollowUp(root.id, "Continue after cancellation")).toBe(true);
		const request = h.last().args;
		expect(request.conversationKey).not.toBe(originalKey);
		const texts = request.history?.map(message =>
			typeof message.content === "string"
				? message.content
				: message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join(""),
		);
		expect(request.history?.map(message => message.role)).toEqual(Array(3).fill(["user", "assistant"]).flat());
		expect(texts?.filter((_, i) => i % 2 === 1)).toEqual(earlier.map(row => row[1]));
		expect(texts?.[0]).toBe(originalPrompt);
		expect(texts?.[2]).toContain("First follow-up question");
		expect(texts?.[4]).toContain("Cancelled follow-up question");
		expect(request.promptText).toContain("Continue after cancellation");
		expect(request.promptText).not.toContain("Selected root question");
		const combined = JSON.stringify(request);
		for (const leaked of ["Unrelated private question", "Unrelated private answer", "Ignored cancellation result"]) {
			expect(combined).not.toContain(leaked);
		}
		await h.complete("Resumed follow-up answer");
		await h.controller.dispose();
		const saved = await records(reopened);
		expect(saved).toHaveLength(2);
		const selected = saved.find(item => item.id === root.id)!;
		expect(selected.leafId).toBe(leaf);
		expect(rows(selected)).toEqual([
			...earlier,
			["Continue after cancellation", "Resumed follow-up answer", "complete"],
		]);
		expect(await Bun.file(file).text()).toBe(journal);
		expect(reopened.getLeafId()).toBe(leaf);
		expect(JSON.stringify(reopened.buildSessionContext())).toBe(context);
	});

	it("keeps earlier answers after a streamed follow-up errors and copies the latest completed answer", async () => {
		const h = await harness();
		const root = await h.root("Original question", "Original answer");
		expect(await h.controller.startFollowUp(root.id, "Successful continuation")).toBe(true);
		const result = answer("Latest complete answer");
		result.assistantMessage.providerPayload = {
			type: "openaiResponsesHistory",
			provider: "openai-codex",
			dt: true,
			items: [{ type: "reasoning", encrypted_content: "private-provider-payload" }],
		};
		h.last().resolve(result);
		await h.settle();
		expect(await h.copyFromHistory()).toHaveBeenCalledWith("Latest complete answer");

		expect(await h.controller.startFollowUp(root.id, "Failing continuation")).toBe(true);
		h.last().args.onTextDelta?.("Partial failing answer");
		await h.fail(new Error("Provider disconnected"));
		const saved = (await records(h.manager))[0]!;
		expect(getBtwTurns(saved).map(turn => [turn.answer, turn.status, turn.error])).toEqual([
			["Original answer", "complete", undefined],
			["Latest complete answer", "complete", undefined],
			["Partial failing answer", "error", "Provider disconnected"],
		]);
		expect(JSON.stringify(saved)).not.toContain("private-provider-payload");
	});

	it("rejects blank questions and overlapping starts without adding turns or aborting the accepted request", async () => {
		const h = await harness();
		const root = await h.root("Root", "Answer");
		const before = await records(h.manager);
		expect(await h.controller.startFollowUp(root.id, " \n\t ")).toBe(false);
		expect(await records(h.manager)).toEqual(before);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(1);

		const gate = barrier();
		vi.spyOn(h.manager, "ensureOnDisk").mockImplementation(gate.pass);
		const starting = h.controller.startFollowUp(root.id, "Accepted continuation");
		await gate.entered;
		expect(await h.controller.startFollowUp(root.id, "Overlapping start")).toBe(false);
		gate.release();
		expect(await starting).toBe(true);
		await h.controller.start("Overlapping new root");
		expect(await h.controller.startFollowUp(root.id, "Overlapping running turn")).toBe(false);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(2);
		expect(h.last().args.signal?.aborted).toBe(false);
		await h.complete("Accepted answer");
		const saved = await records(h.manager);
		expect(saved).toHaveLength(1);
		expect(saved[0]!.followUps?.map(turn => turn.question)).toEqual(["Accepted continuation"]);
	});

	it("rotates a cancelled topic transport before a new follow-up while the old request unwinds", async () => {
		const h = await harness();
		const root = await h.root("Topic", "Original answer");
		expect(await h.controller.startFollowUp(root.id, "Cancelled request")).toBe(true);
		const cancelled = h.last();
		cancelled.args.onTextDelta?.("Partial answer");
		expect(h.controller.handleCancel()).toBe(true);
		expect(await h.controller.startFollowUp(root.id, "New request")).toBe(true);
		const current = h.last();
		expect(current.args.conversationKey).not.toBe(cancelled.args.conversationKey);
		cancelled.args.onTextDelta?.("Stale output");
		cancelled.resolve(answer("Stale final answer"));
		await h.complete("Current answer");
		expect(getBtwTurns((await records(h.manager))[0]!).map(turn => [turn.answer, turn.status])).toEqual([
			["Original answer", "complete"],
			["Partial answer", "cancelled"],
			["Current answer", "complete"],
		]);
		expect(await h.controller.startFollowUp(root.id, "Continue successfully")).toBe(true);
		expect(h.last().args.conversationKey).toBe(current.args.conversationKey);
		await h.complete("Continued answer");
	});

	it("ignores late stream and result after disposal while a different session runs its own follow-up", async () => {
		const h = await harness();
		const oldRoot = await h.root("Old root", "Old answer");
		expect(await h.controller.startFollowUp(oldRoot.id, "Old follow-up")).toBe(true);
		const oldRequest = h.last();
		oldRequest.args.onTextDelta?.("Old partial answer");
		await h.controller.dispose();
		expect(oldRequest.args.signal?.aborted).toBe(true);

		const next = SessionManager.create(h.directory, h.directory);
		h.switchSession(next);
		const newRoot = await h.root("New root", "New answer");
		expect(await h.controller.startFollowUp(newRoot.id, "New follow-up")).toBe(true);
		oldRequest.args.onTextDelta?.("Leaked late delta");
		oldRequest.resolve(answer("Leaked late result"));
		await drain();
		await h.complete("New follow-up answer");
		await h.controller.dispose();
		const rows = (record: BtwHistoryRecord) => getBtwTurns(record).map(turn => [turn.answer, turn.status]);
		expect(rows((await records(h.manager))[0]!)).toEqual([
			["Old answer", "complete"],
			["Old partial answer", "cancelled"],
		]);
		const newSaved = await records(next);
		expect(newSaved.map(record => record.id)).toEqual([newRoot.id]);
		expect(rows(newSaved[0]!)).toEqual([
			["New answer", "complete"],
			["New follow-up answer", "complete"],
		]);
	});

	it("refuses a follow-up whose asynchronous start outlives disposal and a session switch", async () => {
		const h = await harness();
		const root = await h.root("Old root", "Original answer");
		const gate = barrier();
		vi.spyOn(h.manager, "ensureOnDisk").mockImplementation(gate.pass);
		const starting = h.controller.startFollowUp(root.id, "Must not cross sessions");
		await gate.entered;
		await h.controller.dispose();
		const next = SessionManager.create(h.directory, h.directory);
		h.switchSession(next);
		gate.release();
		expect(await starting).toBe(false);
		expect(h.runEphemeralTurn).toHaveBeenCalledTimes(1);
		expect(await records(next)).toEqual([]);
		expect((await records(h.manager))[0]!.followUps ?? []).toEqual([]);
	});
});

const topicRecord = (id: string, question: string, answer: string, at: number): BtwHistoryRecord => ({
	id,
	leafId: "main-leaf",
	question,
	answer,
	status: "complete",
	createdAt: at,
	updatedAt: at,
});

function composer(
	onFollowUp: (record: BtwHistoryRecord, question: string) => Promise<boolean> = vi.fn(async () => true),
	extra: readonly BtwHistoryRecord[] = [],
) {
	const record = topicRecord("composer-root", "Original question", "Original answer", 1);
	const onClose = vi.fn();
	const onCopy = vi.fn();
	const onCancel = vi.fn();
	const model = new BtwHistoryModel({
		records: [record, ...extra],
		onClose,
		onCopy,
		onCancel,
		canFollowUp: () => true,
		onFollowUp,
		terminalRows: () => 30,
	});
	const panel = {
		model,
		press: (id: string) => model.key(keyEvent(id)),
		paste: (text: string) => model.paste(text),
		text: (width: number) => Bun.stripANSI(printRows(() => BtwHistoryPanel({ model }), width).join("\n")),
	};
	return { panel, record, onClose, onCopy, onCancel };
}

describe("BTW follow-up composer", () => {
	it("uses Tab for pane navigation and Enter to open, then submit, a follow-up", async () => {
		const followUp = vi.fn(async () => true);
		const h = composer(followUp);
		h.panel.press("tab");
		h.panel.press("c");
		expect(h.onCopy).toHaveBeenCalledTimes(1);
		h.panel.press("enter");
		expect(followUp).not.toHaveBeenCalled();
		h.panel.paste("A follow-up");
		h.panel.press("enter");
		await drain();
		expect(followUp).toHaveBeenCalledTimes(1);
	});

	it("switches history panes with Ctrl+/ like Tab", () => {
		// A lone record has no list to switch to; panes need a second one.
		const other = [topicRecord("composer-other", "Other question", "Other answer", 0)];
		const tabbed = composer(undefined, other);
		tabbed.panel.press("tab");
		const slashed = composer(undefined, other);
		slashed.panel.press("ctrl+/");
		expect(slashed.panel.text(120)).toBe(tabbed.panel.text(120));
		expect(slashed.panel.text(120)).toContain("switch pane");
	});

	it("confirms a history copy visually until the answer changes", () => {
		const h = composer();
		h.panel.model.markCopied(h.record.id, h.record.answer);
		expect(h.panel.text(120)).toContain("Copied to clipboard");
		h.panel.model.update([{ ...h.record, answer: "Follow-up answer", updatedAt: 3 }]);
		expect(h.panel.text(120)).not.toContain("Copied to clipboard");
	});

	it("treats f/c/x as draft text and lets Escape cancel only the composer", () => {
		const followUp = vi.fn(async () => true);
		const h = composer(followUp);
		for (const key of ["f", "f", "c", "x"]) h.panel.press(key);
		expect(h.panel.text(100)).toContain("fcx");
		h.panel.press("escape");
		for (const callback of [followUp, h.onCopy, h.onCancel, h.onClose]) expect(callback).not.toHaveBeenCalled();
		h.panel.press("escape");
		expect(h.onClose).toHaveBeenCalledTimes(1);
	});

	it("scrolls a long answer while composing a follow-up without touching the draft", () => {
		const h = composer();
		const answer = Array.from({ length: 80 }, (_, index) => `Answer row ${index + 1}`).join("\n\n");
		h.panel.model.update([{ ...h.record, answer }]);
		h.panel.press("f");
		h.panel.paste("draft");
		expect(h.panel.text(100)).toContain("Answer row 80");
		for (let i = 0; i < 10; i++) h.panel.press("pageUp");
		const scrolled = h.panel.text(100);
		expect(scrolled).toMatch(/Answer row 1 /);
		expect(scrolled).not.toContain("Answer row 80");
		expect(scrolled).toContain("draft");
		h.panel.press("down");
		expect(h.panel.text(100)).not.toBe(scrolled);
	});

	it("submits once while pending and retains the rejected draft for a successful retry", async () => {
		const pending = Promise.withResolvers<boolean>();
		const followUp = vi.fn((_record: BtwHistoryRecord, _question: string) => pending.promise);
		const h = composer(followUp);
		for (const key of ["f", "f", "c", "x", "enter", "enter"]) h.panel.press(key);
		expect(followUp).toHaveBeenCalledTimes(1);
		pending.resolve(false);
		await drain();
		expect(h.panel.text(100)).toContain("fcx");
		followUp.mockResolvedValue(true);
		h.panel.press("enter");
		await drain();
		expect(followUp).toHaveBeenCalledTimes(2);
		h.panel.press("c");
		expect(h.onCopy).toHaveBeenCalledWith(h.record);
		expect(h.onCancel).not.toHaveBeenCalled();
	});
});

describe("BTW follow-up push-to-talk where Tern reports holds", () => {
	it("lists the keys while a follow-up is open, takes back the space a held Space typed, then starts and stops", () => {
		const events: string[] = [];
		const model = new BtwHistoryModel({
			records: [topicRecord("hold-root", "Original question", "Original answer", 1)],
			onClose: () => {},
			onCopy: () => {},
			onCancel: () => {},
			canFollowUp: () => true,
			onFollowUp: async () => true,
			terminalRows: () => 30,
			spaceHold: () => ({
				enabled: () => true,
				hosted: () => true,
				onStart: () => events.push("start"),
				onEnd: () => events.push("end"),
			}),
		});
		expect(model.holdKeys()).toBeUndefined();
		model.openFollowUp("hold-root");
		expect(model.holdKeys()).toEqual(["space"]);
		model.paste("Why");
		model.key(keyEvent("space"));
		expect(model.composer?.draft.text).toBe("Why ");
		model.hold("space", true);
		expect(model.composer?.draft.text).toBe("Why");
		model.hold("space", false);
		expect(events).toEqual(["start", "end"]);
		model.dispose();
	});
});
