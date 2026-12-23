import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BTW_INJECT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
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
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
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
import { nativeShell } from "../../helpers/native-shell";
import { assistantMessage } from "../../helpers/tcodingagen17";

interface TurnArgs {
	promptText: string;
	promptImages?: ImageContent[];
	onTextDelta?: (delta: string) => void;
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

function fakeSession(runEphemeralTurn: Turn, extra: object = {}): Session {
	return Object.assign(
		{
			model: { provider: "anthropic", id: "claude-sonnet-4-5" },
			isStreaming: false,
			messages: [],
			runEphemeralTurn,
			/** A `btw → main` message reaches the same `prompt` mock, its type in the options. */
			promptCustomMessage(
				this: { prompt?: (text: unknown, options?: object) => Promise<boolean>; isStreaming?: boolean },
				message: { customType: string; content: unknown; display: boolean },
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) {
				// As the session does: while main runs, the message object lands on its queue right before admission.
				const streaming = this.isStreaming === true;
				const onPromptAdmitted = () => {
					if (streaming) options?.onPromptQueued?.([message]);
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
	) as unknown as Session;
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
		get assistantImagesVisible() {
			return showImages();
		},
		setShowImages: showImages.set,
		sessionManager: {
			getLeafId: () => leafId,
			getSessionId: () => sessionId,
			getArtifactsDir: () => undefined,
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

	it("cancels a running answer on Escape and closes its retained panel on the next Escape", async () => {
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

	it("in Tern branches a completed answer from its note's menu, leaving plain b to the composer", async () => {
		const { ctx, controller } = await ask({ native: true });
		const branch = vi.spyOn(controller, "handleBranch");
		expect(controller.handlesBranchKey()).toBe(false);
		const note = noteIn(ctx.shell);
		expect(note.menu).toContain("btw-branch");
		note.press("btw-branch");
		const result = branch.mock.results[0];
		if (result?.type !== "return") throw new Error("expected the branch operation to return a promise");
		expect(await result.value).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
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

	/** Answer states in which branch and copy are refused; each returns the asked fixture. */
	const refused = {
		running: () => ask({ turn: hanging() }),
		empty: () => ask({ turn: answering("   ") }),
		errored: () => ask({ turn: failing() }),
		cancelled: async () => {
			const fixture = await ask({ turn: hanging() });
			expect(fixture.controller.handleEscape()).toBe(true);
			return fixture;
		},
		"without an originating leaf": async () => {
			const ctx = makeCtx(fakeSession(answering()));
			ctx.setTestLeafId(null);
			const controller = track(new BtwController(ctx));
			await controller.start("Question?");
			await drain();
			return { ctx, controller };
		},
		"after the session leaf moved": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestLeafId("leaf-2");
			return fixture;
		},
		// A resumed/branched session keeps the entry id, so only the session id gates the promotion.
		"after the loaded session changed under the same leaf id": async () => {
			const fixture = await ask();
			expect(fixture.controller.canBranch()).toBe(true);
			fixture.ctx.setTestSessionId("session-2");
			return fixture;
		},
		"while the main turn streams": () => ask({ session: fakeSession(answering(), { isStreaming: true }) }),
	};

	it.each<[keyof typeof refused, boolean | undefined]>([
		["running", false],
		["empty", false],
		["errored", undefined],
		["cancelled", undefined],
		["without an originating leaf", true],
		["after the session leaf moved", undefined],
		["after the loaded session changed under the same leaf id", true],
		["while the main turn streams", true],
	])("refuses branch when %s", async (state, branchKey) => {
		const { ctx, controller } = await refused[state]();
		expect(controller.canBranch()).toBe(false);
		if (branchKey !== undefined) expect(controller.handlesBranchKey()).toBe(branchKey);
		expect(await controller.handleBranch()).toBe(false);
		expect(ctx.handleBtwBranch).not.toHaveBeenCalled();
	});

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
		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(false);
		expect(await controller.handleBranch()).toBe(false);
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
		expect(controller.canBranch()).toBe(false);
		ctx.focusedAgentId = "Worker";
		expect(controller.canFollowUp()).toBe(true);
	});

	it("keeps a branch in flight visible, refusing to dismiss it or branch again", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { ctx, controller } = await ask();
		ctx.handleBtwBranch = vi.fn(async () => {
			started.resolve();
			await release.promise;
		});
		const first = controller.handleBranch();
		await started.promise;

		expect(controller.canBranch()).toBe(false);
		expect(controller.handlesBranchKey()).toBe(true);
		expect(await controller.handleBranch()).toBe(false);
		expect(inlineText(ctx.shell, 120)).toContain("Branching to chat");
		expect(controller.handleEscape()).toBe(true);
		expect(ctx.shell.dock.slot("btw").occupied()).toBe(true);

		release.resolve();
		expect(await first).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledTimes(1);
	});

	it("sends the question's images and branches the sanitized reply without native replay metadata", async () => {
		const message = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Keep this reasoning.",
					thinkingSignature: "native-signature",
					itemId: "rs_1",
				},
				{ type: "redactedThinking", data: "encrypted-ephemeral-thinking" },
				{ type: "text", text: "raw repeated repeated repeated" },
				{ type: "text", text: "raw duplicate tail" },
			],
			{
				api: "openai-codex-responses",
				provider: "openai-codex",
				model: "gpt-5-codex",
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai-codex",
					dt: true,
					items: [{ type: "reasoning", encrypted_content: "raw-ephemeral-output" }],
				},
			},
		);
		const turn: Turn = vi.fn(async () => ({
			replyText: "sanitized",
			assistantMessage: message,
			messages: [message],
		}));
		const { ctx, controller } = await ask({ turn, images: [screenshot] });
		expect(turn.mock.calls[0]?.[0].promptImages).toEqual([screenshot]);

		expect(controller.canBranch()).toBe(true);
		expect(await controller.handleBranch()).toBe(true);
		expect(ctx.handleBtwBranch).toHaveBeenCalledWith(
			"Question?",
			{
				...message,
				content: [
					{ type: "thinking", thinking: "Keep this reasoning." },
					{ type: "text", text: "sanitized" },
				],
				providerPayload: undefined,
			},
			"leaf-1",
			"session-1",
			[screenshot],
		);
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

	it("clears stored branch state on escape and dispose", async () => {
		for (const clear of [
			(controller: BtwController) => expect(controller.handleEscape()).toBe(true),
			(controller: BtwController) => void controller.dispose(),
		]) {
			const { controller } = await ask();
			expect(controller.canBranch()).toBe(true);
			clear(controller);
			expect(controller.canBranch()).toBe(false);
		}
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

	/** The card held at the transcript's end (`btwAside`), as text; empty when none is. */
	const heldCard = (ctx: InteractiveModeContext): string => {
		const view = ctx.shell.dock.slot("btwAside").view();
		return view ? nodeText(view as UiNode) : "";
	};

	/** The held card's tone (its rail color): `success` once its request reached main. */
	const heldTone = (ctx: InteractiveModeContext): string | undefined => {
		const find = (node: UiNode): UiNode | undefined =>
			(node.props() as { role?: string }).role === "omp.btw.aside"
				? node
				: node.children().reduce<UiNode | undefined>((hit, child) => hit ?? find(child), undefined);
		const view = ctx.shell.dock.slot("btwAside").view();
		const aside = view ? find(view as UiNode) : undefined;
		return (aside?.props() as { tone?: string } | undefined)?.tone;
	};

	/** The transcript blocks whose text holds `needle`. */
	const transcriptCards = (ctx: InteractiveModeContext, needle: string): string[] =>
		ctx.shell.transcript
			.blocks()
			.map(block => nodeText(block.node))
			.filter(text => text.includes(needle));

	/** A plain message as typed while main works. */
	const said = (text: string): BtwSpanMessage => ({ question: text, draft: { text } });

	/** A terminal whose scrollback holds the rows of the blocks added to `inHistory`; counts history replays. */
	function terminalHistory(ctx: InteractiveModeContext) {
		const inHistory = new Set<UiNode>();
		const replayHistory = vi.fn();
		ctx.shell.transcript.attach({
			retired: node => inHistory.has(node),
			contentInHistory: node => inHistory.has(node),
			replayHistory,
			redescribe: () => {},
			renew: () => {},
		});
		return { inHistory, replayHistory };
	}

	/** A composer that records what is handed back to it, first in line first. */
	function fakeComposer() {
		let rich: RichText = [];
		return {
			pendingImages: [] as ImageContent[],
			pendingImageLinks: [] as (string | undefined)[],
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

	it("holds a message's answer at the transcript's end behind a rail until main yields, not the /btw panel or a note, showing what went to the agent", async () => {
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
		await drain();
		pending.resolve(reply("<inject>Also add the new arrivals.</inject> Passing it on."));
		await controller.flush();
		await drain();

		expect(ctx.showStatus).not.toHaveBeenCalledWith(expect.stringContaining("answer ready"), expect.anything());
		expect(inlineText(ctx.shell)).toBe("");
		expect(notesIn(ctx.shell)).toHaveLength(0);
		// Held at the transcript's end while main works; placed in the transcript once it yields.
		expect(transcriptCards(ctx, "also add new arrivals")).toHaveLength(0);
		const card = heldCard(ctx);
		expect(card).toContain("also add new arrivals");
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
		expect(heldTone(ctx)).toBe("success");
		controller.endWorkingSpan("finished");
		expect(heldCard(ctx)).toBe("");
		// Minimized with main's reply to a single line: the answer goes, the request main got stays inline.
		const [placed] = transcriptCards(ctx, "also add new arrivals");
		expect(placed).not.toContain("Passing it on.");
		expect(placed).toContain("Also add the new arrivals.");
		expect(placed!.split("\n")).toHaveLength(1);
		const placedBlock = ctx.shell.transcript
			.blocks()
			.find(block => nodeText(block.node).includes("also add new arrivals"));
		expect(placedBlock && isSettled(placedBlock.node)).toBe(true);
	});

	it("settles a card placed while its answer streams once its answer and request are final", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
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
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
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
		expect(nodeText(firstCard()!.node)).toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
		second.resolve(reply("Second done."));
	});

	it("draws a settled card again as back in the editor when a stop withdraws its admitted request, replaying history for one in scrollback", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(firstCard()).toBeDefined();

		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		// Main admitted the steer onto its queue: the card reads as passed on and may leave for scrollback.
		expect(nodeText(firstCard()!.node)).toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
		inHistory.add(firstCard()!.node);

		// The stop takes the queued steer back before main read it: scrollback must not keep saying it went.
		controller.endWorkingSpan("stopped");
		await drain();
		const card = nodeText(firstCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(replayHistory).toHaveBeenCalledTimes(1);
		second.resolve(reply("Second done."));
	});

	it("does not replay history again when main drops a request whose card a stop already drew as withdrawn", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
		const send = Promise.withResolvers<boolean>();
		const prompt = vi.fn(
			(
				text: string,
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) => {
				options?.onPromptQueued?.([{ role: "custom", customType: "btw-inject", content: text, timestamp: 1 }]);
				options?.onPromptAdmitted?.();
				return send.promise;
			},
		);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		expect(isSettled(firstCard()!.node)).toBe(true);
		inHistory.add(firstCard()!.node);

		controller.endWorkingSpan("stopped");
		await drain();
		const withdrawn = nodeText(firstCard()!.node);
		expect(withdrawn).toContain("Back in the editor");
		expect(replayHistory).toHaveBeenCalledTimes(1);

		// The drop changes nothing the card shows, so the terminal's history stays as it is.
		const text = prompt.mock.calls[0]![0];
		expect(controller.reclaimDroppedPrompt({ text, reason: "Session cost cap reached" })).toBe(true);
		expect(nodeText(firstCard()!.node)).toBe(withdrawn);
		expect(replayHistory).toHaveBeenCalledTimes(1);
		send.resolve(false);
		second.resolve(reply("Second done."));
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
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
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
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("draws a card again as back in the editor when main drops a verbatim send it had admitted, replaying history for one in scrollback", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const send = Promise.withResolvers<boolean>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => options?.onPromptAdmitted?.();
			return send.promise;
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		// Main finishes with the aside undecided: its message goes as written, and main admits it.
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		controller.endWorkingSpan("finished");
		await until(() => prompt.mock.calls.length === 1);
		const card = () => ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		admit?.();
		await drain();
		expect(nodeText(card()!.node)).toContain("Sent to the agent as you wrote it");
		expect(isSettled(card()!.node)).toBe(true);
		inHistory.add(card()!.node);

		// Turn setup then drops it (an Esc, a preflight denial): scrollback must not keep saying it went.
		send.reject(new Error("Stopped before the turn started."));
		await drain();
		await drain();
		expect(nodeText(card()!.node)).toContain("Back in the editor");
		expect(nodeText(card()!.node)).not.toContain("Sent to the agent as you wrote it");
		expect(replayHistory).toHaveBeenCalledTimes(1);
		expect(composer.text()).toContain("first question");
	});

	it("draws a card again as not passed when main drops a request it had admitted, replaying history for one in scrollback", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
		const send = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			options?.onPromptAdmitted?.();
			return send.promise;
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		const firstCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		turn.mock.calls[0]![0].onTextDelta?.("<inject>First request.</inject>");
		await until(() => prompt.mock.calls.length === 1);
		first.resolve(reply("<inject>First request.</inject> Done."));
		await drain();
		expect(nodeText(firstCard()!.node)).toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
		inHistory.add(firstCard()!.node);

		// The cost cap drops the admitted prompt before main reads it.
		const text = prompt.mock.calls[0]![0];
		expect(controller.reclaimDroppedPrompt({ text, reason: "Session cost cap reached" })).toBe(true);
		expect(nodeText(firstCard()!.node)).toContain("Not passed to the agent");
		expect(replayHistory).toHaveBeenCalledTimes(1);
		send.resolve(false);
		second.resolve(reply("Second done."));
	});

	it("keeps a card as passed on when a stop follows a compaction that rebuilt main's copy of its request", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		// As the session does: the queued request is a custom message carrying its own timestamp.
		let queued: object | undefined;
		const promptCustomMessage = vi.fn(
			async (
				message: { customType: string; content: unknown; display: boolean },
				options?: { onPromptQueued?: (queued: readonly object[]) => void; onPromptAdmitted?: () => void },
			) => {
				queued = { role: "custom", ...message, timestamp: 1_700_000_000_000 };
				options?.onPromptQueued?.([queued]);
				options?.onPromptAdmitted?.();
				return true;
			},
		);
		const session = fakeSession(turn as unknown as Turn, { promptCustomMessage, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also update the changelog"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also update the changelog.</inject>");
		await until(() => promptCustomMessage.mock.calls.length === 1);
		pending.resolve(reply("<inject>Also update the changelog.</inject> Will do."));
		await controller.flush();
		await drain();

		// Main read the request, then compacted: its transcript holds a copy rebuilt from the session entry.
		Object.assign(session, { messages: [{ ...queued }] });
		controller.endWorkingSpan("stopped");
		const card = transcriptCards(ctx, "also update the changelog")[0]!;
		expect(card).toContain("Also update the changelog.");
		expect(card).not.toContain("Back in the editor");
	});

	it("marks the card of a turn still starting as back in the editor, and returns its message, when main is stopped meanwhile", async () => {
		// The turn's first history write hangs: its request is already active when main is stopped.
		const written = Promise.withResolvers<void>();
		const upsert = BtwHistoryStore.prototype.upsert;
		const write = vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(async function (
			this: BtwHistoryStore,
			record,
		) {
			await written.promise;
			return upsert.call(this, record);
		});
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const composer = fakeComposer();
		Object.assign(ctx, { composer });
		const controller = track(new BtwController(ctx));

		const asked = controller.askWhileWorking(said("first question"));
		await until(() => write.mock.calls.length === 1);
		controller.endWorkingSpan("stopped");
		const card = () => ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		expect(nodeText(card()!.node)).toContain("Back in the editor");
		expect(isSettled(card()!.node)).toBe(true);

		written.resolve();
		await asked;
		await drain();
		expect(composer.text()).toContain("first question");
		expect(prompt).not.toHaveBeenCalled();
		expect(turn).not.toHaveBeenCalled();
		expect(nodeText(card()!.node)).toContain("Back in the editor");
	});

	it("keeps a placed card live while the final reply's only request is still being delivered", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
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
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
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
		expect(nodeText(firstCard()!.node)).toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
		send.resolve(true);
		second.resolve(reply("Second done."));
	});

	it("keeps a placed fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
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
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(firstCard()!.node)).toBe(true);
	});

	it("keeps a placed no-turn fallback card live until its verbatim send is refused", async () => {
		const first = Promise.withResolvers<TurnResult>();
		const second = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) => (turns++ === 0 ? first.promise : second.promise));
		const fallback = Promise.withResolvers<boolean>();
		const prompt = vi.fn((_text: string, _options?: object) => fallback.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		Object.assign(ctx, { composer: fakeComposer() });
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		expect(await controller.askWhileWorking(said("third question"))).toBe(true);
		const secondCard = () =>
			ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("second question"));
		expect(secondCard()).toBeDefined();
		expect(isSettled(secondCard()!.node)).toBe(false);

		// With no model, the queued message's side turn never starts; it goes to main verbatim.
		Object.assign(session, { model: undefined });
		first.resolve(reply("First done."));
		await until(() => prompt.mock.calls.length === 1);
		await drain();
		expect(isSettled(secondCard()!.node)).toBe(false);

		fallback.reject(new Error("No model selected."));
		await drain();
		await drain();
		const card = nodeText(secondCard()!.node);
		expect(card).toContain("Back in the editor");
		expect(card).not.toContain("Passed to the agent");
		expect(isSettled(secondCard()!.node)).toBe(true);
	});

