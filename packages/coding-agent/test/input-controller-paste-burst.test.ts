/**
 * Input that arrives with or right after a paste:
 * - a menu-sized paste whose stdin read also carries Enter (the driver marks that key
 *   `afterPaste`) is staged as a chip and submitted instead of opening the large-paste menu;
 * - keys typed before an image paste's chip is in the draft wait for it and replay in order;
 * - the chip shows while its image loads and typing goes on, but Enter waits for the image, so
 *   it submits with the image attached.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { isSettingsInitialized, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as uiHelpers from "../src/modes/utils/ui-helpers";
import { initTheme } from "../src/ui/theme/service";
import * as video from "../src/utils/video";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { gate } from "./helpers/tcodingagen16";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const LARGE = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
const restoreTheme = currentTheme();

beforeAll(async () => {
	initTheme();
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function setup(
	readImage: () => Promise<{ data: Uint8Array; mimeType: string } | null> = async () => null,
	readMacFileUrls: () => Promise<string[]> = async () => [],
	autoFileThreshold = 0,
) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({
			"paste.largeMenuThreshold": 20,
			"paste.autoFileThreshold": autoFileThreshold,
			"images.noAutoResize": true,
		}),
		session: { prewarmModelConnection: () => {} },
	});
	const submitted: string[] = [];
	const controller = new InputController(ctx, {
		readImage: readImage as never,
		readText: async () => "",
		readMacFileUrls,
		isTerminalLocal: () => true,
	});
	controller.setupKeyHandlers();
	ctx.composer.onSubmit = text => void submitted.push(text);
	const enter = (afterPaste: boolean) =>
		ctx.shell.input({
			type: "key",
			key: { id: "enter", kind: "press", raw: "\r", ...(afterPaste ? { afterPaste } : {}) },
		});
	return { ctx, term: attachTerminal(ctx), submitted, enter };
}

describe("paste then Enter", () => {
	it("in one read stages the paste and submits it without the large-paste menu", async () => {
		const { ctx, term, submitted, enter } = setup();
		term.paste(LARGE);
		enter(true);
		await Promise.resolve();
		expect(ctx.showHookSelector).not.toHaveBeenCalled();
		// The chip is staged with the space after it, as a typed chip is.
		expect(submitted).toEqual([`${LARGE} `]);
	});

	it.each([
		[0, "Attach as a wrapped block"],
		[20, "Attach as local file"],
	])(
		"in a later read lets the open menu take the Enter (file threshold %p: %p)",
		async (autoFileThreshold, action) => {
			const { ctx, term, submitted, enter } = setup(undefined, undefined, autoFileThreshold);
			const menu = new ExtensionUiController(ctx);
			const picks: Promise<string | undefined>[] = [];
			vi.spyOn(ctx, "showHookSelector").mockImplementation((...args) => {
				const pick = menu.showHookSelector(...args);
				picks.push(pick);
				// The controller sees a cancelled menu, so picking the file writes none.
				return pick.then(() => undefined);
			});
			term.paste(LARGE);
			await Promise.resolve();
			expect(picks).toHaveLength(1);
			// It picks the first action instead of submitting the draft.
			enter(false);
			expect(await picks[0]).toBe(action);
			expect(submitted).toEqual([]);
		},
	);
});

describe("keys typed during an image paste", () => {
	it("wait for the image and replay in order", async () => {
		const g = gate();
		const { ctx, term, submitted, enter } = setup(async () => {
			await g.hold();
			return { data: new Uint8Array(PNG_1X1), mimeType: "image/png" };
		});
		term.paste("");
		term.type("hi");
		enter(false);
		expect(ctx.composer.text()).toBe("");
		expect(submitted).toEqual([]);

		g.release();
		for (let i = 0; i < 200 && submitted.length === 0; i++) await Bun.sleep(5);
		expect(submitted[0]).toMatch(/^<IMG id="1"[^>]*\/> hi$/);
		// The submission carries the image the paste attached.
		expect(ctx.composer.pendingImages).toHaveLength(1);
		expect(ctx.composer.text()).toBe("");
	});
});

describe("Enter while a file attachment is loading", () => {
	it.each(["bracketed paths", "Finder file URLs"])(
		"submits the full batch from %s before replaying later input",
		async mode => {
			using dir = TempDir.createSync("omp-paste-batch-");
			const paths = ["first shot.png", "second shot.png"].map(name => join(dir.path(), name));
			await Promise.all(paths.map(path => Bun.write(path, PNG_1X1)));
			const urls = paths.map(path => pathToFileURL(path).href);
			const { ctx, term, enter } = setup(undefined, async () => urls);
			const g = gate();
			const linkImages = uiHelpers.materializeImageChipLinks;
			vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
				await g.hold();
				return linkImages(...args);
			});
			const sent = Promise.withResolvers<{ text: string; paths: (string | undefined)[] }>();
			ctx.composer.onSubmit = text =>
				sent.resolve({ text, paths: ctx.composer.pendingImages.map(image => imageAttachmentSource(image)?.path) });
			try {
				if (mode === "bracketed paths") term.paste(paths.map(path => `"${path.replaceAll("\\", "/")}"`).join("\n"));
				else term.paste(""); // Empty bracketed paste asks the smart clipboard reader for Finder's file URLs.
				await g.entered;
				enter(false);
				term.type("next ");
				term.paste("draft");
				g.release();

				const submission = await sent.promise;
				await Promise.resolve();
				expect(submission.text).toMatch(/^<IMG id="1"[^>]*\/> <IMG id="2"[^>]*\/> $/);
				expect(submission.paths.map(path => (path === undefined ? undefined : normalize(path)))).toEqual(paths);
				expect(ctx.composer.text()).toBe("next draft");
			} finally {
				g.release();
				term.dispose();
			}
		},
	);

	it("lets Esc cancel a multi-path paste stuck on a video, keeping its paths as text", async () => {
		using dir = TempDir.createSync("omp-paste-cancel-");
		const [clip, shot] = ["clip.mp4", "shot.png"].map(name => join(dir.path(), name).replaceAll("\\", "/"));
		await Promise.all([Bun.write(clip!, ""), Bun.write(shot!, PNG_1X1)]);
		const { ctx, term } = setup();
		const probing = Promise.withResolvers<void>();
		vi.spyOn(video, "probeVideo").mockImplementationOnce((_path, signal) => {
			// A probe that never finishes on its own, like ffprobe on a stalled network mount.
			const stuck = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => stuck.reject(new video.VideoError("Video operation aborted.")));
			probing.resolve();
			return stuck.promise;
		});
		const insert = ctx.composer.insertText.bind(ctx.composer);
		const rest = Promise.withResolvers<void>();
		vi.spyOn(ctx.composer, "insertText").mockImplementation(text => {
			insert(text);
			if (text.includes("shot.png")) rest.resolve();
		});
		try {
			term.paste([clip, shot].map(path => `"${path}"`).join("\n"));
			await probing.promise;
			ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } } as never);
			await rest.promise;
			term.type("ok");

			expect(ctx.composer.text()).toContain(clip!);
			expect(ctx.composer.text()).toContain(shot!);
			expect(ctx.composer.text().endsWith("ok")).toBe(true);
			expect(ctx.composer.pendingImages).toEqual([]);
		} finally {
			term.dispose();
		}
	});

	it("includes a failed video's path in the waiting submission, not the next draft", async () => {
		using dir = TempDir.createSync("omp-paste-video-");
		const path = join(dir.path(), "broken.mp4");
		await Bun.write(path, "");
		const { ctx, term, submitted, enter } = setup();
		const g = gate();
		vi.spyOn(video, "probeVideo").mockImplementationOnce(async () => {
			await g.hold();
			throw new video.VideoError("Video preview failed");
		});
		try {
			term.type("Look at ");
			term.paste(pathToFileURL(path).href);
			await g.entered;
			enter(false);
			term.type("next");
			const attached = ctx.composer.whenAttached();
			g.release();
			await attached;

			expect(submitted).toEqual([`Look at ${path}`]);
			expect(ctx.composer.text()).toBe("next");
		} finally {
			g.release();
			term.dispose();
		}
	});
});

describe("an image the terminal pastes (OSC 5522)", () => {
	const png = Buffer.from("image/png").toString("base64");

	function pasting() {
		const harness = setup();
		const { ctx, submitted } = harness;
		const osc = (metadata: string, payload?: string) =>
			ctx.shell.input({
				type: "osc",
				raw: `\x1b]5522;type=read:${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
			});
		/** The terminal announces an image; omp asks for it and shows its chip. */
		const announce = () => {
			osc("status=OK");
			osc(`status=DATA:mime=${png}`);
			osc("status=DONE");
		};
		const deliver = () => {
			osc("status=OK");
			osc(`status=DATA:mime=${png}`, PNG_1X1.toString("base64"));
			osc("status=DONE");
		};
		const press = (id: string, raw: string) => ctx.shell.input({ type: "key", key: { id, kind: "press", raw } });
		/** Paste again and send: the image arrives this time. */
		const pasteAndSend = async () => {
			announce();
			harness.enter(false);
			const attached = ctx.composer.whenAttached();
			deliver();
			await attached;
			expect(submitted).toHaveLength(1);
		};
		return { ...harness, osc, announce, deliver, press, pasteAndSend };
	}

	it.each([
		["Escape", "escape", "\x1b"],
		["Ctrl+C", "ctrl+c", "\x03"],
	])("that never arrives gives the draft back on %s, sending nothing", async (_name, id, raw) => {
		const { ctx, term, submitted, enter, announce, deliver, press, pasteAndSend } = pasting();
		announce();
		term.type("look");
		enter(false);
		// Enter pressed again and typing while nothing seems to happen.
		enter(false);
		term.type(" here");
		expect(ctx.composer.text()).not.toContain("here");

		press(id, raw);
		await Promise.resolve();
		expect(submitted).toEqual([]);
		expect(ctx.composer.richText()).toEqual(["look here"]);

		// The cancelled image's bytes come after all: they are not a new paste.
		deliver();
		expect(ctx.composer.richText()).toEqual(["look here"]);
		await pasteAndSend();
		expect(submitted[0]).toMatch(/^look here ?<IMG id="1"/);
	});

	it("does not send a cancelled image in place of the next one", async () => {
		const { ctx, term, submitted, enter, announce, deliver, press, pasteAndSend } = pasting();
		announce();
		term.type("look");
		enter(false);
		press("escape", "\x1b");
		await Promise.resolve();
		announce();
		enter(false);
		expect(ctx.composer.waitingForAttachments()).toBe(true);
		// The first image's answer, with no id to tell it by.
		deliver();
		expect(ctx.composer.waitingForAttachments()).toBe(false);
		await Promise.resolve();
		expect(submitted).toEqual([]);
		expect(ctx.composer.richText()).toEqual(["look"]);
		deliver();
		await pasteAndSend();
		expect(submitted[0]).toMatch(/^look ?<IMG id="1"/);
	});

	it("that stops arriving is given up on, handing back the draft unsent", async () => {
		vi.useFakeTimers();
		try {
			const { ctx, term, submitted, enter, osc, announce } = pasting();
			announce();
			term.type("look");
			enter(false);
			term.type(" here");
			// A slow transfer that keeps coming is not given up on.
			osc("status=OK");
			for (let i = 0; i < 4; i++) {
				vi.advanceTimersByTime(20_000);
				osc(`status=DATA:mime=${png}`, "AAAA");
			}
			expect(ctx.composer.chips()).toHaveLength(1);

			vi.advanceTimersByTime(30_000);
			await Promise.resolve();
			expect(submitted).toEqual([]);
			expect(ctx.composer.richText()).toEqual(["look here"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops a backslash and Enter that would submit where Shift+Enter submits", async () => {
		const { ctx, term, submitted, announce, press } = pasting();
		const before = getKeybindings();
		const swapped = KeybindingsManager.inMemory({ "tui.input.submit": "shift+enter", "tui.input.newLine": "enter" });
		setKeybindings(swapped);
		ctx.keybindings = swapped;
		try {
			announce();
			term.type("look\\");
			press("shift+enter", "\x1b[13;2u");
			expect(ctx.composer.waitingForAttachments()).toBe(true);
			press("enter", "\r");
			press("escape", "\x1b");
			await Promise.resolve();
			expect(submitted).toEqual([]);
			expect(ctx.composer.text()).toStartWith("look\\");
		} finally {
			setKeybindings(before);
		}
	});

	it("that stalls leaves a message waiting for another image alone", async () => {
		const { ctx, submitted, enter, osc, announce, deliver } = pasting();
		const g = gate();
		const linkImages = uiHelpers.materializeImageChipLinks;
		vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
			await g.hold();
			return linkImages(...args);
		});
		announce();
		deliver();
		// The first image is in, and still being prepared.
		await g.entered;
		vi.useFakeTimers();
		try {
			enter(false);
			const attached = ctx.composer.whenAttached();
			announce();
			osc("status=OK");
			vi.advanceTimersByTime(30_000);
			expect(ctx.composer.waitingForAttachments()).toBe(true);
			vi.useRealTimers();
			g.release();
			await attached;
			expect(submitted).toHaveLength(1);
			expect(submitted[0]).toMatch(/^<IMG id="1"/);
		} finally {
			vi.useRealTimers();
			g.release();
		}
	});

	it("that stalls takes back only itself from a message with another image still loading", async () => {
		const { ctx, submitted, enter, announce, deliver } = pasting();
		const g = gate();
		const linkImages = uiHelpers.materializeImageChipLinks;
		vi.spyOn(uiHelpers, "materializeImageChipLinks").mockImplementationOnce(async (...args) => {
			await g.hold();
			return linkImages(...args);
		});
		announce();
		deliver();
		await g.entered;
		vi.useFakeTimers();
		try {
			announce();
			expect(ctx.composer.chips()).toHaveLength(2);
			enter(false);
			vi.advanceTimersByTime(30_000);
			expect(ctx.composer.waitingForAttachments()).toBe(false);
			expect(ctx.composer.chips()).toHaveLength(1);
			vi.useRealTimers();
			g.release();
			expect(submitted).toEqual([]);
			enter(false);
			await ctx.composer.whenAttached();
			expect(submitted).toHaveLength(1);
			expect(submitted[0]).toMatch(/^<IMG id="1" size="\d+x\d+"[^>]*\/> $/);
		} finally {
			vi.useRealTimers();
			g.release();
		}
	});

	it("shows its chip while the bytes arrive, keeps typing, and holds Enter and what follows until it lands", async () => {
		const { ctx, term, submitted, enter, osc } = pasting();
		osc("status=OK");
		osc(`status=DATA:mime=${png}`);
		osc("status=DONE");
		const [chip] = ctx.composer.chips();
		expect(ctx.composer.attachmentProgress(chip!)).toBeNull();

		term.type("hi");
		expect(ctx.composer.richText()).toEqual([expect.objectContaining({ type: "image", n: 1 }), " hi"]);
		enter(false);
		term.type("x");
		expect(submitted).toEqual([]);
		const attached = ctx.composer.whenAttached();

		osc(`status=DATA:mime=${png}`, PNG_1X1.toString("base64"));
		osc("status=DONE");
		await attached;
		expect(submitted).toHaveLength(1);
		expect(submitted[0]).toMatch(/^<IMG id="1" size="\d+x\d+"[^>]*\/> hi$/);
		// The key typed after Enter starts the next draft.
		expect(ctx.composer.text()).toBe("x");
	});
});

