import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import { type AssistantMessage, Effort, type ImageContent, type Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BTW_INJECT_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	ASIDE_STALE_MS,
	ASIDE_STALE_TURNS,
	BtwController,
	type BtwSpanMessage,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { flattenRichText, type RichText } from "@oh-my-pi/pi-wire";
import { cfgBtwInject, cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { Composer } from "../../../src/ui/composer/composer";
import { actionKey } from "../../../src/ui/keys/hints";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { BTW_INJECT_LABEL, BTW_INJECTED_LABEL } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/btw-inject";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { type BtwHistoryRecord, BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { replaceTabs } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { isSettled, isUiNode, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { DEFAULT_FIGURE_CELL, figureWorkSettled } from "../../../src/ui/transcript/figures";
import { KITTY } from "../../ui/transcript/messages/harness";
import {
	btwShellMembers,
	historySheet,
	inlineText,
	isNoteBlock,
	nodeText,
	noteIn,
	notesIn,
	setNative,
} from "../../helpers/btw-ui";
import { useSessionHarness } from "../../helpers/agent-session-8";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { waitFor } from "../../helpers/t-coding-agen-34";
import { nativeShell } from "../../helpers/native-shell";
import { assistantMessage } from "../../helpers/tcodingagen17";

interface TurnArgs {
	promptText: string;
	promptImages?: ImageContent[];
	onTextDelta?: (delta: string) => void;
	onThinkingDelta?: (delta: string) => void;
	signal?: AbortSignal;
}
interface TurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
	messages: Message[];
}
type Turn = Mock<(args: TurnArgs) => Promise<TurnResult>>;
type Session = InteractiveModeContext["session"];
type Ctx = InteractiveModeContext & {
	setTestLeafId(nextLeafId: string | null): void;
	setTestSessionId(nextSessionId: string): void;
	setShowImages(visible: boolean): void;
};

const reply = (text: string): TurnResult => {
	const message = assistantMessage(text);
	return { replyText: text, assistantMessage: message, messages: [message] };
};
const answering = (text = "Answer"): Turn => vi.fn(async () => reply(text));
const hanging = (): Turn => vi.fn(() => Promise.withResolvers<TurnResult>().promise);
const failing = (): Turn =>
	vi.fn(async () => {
		throw new Error("boom");
	});
/** A turn held open until the test resolves `pending`. */
function held() {
	const pending = Promise.withResolvers<TurnResult>();
	return { pending, turn: vi.fn((_args: TurnArgs) => pending.promise) as Turn };
}

type FakeEvent = { type: string; message?: unknown; messages?: unknown[] };
type FakeSession = Session & {
	queuedMessages: unknown[];
	emit(event: FakeEvent): void;
	emitRunState(state: "running" | "idle"): void;
};

function fakeSession(runEphemeralTurn: Turn, extra: object = {}): FakeSession {
	const listeners = new Set<(event: FakeEvent) => void>();
	const runListeners = new Set<(state: "running" | "idle") => void>();
	const queuedMessages: unknown[] = [];
	const session = Object.assign(
		{
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messages: [] as Message[],
			runEphemeralTurn,
			subscribe(listener: (event: FakeEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			emit(event: FakeEvent) {
				for (const listener of Array.from(listeners)) listener(event);
			},
			subscribeRunState(listener: (state: "running" | "idle") => void) {
				runListeners.add(listener);
				return () => runListeners.delete(listener);
			},
			emitRunState(state: "running" | "idle") {
				for (const listener of Array.from(runListeners)) listener(state);
			},
			queuedMessages,
			isQueuedMessage: (message: unknown) => queuedMessages.includes(message),
			/** A `btw → main` message reaches the same `prompt` mock, its type in the options. */
			promptCustomMessage(
				this: { prompt?: (text: unknown, options?: object) => Promise<boolean>; isStreaming?: boolean },
				message: { customType: string; content: unknown; display: boolean },
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) {
				// As the session does: while main runs, the message object lands on its queue right before admission.
				const streaming = this.isStreaming === true;
				const onPromptAdmitted = () => {
					if (streaming) {
						queuedMessages.push(message);
						options?.onPromptQueued?.([message]);
					}
					options?.onPromptAdmitted?.();
				};
				return (
					this.prompt?.(message.content, {
						...options,
						onPromptAdmitted,
						customType: message.customType,
						display: message.display,
					}) ?? Promise.resolve(true)
				);
			},
		},
		extra,
	);
	return session as unknown as FakeSession;
}

/** Main takes its next queued message into its transcript. */
function consumeQueued(session: FakeSession): void {
	const message = session.queuedMessages.shift();
	if (message === undefined) throw new Error("No queued message to consume");
	session.messages.push(message as Message);
	session.emit({ type: "message_end", message });
}

/** The user takes the queue back (Esc, Alt+Up): what it held never reaches main's transcript. */
async function takeQueueBack(session: FakeSession): Promise<void> {
	session.queuedMessages.length = 0;
	session.emit({ type: "queue_update" });
	await drain();
}

/** A focused subagent's session; subagents adopt the parent's artifacts directory. */
function focusedSession(turn: Turn, artifacts?: string): Session {
	return fakeSession(turn, {
		sessionManager: {
			getLeafId: () => "worker-leaf",
			getSessionId: () => "worker-session",
			getArtifactsDir: () => artifacts,
			ensureOnDisk: async () => {},
		},
	});
}

const focus = (ctx: InteractiveModeContext, session: Session) =>
	Object.assign(ctx, { focusedAgentId: "Worker" as string | undefined, viewSession: session });

function makeCtx(session: Session, settings: Readonly<Record<string, unknown>> = {}): Ctx {
	let leafId: string | null = "leaf-1";
	let sessionId = "session-1";
	const showImages = signal(settings["terminal.showImages"] !== false);
	return {
		...btwShellMembers(new Shell()),
		keybindings: KeybindingsManager.inMemory(),
		session,
		settings: Settings.isolated(settings),
		figureDisplay: {
			showImages,
			renderSvg: () => true,
			renderEmbeds: () => true,
			figureCell: () => DEFAULT_FIGURE_CELL,
			figureRows: () => undefined,
		},
		setShowImages: showImages.set,
		sessionManager: {
			getLeafId: () => leafId,
			// Main never holds the entry a subagent's question was asked at.
			getEntry: (id: string) => (id === "worker-leaf" ? undefined : { id }),
			getBranch: () => [],
			getSessionId: () => sessionId,
			getArtifactsDir: () => undefined,
			getCwd: () => os.tmpdir(),
			ensureOnDisk: async () => {},
		},
		showStatus: vi.fn(),
		showError: vi.fn(),
		composer: { tabIdle: () => false },
		handleBtwBranch: vi.fn(async () => {}),
		handleImagePaste: vi.fn(async () => false),
		handleImagePathPaste: vi.fn(async () => {}),
		// Speech-to-text off: the space bar types.
		dictationSpaceHold: () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} }),
		setTestLeafId(next: string | null) {
			leafId = next;
		},
		setTestSessionId(next: string) {
			sessionId = next;
		},
	} as unknown as Ctx;
}

async function drain(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

/** An answered topic of main. */
const TOPIC: BtwHistoryRecord = {
	id: "topic",
	leafId: "leaf-1",
	question: "Question?",
	answer: "Because.",
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
};

interface AskOptions {
	turn?: Turn;
	session?: Session;
	settings?: Record<string, unknown>;
	native?: boolean;
	question?: string;
	images?: ImageContent[];
}

/** Asks one side question on a fresh controller and lets its answer settle. */
async function ask(options: AskOptions = {}) {
	const turn = options.turn ?? answering();
	const session = options.session ?? fakeSession(turn);
	const ctx = makeCtx(session, options.settings);
	if (options.native) setNative(ctx.shell, true);
	const controller = track(new BtwController(ctx));
	await controller.start(options.question ?? "Question?", options.images);
	await drain();
	return { ctx, controller, turn, session };
}

/** Runs `body` with a disk-backed session manager in a temp directory, cleaned up afterwards. */
async function withManager(body: (manager: SessionManager) => Promise<void>): Promise<void> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-"));
	const manager = SessionManager.create(directory, directory);
	try {
		await body(manager);
	} finally {
		await manager.flush();
		await fs.rm(directory, { recursive: true, force: true });
	}
}

const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
const picture: ImageContent = {
	...screenshot,
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const imageQuestion = 'Explain <IMG id="1" size="1x1" path="/private/paste.png"/> please';

/** Controllers a test created; each is disposed after it. */
const controllers: BtwController[] = [];
function track(controller: BtwController): BtwController {
	controllers.push(controller);
	return controller;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const controller of controllers.splice(0)) await controller.dispose();
});

describe("BtwController under Tern", () => {
	// A native start repaints whatever still listens for it, settings readers included.
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	it("mounts BTW history as Tern's titled sheet and closes it on Escape with the draft's focus back", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		const before = ctx.shell.focused();

		await controller.start("");
		const overlay = ui.node("overlay");
		expect(overlay.parent).toBe("layer");
		// Nothing to list yet: the palette-sized sheet.
		expect(overlay.p).toEqual({
			role: "omp.overlay.btwHistory",
			anchor: "center",
			size: "md",
			head: "BTW history",
			modal: true,
		});
		const [sheet] = ui.children(overlay);
		expect(sheet?.k).toBe("col");
		expect(sheet?.p.role).toBeUndefined();

		ui.type("\x1b[27u");
		expect(ctx.shell.overlays.open()).toBe(false);
		expect(ctx.shell.focused()).toBe(before);
	});

	it("does not duplicate persisted /btw cards across repeated subagent view switches", async () => {
		await withManager(async manager => {
			manager.appendMessage({ role: "user", content: "Main prompt", timestamp: 100 });
			await manager.ensureOnDisk();

			const mainSession = fakeSession(answering("Main answer"));
			const ctx = makeCtx(mainSession);
			Object.assign(ctx, { sessionManager: manager });
			setNative(ctx.shell, true);

			const controller = track(new BtwController(ctx));
			await controller.start("Why so many changes?");
			await drain();
			await controller.flush();
			expect(notesIn(ctx.shell)).toHaveLength(1);

			const workerSession = fakeSession(answering(), {
				sessionManager: {
					getLeafId: () => "worker-leaf",
					getBranch: () => [],
					getSessionId: () => "worker-session",
					getArtifactsDir: () => manager.getArtifactsDir(),
					ensureOnDisk: async () => {},
				},
			});

			for (let round = 0; round < 3; round++) {
				// Entering a subagent parks main's blocks, commits the worker transcript, then runs placeNotes().
				ctx.shell.transcript.stage();
				ctx.shell.transcript.append(() => jsx("text", { text: `worker-${round}` }));
				ctx.shell.transcript.commit({ parkExcept: new Set() });
				focus(ctx, workerSession);
				await controller.placeNotes();

				// Returning to main unparks main's blocks, then runs placeNotes().
				Object.assign(ctx, { focusedAgentId: undefined, viewSession: mainSession });
				ctx.shell.transcript.unpark();
				await controller.placeNotes();
				expect(notesIn(ctx.shell)).toHaveLength(1);
			}
		});
	});
});

