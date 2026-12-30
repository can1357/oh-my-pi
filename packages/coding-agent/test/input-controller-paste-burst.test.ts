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
	it("shows its chip while the bytes arrive, keeps typing, and holds Enter and what follows until it lands", async () => {
		const { ctx, term, submitted, enter } = setup();
		const png = Buffer.from("image/png").toString("base64");
		const osc = (metadata: string, payload?: string) =>
			ctx.shell.input({
				type: "osc",
				raw: `\x1b]5522;type=read:${metadata}${payload === undefined ? "" : `;${payload}`}\x1b\\`,
			});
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