describe("a system clipboard read that never settles", () => {
	/** The terminal offers no type omp reads (a TIFF-only screenshot): the system clipboard is read instead. */
	function reading() {
		const read = Promise.withResolvers<{ data: Uint8Array; mimeType: string } | null>();
		const harness = setup(() => read.promise);
		const { ctx } = harness;
		const tiff = Buffer.from("image/tiff").toString("base64");
		const paste = () => {
			for (const metadata of ["status=OK", `status=DATA:mime=${tiff}`, "status=DONE"])
				ctx.shell.input({ type: "osc", raw: `\x1b]5522;type=read:${metadata}\x1b\\` });
		};
		const escape = () => ctx.shell.input({ type: "key", key: { id: "escape", kind: "press", raw: "\x1b" } });
		return { ...harness, read, paste, escape };
	}

	it("leaves the draft sendable after one Esc", async () => {
		const { term, submitted, enter, paste, escape } = reading();
		paste();
		escape();
		await Promise.resolve();
		term.type("hi");
		enter(false);
		expect(submitted).toEqual(["hi"]);
	});

	it.each([
		["finds no image", null],
		["finds the image", { data: new Uint8Array(PNG_1X1), mimeType: "image/png" }],
	])("takes a waiting Send back on one Esc, also when the read later %s", async (_name, found) => {
		const { ctx, term, submitted, enter, read, paste, escape } = reading();
		term.type("look");
		paste();
		// The Send action: no input hold sees it.
		ctx.composer.submit();
		expect(ctx.composer.waitingForAttachments()).toBe(true);
		escape();
		expect(ctx.composer.waitingForAttachments()).toBe(false);

		read.resolve(found);
		// Long enough for the paste to go on, had it not been cancelled.
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(submitted).toEqual([]);
		expect(ctx.composer.richText()).toEqual(["look"]);
		enter(false);
		expect(submitted).toEqual(["look"]);
	});

	it("does not send an Enter pressed behind it once Esc cancels it", async () => {
		const { ctx, term, submitted, enter, paste, escape } = reading();
		paste();
		term.type("look");
		enter(false);
		escape();
		await Promise.resolve();
		expect(submitted).toEqual([]);
		expect(ctx.composer.text()).toBe("look");
	});
});