describe("BtwController", () => {
	it("opens history without a model request, returning focus to whichever prompt holds it when it closes", async () => {
		const turn = answering();
		const ctx = makeCtx(fakeSession(turn));
		const mountAsk = (): UiNode => {
			ctx.shell.dock.slot("ask").set(() => jsx("col", { role: "omp.overlay.approval" }));
			return ctx.shell.dock.slot("ask").view() as UiNode;
		};
		const controller = track(new BtwController(ctx));

		// A prompt that held the keys before the sheet opened gets them back.
		const before = mountAsk();
		ctx.shell.focus(before);
		await controller.start("   ");
		expect(turn).not.toHaveBeenCalled();
		expect(controller.hasActiveRequest()).toBe(false);
		const first = historySheet(ctx.shell);
		expect(ctx.shell.focused()).toBe(first.overlay);
		first.press("escape");
		expect(first.closed).toBe(true);
		expect(ctx.shell.focused()).toBe(before);

		// A prompt that asks for the keys while the full-screen sheet hides it waits for the sheet
		// to close, then keeps them (#21573: keys went to the hidden prompt, stranding the sheet).
		await controller.start("");
		const second = historySheet(ctx.shell);
		const during = mountAsk();
		ctx.shell.focus(during);
		expect(ctx.shell.focused()).toBe(second.overlay);
		second.press("escape");
		expect(second.closed).toBe(true);
		expect(ctx.shell.focused()).toBe(during);
	});

	it("refuses a second question without cancelling a running request viewed in history", async () => {
		const { pending, turn } = held();
		const { controller } = await ask({ turn, question: "First?" });
		await controller.start("");
		await controller.start("Second?");

		expect(turn).toHaveBeenCalledTimes(1);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(false);
		pending.resolve(reply("first"));
		await drain();
		await controller.start("Third?");
		expect(turn).toHaveBeenCalledTimes(2);
	});

	it("cancels a running answer on Escape and dismisses the terminal box on the next Escape", async () => {
		const { pending, turn } = held();
		const { ctx, controller } = await ask({ turn });
		const slot = ctx.shell.dock.slot("btw");
		expect(slot.occupied()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
		expect(slot.occupied()).toBe(true);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(slot.occupied()).toBe(false);
		expect(controller.hasActiveRequest()).toBe(false);
		pending.resolve(reply("Late answer"));
		await drain();
	});

	it("shows a pasted picture in the Tern note and keeps its path out of the folded topic", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start(imageQuestion, [picture]);
		await drain();
		const note = noteIn(ctx.shell);
		expect(note.text()).toMatch(/Explain .*#1 please/);
		expect(note.text()).not.toContain("paste.png");
		expect(ui.node("image").p).toMatchObject({ w: 1, h: 1 });
		note.press("btw-fold");
		expect(note.text()).toMatch(/Explain .*#1 please/);
		expect(note.text()).not.toContain("paste.png");
	});

	it("toggles the preview on an existing Tern note without losing the label", async () => {
		const ctx = makeCtx(fakeSession(answering()), { "terminal.showImages": false });
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start(imageQuestion, [picture]);
		await drain();
		expect(noteIn(ctx.shell).text()).toMatch(/Explain .*#1 please/);
		expect(() => ui.node("image")).toThrow("No image");
		ctx.setShowImages(true);
		expect(ui.node("image").p).toMatchObject({ w: 1, h: 1 });
		ctx.setShowImages(false);
		expect(() => ui.node("image")).toThrow("No image");
		expect(noteIn(ctx.shell).text()).toMatch(/Explain .*#1 please/);
	});

	it("keeps a pasted image with its follow-up in the Tern note and history reader", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start("Original?");
		await drain();
		const note = noteIn(ctx.shell);
		note.press("btw-focus");
		expect(await controller.submitFollowUp("Compare [Image #1]", [picture])).toBe(true);
		await drain();

		const checkTurns = (role: string) => {
			const opening = ui.node("col", "turn-0");
			const followUp = ui.node("col", "turn-1");
			expect(followUp.p.role).toBe(role);
			expect(ui.children(opening).some(child => child.p.role === "omp.user.images")).toBe(false);
			const [question, previews] = ui.children(followUp);
			const spans = question?.p.spans as readonly { t: string }[] | undefined;
			expect(spans?.map(span => span.t).join("") ?? question?.p.text).toMatch(/^Compare .*#1$/);
			expect(previews?.c).toContain(ui.node("image").id);
		};
		checkTurns("omp.btw.aside.turn");
		note.press("btw-fold");
		note.press("btw-history");
		checkTurns("omp.btw.turn");
		ctx.setShowImages(false);
		expect(() => ui.node("image")).toThrow("No image");
		ctx.setShowImages(true);
		checkTurns("omp.btw.turn");
	});

	it("shows the answer's image in the Tern note and history reader", async () => {
		const turn = answering(`Look:\n\n<img src="data:image/png;base64,${picture.data}" alt="shot">`);
		const ctx = makeCtx(fakeSession(turn, { sessionManager: { getCwd: () => os.tmpdir() } }));
		await using ui = await nativeShell(ctx.shell);
		const controller = track(new BtwController(ctx));
		await controller.start("Show me?");
		await drain();
		// Reading a node renders the note, which starts the load.
		ui.node("col", "turn-0");
		await figureWorkSettled();
		expect(ui.node("image").p).toMatchObject({ alt: "shot", w: 1, h: 1 });
		const note = noteIn(ctx.shell);
		note.press("btw-fold");
		expect(() => ui.node("image")).toThrow("No image");
		note.press("btw-history");
		ui.node("col", "turn-0");
		await figureWorkSettled();
		expect(ui.node("image").p).toMatchObject({ alt: "shot", w: 1, h: 1 });
	});

	it("fits multiple terminal previews in the rows left below the answer", async () => {
		const data = await new Bun.Image(Buffer.from(picture.data, "base64")).resize(320, 320).png().toBase64();
		const large = { ...picture, data };
		const { ctx } = await ask({
			question: `${imageQuestion} [Image #2]`,
			images: [large, large],
		});
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = () => KITTY;
		const placeholders = signal(false);
		const images = driverImages(new TerminalImages({ capabilities, placeholders }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const natural = paintNode(env, panel, 100);
		expect(natural.fittable).toBe(true);
		expect(natural.rows.at(-1)).toContain("\x1b_Ga=p");
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(plain.join("\n").match(/#1/g)).toHaveLength(1);
		const height = plain.length + 6;
		const fitted = paintNode(env, panel, 100, height).rows;
		expect(fitted.length).toBeLessThanOrEqual(height);
		expect(fitted.slice(0, plain.length).join("\n")).toBe(plain.join("\n"));
		// Kitty places each row separately. Count the starts of the two pictures.
		expect(fitted.filter((row, i) => fitted[i - 1] === "" && row.includes("\x1b_Ga=p"))).toHaveLength(2);
		expect(paintNode(env, panel, 100, plain.length + 1).rows).toEqual(plain);
		placeholders.set(true);
		const grid = paintNode(env, panel, 100, height).rows;
		expect(grid.length).toBeLessThanOrEqual(height);
		expect(grid.slice(plain.length).join("")).toContain(KITTY_PLACEHOLDER);
	});

	it("draws the answer's images and SVG fences on whole rows below the terminal box", async () => {
		const { ctx } = await ask({
			turn: answering(
				`Before\n\n<img src="data:image/png;base64,${picture.data}" alt="shot">\n\n` +
					'```svg\n<svg viewBox="0 0 80 32"><rect width="80" height="32"/></svg>\n```\n\nAfter',
			),
		});
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = () => KITTY;
		const images = driverImages(new TerminalImages({ capabilities }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		paintNode(env, panel, 100);
		await figureWorkSettled();
		const rows = paintNode(env, panel, 100).rows;
		const text = rows.join("\n");
		expect(text).not.toContain("<img");
		expect(text).not.toContain("<svg");
		expect(text).toContain("▣ shot");
		expect(text).toContain("After");
		const box = rows.findIndex(row => row.includes("╰"));
		const pictures = rows.flatMap((row, at) => (row.includes("\x1b_Ga=p") && rows[at - 1] === "" ? [at] : []));
		expect(pictures).toHaveLength(2);
		expect(pictures[0]).toBeGreaterThan(box);
	});

	it("keeps labels compact without graphics, with previews hidden and in terminal history", async () => {
		const { ctx, controller } = await ask({ question: `${imageQuestion} [Image #2]`, images: [picture] });
		const panel = ctx.shell.dock.slot("btw").view();
		if (!isUiNode(panel)) throw new Error("Expected a mounted /btw panel");
		const capabilities = signal<typeof KITTY>({ ...KITTY, images: null });
		const images = driverImages(new TerminalImages({ capabilities }), capabilities);
		const env = staticEnvironment(currentTheme(), { images });
		const plain = paintNode(staticEnvironment(currentTheme()), panel, 100).rows;
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		capabilities.set(KITTY);
		ctx.setShowImages(false);
		expect(paintNode(env, panel, 100).rows).toEqual(plain);
		ctx.setShowImages(true);
		expect(paintNode(env, panel, 100).rows.at(-1)).toContain("\x1b_Ga=p");
		const inline = inlineText(ctx.shell);
		await controller.start("");
		for (const text of [inline, historySheet(ctx.shell).text(120)]) {
			expect(text).toContain("[Image #2]");
			expect(text).not.toContain("paste.png");
		}
	});

	for (const native of [true, false]) {
		it(`streams thinking ${native ? "into the Tern note" : "into the inline panel"} and keeps it above the answer`, async () => {
			const { pending, turn } = held();
			const { ctx } = await ask({ turn, native });
			const shown = () => (native ? noteIn(ctx.shell).text() : inlineText(ctx.shell, 120));
			turn.mock.calls[0]?.[0].onThinkingDelta?.("Weighing ");
			turn.mock.calls[0]?.[0].onThinkingDelta?.("options.");
			expect(shown()).toContain("Weighing options.");
			pending.resolve(reply("Because."));
			await drain();
			expect(shown()).toMatch(/Weighing options\.[^]*Because\./);
		});
	}

	it("in Tern answers in a transcript note; a click points the composer at it, Esc points it back without cancelling", async () => {
		const { pending, turn } = held();
		const { ctx, controller } = await ask({ turn, native: true });
		// Neither the dock panel nor a sheet: the answer streams in the transcript.
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(false);
		expect(ctx.shell.overlays.open()).toBe(false);
		const note = noteIn(ctx.shell);
		turn.mock.calls[0]?.[0].onTextDelta?.("Because streaming.");
		expect(note.text()).toContain("Because streaming.");

		expect(controller.hasActiveRequest()).toBe(false);
		// Only the head takes the click: one in the answer (reading, selecting) leaves the composer alone.
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.aside.head"]);
		note.press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(note.outside).toBe("btw-blur");
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.aside.head"]);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(note.outside).toBeUndefined();
		expect(turn.mock.calls[0]?.[0].signal?.aborted).toBe(false);

		// Folding the note it talks to points the composer back too; a click on the line reopens both.
		note.press("btw-focus");
		note.press("btw-fold");
		expect(note.folded).toBe(true);
		expect(controller.isFocused()).toBe(false);
		note.press("btw-expand");
		expect(note.folded).toBe(false);
		expect(controller.isFocused()).toBe(true);

		pending.resolve(reply("Because streaming."));
		await drain();
	});

	it("in Tern lets go of the focused note on a press outside it, however many arrive", async () => {
		const { ctx, controller } = await ask({ native: true });
		const note = noteIn(ctx.shell);
		expect(note.outside).toBeUndefined();
		note.press("btw-focus");
		expect(note.outside).toBe("btw-blur");
		note.press("btw-blur");
		expect(controller.isFocused()).toBe(false);
		expect(note.outside).toBeUndefined();
		// A second press before Tern drew the first one's answer leaves it alone, unlike a click.
		note.press("btw-blur");
		expect(controller.isFocused()).toBe(false);
	});

	it("in Tern sends composer drafts to the clicked note as its follow-ups", async () => {
		const { ctx, controller, turn } = await ask({ native: true });
		const note = noteIn(ctx.shell);
		// Not pointed at the note: nothing to send to.
		expect(await controller.submitFollowUp("More?")).toBe(false);
		note.press("btw-focus");
		expect(await controller.submitFollowUp("More?")).toBe(true);
		await drain();

		expect(turn).toHaveBeenCalledTimes(2);
		expect(turn.mock.calls[1]?.[0].promptText).toContain("More?");
		// The same note carries the follow-up; no second note.
		expect(notesIn(ctx.shell).map(each => each.block)).toEqual([note.block]);
		expect(note.text()).toContain("More?");
	});

	it("in Tern steers the main chat with a note's whole conversation, once per answer", async () => {
		const prompt = vi.fn(async (_text: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			return true;
		});
		const session = fakeSession(answering("Because."), { prompt });
		const { ctx, controller } = await ask({ native: true, session, question: "Why?" });
		const note = noteIn(ctx.shell);
		expect(note.clicks("btw-steer")).toEqual(["omp.btw.aside.tool"]);
		expect(note.menu).toContain("btw-steer");
		note.press("btw-steer");
		note.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]?.[0]).toContain("Q: Why?\n\nA: Because.");
		// Sent as a `btw → main` steer, never as a user prompt that could expand as a command or template.
		expect(prompt.mock.calls[0]?.[1]).toMatchObject({
			customType: BTW_INJECT_MESSAGE_TYPE,
			streamingBehavior: "steer",
		});
		expect(note.menu).not.toContain("btw-steer");
		expect(note.clicks("btw-steer")).toEqual([]);

		// Following up in the same note brings new context, which may steer again with every turn.
		note.press("btw-reply");
		expect(controller.isFocused()).toBe(true);
		expect(await controller.submitFollowUp("And then?")).toBe(true);
		await drain();
		expect(notesIn(ctx.shell)).toHaveLength(1);
		note.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(2);
		expect(prompt.mock.calls[1]?.[0]).toContain("Q: Why?\n\nA: Because.\n\nQ: And then?\n\nA: Because.");
	});

	it("branches the selected topic with b in the history, which makes way for it", async () => {
		const { ctx, controller } = await ask({ images: [screenshot] });
		await controller.start("");
		historySheet(ctx.shell).press("b");
		await vi.waitFor(() => expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1));
		expect(ctx.handleBtwBranch).toHaveBeenCalledWith("leaf-1", [
			expect.objectContaining({ question: "Question?", answer: "Answer", images: [screenshot] }),
		]);
		expect(ctx.shell.overlays.open()).toBe(false);
	});

	it("in Tern branches a completed answer from its note's menu and button", async () => {
		const { ctx, controller } = await ask({ native: true });
		const branch = vi.spyOn(controller, "handleBranch");
		const note = noteIn(ctx.shell);
		expect(note.menu).toContain("btw-branch");
		expect(note.clicks("btw-branch")).toEqual(["omp.btw.aside.tool"]);
		note.press("btw-branch");
		const result = branch.mock.results[0];
		if (result?.type !== "return") throw new Error("expected the branch operation to return a promise");
		expect(await result.value).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("in Tern branches a topic with its follow-ups, and one saved by an earlier run", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering()));
			setNative(ctx.shell, true);
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			const leafId = manager.appendMessage({ role: "user", content: "First", timestamp: 1_000 });
			manager.appendMessage(assistantMessage("Reply", { timestamp: 3_000 }));
			await manager.ensureOnDisk();
			const saved = {
				question: "Saved?",
				answer: "Yes.",
				status: "complete",
				createdAt: 500,
				updatedAt: 500,
			} as const;
			const followUps = [{ ...saved, question: "Sure?" }];
			const store = await BtwHistoryStore.open(manager.getArtifactsDir()!);
			await store.upsert({ ...saved, id: "saved", leafId, followUps });

			await controller.placeNotes();
			noteIn(ctx.shell).press("btw-branch");
			await vi.waitFor(() => expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1));
			expect(ctx.handleBtwBranch).toHaveBeenCalledWith(leafId, [
				expect.objectContaining({ question: "Saved?", answer: "Yes." }),
				expect.objectContaining({ question: "Sure?", answer: "Yes." }),
			]);
		});
	});

	it("branches once the running turn settles, unless asked again first", async () => {
		const turnEnd = Promise.withResolvers<void>();
		const state = { busy: true };
		const session = fakeSession(answering(), {
			waitForIdle: () => turnEnd.promise,
			waitForAdmittedSubmissions: async () => {},
			waitForRunEnd: async () => {},
			queuedMessageCount: 0,
		});
		Object.defineProperty(session, "isBusyForSnapshot", { get: () => state.busy });
		const { ctx, controller } = await ask({ session });
		Object.assign(ctx, { waitForSubmissionDispatches: async () => {}, hasPendingSubmission: () => false });

		const calledOff = controller.handleBranch(TOPIC);
		expect(await controller.handleBranch(TOPIC)).toBe(false);
		const queued = controller.handleBranch(TOPIC);
		await drain();
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();

		state.busy = false;
		turnEnd.resolve();
		expect(await queued).toBe(true);
		expect(await calledOff).toBe(false);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	describe("with a follow-up asked while the branch waits", () => {
		/** A saved topic's branch queued behind a busy main, and a follow-up on it still answering. */
		async function queuedBranch(manager: SessionManager) {
			const state = { busy: true };
			const followUp = Promise.withResolvers<TurnResult>();
			const turn = answering();
			const waitForIdle = vi.fn(async () => {});
			const session = fakeSession(turn, {
				waitForIdle,
				waitForAdmittedSubmissions: async () => {},
				waitForRunEnd: async () => {},
				queuedMessageCount: 0,
			});
			Object.defineProperty(session, "isBusyForSnapshot", { get: () => state.busy });
			const ctx = Object.assign(makeCtx(session), {
				waitForSubmissionDispatches: async () => {},
				hasPendingSubmission: () => false,
			});
			ctx.sessionManager = manager;
			const leafId = manager.appendMessage({ role: "user", content: "Main task", timestamp: 1 });
			await manager.ensureOnDisk();
			const controller = track(new BtwController(ctx));
			await controller.start("Question?");
			await drain();
			await controller.flush();
			const [topic] = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();

			const branching = controller.handleBranch(topic!);
			turn.mockImplementationOnce(() => followUp.promise);
			expect(await controller.startFollowUp(topic!.id, "And then?")).toBe(true);
			const turns = [
				expect.objectContaining({ question: "Question?" }),
				expect.objectContaining({ question: "And then?", answer: "Later answer" }),
			];
			return { ctx, controller, state, followUp, waitForIdle, leafId, branching, turns };
		}

		it("includes it once it is answered", async () => {
			await withManager(async manager => {
				const { ctx, state, followUp, waitForIdle, leafId, branching, turns } = await queuedBranch(manager);
				state.busy = false;
				const checks = waitForIdle.mock.calls.length;
				await vi.waitFor(() => expect(waitForIdle.mock.calls.length).toBeGreaterThan(checks + 1));
				expect(ctx.handleBtwBranch).not.toHaveBeenCalled();

				followUp.resolve(reply("Later answer"));
				expect(await branching).toBe(true);
				expect(ctx.handleBtwBranch).toHaveBeenCalledWith(leafId, turns);
			});
		});

		it("includes it after a question on another topic", async () => {
			await withManager(async manager => {
				const { ctx, controller, state, followUp, leafId, branching, turns } = await queuedBranch(manager);
				followUp.resolve(reply("Later answer"));
				await drain();
				await controller.flush();
				await controller.start("Something else?");
				await drain();
				state.busy = false;
				expect(await branching).toBe(true);
				expect(ctx.handleBtwBranch).toHaveBeenCalledWith(leafId, turns);
			});
		});

		it("can still be called off while it answers", async () => {
			await withManager(async manager => {
				const { ctx, controller, state, followUp, branching } = await queuedBranch(manager);
				await controller.start("");
				const history = historySheet(ctx.shell);
				expect(history.text(160)).toContain("And then?");
				history.press("b");
				state.busy = false;
				followUp.resolve(reply("Later answer"));
				expect(await branching).toBe(false);
				expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
			});
		});
	});

	it("branches where the question was asked after the main session moved on", async () => {
		const { ctx, controller } = await ask();
		ctx.setTestLeafId("leaf-2");
		expect(await controller.handleBranch(TOPIC)).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledWith("leaf-1", [expect.objectContaining({ question: "Question?" })]);
	});

	it("in Tern puts notes back after a rebuild: folded, before the first newer message, only on the shown branch", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering()));
			setNative(ctx.shell, true);
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "First", timestamp: 1_000 });
			manager.appendMessage(assistantMessage("Reply", { timestamp: 3_000 }));
			manager.appendMessage({ role: "user", content: "Second", timestamp: 5_000 });
			await manager.ensureOnDisk();
			const blocks = manager.getBranch().flatMap(entry => {
				if (entry.type !== "message") return [];
				const block = ctx.present(() => jsx("text", { text: entry.id }));
				ctx.transcriptBlocks.set(entry.message, block);
				return [block];
			});
			const [first] = manager.getBranch();
			const store = await BtwHistoryStore.open(manager.getArtifactsDir()!);
			const asked = (id: string, leafId: string | null, at: number) =>
				store.upsert({ id, leafId, question: id, answer: id, status: "complete", createdAt: at, updatedAt: at });
			await asked("before-all", null, 500);
			await asked("mid-turn", first!.id, 2_000);
			await asked("elsewhere", "a-rewound-entry", 2_500);
			await asked("latest", manager.getLeafId(), 6_000);

			await controller.placeNotes();

			const notes = new Map(notesIn(ctx.shell).map(note => [note.block, note]));
			const order = ctx.shell.transcript
				.blocks()
				.map((block: TranscriptBlock) =>
					isNoteBlock(block) ? notes.get(block)!.text() : blocks.findIndex(each => each === block),
				);
			expect(order).toEqual([
				expect.stringContaining("before-all"),
				0,
				expect.stringContaining("mid-turn"),
				1,
				2,
				expect.stringContaining("latest"),
			]);
			expect(notesIn(ctx.shell).every(note => note.folded)).toBe(true);
		});
	});

	it("shows an error message when no model is configured", async () => {
		const turn = answering();
		const { ctx } = await ask({ session: { model: undefined, runEphemeralTurn: turn } as unknown as Session });
		expect(turn).not.toHaveBeenCalled();
		expect(ctx.showError).toHaveBeenCalled();
	});

	it.each<[string, Partial<BtwHistoryRecord>]>([
		["is still answering", { status: "running" }],
		["has no answer", { answer: "   " }],
		["was asked before the first message", { leafId: null }],
		["was asked at a message this chat lacks", { leafId: "worker-leaf" }],
	])("refuses to branch a topic that %s", async (_label, state) => {
		const { ctx, controller } = await ask();
		expect(await controller.handleBranch({ ...TOPIC, ...state })).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	/** Answer states in which copying is refused; each returns the asked fixture. */
	const refused = {
		running: () => ask({ turn: hanging() }),
		empty: () => ask({ turn: answering("   ") }),
		errored: () => ask({ turn: failing() }),
	};

	it.each(["running", "empty", "errored"] as const)("does not copy a %s answer", async state => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const { controller } = await refused[state]();
		expect(controller.canCopy()).toBe(false);
		expect(await controller.handleCopy()).toBe(false);
		expect(copy).not.toHaveBeenCalled();
	});

	it("asks the focused subagent session and refuses to branch its answer into main", async () => {
		const mainTurn = answering("Main");
		const focusedTurn = answering("Worker answer");
		const ctx = focus(makeCtx(fakeSession(mainTurn)), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn).toHaveBeenCalledTimes(1);
		expect(mainTurn).not.toHaveBeenCalled();
		expect(controller.canCopy()).toBe(true);
		expect(await controller.handleBranch(TOPIC)).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

	it("keeps focused-agent side conversations apart from main history in the shared artifacts directory", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Main answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Main question?");
			await drain();
			const artifacts = manager.getArtifactsDir()!;
			focus(ctx, focusedSession(answering("Worker answer"), artifacts));

			await controller.start("");
			expect(historySheet(ctx.shell).text(120)).not.toContain("Main question?");

			await controller.start("Worker question?");
			await drain();
			await controller.flush();
			const questions = async (scope?: string) =>
				(await BtwHistoryStore.open(artifacts, scope)).getRecords().map(record => record.question);
			expect(await questions()).toEqual(["Main question?"]);
			expect(await questions("worker-session")).toEqual(["Worker question?"]);
		});
	});

	it("heads a titled side question with its title while the model answers the full text", async () => {
		await withManager(async manager => {
			const turn = answering("Status answer");
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			const template = "Sitrep template: list milestones and ETAs.";
			await controller.start(template, undefined, "/sitrep");
			await drain();
			await controller.flush();

			expect(turn.mock.calls[0]?.[0].promptText).toContain(template);
			const saved = (await BtwHistoryStore.open(manager.getArtifactsDir()!)).getRecords();
			expect(saved.map(record => [record.title, record.question])).toEqual([["/sitrep", template]]);
			const inline = inlineText(ctx.shell, 100);
			await controller.start("");
			for (const shown of [inline, historySheet(ctx.shell).text(120)]) {
				expect(shown).toContain("/sitrep");
				expect(shown).not.toContain("Sitrep template");
			}
		});
	});

	it("keeps rendering a focused answer after returning to main, parking follow-ups until re-focus", async () => {
		const { pending, turn } = held();
		const ctx = focus(makeCtx(fakeSession(answering())), focusedSession(turn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		ctx.focusedAgentId = undefined;
		turn.mock.calls[0]?.[0].onTextDelta?.("Streaming ");
		pending.resolve(reply("Streaming worker answer"));
		await drain();

		expect(inlineText(ctx.shell, 120)).toContain("Streaming worker answer");
		expect(controller.canCopy()).toBe(true);
		expect(controller.canFollowUp()).toBe(false);
		ctx.focusedAgentId = "Worker";
		expect(controller.canFollowUp()).toBe(true);
	});

	describe("with a question running in several sessions", () => {
		/** Main and two subagents sharing one artifacts directory, each with its own held turn. */
		function crew(manager: SessionManager, native: boolean) {
			const artifacts = manager.getArtifactsDir()!;
			const main = held();
			const ctx = makeCtx(fakeSession(main.turn));
			ctx.sessionManager = manager;
			if (native) setNative(ctx.shell, true);
			const controller = track(new BtwController(ctx));
			const agent = (id: string) => {
				const { pending, turn } = held();
				const session = fakeSession(turn, {
					sessionManager: {
						getLeafId: () => null,
						getBranch: () => [],
						getSessionId: () => `${id}-session`,
						getArtifactsDir: () => artifacts,
						getCwd: () => os.tmpdir(),
						ensureOnDisk: async () => {},
					},
				});
				return { id, pending, turn, session };
			};
			/** Focuses `target` (main without one), whose transcript replaces the one on screen. */
			const view = async (target?: { id: string; session: Session }) => {
				Object.assign(ctx, { focusedAgentId: target?.id, viewSession: target?.session ?? ctx.session });
				ctx.shell.transcript.clear();
				await controller.placeNotes();
			};
			const stored = async (scope?: string) =>
				(await BtwHistoryStore.open(artifacts, scope)).getRecords().map(({ question, answer, status }) => ({
					question,
					answer,
					status,
				}));
			return { ctx, controller, main, a: agent("Alpha"), b: agent("Beta"), view, stored };
		}

		for (const native of [false, true]) {
			it(`answers each in its own view and history (${native ? "Tern" : "terminal"})`, async () => {
				await withManager(async manager => {
					const { ctx, controller, main, a, b, view, stored } = crew(manager, native);
					const shown = () =>
						native
							? notesIn(ctx.shell)
									.map(note => note.text())
									.join("\n")
							: inlineText(ctx.shell);
					expect(await controller.start("Main question?")).toBe(true);
					await view(a);
					expect(await controller.start("Alpha question?")).toBe(true);
					await view(b);
					expect(await controller.start("Beta question?")).toBe(true);
					const signals = [main, a, b].map(({ turn }) => turn.mock.calls[0]![0].signal!);
					expect(signals.map(signal => signal.aborted)).toEqual([false, false, false]);
					// One at a time within a session still.
					expect(await controller.start("Beta again?")).toBe(false);

					// Streams and finishes out of view.
					a.turn.mock.calls[0]![0].onTextDelta?.("Alpha partial");
					expect(shown()).not.toContain("Alpha partial");
					await view(a);
					expect(shown()).toContain("Alpha partial");
					expect(shown()).not.toContain("Beta question?");
					await view(b);
					a.pending.resolve(reply("Alpha answer"));
					await drain();
					expect(ctx.showStatus).toHaveBeenCalledWith("/btw answer ready in Alpha", expect.anything());
					expect(shown()).not.toContain("Alpha answer");

					await view(a);
					expect(shown()).toContain("Alpha answer");
					b.pending.resolve(reply("Beta answer"));
					main.pending.resolve(reply("Main answer"));
					await drain();
					await view();
					expect(shown()).toContain("Main answer");
					await controller.flush();
					const saved = (name: string) => [
						{ question: `${name} question?`, answer: `${name} answer`, status: "complete" as const },
					];
					expect(await stored()).toEqual(saved("Main"));
					expect(await stored("Alpha-session")).toEqual(saved("Alpha"));
					expect(await stored("Beta-session")).toEqual(saved("Beta"));
				});
			});
		}

		it("folds main's visible card after returning from a parked subagent view", async () => {
			await withManager(async manager => {
				const { ctx, controller, main, a } = crew(manager, true);
				expect(await controller.start("Main question?")).toBe(true);
				await waitFor(() => main.turn.mock.calls.length === 1);
				main.pending.resolve(reply("Main answer"));
				await drain();
				await controller.flush();
				expect(noteIn(ctx.shell).folded).toBe(false);

				// Focus Alpha while Main's exact transcript blocks are parked, as the focus controller does.
				Object.assign(ctx, { focusedAgentId: a.id, viewSession: a.session });
				ctx.shell.transcript.stage();
				ctx.shell.transcript.commit({ parkExcept: new Set() });
				expect(await controller.start("Alpha question?")).toBe(true);
				await waitFor(() => a.turn.mock.calls.length === 1);
				a.pending.resolve(reply("Alpha answer"));
				await drain();
				await controller.flush();
				expect(noteIn(ctx.shell).text()).toContain("Alpha question?");

				// Returning Main unparks those same blocks before placeNotes runs.
				Object.assign(ctx, { focusedAgentId: undefined, viewSession: ctx.session });
				ctx.shell.transcript.unpark();
				await controller.placeNotes();
				const restored = noteIn(ctx.shell);
				expect(restored.text()).toContain("Main question?");
				expect(controller.handleFoldKey()).toBe(true);
				expect(restored.folded).toBe(true);
				expect(ctx.showStatus).not.toHaveBeenCalledWith("No aside or /btw answer to fold", expect.anything());
			});
		});

		/**
		 * A topic only main's saved history holds: its card comes back folded, and a settled follow-up makes it
		 * the card the fold key acts on.
		 */
		async function savedFollowUp(
			manager: SessionManager,
			ctx: Ctx,
			controller: BtwController,
			main: { pending: PromiseWithResolvers<TurnResult>; turn: Turn },
		) {
			const store = await BtwHistoryStore.open(manager.getArtifactsDir()!);
			await store.upsert({
				id: "saved-topic",
				leafId: null,
				question: "Saved question?",
				answer: "Saved answer",
				status: "complete",
				createdAt: 1_000,
				updatedAt: 1_000,
			});
			await controller.placeNotes();
			const saved = noteIn(ctx.shell);
			expect(saved.folded).toBe(true);
			saved.press("btw-reply");
			expect(await controller.submitFollowUp("Follow up?")).toBe(true);
			await waitFor(() => main.turn.mock.calls.length === 1);
			main.pending.resolve(reply("Follow-up answer"));
			await drain();
			await controller.flush();
			return saved;
		}

		it("folds main's saved card with a follow-up after returning from a parked subagent view", async () => {
			await withManager(async manager => {
				const { ctx, controller, main, a } = crew(manager, true);
				const saved = await savedFollowUp(manager, ctx, controller, main);
				expect(saved.text()).toContain("Follow up?");

				Object.assign(ctx, { focusedAgentId: a.id, viewSession: a.session });
				ctx.shell.transcript.stage();
				ctx.shell.transcript.commit({ parkExcept: new Set() });
				expect(await controller.start("Alpha question?")).toBe(true);
				await waitFor(() => a.turn.mock.calls.length === 1);
				a.pending.resolve(reply("Alpha answer"));
				await drain();
				await controller.flush();
				expect(noteIn(ctx.shell).text()).toContain("Alpha question?");

				Object.assign(ctx, { focusedAgentId: undefined, viewSession: ctx.session });
				ctx.shell.transcript.unpark();
				await controller.placeNotes();
				const restored = noteIn(ctx.shell);
				expect(restored.text()).toContain("Follow up?");
				expect(controller.handleFoldKey()).toBe(true);
				expect(restored.folded).toBe(true);
				expect(ctx.showStatus).not.toHaveBeenCalledWith("No aside or /btw answer to fold", expect.anything());
			});
		});

		it("keeps a saved card with a follow-up foldable after a redraw", async () => {
			await withManager(async manager => {
				const { ctx, controller, main } = crew(manager, true);
				await savedFollowUp(manager, ctx, controller, main);

				ctx.shell.transcript.clear();
				await controller.placeNotes();
				const redrawn = noteIn(ctx.shell);
				expect(redrawn.text()).toContain("Follow up?");
				expect(controller.handleFoldKey()).toBe(true);
				expect(redrawn.folded).toBe(true);
			});
		});

		it("cancels only the viewed session's question, and all of them when main's session ends", async () => {
			await withManager(async manager => {
				const { controller, main, a, b, view, stored } = crew(manager, false);
				await controller.start("Main question?");
				await view(a);
				await controller.start("Alpha question?");
				await view(b);
				await controller.start("Beta question?");
				await view(a);
				expect(controller.handleEscape()).toBe(true);
				const aborted = () => [main, a, b].map(({ turn }) => turn.mock.calls[0]![0].signal!.aborted);
				expect(aborted()).toEqual([false, true, false]);

				const move = vi.fn(async () => true);
				expect(await controller.withSessionMove(move)).toBe(false);
				expect(move).not.toHaveBeenCalled();

				await controller.dispose();
				expect(aborted()).toEqual([true, true, true]);
				expect((await stored("Beta-session")).map(record => record.status)).toEqual(["cancelled"]);
			});
		});

		it("follows up on a sheet docked again in its own view's history", async () => {
			await withManager(async manager => {
				const { ctx, controller, a, b, view } = crew(manager, false);
				await view(a);
				await controller.start("Alpha question?");
				a.pending.resolve(reply("Alpha answer"));
				await drain();
				await view(b);
				await controller.start("Beta question?");
				await view(a);
				expect(controller.handleFollowUp()).toBe(true);
				await waitFor(() => ctx.shell.overlays.open());
				b.turn.mock.calls[0]![0].onTextDelta?.("Beta partial");
				const sheet = historySheet(ctx.shell).text(120);
				expect(sheet).toContain("Alpha question?");
				expect(sheet).not.toContain("Beta");
				// Beta still answers: stop it while its history file exists.
				await controller.dispose();
			});
		});

		it("folds an agent's answers only when that agent finishes a turn", async () => {
			await withManager(async manager => {
				const { ctx, controller, a, view } = crew(manager, true);
				await view(a);
				await controller.start("Alpha question?");
				a.pending.resolve(reply("Alpha answer"));
				await drain();
				controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true });
				controller.endWorkingSpan("finished");
				expect(noteIn(ctx.shell).text()).toContain("Alpha answer");
				await controller.flush();
			});
		});

		it("does not dock a dismissed answer again when its view returns", async () => {
			await withManager(async manager => {
				const { ctx, controller, a, b, view } = crew(manager, false);
				await view(a);
				await controller.start("Alpha question?");
				a.pending.resolve(reply("Alpha answer"));
				await drain();
				expect(controller.handleEscape()).toBe(true);
				await view(b);
				await view(a);
				expect(ctx.shell.dock.slot("btw").occupied()).toBe(false);
				await controller.flush();
			});
		});
	});

	it("refuses to branch again or dismiss the answer while a branch is in flight", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { ctx, controller } = await ask();
		ctx.handleBtwBranch = vi.fn(async () => {
			started.resolve();
			await release.promise;
		});
		const first = controller.handleBranch(TOPIC);
		await started.promise;

		expect(await controller.handleBranch(TOPIC)).toBe(false);
		expect(controller.handleEscape()).toBe(true);
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(true);

		release.resolve();
		expect(await first).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("copies the sanitized visible reply text after a complete non-empty reply", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const turn: Turn = vi.fn(async args => {
			args.onTextDelta?.("duplicate streaming draft");
			return {
				replyText: "  Visible\tanswer\n\nfrom /btw  ",
				assistantMessage: assistantMessage("raw assistant payload"),
				messages: [],
			};
		});
		const { ctx, controller } = await ask({ turn });
		expect(controller.canCopy()).toBe(true);
		expect(await controller.handleCopy()).toBe(true);
		expect(copy).toHaveBeenCalledWith(replaceTabs("Visible\tanswer\n\nfrom /btw"));
		expect(inlineText(ctx.shell, 100)).toContain("Copied");
	});

	it("does not confirm a superseded panel when the clipboard settles late", async () => {
		const gate = Promise.withResolvers<void>();
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockImplementation(() => gate.promise);
		const { ctx, controller } = await ask({ question: "First?" });
		const copying = controller.handleCopy();
		await controller.start("Second?");
		await drain();
		gate.resolve();
		expect(await copying).toBe(true);
		expect(copy).toHaveBeenCalledTimes(1);
		expect(inlineText(ctx.shell, 100)).not.toContain("Copied");
	});

	it("keeps closed answers across resume without changing the main journal or model context", async () => {
		await withManager(async manager => {
			const ctx = makeCtx(fakeSession(answering("Saved side answer")));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const before = await Bun.file(file).text();
			const leaf = manager.getLeafId();
			await controller.start("Side question");
			await drain();
			controller.handleEscape();
			await controller.flush();
			expect(await Bun.file(file).text()).toBe(before);
			expect(manager.getLeafId()).toBe(leaf);
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain("Saved side answer");
			await controller.dispose();

			const restored = track(new BtwController(ctx));
			await restored.start("");
			const panel = historySheet(ctx.shell);
			const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
			panel.press("c");
			await drain();
			expect(copy).toHaveBeenCalledWith("Saved side answer");
			expect(panel.text(120)).toContain("Copied");
		});
	});

	it("persists cancellation and ignores late output after switching sessions", async () => {
		await withManager(async manager => {
			const { pending, turn } = held();
			const ctx = makeCtx(fakeSession(turn));
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));
			await controller.start("Cancel this");
			const artifacts = manager.getArtifactsDir()!;
			turn.mock.calls[0]?.[0].onTextDelta?.("Partial answer");
			await controller.dispose();
			ctx.sessionManager = SessionManager.inMemory();
			pending.resolve(reply("Late answer"));
			await drain();
			await controller.flush();
			const saved = (await BtwHistoryStore.open(artifacts)).getRecords();
			expect(saved.map(record => [record.answer, record.status])).toEqual([["Partial answer", "cancelled"]]);
			await controller.start("");
			expect(historySheet(ctx.shell).text(100)).not.toContain("Partial answer");
		});
	});
});