	it("places each answer back where its message was sent, in send order, ahead of what main said after", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const mainSays = (text: string) => ctx.present(() => jsx("md", { text }));

		mainSays("main before");
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await controller.flush();
		await drain();
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		await controller.flush();
		await drain();
		mainSays("main after");
		controller.endWorkingSpan("finished");

		const order = ctx.shell.transcript.blocks().map(block => {
			const text = nodeText(block.node);
			return ["main before", "first question", "second question", "main after"].find(part => text.includes(part));
		});
		expect(order).toEqual(["main before", "first question", "second question", "main after"]);
	});

	it("holds only the latest answer at the end: a newer message places the one before it in the transcript", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("On it.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await controller.flush();
		await drain();
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);

		expect(transcriptCards(ctx, "first question")).toHaveLength(1);
		expect(heldCard(ctx)).toContain("second question");
		expect(heldCard(ctx)).not.toContain("first question");
		// Nothing went to main: the rail keeps the accent.
		expect(heldTone(ctx)).toBeUndefined();
	});

	it("minimizes the open aside with Tab only while the composer has no use for it and asides are on", async () => {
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
		const tabHint = `${actionKey("tui.input.tab", ctx.keybindings)} minimize`;
		const foldHint = `${actionKey("app.btw.fold", ctx.keybindings)} minimize`;
		expect(heldCard(ctx)).toContain(tabHint);

		// A draft or a shown prediction keeps Tab, and the hint names the other key.
		composer.setText("src/");
		expect(controller.handleTabKey()).toBe(false);
		expect(heldCard(ctx)).toContain(foldHint);
		composer.setText("");
		composer.setPredictions({ choices: () => ["run the tests"], shown: () => {}, accepted: () => {} });
		expect(controller.handleTabKey()).toBe(false);
		expect(heldCard(ctx)).toContain(foldHint);
		composer.setPredictions(undefined);
		cfgSteeringTarget.override(ctx.settings, "steer");
		expect(controller.handleTabKey()).toBe(false);
		cfgSteeringTarget.override(ctx.settings, "aside");
		expect(heldCard(ctx)).toContain("Still on the tests.");

		// It minimizes and immediately parks at its anchor: the tail clears and the next Tab is the composer's again.
		expect(controller.handleTabKey()).toBe(true);
		expect(heldCard(ctx)).toBe("");
		const [parked] = transcriptCards(ctx, "how is it going");
		expect(parked).not.toContain("Still on the tests.");
		expect(parked!.split("\n")).toHaveLength(1);
		expect(controller.handleTabKey()).toBe(false);
		expect(heldCard(ctx)).toBe("");
	});

	it("minimizes an answered aside to one line and parks it on fold, while an explicitly reopened card stays open", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		const ask = async (text: string) => {
			expect(await controller.askWhileWorking(said(text))).toBe(true);
			await controller.flush();
			await drain();
		};

		await ask(`first question\n\n${"and more ".repeat(40)}`);
		expect(heldCard(ctx)).toContain("Still on the tests.");
		await ask("second question");
		const first = transcriptCards(ctx, "first question")[0]!;
		expect(first).not.toContain("Still on the tests.");
		expect(first.split("\n")).toHaveLength(1);

		// Folding the held card parks it immediately; pressing fold again reopens it in place and marks it user-expanded.
		expect(controller.handleFoldKey()).toBe(true);
		expect(heldCard(ctx)).toBe("");
		expect(transcriptCards(ctx, "second question")[0]).not.toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "second question")[0]).toContain("Still on the tests.");
		await ask("third question");
		controller.endWorkingSpan("finished");
		expect(transcriptCards(ctx, "second question")[0]).toContain("Still on the tests.");
		const third = transcriptCards(ctx, "third question")[0]!;
		expect(third).not.toContain("Still on the tests.");
		expect(third.split("\n")).toHaveLength(1);
		// Still reachable once placed.
		expect(controller.handleFoldKey()).toBe(true);
		expect(transcriptCards(ctx, "third question")[0]).toContain("Still on the tests.");
		// A question longer than the line parks as a single line leaving room for the key that opens it.
		await ask(`fourth question ${"and more ".repeat(40)}`);
		expect(controller.handleFoldKey()).toBe(true);
		expect(heldCard(ctx)).toBe("");
		const fourth = transcriptCards(ctx, "fourth question")[0]!;
		expect(fourth.split("\n")).toHaveLength(1);
		expect(fourth).toContain("expand");
	});

	it("opens a settled card with the fold key in place while it is on screen, and by replaying history once its rows left for scrollback", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.resolve(reply("Still on the tests.")));
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("how far along?"))).toBe(true);
		await controller.flush();
		await drain();
		controller.endWorkingSpan("finished");
		const placed = ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("how far along?"))!;
		expect(isSettled(placed.node)).toBe(true);
		expect(nodeText(placed.node)).not.toContain("Still on the tests.");

		// Settled but still on screen: the terminal repaints it, nothing is replayed.
		expect(controller.handleFoldKey()).toBe(true);
		expect(nodeText(placed.node)).toContain("Still on the tests.");
		expect(controller.handleFoldKey()).toBe(true);
		expect(nodeText(placed.node)).not.toContain("Still on the tests.");
		expect(replayHistory).not.toHaveBeenCalled();

		// Its rows are in scrollback, where they cannot repaint: opening it replays history, once.
		inHistory.add(placed.node);
		expect(controller.handleFoldKey()).toBe(true);
		expect(nodeText(placed.node)).toContain("Still on the tests.");
		expect(replayHistory).toHaveBeenCalledTimes(1);
	});

	it("leaves a card that settled open in scrollback as it reads there when the run's end minimizes the others", async () => {
		const first = Promise.withResolvers<TurnResult>();
		let turns = 0;
		const turn = vi.fn((_args: SpanTurnArgs) =>
			turns++ === 0 ? first.promise : Promise.resolve(reply("Second answer.")),
		);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const { inHistory, replayHistory } = terminalHistory(ctx);
		const controller = track(new BtwController(ctx));

		// A newer message places the first card while its answer still streams: it stays open to be read.
		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		first.resolve(reply("First answer."));
		await until(() => turn.mock.calls.length === 2);
		await controller.flush();
		await drain();
		const firstCard = ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"))!;
		expect(isSettled(firstCard.node)).toBe(true);
		expect(nodeText(firstCard.node)).toContain("First answer.");

		// Main's output pushed it into scrollback; the run's end folds what it still can, without a replay.
		inHistory.add(firstCard.node);
		controller.endWorkingSpan("finished");
		expect(replayHistory).not.toHaveBeenCalled();
		expect(nodeText(firstCard.node)).toContain("First answer.");
		const [second] = transcriptCards(ctx, "second question");
		expect(second).not.toContain("Second answer.");
		expect(second!.split("\n")).toHaveLength(1);
	});

	it("retires a settled held aside on handoff or dual-signal long-run staleness, and auto-folds unfocused /btw notes when main answers", async () => {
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

		// Dual-signal staleness: turns alone or time alone never park the held aside; both together do.
		ctx.present(() => jsx("md", { text: "step 1" }));
		expect(await controller.askWhileWorking(said("quick check"))).toBe(true);
		await settle();
		for (let i = 0; i < ASIDE_STALE_TURNS; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(heldCard(ctx)).toContain("Checked it.");
		now += ASIDE_STALE_MS;
		controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		expect(heldCard(ctx)).toBe("");
		const [staleCard] = transcriptCards(ctx, "quick check");
		expect(staleCard).not.toContain("Checked it.");
		expect(staleCard!.split("\n")).toHaveLength(1);

		// Time alone without enough turns keeps the held aside visible.
		expect(await controller.askWhileWorking(said("second check"))).toBe(true);
		await settle();
		now += ASIDE_STALE_MS * 2;
		for (let i = 0; i < ASIDE_STALE_TURNS - 1; i++) {
			controller.noteMainTurnEnd({ hasToolCalls: true, hasText: false });
		}
		expect(heldCard(ctx)).toContain("Checked it.");

		// An interactive tail blocker (`retireHeldAside`, e.g. ask/approval) parks a settled aside right away.
		controller.retireHeldAside();
		expect(heldCard(ctx)).toBe("");
		expect(transcriptCards(ctx, "second check")[0]).not.toContain("Checked it.");

		// A final main answer retires a settled aside and folds unfocused settled /btw notes, leaving focused notes open.
		expect(await controller.start("unfocused note")).toBe(true);
		await settle();
		expect(await controller.start("focused note")).toBe(true);
		await settle();
		const [unfocused, focused] = notesIn(ctx.shell);
		focused!.press("btw-focus");
		expect(await controller.askWhileWorking(said("before reply"))).toBe(true);
		await settle();
		controller.noteMainTurnEnd({ hasToolCalls: false, hasText: true });
		expect(heldCard(ctx)).toBe("");
		expect(transcriptCards(ctx, "before reply")[0]).not.toContain("Checked it.");
		expect(unfocused!.folded).toBe(true);
		expect(focused!.folded).toBe(false);
	});

	it("puts a /btw note below the asides sent before it and above those sent after", async () => {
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
		expect(await controller.start("side question")).toBe(true);
		await settle();
		// Nothing is pinned under the newer note.
		expect(heldCard(ctx)).toBe("");
		// The fold key acts on the newest entry: the note now, the aside sent after it next.
		const second = transcriptCards(ctx, "second aside");
		noteIn(ctx.shell).press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(controller.handleFoldKey()).toBe(true);
		expect(noteIn(ctx.shell).folded).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(transcriptCards(ctx, "second aside")).toEqual(second);
		expect(controller.handleFoldKey()).toBe(true);
		expect(noteIn(ctx.shell).folded).toBe(false);
		expect(await controller.askWhileWorking(said("third aside"))).toBe(true);
		await settle();
		expect(controller.handleFoldKey()).toBe(true);
		expect(heldCard(ctx)).toBe("");
		expect(transcriptCards(ctx, "third aside")[0]).not.toContain("On it.");
		expect(noteIn(ctx.shell).folded).toBe(false);
		controller.endWorkingSpan("finished");

		const order = ctx.shell.transcript.blocks().map(block => {
			const text = nodeText(block.node);
			return ["main working", "first aside", "second aside", "side question", "third aside"].find(part =>
				text.includes(part),
			);
		});
		expect(order).toEqual(["main working", "first aside", "second aside", "side question", "third aside"]);
	});

	it("keeps an aside still answering open when another comes in", async () => {
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		expect(controller.handleFoldKey()).toBe(false);

		expect(await controller.askWhileWorking(said("first question"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		expect(await controller.askWhileWorking(said("second question"))).toBe(true);
		turn.mock.calls[0]![0].onTextDelta?.("Halfway there");
		await drain();
		expect(transcriptCards(ctx, "first question")[0]).toContain("Halfway there");
	});

	it("marks a request main never took in back in the editor when main is stopped", async () => {
		const pending = Promise.withResolvers<TurnResult>();
		const turn = vi.fn((_args: SpanTurnArgs) => pending.promise);
		const session = fakeSession(turn as unknown as Turn, { prompt: mainPrompt(), isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		expect(await controller.askWhileWorking(said("also update the changelog"))).toBe(true);
		await until(() => turn.mock.calls.length === 1);
		turn.mock.calls[0]![0].onTextDelta?.("<inject>Also update the changelog.</inject>");
		await until(() => heldTone(ctx) === "success");
		pending.resolve(reply("<inject>Also update the changelog.</inject> Will do."));
		await controller.flush();
		await drain();

		// Esc withdrew it from main's queue before the next step: it never reached main's transcript.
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

	it("gives a run's messages back and drops its held card when main moves to another session mid-run", async () => {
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

		expect(heldCard(ctx)).toBe("");
		expect(composer.text()).toBe("rename the module");
		expect(prompt).not.toHaveBeenCalled();
		expect(transcriptCards(ctx, "rename the module")).toHaveLength(0);
	});

	it("when main is stopped, puts an undecided turn's message and the queue back in the editor instead of sending them", async () => {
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
		expect(composer.text()).toBe("also add new arrivals\n\nand make it blue");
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

	it("keeps the card of a turn still starting live until its message is handed back, when main finishes meanwhile", async () => {
		// The turn's first history write hangs: its request is already active when main finishes.
		const written = Promise.withResolvers<void>();
		const upsert = BtwHistoryStore.prototype.upsert;
		const write = vi.spyOn(BtwHistoryStore.prototype, "upsert").mockImplementationOnce(async function (
			this: BtwHistoryStore,
			record,
		) {
			await written.promise;
			return upsert.call(this, record);
		});
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const send = Promise.withResolvers<boolean>();
		let admit: (() => void) | undefined;
		const prompt = vi.fn((_text: string, options?: { onPromptAdmitted?: () => void }) => {
			admit = () => options?.onPromptAdmitted?.();
			return send.promise;
		});
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));

		const asked = controller.askWhileWorking(said("first question"));
		await until(() => write.mock.calls.length === 1);
		controller.endWorkingSpan("finished");
		const card = () => ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("first question"));
		// Placed with the run's end, but its message has not gone anywhere yet: it must not leave as it reads now.
		expect(card()).toBeDefined();
		expect(isSettled(card()!.node)).toBe(false);

		written.resolve();
		expect(await asked).toBe(true);
		await until(() => prompt.mock.calls.length === 1);
		expect(prompt.mock.calls[0]![0]).toBe("first question");
		expect(isSettled(card()!.node)).toBe(false);
		admit?.();
		await drain();
		expect(nodeText(card()!.node)).toContain("Sent to the agent as you wrote it");
		expect(isSettled(card()!.node)).toBe(true);
		send.resolve(true);
	});

	it("stops the cards of messages no turn took from waiting, and settles them once main has them", async () => {
		// A /btw question of its own is answering: a message sent while main works gets no side turn.
		const turn = vi.fn((_args: SpanTurnArgs) => Promise.withResolvers<TurnResult>().promise);
		const prompt = mainPrompt();
		const session = fakeSession(turn as unknown as Turn, { prompt, isStreaming: true });
		const ctx = makeCtx(session);
		const controller = track(new BtwController(ctx));
		expect(await controller.start("a question of its own")).toBe(true);
		await until(() => turn.mock.calls.length === 1);

		const first = controller.askWhileWorking(said("m1"));
		const second = controller.askWhileWorking(said("m2"));
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		await until(() => prompt.mock.calls.length === 2);
		await drain();
		expect(prompt.mock.calls.map(([text]) => text)).toEqual(["m1", "m2"]);
		expect(turn).toHaveBeenCalledTimes(1);

		// The newer message placed the first card; neither waits on a turn that never comes.
		const placed = ctx.shell.transcript.blocks().find(block => nodeText(block.node).includes("m1"))!;
		expect(nodeText(placed.node)).toContain("Sent to the agent as you wrote it");
		expect(isSettled(placed.node)).toBe(true);
		expect(heldCard(ctx)).toContain("Sent to the agent as you wrote it");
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

	it("puts a message main refused back in the editor", async () => {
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
		await until(() => composer.text() === "use blue");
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
		fakeSession(turn, { prompt, ...extra }) as Session & { prompt: Mock<InjectPrompt> };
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
		const branching = controller.handleBranch();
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
		expect(first.canBranch()).toBe(false);
		load.resolve();
		await drain();
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(first.canBranch()).toBe(true);

		// `/new` or a session switch disposes the controller while the extensions still load.
		const second = await injecting();
		await second.dispose();
		// The cancelled send no longer blocks branching in the session loaded next.
		await second.start(question);
		await drain();
		expect(second.canBranch()).toBe(true);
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
});
