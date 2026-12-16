import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { cfgBtwInject } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { BTW_INJECT_LABEL, BTW_INJECTED_LABEL } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/btw-inject";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { replaceTabs } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { isUiNode, jsx, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { KITTY } from "../../ui/transcript/figures/harness";
import {
	btwShellMembers,
	historySheet,
	inlineText,
	isNoteBlock,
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
}
type Turn = Mock<(args: TurnArgs) => Promise<TurnResult>>;
type Session = InteractiveModeContext["session"];
type Ctx = InteractiveModeContext & {
	setTestLeafId(nextLeafId: string | null): void;
	setTestSessionId(nextSessionId: string): void;
	setShowImages(visible: boolean): void;
};

const reply = (text: string): TurnResult => ({ replyText: text, assistantMessage: assistantMessage(text) });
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
		{ model: { provider: "anthropic", id: "claude-sonnet-4-5" }, isStreaming: false, messages: [], runEphemeralTurn },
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
			expect(question?.p.text).toMatch(/^Compare .*#1$/);
			expect(previews?.c).toContain(ui.node("image").id);
		};
		checkTurns("omp.btw.note.turn");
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
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.note.head"]);
		note.press("btw-focus");
		expect(controller.isFocused()).toBe(true);
		expect(note.role).toBe("omp.btw.note.active");
		expect(note.clicks("btw-focus")).toEqual(["omp.btw.note.head"]);
		expect(controller.hasActiveRequest()).toBe(true);
		expect(controller.handleEscape()).toBe(true);
		expect(controller.isFocused()).toBe(false);
		expect(note.role).toBe("omp.btw.note");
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
		expect(note.role).toBe("omp.btw.note");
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
		expect(note.clicks("btw-steer")).toEqual(["omp.btw.note.tool"]);
		expect(note.menu).toContain("btw-steer");
		note.press("btw-steer");
		note.press("btw-steer");
		await drain();
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]?.[0]).toContain("Q: Why?\n\nA: Because.");
		// Sent as the user's steer, never expanded as a command or template.
		expect(prompt.mock.calls[0]?.[1]).toMatchObject({ expandPromptTemplates: false, streamingBehavior: "steer" });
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
		const turn: Turn = vi.fn(async () => ({ replyText: "sanitized", assistantMessage: message }));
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

	/** Asks for a steering answer; `inject` defaults to on. */
	async function steer(
		options: { prompt?: Mock<InjectPrompt>; inject?: boolean; native?: boolean; extra?: object } = {},
	) {
		const session = injectSession(steeringTurn(), options.prompt, options.extra);
		const settings = options.inject === false ? {} : { "btw.inject": true };
		const fixture = await ask({ session, settings, native: options.native, question });
		return { ...fixture, turn: session.runEphemeralTurn as unknown as Turn, session };
	}

	it("with btw.inject on, shows the block and sends it verbatim and unexpanded, exactly once", async () => {
		const { ctx, controller, turn, session } = await steer();
		expect(turn.mock.calls[0]?.[0].promptText).toContain("<inject>");
		expect(shown(ctx)).toContain(BTW_INJECT_LABEL);
		expect(shown(ctx)).not.toContain("<inject>");

		expect(controller.handleInject()).toBe(true);
		// A leading slash stays text: no slash-command or template expansion.
		expect(session.prompt).toHaveBeenCalledWith(
			steeringPrompt,
			expect.objectContaining({ expandPromptTemplates: false }),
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

	it("with btw.inject off or as a collab guest (turns run on the host), neither asks for a block nor sends one", async () => {
		const off = await steer({ inject: false });
		const guest = injectSession(steeringTurn());
		const guestCtx = Object.assign(makeCtx(guest, { "btw.inject": true }), { collabGuest: {} });
		const guestController = track(new BtwController(guestCtx));
		await guestController.start(question);
		await drain();

		for (const { turn, controller, session, ctx } of [
			off,
			{
				turn: guest.runEphemeralTurn as unknown as Turn,
				controller: guestController,
				session: guest,
				ctx: guestCtx,
			},
		]) {
			expect(turn.mock.calls[0]?.[0].promptText).not.toContain("<inject>");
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

	it("in Tern sends from the note's menu, once per answer", async () => {
		const { ctx, session } = await steer({ native: true });
		const note = noteIn(ctx.shell);
		expect(note.text()).toContain(BTW_INJECT_LABEL);
		expect(note.menu).toContain("btw-inject");
		note.press("btw-inject");
		note.press("btw-inject");
		expect(session.prompt).toHaveBeenCalledTimes(1);
		expect(session.prompt).toHaveBeenCalledWith(steeringPrompt, expect.anything());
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