describe("BtwController secret names", () => {
	/** `main` and a focused `worker`, each knowing one secret by a name the other's obfuscator does not have. */
	function views(asked: "main" | "worker", native: boolean) {
		const { pending, turn } = held();
		const secrets = {
			main: new SecretObfuscator([], "M".repeat(43)),
			worker: new SecretObfuscator([], "W".repeat(43)),
		};
		const token = secrets[asked].registerNamedSecret(`${asked}-login`, `invented-${asked}-value`);
		const main = Object.assign(fakeSession(turn), { obfuscator: secrets.main });
		const worker = Object.assign(focusedSession(turn), { obfuscator: secrets.worker });
		Object.assign(worker.sessionManager, { getBranch: () => [{ id: "worker-leaf" }] });
		const ctx = makeCtx(main);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1" }] });
		if (native) setNative(ctx.shell, true);
		const show = (view: "main" | "worker"): void => {
			if (view === "worker") focus(ctx, worker);
			else Object.assign(ctx, { focusedAgentId: undefined, viewSession: main });
		};
		show(asked);
		return {
			ctx,
			controller: track(new BtwController(ctx)),
			token,
			label: `#${asked}-login`,
			stream: (delta: string) => turn.mock.calls[0]![0].onTextDelta?.(delta),
			finish: (text: string) => pending.resolve(reply(text)),
			switchView: () => show(asked === "main" ? "worker" : "main"),
		};
	}
	const named = (text: string, label: string): number => text.split(label).length - 1;

	for (const asked of ["worker", "main"] as const) {
		for (const surface of ["panel", "note", "history"] as const) {
			it(`keeps ${asked}'s names in the ${surface} when the view switches mid-answer`, async () => {
				const { ctx, controller, token, label, stream, finish, switchView } = views(asked, surface === "note");
				await controller.start(`Use ${token}?`);
				if (surface === "history") await controller.start("");
				const text = (): string =>
					surface === "panel"
						? inlineText(ctx.shell)
						: surface === "note"
							? noteIn(ctx.shell).text()
							: historySheet(ctx.shell).text(90);
				// The question and the answer; the panel and the sheet may name the question once more in their head.
				const inQuestion = named(text(), label);
				expect(inQuestion).toBeGreaterThan(0);

				stream(`First ${token}.`);
				expect(named(text(), label)).toBe(inQuestion + 1);
				switchView();
				stream(` Then ${token}.`);
				expect(named(text(), label)).toBe(inQuestion + 2);
				finish(`First ${token}. Then ${token}. Done.`);
				await drain();
				expect(text()).toContain("Done.");
				expect(named(text(), label)).toBe(inQuestion + 2);
				expect(text()).not.toContain(`invented-${asked}-value`);
			});
		}

		it(`puts ${asked}'s notes back with its names after a rebuild`, async () => {
			const { ctx, controller, token, label, finish } = views(asked, true);
			await controller.start(`Use ${token}?`);
			finish("Done.");
			await drain();
			ctx.shell.transcript.clear();
			expect(notesIn(ctx.shell)).toHaveLength(0);

			await controller.placeNotes();
			expect(noteIn(ctx.shell).text()).toContain(label);
		});
	}

	it("names a revived subagent's secrets from its new session", async () => {
		const { ctx, controller, finish } = views("worker", true);
		const revived = new SecretObfuscator([], "R".repeat(43));
		const token = revived.registerNamedSecret("revived-login", "invented-revived-value");
		await controller.start(`Use ${token}?`);
		finish("Done.");
		await drain();
		expect(noteIn(ctx.shell).text()).not.toContain("#revived-login");

		// Same session id, new session object.
		focus(ctx, Object.assign(focusedSession(answering()), { ...ctx.viewSession, obfuscator: revived }));
		ctx.shell.transcript.clear();
		await controller.placeNotes();
		expect(noteIn(ctx.shell).text()).toContain("#revived-login");
	});
});

describe("BtwController while working", () => {
	type SpanTurnArgs = TurnArgs & { history?: readonly unknown[] };
	type MainPrompt = (text: string, options?: { onPromptAdmitted?: () => void }) => Promise<boolean>;

	/** Main's `prompt`: every send is admitted as a steer. */
	const mainPrompt = () =>
		vi.fn<MainPrompt>(async (_text, options) => {
			options?.onPromptAdmitted?.();
			return true;
		});

	/** The transcript blocks whose text holds `needle`. */
	const transcriptCards = (ctx: InteractiveModeContext, needle: string): string[] =>
		ctx.shell.transcript
			.blocks()
			.map(block => nodeText(block.node))
			.filter(text => text.includes(needle));

	/** The text of the one card holding `needle`. */
	const cardText = (ctx: InteractiveModeContext, needle: string): string => {
		const cards = transcriptCards(ctx, needle);
		expect(cards).toHaveLength(1);
		return cards[0]!;
	};

	/** The tone (rail color) of the card holding `needle`: `success` once its request reached main. */
	const cardTone = (ctx: InteractiveModeContext, needle: string): string | undefined => {
		const find = (node: UiNode): UiNode | undefined =>
			(node.props() as { role?: string }).role === "omp.btw.aside"
				? node
				: node.children().reduce<UiNode | undefined>((hit, child) => hit ?? find(child), undefined);
		const nodes = ctx.shell.transcript.blocks().map(block => block.node);
		const card = nodes.find(node => nodeText(node).includes(needle));
		const aside = card && find(card);
		return (aside?.props() as { tone?: string } | undefined)?.tone;
	};

	/** The first of `parts` each transcript block holds, in order. */
	const order = (ctx: InteractiveModeContext, parts: readonly string[]): (string | undefined)[] =>
		ctx.shell.transcript.blocks().map(block => {
			const text = nodeText(block.node);
			return parts.find(part => text.includes(part));
		});

	/** A plain message as typed while main works. */
	const said = (text: string): BtwSpanMessage => ({ question: text, draft: { text } });

	/** A composer that records what is handed back to it, first in line first. */
	function fakeComposer() {
		let rich: RichText = [];
		return {
			pendingImages: [] as ImageContent[],
			pendingImageLinks: [] as (string | undefined)[],
			tabIdle: () => flattenRichText(rich).length === 0,
			richText: () => rich,
			setRichText(next: RichText) {
				rich = next;
			},
			text: () =>
				flattenRichText(rich)
					.map(part => (typeof part === "string" ? part : ""))
					.join(""),
		};
	}

	/** Waits (bounded) for the controller's async chain to reach `done`. */
	async function until(done: () => boolean): Promise<void> {
		for (let tick = 0; tick < 1000 && !done(); tick++) await Promise.resolve();
		expect(done()).toBe(true);
	}

	it("steers a held block the moment it closes, once, and keeps status answers and follow-ups to the side topic", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise)
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals to the homepage"))).toBe(true);
		// Sent while the first answer streams: waits for it instead of opening another topic.
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		expect(turn).toHaveBeenCalledTimes(1);
		const args = turn.mock.calls[0]![0];

		const block = "<inject>Also add the new arrivals to the homepage.</inject>";
		args.onTextDelta?.(block);
		await until(() => prompt.mock.calls.length === 1);
		// Steered before the answer finished streaming.
		expect(prompt.mock.calls[0]![0]).toBe("Also add the new arrivals to the homepage.");
		args.onTextDelta?.(" Passed on.");
		first.resolve(reply(`${block} Passed on.`));
		await until(() => turn.mock.calls.length === 2);
		// The follow-up replays the first turn: the same topic.
		expect(turn.mock.calls[1]![0].history).toHaveLength(2);

		second.resolve(reply("Going well: the tests are running."));
		await controller.flush();
		await drain();
		// The status answer stays on the side; the block went exactly once.
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("shows every thinking delta in an aside card, also those of one millisecond", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const args = turn.mock.calls[0]![0] as TurnArgs;
		args.onThinkingDelta?.("Weighing ");
		args.onThinkingDelta?.("options.");
		expect(noteIn(ctx.shell).text()).toContain("Weighing options.");
		pending.resolve(reply("Fine."));
		await drain();
	});

	describe("with a subagent on screen", () => {
		/** Main and a working subagent, both with asides answered by turns the test settles in order. */
		function pair(artifacts?: string) {
			const agent = (extra: object = {}) => {
				const turns: PromiseWithResolvers<TurnResult>[] = [];
				const secondTurn = Promise.withResolvers<void>();
				const turn = vi.fn((_args: SpanTurnArgs) => {
					const next = Promise.withResolvers<TurnResult>();
					turns.push(next);
					if (turns.length === 2) secondTurn.resolve();
					return next.promise;
				});
				const prompt = mainPrompt();
				const session = fakeSession(turn as unknown as Turn, {
					prompt,
					isStreaming: true,
					runStartedAt: 1,
					...extra,
				});
				return { turns, secondTurn: secondTurn.promise, turn, prompt, session };
			};
			const main = agent();
			const worker = agent({
				sessionManager: {
					getLeafId: () => null,
					getBranch: () => [],
					getSessionId: () => "worker-session",
					getArtifactsDir: () => artifacts,
					getCwd: () => os.tmpdir(),
					ensureOnDisk: async () => {},
				},
			});
			const ctx = makeCtx(main.session);
			const composer = fakeComposer();
			Object.assign(ctx, { composer });
			const controller = track(new BtwController(ctx));
			const showWorker = () => focus(ctx, worker.session);
			const showMain = () => Object.assign(ctx, { focusedAgentId: undefined, viewSession: main.session });
			/** The worker's run ends with a last reply that stopped for `stopReason`. */
			const endRun = (stopReason: string) => {
				worker.session.emit({ type: "agent_end", messages: [{ ...assistantMessage("Last"), stopReason }] });
				worker.session.emitRunState("idle");
			};
			return { ctx, controller, composer, main, worker, showWorker, showMain, endRun };
		}

		it("answers from the subagent and steers it, never main, also once main is back on screen", async () => {
			const { controller, main, worker, showWorker, showMain } = pair();
			showWorker();
			expect(await controller.askWhileWorking(said("also check the footer"))).toBe(true);
			showMain();
			expect(await controller.askWhileWorking(said("main question"))).toBe(true);
			expect(worker.turn).toHaveBeenCalledTimes(1);
			expect(main.turn).toHaveBeenCalledTimes(1);

			worker.turns[0]!.resolve(reply("<inject>Check the footer.</inject> On it."));
			await until(() => worker.prompt.mock.calls.length === 1);
			expect(worker.prompt.mock.calls[0]![0]).toBe("Check the footer.");
			main.turns[0]!.resolve(reply("Going well."));
			await controller.flush();
			await drain();
			expect(main.prompt).not.toHaveBeenCalled();
		});

		it("sends what is undecided to the subagent when its run finishes, leaving main's aside running", async () => {
			const { controller, main, worker, showWorker, showMain, endRun } = pair();
			expect(await controller.askWhileWorking(said("main question"))).toBe(true);
			showWorker();
			await controller.askWhileWorking(said("first"));
			await controller.askWhileWorking(said("second"));
			showMain();
			endRun("stop");
			await until(() => worker.prompt.mock.calls.length === 2);
			expect(worker.prompt.mock.calls.map(([text]) => text)).toEqual(["first", "second"]);
			expect(worker.turn.mock.calls[0]![0].signal!.aborted).toBe(true);
			expect(main.turn.mock.calls[0]![0].signal!.aborted).toBe(false);
			expect(main.prompt).not.toHaveBeenCalled();
		});

		it("leaves undecided messages unsent on their cards when its run is stopped, and the user's draft alone", async () => {
			const { ctx, controller, composer, worker, showWorker, showMain, endRun } = pair();
			showWorker();
			await controller.askWhileWorking(said("check the footer"));
			showMain();
			composer.setRichText(["for main"]);
			endRun("aborted");
			await drain();
			expect(worker.prompt).not.toHaveBeenCalled();
			expect(composer.text()).toBe("for main");
			expect(cardText(ctx, "check the footer")).toContain("Not sent");
		});

		it("answers a queued main aside in main's own history while a subagent is on screen", async () => {
			await withManager(async manager => {
				const { ctx, controller, main, showWorker } = pair(manager.getArtifactsDir()!);
				ctx.sessionManager = manager;
				await controller.askWhileWorking(said("first"));
				await controller.askWhileWorking(said("second"));
				const realUpsert = BtwHistoryStore.prototype.upsert;
				const writeStarted = Promise.withResolvers<void>();
				const writeGate = Promise.withResolvers<void>();
				let switching: Promise<boolean> | undefined;
				vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(function (
					this: BtwHistoryStore,
					record,
				) {
					writeStarted.resolve();
					queueMicrotask(() => {
						showWorker();
						switching = controller.start("");
					});
					return writeGate.promise.then(() => realUpsert.call(this, record));
				});
				let promptCallsDuringSwitch: number;
				try {
					main.turns[0]!.resolve(reply("First answer"));
					await writeStarted.promise;
					for (let tick = 0; tick < 20; tick++) await Promise.resolve();
					promptCallsDuringSwitch = main.prompt.mock.calls.length;
				} finally {
					writeGate.resolve();
				}
				expect(switching).toBeDefined();
				await switching;
				expect(promptCallsDuringSwitch).toBe(0);
				await main.secondTurn;
				main.turns[1]!.resolve(reply("Second answer"));
				await drain();
				await controller.flush();
				expect(main.prompt).not.toHaveBeenCalled();
				const artifacts = manager.getArtifactsDir()!;
				const [record] = (await BtwHistoryStore.open(artifacts)).getRecords();
				expect(record).toMatchObject({ question: "first", answer: "First answer" });
				expect(record!.followUps).toMatchObject([{ question: "second", answer: "Second answer" }]);
				expect((await BtwHistoryStore.open(artifacts, "worker-session")).getRecords()).toEqual([]);
			});
		});
	});

	it("carries the run's earlier side turns whole, lookups included, at the tail of the next one's context", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")))
			.mockImplementationOnce(() => first.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("did it touch banner.ts yet?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const lookup: AssistantMessage = {
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "banner.ts" } }],
			stopReason: "toolUse",
		};
		const result: Message = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "banner = blue" }],
			isError: false,
			timestamp: 1,
		};
		const answer = assistantMessage("Not yet: it is still blue.");
		first.resolve({
			replyText: "Not yet: it is still blue.",
			assistantMessage: answer,
			messages: [lookup, result, answer],
		});
		await controller.flush();
		await drain();
		expect(await controller.askWhileWorking(said("and now?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);

		const history = turn.mock.calls[1]![0].history as Message[];
		// The first prompt, its read and result, then its answer: what the first turn saw and said.
		expect(history.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(JSON.stringify(history[0]!.content)).toContain("did it touch banner.ts yet?");
		expect(history[2]).toMatchObject({ toolCallId: "c1", content: [{ text: "banner = blue" }] });
	});

	it.each(["fails", "is stopped"])(
		"keeps the run's earlier asides in context for every later one after one %s",
		async how => {
			const answered = (text: string): TurnResult => ({ ...reply(text), messages: [assistantMessage(text)] });
			const broken = Promise.withResolvers<TurnResult>();
			const turn = vi
				.fn((_args: SpanTurnArgs) => Promise.resolve(answered("Later answer.")))
				.mockImplementationOnce(() => Promise.resolve(answered("First answer.")))
				.mockImplementationOnce(() => broken.promise);
			const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
			const controller = track(new BtwController(makeCtx(session)));
			const settle = async () => {
				await controller.flush();
				await drain();
			};

			expect(await controller.askWhileWorking(said("first question"))).toBe(true);
			await settle();
			expect(await controller.askWhileWorking(said("broken question"))).toBe(true);
			await until(() => turn.mock.calls.length === 2);
			if (how === "is stopped") controller.handleCancel();
			broken.reject(new Error("overloaded"));
			await settle();
			for (const text of ["third question", "fourth question"]) {
				expect(await controller.askWhileWorking(said(text))).toBe(true);
				await settle();
			}

			expect(turn).toHaveBeenCalledTimes(4);
			const seen = turn.mock.calls.map(([args]) => JSON.stringify(args.history));
			for (const context of [seen[2]!, seen[3]!]) {
				expect(context.split("first question")).toHaveLength(2);
				expect(context).toContain("First answer.");
				expect(context).toContain("broken question");
			}
			expect(seen[3]!.split("third question")).toHaveLength(2);
		},
	);

	it("when main finishes first, cancels an undecided turn and replays it, then the queued messages, to main in order", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);

		controller.endWorkingSpan("finished");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		await until(() => prompt.mock.calls.length === 2);
		expect(prompt.mock.calls.map(([text]) => text)).toEqual(["also add new arrivals", "and make it blue"]);
		await controller.flush();
		await drain();
		// The queued message went to main, not to another side turn.
		expect(turn).toHaveBeenCalledTimes(1);
	});

	it("when main finishes after the turn's block went, stops the turn and replays nothing", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also add new arrivals.</inject>");
		await until(() => prompt.mock.calls.length === 1);

		// Its request already went; what is left is prose nobody can stop once main yields.
		controller.endWorkingSpan("finished");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		pending.resolve(reply("<inject>Also add new arrivals.</inject> Passed on."));
		await controller.flush();
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("draws a message's answer as a card behind a rail, not the /btw panel or a note, showing what went to the agent", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also add the new arrivals.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		consumeQueued(session);
		await drain();
		pending.resolve(reply("<inject>Also add the new arrivals.</inject> Passing it on."));
		await controller.flush();
		await drain();

		expect(ctx.showStatus).not.toHaveBeenCalledWith(expect.stringContaining("answer ready"), expect.anything());
		expect(notesIn(ctx.shell)).toHaveLength(1);
		const card = cardText(ctx, "also add new arrivals");
		expect(card).toContain("Passing it on.");
		expect(card).toContain("Also add the new arrivals.");
		expect(card).toContain("Passed to the agent");
		expect(card).not.toContain("<inject>");
		// The request shows once, in this block: main's transcript hides the message that carries it.
		// Persisted as shown, so a rebuild that drops this card still shows the request; drawn once while it is on screen.
		expect(prompt.mock.calls[0]![1]).toMatchObject({ customType: BTW_INJECT_MESSAGE_TYPE, display: true });
		// Every row sits behind the rail; the head names it an aside, with the theme's aside glyph.
		for (const row of card.split("\n")) expect(row.startsWith("▎")).toBe(true);
		expect(card.split("\n")[0]).toContain(`${currentTheme().symbols.symbol("btw.aside")} aside`);
		// Its request reached main: the rail takes the success tone.
		expect(cardTone(ctx, "also add new arrivals")).toBe("success");
		controller.endWorkingSpan("finished");
		// Folded with main's reply to a single line: the answer goes, the request main got stays inline.
		const folded = cardText(ctx, "also add new arrivals");
		expect(folded).not.toContain("Passing it on.");
		expect(folded).toContain("Also add the new arrivals.");
		expect(folded.split("\n")).toHaveLength(1);
	});

	it("keeps a focused worker's cloned request hidden while its card is shown or parked", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const mainManager = SessionManager.inMemory(os.tmpdir());
		const workerManager = SessionManager.inMemory(os.tmpdir());
		const main = fakeSession(answering(), { sessionManager: mainManager });
		const worker = fakeSession(turn as unknown as Turn, {
			prompt,
			isStreaming: true,
			sessionManager: workerManager,
		});
		const ctx = createInteractiveModeContext({
			session: main,
			viewSession: worker,
			sessionManager: mainManager,
			focusedAgentId: "Worker",
			settings: Settings.isolated(),
		});
		const workerView = ctx.viewSession;
		Object.defineProperty(ctx, "viewSession", {
			configurable: true,
			get: () => (ctx.focusedAgentId === undefined ? ctx.session : workerView),
		});
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		Object.assign(ctx, { asides: controller });
		const requestText = "Rotate the inert test token.";
		const renderedRequestCount = () => renderTranscript(ctx).join("\n").split(requestText).length - 1;

		expect(await controller.askWhileWorking(said("check the footer"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.(`<inject>${requestText}</inject>`);
		await until(() => prompt.mock.calls.length === 1);
		const queued = worker.queuedMessages.at(-1) as { details?: object };
		consumeQueued(worker);
		await drain();
		// A worker sends its messages back as structured clones: the copy names its turn, never the object.
		const sent = { role: "custom", timestamp: 1, ...structuredClone(queued) } as AgentMessage;
		const copy = structuredClone(sent) as AgentMessage;
		expect(copy).not.toBe(sent);
		// The real focused-worker presenter must supply the transcript that owns the card.
		expect(ctx.presentMessage(sent)).toBeUndefined();
		expect(ctx.presentMessage(copy)).toBeUndefined();

		const final = reply(`<inject>${requestText}</inject> On it.`);
		pending.resolve(final);
		await until(() => cardText(ctx, "check the footer").includes("On it."));
		await controller.flush();
		expect(renderedRequestCount()).toBe(1);

		// End the run and detach the settled card, then park its view as a focus replay does.
		worker.emit({ type: "agent_end", messages: final.messages });
		await controller.dispose();
		const parkedCard = noteIn(ctx.shell).block;
		if (!parkedCard) throw new Error("Expected the aside card block");
		Object.assign(ctx, { focusedAgentId: undefined });
		ctx.shell.transcript.stage();
		ctx.present(() => jsx("text", { text: "Main view" }));
		ctx.shell.transcript.commit({ parkExcept: new Set() });
		await controller.placeNotes();
		expect(parkedCard.node.disposed).toBe(false);

		// Unparking restores the original card; its cloned request still gets no standalone block.
		Object.assign(ctx, { focusedAgentId: "Worker" });
		ctx.shell.transcript.unpark();
		expect(ctx.shell.transcript.shownBlocks()).toContain(parkedCard);
		ctx.presentMessage(structuredClone(sent));
		expect(renderedRequestCount()).toBe(1);
	});

	it("settles a card placed while its answer streams once its answer and request are final", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const gate = Promise.withResolvers<void>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => {
				options?.onPromptAdmitted?.();
				gate.resolve();
			};
			return gate.promise.then(() => true);
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		// Answer complete, request still on its way to main: the card stays live.
		expect(isSettled(firstCard()!.node)).toBe(false);
		admit?.();
		await drain();
		// Admission only queued the steer: main can still withdraw it until its transcript records it.
		expect(isSettled(firstCard()!.node)).toBe(false);
		consumeQueued(session);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed card live after admission until main stops before consuming it", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();

		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		// Admission only queued the steer; stopping before consumption still rewrites this placed card.
		expect(isSettled(firstCard()!.node)).toBe(false);
		expect(nodeText(firstCard()!.node)).not.toContain("Passed to the agent");

		// A stop that leaves the queue alone (a provider failure) can still deliver it.
		controller.endWorkingSpan("stopped");
		await drain();
		expect(nodeText(firstCard()!.node)).not.toContain("Back in the editor");
		expect(isSettled(firstCard()!.node)).toBe(false);

		await takeQueueBack(session);
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps following a queued request through a history open, and settles its card when main takes it", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("<inject>First request.</inject> Done.")));
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => prompt.mock.calls.length === 1);
		controller.endWorkingSpan("finished");
		// Opening another view's history closes this one's; the session stays.
		await controller.dispose();
		const card = ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"))!;
		expect(isSettled(card.node)).toBe(false);

		consumeQueued(session);
		await drain();
		expect(isSettled(card.node)).toBe(true);
		expect(nodeText(card.node)).not.toContain("Back in the editor");
	});

	it("keeps a placed handed-back card live on a finished run until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		controller.endWorkingSpan("finished");
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Not sent");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed card live while the final reply's only request is still being delivered", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const send = Promise.withResolvers<boolean>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => options?.onPromptAdmitted?.();
			return send.promise;
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();

		// The request closes only in the final reply, not in a streaming delta.
		first.resolve(reply("<inject>First request.</inject> Done."));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Done.");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(false);

		admit?.();
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);
		consumeQueued(session);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(true);
		send.resolve(true);
	});

	it("keeps a placed fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();
		expect(isSettled(firstCard()!.node)).toBe(false);

		// The side turn fails before deciding: its message goes to main verbatim.
		first.reject(new Error("overloaded"));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Not sent");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed no-turn fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const spanCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("second question"));
		expect(spanCard()).toBeDefined();
		expect(isSettled(spanCard()!.node)).toBe(false);

		// With no model, the queued message's side turn never starts; it goes to main verbatim.
		Object.assign(session, { model: undefined });
		first.resolve(reply("First done."));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(spanCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(spanCard()!.node);
		expect(card).toContain("Not sent");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(spanCard()!.node)).toBe(true);
	});

	it("answers each of a run's messages in its own card, where it was sent", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Second answer.")))
			.mockImplementationOnce(() => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const mainSays = (text: string) => ctx.present(() => jsx("md", { text }));
		const parts = ["main before", "first question", "main between", "second question", "main after"];

		mainSays("main before");
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		expect(order(ctx, parts)).toEqual(["main before", "first question"]);
		await until(() => turn.mock.calls.length === 1);
		mainSays("main between");
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		expect(cardText(ctx, "first question")).toContain("Halfway there");
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		mainSays("main after");
		expect(order(ctx, parts)).toEqual(parts);
		pending.resolve(reply("First answer."));
		await until(() => turn.mock.calls.length === 2);
		await controller.flush();
		await drain();
		// The follow-up's answer lands in its own card, though both are one topic.
		expect(cardText(ctx, "second question")).toContain("Second answer.");
		expect(cardText(ctx, "second question")).not.toContain("First answer.");
		expect(cardText(ctx, "first question")).not.toContain("Second answer.");
		// The newer aside folded the first; opened again, it still shows its own answer, in place.
		expect(cardText(ctx, "first question")).not.toContain("First answer.");
		notesIn(ctx.shell)[0]!.press("btw-expand");
		expect(cardText(ctx, "first question")).toContain("First answer.");
		expect(cardText(ctx, "second question")).toContain("Second answer.");
		expect(order(ctx, parts)).toEqual(parts);
		// Nothing went to main: the rail keeps the accent.
		expect(cardTone(ctx, "first question")).toBeUndefined();

		controller.endWorkingSpan("finished");
		expect(order(ctx, parts)).toEqual(parts);
	});

	type Step = (controller: BtwController, advance: (ms: number) => void) => unknown;
	it.each<[string, Step]>([
		["the fold key is pressed", controller => controller.handleFoldKey()],
		["an ask or approval prompt opens", controller => controller.foldAnsweredAside()],
		["the agent replies", controller => controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true })],
		[
			"it goes stale",
			(controller, advance) => {
				advance(ASIDE_STALE_MS);
				for (let i = 0; i < ASIDE_STALE_TURNS; i++)
					controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
			},
		],
		[
			"a newer aside starts",
			controller => controller.askWhileWorking({ question: "newer", draft: { text: "newer" } }),
		],
		["the run ends", controller => controller.endWorkingSpan("finished")],
	])("keeps an aside open where it was sent, and folds it there when %s", async (_when, step) => {
		let now = 1_000;
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx, () => now));
		const settle = async () => {
			await controller.flush();
			await drain();
		};
		const parts = ["main before", "my question", "main after"];

		ctx.present(() => jsx("md", { text: "main before" }));
		expect(await controller.askWhileWorking(said("my question"))).toBe(true);
		await settle();
		ctx.present(() => jsx("md", { text: "main after" }));
		expect(cardText(ctx, "my question")).toContain("On it.");
		expect(order(ctx, parts)).toEqual(parts);

		await step(controller, ms => (now += ms));
		await settle();
		expect(cardText(ctx, "my question")).not.toContain("On it.");
		expect(order(ctx, parts).filter(part => part !== undefined)).toEqual(parts);
	});

	it("restores an aside after its run ended under another agent's transcript, and never places it there", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const branch = [
			{ id: "leaf-1", type: "message", message: { text: "main before", timestamp: 5 } },
			{ id: "leaf-2", type: "message", message: { text: "main after", timestamp: 20 } },
		];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const redraw = () => {
			ctx.shell.transcript.clear();
			for (const { message } of branch)
				ctx.transcriptBlocks.set(
					message as never,
					ctx.present(() => jsx("md", { text: message.text })),
				);
		};
		const parts = ["main before", "my question", "main after"];
		const controller = track(new BtwController(ctx, () => 10));

		expect(await controller.askWhileWorking(said("my question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		redraw();
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);

		// The run ends while a subagent is on screen: main gets the card once it is back.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		controller.endWorkingSpan("finished");
		await controller.placeNotes();
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
		Object.assign(ctx, { focusedAgentId: undefined, viewSession: session });
		redraw();
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);
	});

	it("lets a terminal retire a placed card once it is answered, never while it streams", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		const card = ctx.shell.transcript.blocks().at(-1)!;
		expect(isSettled(card.node)).toBe(false);
		pending.resolve(reply("Still on the tests."));
		await controller.flush();
		await drain();
		expect(isSettled(card.node)).toBe(true);
		// Settled, it still folds.
		expect(controller.handleFoldKey()).toBe(true);
		expect(cardText(ctx, "how is it going")).not.toContain("Still on the tests.");
	});

	it("keeps an answered terminal card out of scrollback until its picture loads", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, {
			prompt: mainPrompt(),
			isStreaming: true,
			sessionManager: { getCwd: () => os.tmpdir() },
		});
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		const served = Promise.withResolvers<void>();
		await using server = Bun.serve({
			port: 0,
			async fetch() {
				await served.promise;
				return new Response(Buffer.from(picture.data, "base64"), { headers: { "content-type": "image/png" } });
			},
		});

		expect(await controller.askWhileWorking(said("show me"))).toBe(true);
		const card = ctx.shell.transcript.blocks().at(-1)!;
		pending.resolve(reply(`Look:\n\n<img src="${server.url}shot.png" alt="shot">`));
		await controller.flush();
		await drain();
		expect(isSettled(card.node)).toBe(false);
		served.resolve();
		await figureWorkSettled();
		expect(isSettled(card.node)).toBe(true);
	});

	it("puts the run's placed cards back where they were sent when a rebuild redraws the transcript mid-run, still streaming", async () => {
		let now = 10;
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const branch = [
			{ id: "leaf-1", type: "message", message: { text: "main before", timestamp: 5 } },
			{ id: "leaf-2", type: "message", message: { text: "main after", timestamp: 20 } },
		];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const draw = (entry: (typeof branch)[number]) =>
			ctx.transcriptBlocks.set(
				entry.message as never,
				ctx.present(() => jsx("md", { text: entry.message.text })),
			);
		const parts = ["main before", "first question", "second question", "main after"];
		const controller = track(new BtwController(ctx, () => now));

		draw(branch[0]!);
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		now = 11;
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		draw(branch[1]!);

		ctx.shell.transcript.clear();
		for (const entry of branch) draw(entry);
		await controller.placeNotes();
		expect(order(ctx, parts)).toEqual(parts);
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		// The queued second message folded the first card, which still streams behind its line.
		notesIn(ctx.shell)[0]!.press("btw-expand");
		expect(cardText(ctx, "first question")).toContain("Halfway there");

		// Another agent's transcript never gets them.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		await controller.placeNotes();
		expect(ctx.shell.transcript.blocks()).toHaveLength(0);
	});

	it("keeps an aside sent after a /btw follow-up on its topic when a rebuild restores the cards (#24926)", async () => {
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Next answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("First answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("Follow-up answer.")))
			.mockImplementationOnce(() => Promise.resolve(reply("Second answer.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1", type: "custom" }] });
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async (calls: number) => {
			await until(() => turn.mock.calls.length === calls);
			await controller.flush();
			await drain();
		};

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await settle(1);
		notesIn(ctx.shell)[0]!.press("btw-reply");
		expect(await controller.submitFollowUp("follow-up question")).toBe(true);
		await settle(2);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		await settle(3);

		await controller.placeNotes();
		expect(cardText(ctx, "second question")).toContain("Second answer.");

		// The next run's topic replaces the aside's request; the finished /btw one is still behind the stored topic.
		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("next run"))).toBe(true);
		await settle(4);
		await controller.placeNotes();
		expect(transcriptCards(ctx, "second question")).toHaveLength(1);
	});

	it("folds the newest open side card with each Tab, then leaves Tab to the composer", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Checked it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session, { steeringTarget: "aside" });
		setNative(ctx.shell, true);
		Object.assign(ctx, { composer: new Composer() });
		const controller = track(new BtwController(ctx));

		// One aside card + one /btw card in Tern: Tab folds newest first, then the earlier one, then leaves Tab to composer.
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await controller.flush();
		await drain();
		expect(await controller.start("second question")).toBe(true);
		await controller.flush();
		await drain();
		expect(cardText(ctx, "first question")).toContain("Checked it.");
		expect(cardText(ctx, "second question")).toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(true);
		expect(cardText(ctx, "second question")).not.toContain("Checked it.");
		expect(cardText(ctx, "first question")).toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(true);
		expect(cardText(ctx, "first question")).not.toContain("Checked it.");
		expect(controller.handleTabKey()).toBe(false);
	});

	it("folds the open aside with Tab only while the composer has no use for it and asides are on", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session, { steeringTarget: "aside" });
		const composer = new Composer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));
		expect(controller.handleTabKey()).toBe(false);
		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		await controller.flush();
		await drain();
		const tabHint = `${actionKey("tui.input.tab", ctx.keybindings)} fold`;
		const foldHint = `${actionKey("app.btw.fold", ctx.keybindings)} fold`;
		expect(cardText(ctx, "how is it going")).toContain(tabHint);

		// A draft or a shown prediction keeps Tab, and the hint names the other key.
		composer.setText("src/");
		expect(controller.handleTabKey()).toBe(false);
		expect(cardText(ctx, "how is it going")).toContain(foldHint);
		composer.setText("");
		composer.setPredictions({ choices: () => ["run the tests"], shown: () => {}, accepted: () => {} });
		expect(controller.handleTabKey()).toBe(false);
		expect(cardText(ctx, "how is it going")).toContain(foldHint);
		composer.setPredictions(undefined);
		cfgSteeringTarget.override(ctx.settings, "steer");
		expect(controller.handleTabKey()).toBe(false);
		cfgSteeringTarget.override(ctx.settings, "aside");
		expect(cardText(ctx, "how is it going")).toContain("Still on the tests.");

		// It folds in place, and the next Tab is the composer's again.
		expect(controller.handleTabKey()).toBe(true);
		const folded = cardText(ctx, "how is it going");
		expect(folded).not.toContain("Still on the tests.");
		expect(folded.split("\n")).toHaveLength(1);
		expect(controller.handleTabKey()).toBe(false);
	});

	it("folds an answered aside to one line when main finishes, while an explicitly reopened card stays open", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const ask = async (text: string) => {
			expect(await controller.askWhileWorking(said(text))).toBe(true);
			await controller.flush();
			await drain();
		};

		// First run: folding and reopening marks the card user-expanded, so neither a newer aside nor the end folds it.
		await ask(`first question\n\n${"and more ".repeat(40)}`);
		expect(cardText(ctx, "first question")).toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "first question")[0]).not.toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");
		await ask("second question");
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");
		controller.endWorkingSpan("finished");
		expect(transcriptCards(ctx, "first question")[0]).toContain("Still on the tests.");

		// Second run: auto-folds to one line when main finishes, still reachable via fold key.
		await ask("third question");
		controller.endWorkingSpan("finished");
		const third = transcriptCards(ctx, "third question")[0]!;
		expect(third).not.toContain("Still on the tests.");
		expect(third.split("\n")).toHaveLength(1);
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "third question")[0]).toContain("Still on the tests.");

		// A question longer than the line folds to a single line leaving room for the key that opens it.
		await ask(`fourth question ${"and more ".repeat(40)}`);
		expect(controller.handleFoldKey()).toBe(true);
		const fourth = transcriptCards(ctx, "fourth question")[0]!;
		expect(fourth.split("\n")).toHaveLength(1);
		expect(fourth).toContain("expand");
	});

	it("folds the latest answered aside on handoff or dual-signal long-run staleness, and auto-folds unfocused /btw notes when main answers", async () => {
		let now = 1_000;
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Checked it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx, () => now));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		// Dual-signal staleness: turns alone or time alone never fold the aside; both together do.
		ctx.present(() => jsx("md", { text: "step 1" }));
		expect(await controller.askWhileWorking(said("quick check"))).toBe(true);
		await settle();
		for (let i = 0; i < ASIDE_STALE_TURNS; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(cardText(ctx, "quick check")).toContain("Checked it.");
		now += ASIDE_STALE_MS;
		controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		const [staleCard] = transcriptCards(ctx, "quick check");
		expect(staleCard).not.toContain("Checked it.");
		expect(staleCard!.split("\n")).toHaveLength(1);

		// Time alone without enough turns keeps the aside open (new run opens a fresh card).
		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("second check"))).toBe(true);
		await settle();
		now += ASIDE_STALE_MS * 2;
		for (let i = 0; i < ASIDE_STALE_TURNS - 1; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(cardText(ctx, "second check")).toContain("Checked it.");

		// An interactive prompt (`foldAnsweredAside`, e.g. ask/approval) folds an answered aside right away.
		controller.foldAnsweredAside();
		expect(transcriptCards(ctx, "second check")[0]).not.toContain("Checked it.");

		// A final main answer folds an answered aside and unfocused settled /btw notes, leaving focused notes open.
		controller.endWorkingSpan("finished");
		expect(await controller.start("unfocused note")).toBe(true);
		await settle();
		expect(await controller.start("focused note")).toBe(true);
		await settle();
		const cards = notesIn(ctx.shell);
		const unfocused = cards.find(card => card.text().includes("unfocused note"))!;
		const focused = cards.find(card => card.text().includes("focused note") && !card.text().includes("unfocused"))!;
		focused.press("btw-focus");
		expect(await controller.askWhileWorking(said("before reply"))).toBe(true);
		await settle();
		controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true });
		expect(transcriptCards(ctx, "before reply")[0]).not.toContain("Checked it.");
		expect(unfocused.folded).toBe(true);
		expect(focused.folded).toBe(false);
	});

	it("orders side cards across runs and targets the newest entry with the fold key", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		ctx.present(() => jsx("md", { text: "main working" }));
		expect(await controller.askWhileWorking(said("first aside"))).toBe(true);
		await settle();
		expect(await controller.askWhileWorking(said("second aside"))).toBe(true);
		await settle();
		controller.endWorkingSpan("finished");
		expect(await controller.start("side question")).toBe(true);
		await settle();
		const sideNote = () => notesIn(ctx.shell).find(card => card.text().includes("side question"))!;
		// The fold key acts on the newest entry: the /btw note now, the next run's aside next.
		sideNote().press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(controller.handleFoldKey()).toBe(true);
		expect(sideNote().folded).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(controller.handleFoldKey()).toBe(true);
		expect(sideNote().folded).toBe(false);
		expect(await controller.askWhileWorking(said("third aside"))).toBe(true);
		await settle();
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "third aside")[0]).not.toContain("On it.");
		expect(sideNote().folded).toBe(false);
		controller.endWorkingSpan("finished");

		const parts = ["main working", "first aside", "second aside", "side question", "third aside"];
		expect(order(ctx, parts)).toEqual(parts);
	});

	it("folds an aside still answering when the next one queues, and keeps an unanswered one open through a prompt", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		expect(controller.handleFoldKey()).toBe(false);

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		controller.foldAnsweredAside();
		expect(cardText(ctx, "first question")).toContain("Halfway there");
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		expect(cardText(ctx, "first question")).not.toContain("Halfway there");
		expect(notesIn(ctx.shell).map(note => note.folded)).toEqual([true, false]);
	});

	it("leaves the composer alone when an earlier aside is read again, and follows up in the newest", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		for (const text of ["first question", "second question"]) {
			expect(await controller.askWhileWorking(said(text))).toBe(true);
			await controller.flush();
			await drain();
		}
		const [first, second] = notesIn(ctx.shell);
		// Reading the first again must not turn the next draft into a follow-up.
		first!.press("btw-expand");
		expect(first!.folded).toBe(false);
		expect(controller.isFocused()).toBe(false);
		second!.press("btw-fold");

		first!.press("btw-reply");
		expect(controller.isFocused()).toBe(true);
		expect(second!.folded).toBe(false);
		second!.press("btw-fold");
		expect(controller.isFocused()).toBe(false);
	});

	it("offers no follow-up or copy on the card of a message that never got a side turn", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => first.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const second = notesIn(ctx.shell)[1]!;
		second.press("btw-focus");
		controller.endWorkingSpan("finished");
		await controller.flush();
		await drain();
		expect(controller.isFocused()).toBe(false);
		second.press("btw-expand");
		expect(controller.isFocused()).toBe(false);
		expect(second.menu).not.toContain("btw-reply");
		expect(second.menu).not.toContain("btw-copy");
		expect(second.clicks("btw-reply")).toEqual([]);
	});

	it("retries an earlier aside's failed steer from its own card", async () => {
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Fine.")))
			.mockImplementationOnce(() => Promise.resolve(reply("<inject>Use blue.</inject> Will do.")));
		const prompt = mainPrompt().mockImplementationOnce(async () => {
			throw new Error("No model selected.");
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));
		const settle = async () => {
			await controller.flush();
			await drain();
		};

		expect(await controller.askWhileWorking(said("make it blue"))).toBe(true);
		await settle();
		expect(await controller.askWhileWorking(said("how is it going"))).toBe(true);
		await settle();
		const [first, second] = notesIn(ctx.shell);
		first!.press("btw-inject");
		await until(() => prompt.mock.calls.length === 2);
		consumeQueued(session);
		await settle();
		expect(prompt.mock.calls[1]![0]).toBe("Use blue.");
		// Folded, a card names the request only once main has it.
		expect(first!.text()).toContain("→ Use blue.");
		expect(second!.text()).not.toContain("Use blue.");
	});

	it("passes verbatim <inject/> steers to main as typed without echoing a redundant arrow line", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("don't touch foo.ts"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject/>");
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0]).toBe("don't touch foo.ts");
		consumeQueued(session);
		pending.resolve(reply("<inject/>Got it, leaving foo.ts alone."));
		await controller.flush();
		await drain();

		const card = cardText(ctx, "don't touch foo.ts");
		expect(card).toContain("Passed to the agent");
		expect(card).toContain("Got it, leaving foo.ts alone.");
		expect(card).not.toContain("→ don't touch foo.ts");
		expect(cardTone(ctx, "don't touch foo.ts")).toBe("success");
	});

	it("gives mid-turn aside cards full affordances (manual steer escape hatch and follow-up) and runs independently of /btw", async () => {
		const btwPending = Promise.withResolvers<TurnResult>();
		const asidePending = Promise.withResolvers<TurnResult>();
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Follow-up answer.")))
			.mockImplementationOnce(() => btwPending.promise)
			.mockImplementationOnce(() => asidePending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		setNative(ctx.shell, true);
		const controller = track(new BtwController(ctx));

		// A running /btw does not block a mid-turn aside.
		expect(await controller.start("Side question?")).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("is foo updated?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);

		asidePending.resolve(reply("Not yet."));
		btwPending.resolve(reply("Side answer."));
		await controller.flush();
		await drain();

		// The aside card has full menu/tools: manual "Steer with this" escape hatch when model did not emit <inject>.
		const asideNote = notesIn(ctx.shell).find(card => card.text().includes("is foo updated?"))!;
		expect(asideNote.menu).toContain("btw-steer");
		expect(asideNote.menu).toContain("btw-reply");
		asideNote.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]![0]).toContain("Q: is foo updated?\n\nA: Not yet.");
	});

	it("stages an optimistic aside immediately and drops it with zero model turn on cancel, or commits cleanly", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Checked."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		const cancelled = controller.stageAside(said("first thought"))!;
		expect(cancelled).toBeDefined();
		expect(cardText(ctx, "first thought")).toContain("Enter again to steer");
		expect(turn).not.toHaveBeenCalled();

		cancelled.cancel();
		expect(notesIn(ctx.shell)).toHaveLength(0);
		expect(turn).not.toHaveBeenCalled();

		const committed = controller.stageAside(said("second thought"))!;
		expect(cardText(ctx, "second thought")).toContain("Enter again to steer");
		expect(await committed.commit()).toBe(true);
		await controller.flush();
		await drain();
		expect(turn).toHaveBeenCalledTimes(1);
		expect(cardText(ctx, "second thought")).toContain("Checked.");
		expect(cardText(ctx, "second thought")).not.toContain("Enter again to steer");
	});

	it("replays full lookup tool rounds on /btw follow-ups just like aside spans", async () => {
		const lookup: AssistantMessage = {
			...assistantMessage(""),
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "config.ts" } }],
			stopReason: "toolUse",
		};
		const result: Message = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "port = 8080" }],
			isError: false,
			timestamp: 1,
		};
		const answer = assistantMessage("It uses port 8080.");
		const turn = vi
			.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still 8080.")))
			.mockImplementationOnce(async () => ({
				replyText: "It uses port 8080.",
				assistantMessage: answer,
				messages: [lookup, result, answer],
			}));
		await withManager(async manager => {
			const artifacts = manager.getArtifactsDir()!;
			const main = fakeSession(turn as unknown as Turn);
			const ctx = makeCtx(main);
			ctx.sessionManager = manager;
			setNative(ctx.shell, true);
			const controller = track(new BtwController(ctx));

			expect(await controller.start("What port does it use?")).toBe(true);
			await drain();
			await controller.flush();
			const worker = focusedSession(answering("Worker reply."), artifacts);
			focus(ctx, worker);
			expect(await controller.start("")).toBe(true);
			Object.assign(ctx, { focusedAgentId: undefined, viewSession: main });
			expect(await controller.start("")).toBe(true);
			const [record] = (await BtwHistoryStore.open(artifacts)).getRecords();
			expect(await controller.startFollowUp(record!.id, "And what host?")).toBe(true);
			await drain();
			await controller.flush();

			const history = turn.mock.calls[1]![0].history as Message[];
			expect(history.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
			expect(history[2]).toMatchObject({ toolCallId: "c1", content: [{ text: "port = 8080" }] });
		});
	});

	it("marks a request main never took in back in the editor when main is stopped", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also update the changelog"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also update the changelog.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		// Admission only queued the steer; the card is not marked passed while it can still be withdrawn.
		expect(cardTone(ctx, "also update the changelog")).not.toBe("success");
		expect(cardText(ctx, "also update the changelog")).toContain("Passing to the agent");
		pending.resolve(reply("<inject>Also update the changelog.</inject> Will do."));
		await controller.flush();
		await drain();
		expect(cardTone(ctx, "also update the changelog")).not.toBe("success");

		// Esc withdrew it from main's queue before the next step: it never reached main's transcript.
		await takeQueueBack(session);
		controller.endWorkingSpan("stopped");
		const card = transcriptCards(ctx, "also update the changelog")[0]!;
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
	});

	it("passes the question's images to main with the request", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };

		expect(
			await controller.askWhileWorking({
				question: "make the header look like this",
				images: [image],
				draft: { text: "make the header look like this" },
			}),
		).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Make the header look like the attached image.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0] as unknown).toEqual([
			{ type: "text", text: "Make the header look like the attached image." },
			image,
		]);
		pending.resolve(reply("Done."));
	});

	it("drops a run's card and says its message was not sent when main moves to another session mid-run", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("rename the module"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		(ctx as unknown as { setTestSessionId(id: string): void }).setTestSessionId("session-2");
		await controller.dispose();

		expect(composer.text()).toBe("");
		expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("your message not sent"), expect.anything());
		expect(prompt).not.toHaveBeenCalled();
		expect(transcriptCards(ctx, "rename the module")).toHaveLength(0);
	});

	it("when main is stopped, leaves an undecided turn's message and the queue unsent on their cards, not in the editor", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);

		controller.endWorkingSpan("stopped");
		expect(turn.mock.calls[0]![0].signal?.aborted).toBe(true);
		await controller.flush();
		await drain();
		expect(prompt).not.toHaveBeenCalled();
		expect(composer.text()).toBe("");
		for (const text of ["also add new arrivals", "and make it blue"])
			expect(cardText(ctx, text)).toContain("Not sent");
	});

	it("keeps a queued message's unsent card out of a subagent's transcript, and back on main's once, through a /btw history open", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1" }] });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		controller.endWorkingSpan("stopped");
		await controller.flush();
		await drain();
		expect(cardText(ctx, "and make it blue")).toContain("Not sent");

		// /btw history for a subagent closes the view main's cards live in.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		expect(await controller.start("")).toBe(true);
		expect(transcriptCards(ctx, "and make it blue")).toHaveLength(0);

		// Back on main's rebuilt transcript: once, still unsent.
		ctx.shell.transcript.clear();
		Object.assign(ctx, { focusedAgentId: undefined, viewSession: session });
		await controller.placeNotes();
		expect(cardText(ctx, "and make it blue")).toContain("Not sent");
	});

	it("keeps an unsent card when the view is disposed without a session change", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1" }] });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also add new arrivals"))).toBe(true);
		expect(await controller.askWhileWorking(said("and make it blue"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		controller.endWorkingSpan("stopped");
		await controller.flush();
		await drain();

		await controller.dispose();
		ctx.shell.transcript.clear();
		await controller.placeNotes();
		expect(cardText(ctx, "and make it blue")).toContain("Not sent");
	});

	it("keeps earlier runs' answered asides in a plain terminal through a view switch and a /btw history open", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Fine."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx.sessionManager, { getBranch: () => [{ id: "leaf-1" }] });
		const controller = track(new BtwController(ctx));

		// Two runs, each with an answered aside.
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		await controller.flush();
		await drain();
		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("and now?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		await controller.flush();
		await drain();
		controller.endWorkingSpan("finished");

		// /btw history for a subagent, then back to main's rebuilt transcript.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		expect(await controller.start("")).toBe(true);
		ctx.shell.transcript.clear();
		Object.assign(ctx, { focusedAgentId: undefined, viewSession: session });
		await controller.placeNotes();
		expect(transcriptCards(ctx, "how's it going?")).toHaveLength(1);
		expect(transcriptCards(ctx, "and now?")).toHaveLength(1);
	});

	it("keeps answered asides off a branch rewound past their leaf after a view switch, and back on their own branch", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Fine."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const full = [
			{ id: "leaf-1", type: "message", message: { text: "main before", timestamp: 5 } },
			{ id: "leaf-2", type: "message", message: { text: "main between", timestamp: 20 } },
			{ id: "leaf-3", type: "message", message: { text: "main after", timestamp: 35 } },
			{ id: "leaf-4", type: "message", message: { text: "main last", timestamp: 50 } },
		];
		let branch = full;
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const redraw = () => {
			ctx.shell.transcript.clear();
			for (const { message } of branch)
				ctx.transcriptBlocks.set(
					message as never,
					ctx.present(() => jsx("md", { text: message.text })),
				);
		};
		const controller = track(new BtwController(ctx));

		// Two runs, each with an answered aside: at the second and at the fourth entry.
		ctx.setTestLeafId("leaf-2");
		expect(await controller.askWhileWorking(said("first aside"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		await controller.flush();
		await drain();
		controller.endWorkingSpan("finished");
		ctx.setTestLeafId("leaf-4");
		expect(await controller.askWhileWorking(said("second aside"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		await controller.flush();
		await drain();
		controller.endWorkingSpan("finished");

		// /btw history for a subagent, then back to main.
		ctx.shell.transcript.clear();
		focus(ctx, focusedSession(answering()));
		expect(await controller.start("")).toBe(true);
		Object.assign(ctx, { focusedAgentId: undefined, viewSession: session });
		redraw();
		await controller.placeNotes();
		expect(transcriptCards(ctx, "first aside")).toHaveLength(1);
		expect(transcriptCards(ctx, "second aside")).toHaveLength(1);

		// /tree rewinds to before the first aside's leaf: neither aside was sent on this branch.
		branch = full.slice(0, 1);
		ctx.setTestLeafId("leaf-1");
		redraw();
		await controller.placeNotes();
		expect(transcriptCards(ctx, "first aside")).toHaveLength(0);
		expect(transcriptCards(ctx, "second aside")).toHaveLength(0);

		// Back on the branch they were sent on.
		branch = full;
		ctx.setTestLeafId("leaf-4");
		redraw();
		await controller.placeNotes();
		expect(transcriptCards(ctx, "first aside")).toHaveLength(1);
		expect(transcriptCards(ctx, "second aside")).toHaveLength(1);
	});

	it("when main finishes while the first turn is still starting, sends each message exactly once, in order", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		const first = controller.askWhileWorking(said("m1"));
		const second = controller.askWhileWorking(said("m2"));
		controller.endWorkingSpan("finished");
		// Both were taken: the input path must not steer either one again.
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		await until(() => prompt.mock.calls.length === 2);
		await controller.flush();
		await drain();
		expect(prompt.mock.calls.map(([text]) => text)).toEqual(["m1", "m2"]);
	});

	it("drops a span left by a run that ended without agent_end: the next run's message opens a new topic", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => reply("Fine."));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		await controller.flush();
		await drain();
		controller.beginWorkingRun();
		expect(await controller.askWhileWorking(said("and now?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		expect(turn.mock.calls[1]![0].history).toEqual([]);
	});

	it("keeps a message still in the double-Enter window on its card, unsent, when main is stopped", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const stage = controller.stageAside(said("use blue"))!;
		controller.endWorkingSpan("stopped");
		expect(await stage.runEnded).toBe("stopped");
		expect(cardText(ctx, "use blue")).toContain("Not sent");
		expect(turn).not.toHaveBeenCalled();
	});

	it("says a subagent's message in the double-Enter window was not sent when main's session moves", async () => {
		const ctx = makeCtx(fakeSession(answering()));
		focus(ctx, focusedSession(answering()));
		const controller = track(new BtwController(ctx));
		const stage = controller.stageAside(said("use blue"))!;
		ctx.setTestSessionId("session-2");
		await controller.dispose();
		expect(await stage.runEnded).toBe("stopped");
		expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("your message not sent"), expect.anything());
		expect(transcriptCards(ctx, "use blue")).toHaveLength(0);
	});

	it("keeps a message main refused on its card, unsent", async () => {
		const turn = vi.fn(async (_args: SpanTurnArgs) => {
			throw new Error("overloaded");
		});
		const prompt = vi.fn<MainPrompt>(async () => {
			throw new Error("No model selected.");
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("use blue"))).toBe(true);
		await until(() => cardText(ctx, "use blue").includes("Not sent"));
		expect(composer.text()).toBe("");
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	it("steers the message as is when its side turn fails before deciding, and opens a new topic after the run", async () => {
		const turn = vi
			.fn(async (_args: SpanTurnArgs) => reply("Fine."))
			.mockImplementationOnce(async () => {
				throw new Error("overloaded");
			});
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const controller = track(new BtwController(makeCtx(session)));

		expect(await controller.askWhileWorking(said("use blue for the banner"))).toBe(true);
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0]).toBe("use blue for the banner");

		controller.endWorkingSpan("finished");
		expect(await controller.askWhileWorking(said("how's it going?"))).toBe(true);
		await until(() => turn.mock.calls.length === 2);
		expect(turn.mock.calls[1]![0].history).toEqual([]);
	});
});

describe("BtwController magic keywords", () => {
	const harness = useSessionHarness();

	it("applies a keyword from the question when the side answer's block drops it", async () => {
		const typed = "chillax, and also handle the empty input case";
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["working"] }, { content: ["done"] }] },
			model: getBundledModel("anthropic", "claude-sonnet-5-5"),
			agent: { convertToLlm },
		});
		session.setThinkingLevel(Effort.High);
		const block = "<inject>Also handle the empty input case.</inject>";
		vi.spyOn(session, "runEphemeralTurn").mockImplementation(async args => {
			args.onTextDelta?.(block);
			return reply(block);
		});
		const controller = track(new BtwController(makeCtx(session)));
		let asked = false;
		session.agent.setOnBeforeYield(async () => {
			if (asked) return;
			asked = true;
			const queued = Promise.withResolvers<void>();
			const stop = session.subscribe(event => {
				if (event.type === "queue_update") queued.resolve();
			});
			expect(await controller.askWhileWorking({ question: typed, draft: { text: typed } })).toBe(true);
			await queued.promise;
			stop();
		});

		await session.prompt("refactor the parser");

		const custom = session.messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
		expect(custom).toEqual(["chillax-notice", BTW_INJECT_MESSAGE_TYPE]);
		expect(mock.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, Effort.Low]);
	});
});

describe("BtwController inject", () => {
	const steeringReply =
		"It keeps retrying the flaky build.\n<inject>\n/stop retrying; run the unit tests first\n</inject>";
	const steeringPrompt = "/stop retrying; run the unit tests first";
	/** The default `app.btw.inject` key. */
	const altI = "alt+i";
	const question = "Write a steering prompt to stop it";
	type InjectPrompt = (
		text: string,
		options?: { expandPromptTemplates?: boolean; onPromptAdmitted?: () => void },
	) => Promise<boolean>;

	const admitted: InjectPrompt = async (_text, options) => {
		options?.onPromptAdmitted?.();
		return true;
	};
	const steeringTurn = () => answering(steeringReply);
	const injectSession = (turn: Turn, prompt = vi.fn(admitted), extra: object = {}) =>
		fakeSession(turn, { prompt, ...extra }) as unknown as Session & { prompt: Mock<InjectPrompt> };
	const shown = (ctx: InteractiveModeContext) => inlineText(ctx.shell, 100);

	/** Asks for a steering answer; omits the setting by default so the default-on behavior is exercised. */
	async function steer(
		options: { prompt?: Mock<InjectPrompt>; inject?: boolean; native?: boolean; extra?: object } = {},
	) {
		const session = injectSession(steeringTurn(), options.prompt, options.extra);
		const settings = options.inject === false ? { "btw.inject": false } : {};
		const fixture = await ask({ session, settings, native: options.native, question });
		return { ...fixture, turn: session.runEphemeralTurn as unknown as Turn, session };
	}

	it("by default, offers actionable steers and sends the block verbatim and unexpanded, exactly once", async () => {
		const { ctx, controller, turn, session } = await steer();
		expect(turn.mock.calls[0]?.[0].promptText).toContain("<inject>");
		expect(shown(ctx)).toContain(BTW_INJECT_LABEL);
		expect(shown(ctx)).not.toContain("<inject>");

		expect(controller.handleInject()).toBe(true);
		// A leading slash stays text: no slash-command or template expansion.
		expect(session.prompt).toHaveBeenCalledWith(
			steeringPrompt,
			// No side-answer block shows it: main's transcript does, as `btw → main`.
			expect.objectContaining({ customType: BTW_INJECT_MESSAGE_TYPE, display: true }),
		);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("ignores the key while a send is in flight and rolls a failed or dropped send back so it can retry", async () => {
		const dropped = Promise.withResolvers<boolean>();
		const refusedSend = Promise.withResolvers<boolean>();
		const prompt = vi
			.fn<InjectPrompt>()
			// Still being admitted when it is dropped.
			.mockImplementationOnce(() => dropped.promise)
			// Admitted, then refused before any turn runs (no model selected).
			.mockImplementationOnce((_text, options) => {
				options?.onPromptAdmitted?.();
				return refusedSend.promise;
			})
			// Dropped by an abort race that resolves without ever admitting the prompt.
			.mockImplementationOnce(async () => true);
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		expect(controller.handleInject()).toBe(false);
		dropped.reject(new Error("The prompt was dropped"));
		await drain();
		expect(controller.canInject()).toBe(true);

		expect(controller.handleInject()).toBe(true);
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		refusedSend.reject(new Error("No model selected."));
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No model selected."));
		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		expect(ctx.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("not sent"), expect.anything());
		expect(prompt).toHaveBeenCalledTimes(3);
	});

	it("refuses to inject while a branch of the same answer is in flight", async () => {
		const branch = Promise.withResolvers<void>();
		const { ctx, controller, session } = await steer();
		ctx.handleBtwBranch = vi.fn(() => branch.promise);
		const branching = controller.handleBranch(TOPIC);
		expect(controller.canInject()).toBe(false);
		expect(controller.handleInject()).toBe(false);
		branch.resolve();
		await branching;
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("with btw.inject off or as a collab guest (/btw refused: turns run on the host), neither asks for a block nor sends one", async () => {
		const off = await steer({ inject: false });
		const guest = injectSession(steeringTurn());
		const guestCtx = Object.assign(makeCtx(guest, { "btw.inject": true }), { collabGuest: {} });
		const guestController = track(new BtwController(guestCtx));
		await guestController.start(question);
		await drain();

		expect(off.turn.mock.calls[0]?.[0].promptText).not.toContain("<inject>");
		expect(guest.runEphemeralTurn).not.toHaveBeenCalled();
		for (const { controller, session, ctx } of [
			off,
			{ controller: guestController, session: guest, ctx: guestCtx },
		]) {
			expect(shown(ctx)).not.toContain(BTW_INJECT_LABEL);
			expect(controller.handleInject()).toBe(false);
			expect(session.prompt).not.toHaveBeenCalled();
		}
	});

	it("never injects a focused subagent's side answer into main", async () => {
		const focusedTurn = steeringTurn();
		const main = injectSession(steeringTurn());
		const ctx = focus(makeCtx(main, { "btw.inject": true }), focusedSession(focusedTurn));
		const controller = track(new BtwController(ctx));
		await controller.start("What is the worker doing?");
		await drain();

		expect(focusedTurn.mock.calls[0]?.[0].promptText).not.toContain("<inject>");
		expect(controller.handleInject()).toBe(false);
		expect(main.prompt).not.toHaveBeenCalled();
	});

	it("in Tern sends from the history sheet with the inject key, once per answer", async () => {
		const { ctx, controller, session } = await steer({ native: true });
		await controller.start("");
		const sheet = historySheet(ctx.shell);
		// A bare letter never sends: only the bound chord does.
		sheet.press("i");
		expect(session.prompt).not.toHaveBeenCalled();
		sheet.press(altI);
		sheet.press(altI);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
		expect(sheet.text()).toContain(BTW_INJECTED_LABEL);
		// The transcript note shows the block sent and offers it no more.
		const note = noteIn(ctx.shell);
		expect(note.text()).toContain(BTW_INJECTED_LABEL);
		expect(note.menu).not.toContain("btw-inject");
	});

	it("in Tern offers a clickable steer action on the note card and sends with Alt+I or menu, once per answer", async () => {
		const { ctx, session } = await steer({ native: true });
		const note = noteIn(ctx.shell);
		expect(note.text()).toContain(BTW_INJECT_LABEL);
		expect(note.menu).toContain("btw-inject");
		expect(note.clicks("btw-inject")).toContain("omp.btw.inject.action");
		note.press("btw-inject");
		note.press("btw-inject");
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
		expect(note.clicks("btw-inject")).toEqual([]);
		// Folding a note whose steer was sent keeps the sent steer inline on a single green-rail line.
		note.press("btw-fold");
		expect(note.folded).toBe(true);
		expect(note.text()).toContain(steeringPrompt);
		expect(note.text().split("\n")).toHaveLength(1);

		// Alt+I also sends directly for an active Tern note without opening history.
		const second = await steer({ native: true });
		expect(second.controller.canInject()).toBe(true);
		expect(second.controller.handleInject()).toBe(true);
		expect(second.session.prompt).toHaveBeenCalledTimes(1);
		expect(second.session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
	});

	it("offers no inject for answers saved by an earlier run; their blocks read as plain text", async () => {
		await withManager(async manager => {
			const session = injectSession(steeringTurn());
			const ctx = makeCtx(session, { "btw.inject": true });
			ctx.sessionManager = manager;
			const earlier = track(new BtwController(ctx));
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			await earlier.start(question);
			await drain();
			earlier.handleEscape();
			await earlier.flush();
			await earlier.dispose();

			const restarted = track(new BtwController(ctx));
			await restarted.start("");
			const sheet = historySheet(ctx.shell);
			expect(sheet.text(120)).toContain("run the unit tests first");
			expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
			sheet.press(altI);
			expect(session.prompt).not.toHaveBeenCalled();
		});
	});

	it("never offers an answer asked while btw.inject was off, even after turning it on", async () => {
		const { ctx, controller, session } = await steer({ inject: false });
		cfgBtwInject.override(ctx.settings, true);
		await controller.start("");
		const sheet = historySheet(ctx.shell);
		expect(sheet.text(120)).not.toContain(BTW_INJECT_LABEL);
		sheet.press(altI);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("waits for startup-deferred extensions before sending, and drops the send if the session switched", async () => {
		let load = Promise.withResolvers<void>();
		const session = injectSession(steeringTurn(), undefined, {
			hasPendingDeferredExtensions: true,
			loadDeferredExtensions: vi.fn(() => load.promise),
		});
		const ctx = makeCtx(session, { "btw.inject": true });
		const injecting = async () => {
			load = Promise.withResolvers<void>();
			const controller = track(new BtwController(ctx));
			await controller.start(question);
			await drain();
			expect(controller.handleInject()).toBe(true);
			return controller;
		};

		const first = await injecting();
		expect(session.prompt).not.toHaveBeenCalled();
		// A branch now would race the pending send.
		expect(await first.handleBranch(TOPIC)).toBe(false);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(await first.handleBranch(TOPIC)).toBe(true);

		// `/new` or a session switch disposes the controller while the extensions still load.
		const second = await injecting();
		await second.dispose();
		// The cancelled send no longer blocks branching in the session loaded next.
		await second.start(question);
		await drain();
		expect(await second.handleBranch(TOPIC)).toBe(true);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(1);
		await second.dispose();

		// `/move` or `/wt` starts while the extensions still load; they finish mid-relocation.
		const third = await injecting();
		const moved = await third.withSessionMove(async () => {
			load.resolve();
			await drain();
			return false;
		});
		expect(moved).toBe(false);
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(third.canInject()).toBe(true);

		// Switching to a subagent view while extensions load still delivers to the original agent.
		const fourth = await injecting();
		const worker = injectSession(steeringTurn(), undefined, {
			sessionManager: {
				getLeafId: () => "worker-leaf",
				getSessionId: () => "worker-session",
				getArtifactsDir: () => undefined,
				getCwd: () => os.tmpdir(),
				ensureOnDisk: async () => {},
			},
		});
		focus(ctx, worker);
		await fourth.start("");
		expect(session.prompt).toHaveBeenCalledTimes(1);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(2);
		expect(session.prompt).toHaveBeenLastCalledWith(steeringPrompt, expect.anything());
		expect(worker.prompt).not.toHaveBeenCalled();
	});

	it("takes back a send the session drops, so the key is the one way to retry", async () => {
		let reclaimed: boolean | undefined;
		const prompt = vi.fn<InjectPrompt>(async text => {
			// The session hands a dropped prompt to its drop handler, then rejects (`throwOnDrop`).
			reclaimed = controller.reclaimDroppedPrompt({ text, reason: "Session cost cap reached" });
			throw new Error("Prompt dropped before provider dispatch.");
		});
		const { ctx, controller } = await steer({ prompt });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(reclaimed).toBe(true);
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Session cost cap reached"));
		expect(shown(ctx)).not.toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(true);
		// Any other dropped prompt still goes back to the editor.
		expect(controller.reclaimDroppedPrompt({ text: "a typed prompt" })).toBe(false);
	});

	it("keeps the mark when the send fails after reaching the transcript, so it is never sent twice", async () => {
		const messages: { role: string }[] = [];
		const prompt = vi.fn<InjectPrompt>(async (_text, options) => {
			options?.onPromptAdmitted?.();
			messages.push({ role: "user" });
			throw new Error("Provider crashed mid-turn");
		});
		const { ctx, controller } = await steer({ prompt, extra: { messages } });

		expect(controller.handleInject()).toBe(true);
		await drain();
		expect(shown(ctx)).toContain(BTW_INJECTED_LABEL);
		expect(controller.canInject()).toBe(false);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Provider crashed mid-turn"));
		expect(ctx.showError).not.toHaveBeenCalledWith(expect.stringContaining("Cannot inject"));
		expect(prompt).toHaveBeenCalledTimes(1);
	});

	const retryCleanups: (() => Promise<void>)[] = [];
	afterEach(async () => {
		for (const cleanup of retryCleanups.splice(0)) await cleanup();
	});

	/** A subagent (`Worker`) run whose aside steers are refused `refusals` times, plus main's session and view switching. */
	async function subagentRetryFixture({ refusals = 1 }: { refusals?: number } = {}) {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-retry-"));
		let mainSessionId = "main-session";
		const manager = (sessionId: () => string, leafId: string) =>
			({
				getLeafId: () => leafId,
				getBranch: () => [
					{ id: leafId, type: "message", message: { role: "user", content: "task", timestamp: 1 } },
				],
				getSessionId: sessionId,
				getArtifactsDir: () => directory,
				getCwd: () => directory,
				ensureOnDisk: async () => {},
			}) as unknown as InteractiveModeContext["sessionManager"];
		const mainManager = manager(() => mainSessionId, "main-leaf");
		const workerManager = manager(() => "worker-session", "worker-leaf");
		const workerSession = (prompt: Mock<InjectPrompt>) =>
			fakeSession(answering("<inject/> On it.") as Turn, {
				prompt,
				isStreaming: true,
				sessionManager: workerManager,
			});
		const mainPrompt = vi.fn<InjectPrompt>(admitted);
		let remainingRefusals = refusals;
		const workerPrompt = vi.fn<InjectPrompt>(async (text, options) => {
			if (remainingRefusals-- > 0) throw new Error("No model selected.");
			return admitted(text, options);
		});
		const main = fakeSession(answering("Main"), {
			prompt: mainPrompt,
			isStreaming: true,
			sessionManager: mainManager,
		});
		const worker = workerSession(workerPrompt);
		const ctx = makeCtx(main, { steeringTarget: "aside" });
		ctx.sessionManager = mainManager;
		setNative(ctx.shell, true);
		const controller = new BtwController(ctx);
		retryCleanups.push(async () => {
			await controller.dispose();
			await fs.rm(directory, { recursive: true, force: true });
		});
		const showWorker = async (session: Session = worker) => {
			Object.assign(ctx, { focusedAgentId: "Worker", viewSession: session });
			ctx.shell.transcript.clear();
			await controller.placeNotes();
		};
		const switchAwayAndResume = async () => {
			Object.assign(ctx, { focusedAgentId: undefined, viewSession: main });
			ctx.shell.transcript.clear();
			mainSessionId = "main-session-2";
			await controller.dispose();
			mainSessionId = "main-session";
			await showWorker();
		};
		return {
			ctx,
			controller,
			worker,
			workerSession,
			mainPrompt,
			workerPrompt,
			showWorker,
			switchAwayAndResume,
		};
	}

	/** Asks the fixture's subagent one pictured aside whose steer is refused, then ends its run. */
	async function refusedSubagentAside(fixture: Awaited<ReturnType<typeof subagentRetryFixture>>) {
		const { controller, worker, workerPrompt, showWorker } = fixture;
		await showWorker();
		expect(
			await controller.askWhileWorking({
				question: "Check the footer.",
				images: [screenshot],
				draft: { text: "Check the footer." },
			}),
		).toBe(true);
		await waitFor(() => workerPrompt.mock.calls.length === 1);
		await controller.flush();
		await drain();
		worker.emit({ type: "agent_end", messages: [assistantMessage("Done")] });
		worker.emitRunState("idle");
		await controller.flush();
	}

	it("retries a refused subagent aside with its image after a session switch and resume", async () => {
		const fixture = await subagentRetryFixture();
		const { ctx, controller, worker, mainPrompt, workerPrompt, switchAwayAndResume } = fixture;
		await refusedSubagentAside(fixture);

		// Main moves to another session, then resumes the original one in this same controller.
		await switchAwayAndResume();

		const card = notesIn(ctx.shell).find(note => note.text().includes("Check the footer."));
		expect(card).toBeDefined();
		card!.press("btw-expand");
		expect(card!.menu).toContain("btw-inject");
		card!.press("btw-inject");
		await waitFor(() => workerPrompt.mock.calls.length === 2 || mainPrompt.mock.calls.length > 0);
		await controller.flush();
		await drain();

		expect(mainPrompt).not.toHaveBeenCalled();
		expect(workerPrompt).toHaveBeenCalledTimes(2);
		expect(workerPrompt.mock.calls[1]![0] as unknown).toEqual([
			{ type: "text", text: "Check the footer." },
			screenshot,
		]);
		expect(card!.text()).toContain("Sent to the agent");
		card!.press("btw-fold");
		expect(card!.text()).toContain("Passed to the agent");
		// The card shows the request it sent, so the worker's transcript does not draw it again.
		const sent = worker.queuedMessages.at(-1) as { details: { turn: string } };
		expect(controller.showsRequest(sent.details.turn)).toBe(true);
	});

	it("sends the focused rebuilt subagent aside's retry on Alt+I instead of a later run's request", async () => {
		const fixture = await subagentRetryFixture({ refusals: 2 });
		const { ctx, controller, mainPrompt, workerPrompt, switchAwayAndResume } = fixture;
		await refusedSubagentAside(fixture);
		await switchAwayAndResume();

		const first = notesIn(ctx.shell).find(note => note.text().includes("Check the footer."));
		expect(first).toBeDefined();
		first!.press("btw-expand");
		expect(controller.canInject()).toBe(true);

		// A second Worker run also has a refused steer; Alt+I must still retry the focused card.
		expect(
			await controller.askWhileWorking({
				question: "Change the headline.",
				draft: { text: "Change the headline." },
			}),
		).toBe(true);
		await waitFor(() => workerPrompt.mock.calls.length === 2);
		await controller.flush();
		await drain();
		const second = notesIn(ctx.shell).find(note => note.text().includes("Change the headline."));
		expect(second).toBeDefined();

		expect(controller.handleInject()).toBe(true);
		await waitFor(() => workerPrompt.mock.calls.length === 3 || mainPrompt.mock.calls.length > 0);
		await controller.flush();
		await drain();

		expect(mainPrompt).not.toHaveBeenCalled();
		expect(workerPrompt).toHaveBeenCalledTimes(3);
		expect(workerPrompt.mock.calls[2]![0] as unknown).toEqual([
			{ type: "text", text: "Check the footer." },
			screenshot,
		]);
		expect(first!.text()).toContain("Sent to the agent");
		expect(second!.text()).not.toContain("Sent to the agent");
	});

	it("sends a subagent aside's retry to its revived session, not the ended run's session", async () => {
		const fixture = await subagentRetryFixture();
		const { ctx, controller, workerSession, mainPrompt, workerPrompt } = fixture;
		await refusedSubagentAside(fixture);

		// Parked and revived on the same session id: main's session never changed, so the card keeps its old span.
		const revivedPrompt = vi.fn<InjectPrompt>(admitted);
		const revivedWorker = workerSession(revivedPrompt);
		Object.assign(ctx, { focusedAgentId: "Worker", viewSession: revivedWorker });
		ctx.shell.transcript.clear();
		await controller.placeNotes();

		const card = notesIn(ctx.shell).find(note => note.text().includes("Check the footer."));
		expect(card).toBeDefined();
		card!.press("btw-expand");
		card!.press("btw-inject");
		await waitFor(() => revivedPrompt.mock.calls.length === 1 || workerPrompt.mock.calls.length > 1);
		await controller.flush();
		await drain();

		expect(mainPrompt).not.toHaveBeenCalled();
		expect(workerPrompt).toHaveBeenCalledTimes(1);
		expect(revivedPrompt).toHaveBeenCalledTimes(1);
		expect(revivedPrompt.mock.calls[0]![0] as unknown).toEqual([
			{ type: "text", text: "Check the footer." },
			screenshot,
		]);
		expect(revivedWorker.queuedMessages).toHaveLength(1);
		consumeQueued(revivedWorker);
		await drain();
		expect(card!.text()).toContain("Passed to the agent");
		expect(card!.text()).not.toContain("Not passed to the agent");
	});

	it("sends a main /btw's history-sheet retry to main after a subagent comes into view behind the sheet", async () => {
		await withManager(async manager => {
			manager.appendMessage({ role: "user", content: "Main task", timestamp: Date.now() });
			await manager.ensureOnDisk();
			const mainPrompt = vi.fn<InjectPrompt>(admitted);
			const workerPrompt = vi.fn<InjectPrompt>(admitted);
			const main = injectSession(steeringTurn(), mainPrompt, { sessionManager: manager });
			const worker = Object.assign(focusedSession(answering()), { prompt: workerPrompt });
			const ctx = makeCtx(main, { "btw.inject": true });
			ctx.sessionManager = manager;
			const controller = track(new BtwController(ctx));

			expect(await controller.start(question)).toBe(true);
			await waitFor(() => controller.canInject());
			await controller.dispose();

			// The history sheet belongs to main, opened before a subagent's view lands behind it in a terminal.
			expect(await controller.start("")).toBe(true);
			const sheet = historySheet(ctx.shell);
			focus(ctx, worker);
			await controller.placeNotes();
			expect(sheet.closed).toBe(false);

			sheet.press(altI);
			await waitFor(() => mainPrompt.mock.calls.length === 1 || workerPrompt.mock.calls.length === 1);
			await drain();

			expect(workerPrompt).not.toHaveBeenCalled();
			expect(mainPrompt).toHaveBeenCalledTimes(1);
			expect(sheet.text()).toContain(BTW_INJECTED_LABEL);
		});
	});
});
