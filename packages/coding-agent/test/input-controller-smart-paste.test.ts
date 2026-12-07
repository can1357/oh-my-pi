/**
 * Clipboard paste into the composer.
 *
 * Smart paste (#1628): `app.clipboard.pasteImage` falls back to pasting
 * clipboard text when no image is available. Hosts that deliver only this one
 * chord (VS Code forwarding Ctrl+V, Windows clipboard history) rely on it.
 *
 * Image files: when the clipboard names an image file (a path or `file://` URL
 * in its text, or macOS `public.file-url` entries), the file's bytes attach —
 * never the path as text, never Finder's co-advertised icon bitmap. An
 * image-only clipboard arrives as an empty bracketed paste, which must run the
 * same smart reader.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInputContext, gate, nextCall } from "./helpers/tcodingagen16";

type Clipboard = ConstructorParameters<typeof InputController>[1];

const PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, "platform")!;
const ONE_PX_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);
// Stands in for Finder's generated file-icon bitmap; byte-different from ONE_PX_PNG.
const ICON_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8Dwn4EIwDiqEAAmvwPxaR3sQwAAAABJRU5ErkJggg==";
const ICON = { data: Buffer.from(ICON_PNG_BASE64, "base64"), mimeType: "image/png" };
// No image on it, so a real screenshot on the dev's clipboard cannot flip the clipboard-image fallback.
const EMPTY_CLIPBOARD = { readImage: async () => null, readText: async () => "" };
const PNG_CLIPBOARD = {
	readImage: async () => ({ data: ONE_PX_PNG, mimeType: "image/png" }),
	readText: async () => "",
};
const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

function createContext(clipboard?: Clipboard) {
	const t = createInputContext();
	const controller = new InputController(t.ctx, clipboard);
	return {
		...t,
		controller,
		insertText: vi.spyOn(t.editor, "insertText"),
		status: () => String(t.fn.showStatus.mock.calls[0]?.[0] ?? ""),
	};
}

async function withImageSettings() {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "images.noAutoResize": true } });
}

afterEach(() => {
	Object.defineProperty(process, "platform", PLATFORM_DESCRIPTOR);
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("InputController.handleImagePaste smart-paste fallback", () => {
	it.each([
		// An image failure must NOT silently degrade into a text paste.
		[
			"prefers the clipboard image over text",
			{ data: Buffer.from("not an image"), mimeType: "image/tiff" },
			"dropped",
			false,
			"Unsupported clipboard image format: image/tiff",
		],
		["reports an empty clipboard", null, "", false, "Clipboard is empty"],
	] as const)("%s", async (_name, image, text, result, status) => {
		const t = createContext({ readImage: async () => image, readText: async () => text });
		expect(await t.controller.handleImagePaste()).toBe(result);
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).toHaveBeenCalledWith(status);
	});

	it("surfaces a read failure without pasting", async () => {
		const t = createContext({
			readImage: async () => {
				throw new Error("clipboard unavailable");
			},
			readText: async () => "should never be used",
		});
		expect(await t.controller.handleImagePaste()).toBe(false);
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).toHaveBeenCalledWith("Failed to read clipboard");
	});

	it("starts the text read without waiting for the image read, and pastes the text when no image is present", async () => {
		const image = Promise.withResolvers<null>();
		const textStarted = Promise.withResolvers<void>();
		const t = createContext({
			readImage: () => image.promise,
			readText: async () => {
				textStarted.resolve();
				return "copied text\nsecond line";
			},
		});
		const pending = t.controller.handleImagePaste();
		// Serial awaits stalled an empty clipboard by the sum of both bridges.
		await textStarted.promise;
		image.resolve(null);

		expect(await pending).toBe(true);
		expect(t.editor.text()).toBe("copied text\nsecond line");
		expect(t.editor.richText()).toEqual(["copied text\nsecond line"]);
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
	});
});

describe("InputController protected paste", () => {
	it("holds Enter until a detected credential is represented by a session-only atom", async () => {
		using dir = TempDir.createSync("@omp-input-secret-");
		const credential = ["sk", "test", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"].join("_");
		const settings = Settings.isolated({ "secrets.enabled": "auto" });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in model");
		const authStorage = createInMemoryAuthStorage();
		const secrets = new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path());
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			secrets,
		});
		try {
			const naming = gate();
			const onInputCallback = vi.fn((_input: SubmittedUserInput) => {});
			const showHookInput = vi.fn(async (_prompt: string, _placeholder: string) => {
				await naming.hold();
				return "";
			});
			const t = createInputContext({ ctx: { settings, session, onInputCallback, showHookInput } });
			const controller = new InputController(t.ctx);
			controller.setupKeyHandlers();
			controller.setupEditorSubmitHandler();

			let draftBeforeEnter: readonly RichTextPart[] | undefined;
			let displayedBeforeEnter: string | undefined;
			const replay = t.fn.shell.input;
			t.fn.shell.input = event => {
				draftBeforeEnter = t.editor.richText();
				displayedBeforeEnter = t.editor.text();
				return replay(event);
			};
			t.paste(`Use ${credential} for this request.`);
			expect(t.press("enter")).toBe("intercepted");
			await naming.entered;
			expect(t.editor.text()).not.toContain(credential);
			expect(showHookInput.mock.calls[0]?.[0]).not.toContain(credential);
			expect(onInputCallback).not.toHaveBeenCalled();

			const submitted = nextCall(onInputCallback);
			naming.release();
			await submitted;
			const [registered] = session.obfuscator?.getNamedSecrets() ?? [];
			expect(registered).toMatchObject({ ephemeral: true, n: 1 });
			const placeholder = registered && session.obfuscator?.placeholderForNamedSecret(registered.id);
			expect(placeholder && session.obfuscator?.deobfuscate(placeholder)).toBe(credential);
			expect(draftBeforeEnter).toEqual([
				"Use ",
				{ type: "secret", id: registered?.id, ephemeral: true, n: 1 },
				" for this request.",
			]);
			const input = onInputCallback.mock.calls[0]?.[0];
			expect(input?.richText).toEqual(draftBeforeEnter);
			expect(t.fn.showStatus.mock.calls.at(-1)?.[0]).toContain("this session only");
			expect(
				JSON.stringify([displayedBeforeEnter, draftBeforeEnter, t.fn.showStatus.mock.calls, input]),
			).not.toContain(credential);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
});

describe("InputController protected paste cancel", () => {
	// #22114: Esc on the name prompt registered a session-only secret, so a false positive
	// stayed masked for the whole session with no way to remove it.
	it("discards the paste without registering a secret when the name prompt is cancelled", async () => {
		using dir = TempDir.createSync("@omp-input-secret-cancel-");
		const notSecret = "ChangeCalibrationCycle==0";
		const settings = Settings.isolated({ "secrets.enabled": "auto" });
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in model");
		const authStorage = createInMemoryAuthStorage();
		const secrets = new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path());
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			secrets,
		});
		try {
			const naming = gate();
			const showHookInput = vi.fn(async (_prompt: string, _placeholder: string) => {
				await naming.hold();
				return undefined;
			});
			const t = createInputContext({ ctx: { settings, session, showHookInput } });
			const controller = new InputController(t.ctx);
			controller.setupKeyHandlers();
			controller.setupEditorSubmitHandler();

			t.paste(notSecret);
			await naming.entered;
			expect(showHookInput.mock.calls[0]?.[0]).toContain("Esc to discard");
			const settled = nextCall(t.fn.showStatus);
			naming.release();
			await settled;

			expect(session.obfuscator?.getNamedSecrets() ?? []).toEqual([]);
			expect(t.editor.richText()).toEqual([]);
			expect(t.fn.showStatus.mock.calls.at(-1)?.[0]).toContain("discarded");
			// Typed by hand afterwards, the text reaches the model as written.
			expect(session.obfuscator?.obfuscate(notSecret) ?? notSecret).toBe(notSecret);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
});

describe("InputController.handleImagePaste after a sent draft", () => {
	beforeEach(withImageSettings);

	// #21267: the follow-up key cleared the draft but left its chips registered, so the next paste's
	// `📷 #1` showed beside the sent one's and expanded to the sent image's marker.
	it("gives the next paste its own chip once a mid-turn follow-up took the draft", async () => {
		let image = ICON;
		const t = createContext({ readImage: async () => image, readText: async () => "" });
		t.session.isStreaming = true;
		await t.controller.handleImagePaste();
		t.editor.insertText("sent");
		await t.controller.handleFollowUp();
		expect(t.session.prompt).toHaveBeenCalledWith(
			'<IMG id="1" size="2x2" path="/tmp/h.png"/> sent',
			expect.anything(),
		);

		image = { data: ONE_PX_PNG, mimeType: "image/png" };
		await t.controller.handleImagePaste();
		expect(t.editor.richText()).toEqual([
			expect.objectContaining({ type: "image", n: 1, dims: { w: 1, h: 1 } }),
			" ",
		]);
		expect(t.editor.expandedText()).toBe('<IMG id="1" size="1x1" path="/tmp/h.png"/> ');
	});
});

describe("InputController.handleClipboardTextRawPaste", () => {
	it("inserts clipboard text verbatim, and reports an empty clipboard", async () => {
		const full = createContext({ readImage: async () => null, readText: async () => "raw $TEXT" });
		await full.controller.handleClipboardTextRawPaste();
		expect(full.insertText).toHaveBeenCalledWith("raw $TEXT");
		expect(full.ctx.showStatus).not.toHaveBeenCalled();

		const empty = createContext(EMPTY_CLIPBOARD);
		await empty.controller.handleClipboardTextRawPaste();
		expect(empty.insertText).not.toHaveBeenCalled();
		expect(empty.ctx.showStatus).toHaveBeenCalledWith("No text in clipboard to paste raw");
	});

	it("never pastes the SSH host's clipboard when the terminal forwards the paste key", async () => {
		const readImage = vi.fn(async () => null);
		const readText = vi.fn(async () => "server clipboard");
		const t = createContext({ readImage, readText, isTerminalLocal: () => false });
		expect(await t.controller.handleImagePaste()).toBe(false);
		await t.controller.handleClipboardTextRawPaste();
		expect(readImage).not.toHaveBeenCalled();
		expect(readText).not.toHaveBeenCalled();
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(2);
	});
});

describe("InputController.handleImagePaste image files on the clipboard", () => {
	let tmpDir: string;
	const file = (name: string) => path.join(tmpDir, name);

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clipboard-image-"));
		// macOS screenshots carry unescaped spaces; the keybind fallback must try the trimmed text whole.
		for (const name of ["screenshot.png", "second.jpg", "third.png", "Screenshot 2026-06-25 at 1.23.45 PM.png"])
			await fs.writeFile(file(name), ONE_PX_PNG);
		await withImageSettings();
	});

	afterEach(async () => {
		await fs.rm(tmpDir, { recursive: true, force: true });
	});

	const PDF = "/Users/me/Documents/report.pdf";
	// `readText` stands for pbpaste, which returns nothing for a Finder `public.file-url`; `readMacFileUrls` reaches it.
	it.each([
		["a bare file path (Finder Cmd+C)", { text: "screenshot.png" }, 1],
		["a `file://` URL", { text: "file://screenshot.png" }, 1],
		["a single anchored path containing spaces", { text: "Screenshot 2026-06-25 at 1.23.45 PM.png" }, 1],
		["the macOS file-URL pasteboard when readText is empty", { urls: ["screenshot.png"] }, 1],
		["every image of a multi-file Finder selection", { urls: ["screenshot.png", "second.jpg", "third.png"] }, 3],
		[
			"the image siblings of a mixed Finder selection",
			{ text: "should-not-be-pasted", urls: [PDF, "screenshot.png", "/Users/me/notes.txt"] },
			1,
		],
	] as const)("attaches the image named by %s", async (_name, clip, images) => {
		const resolve = (name: string) => (name.startsWith("/") ? name : file(name));
		const text =
			"text" in clip
				? clip.text.startsWith("file://")
					? new URL(`file://${file("screenshot.png")}`).href
					: resolve(clip.text)
				: "";
		const readMacFileUrls = vi.fn(async () => ("urls" in clip ? clip.urls.map(resolve) : []));
		const t = createContext({ readImage: async () => null, readText: async () => text, readMacFileUrls });

		expect(await t.controller.handleImagePaste()).toBe(true);
		// The path MUST NOT land in the editor as literal text.
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.editor.pendingImages).toHaveLength(images);
		expect(t.editor.pendingImages[0]?.type).toBe("image");
		expect(t.ctx.showStatus).not.toHaveBeenCalledWith("Clipboard is empty");
	});

	it("attaches the file bytes, not the co-advertised Finder icon bitmap, but falls to the bitmap for a non-image file URL", async () => {
		for (const [url, data] of [
			[file("screenshot.png"), ONE_PX_PNG.toString("base64")],
			[PDF, ICON_PNG_BASE64],
		]) {
			const t = createContext({
				readImage: async () => ICON,
				readText: async () => "",
				readMacFileUrls: async () => [url],
			});
			expect(await t.controller.handleImagePaste()).toBe(true);
			expect(t.editor.pendingImages.map(image => image.data)).toEqual([data]);
		}
	});

	it("pastes text for non-image file URLs and path-shaped non-image text (e.g. /tmp/report.csv)", async () => {
		for (const [text, urls] of [
			["fallback text", [PDF]],
			["/tmp/report.csv", []],
		] as const) {
			const t = createContext({
				readImage: async () => null,
				readText: async () => text,
				readMacFileUrls: async () => [...urls],
			});
			expect(await t.controller.handleImagePaste()).toBe(true);
			expect(t.insertText).toHaveBeenCalledWith(text);
			expect(t.editor.pendingImages).toHaveLength(0);
		}
	});
});

describe("InputController.handleImagePathPaste unreachable and non-image paths", () => {
	const SSH_VARS = ["SSH_CONNECTION", "SSH_TTY", "SSH_CLIENT"] as const;
	const saved = SSH_VARS.map(name => process.env[name]);

	beforeEach(async () => {
		for (const name of SSH_VARS) delete process.env[name];
		await withImageSettings();
	});

	afterEach(() => {
		SSH_VARS.forEach((name, i) => {
			if (saved[i] === undefined) delete process.env[name];
			else process.env[name] = saved[i];
		});
	});

	it("over SSH: never pastes the unreachable path as text and surfaces an SSH-aware status", async () => {
		process.env.SSH_CONNECTION = "10.0.0.2 50000 10.0.0.1 22";
		const t = createContext();
		await t.controller.handleImagePathPaste("/Users/someone/Pictures/local-only.png");
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(t.status()).toMatch(/SSH/i);
		// The diagnostic must point at the actual remediation: paste the bytes.
		expect(t.status().toLowerCase()).toContain("paste");
	});

	it("locally: reports an unreachable path instead of pasting it, sanitized and bounded", async () => {
		const t = createContext(EMPTY_CLIPBOARD);
		// ANSI, control chars, CR/LF and a tab would corrupt the status line; the length exceeds its
		// truncation budget without tripping ENAMETOOLONG, so the ENOENT branch keeps firing.
		const hostile = `/tmp/\x1b[31mevil\x1b[0m\r\nname\twith-${"x".repeat(100)}.png`;
		await t.controller.handleImagePathPaste(hostile);

		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(t.status()).toMatch(/not found|could not|unreadable/i);
		expect(t.status()).not.toMatch(/[\x00-\x1F\x7F]/);
		expect(t.status().length).toBeLessThan(hostile.length);
	});

	it("locally: attaches the clipboard image for a stale transient path (Win+Shift+S) or an undecodable file", async () => {
		const nonImage = path.join(os.tmpdir(), `omp-not-png-${Math.random().toString(36).slice(2)}.png`);
		await Bun.write(nonImage, "not really a png");
		const stale =
			"C:\\Users\\u\\AppData\\Local\\Packages\\MicrosoftWindows.Client.Core_cw5n1h2txyewy\\TempState\\gone.png";
		try {
			for (const pasted of [stale, nonImage]) {
				const t = createContext(PNG_CLIPBOARD);
				await t.controller.handleImagePathPaste(pasted);
				expect(t.insertText).not.toHaveBeenCalled();
				expect(t.ctx.showStatus).not.toHaveBeenCalled();
				expect(t.editor.pendingImages.map(image => image.mimeType)).toEqual(["image/png"]);
			}
		} finally {
			await Bun.file(nonImage).delete();
		}
	});

	it.skipIf(!hasFfmpeg)("locally: attaches a pasted video as a preview image", async () => {
		const t = createContext(EMPTY_CLIPBOARD);
		const video = path.join(os.tmpdir(), `omp-pasted-video-${Math.random().toString(36).slice(2)}.mp4`);
		const args = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=1:size=320x240:rate=30",
		];
		const ffmpeg = Bun.spawn(["ffmpeg", ...args, "-pix_fmt", "yuv420p", "-c:v", "libx264", video]);
		try {
			expect(await ffmpeg.exited).toBe(0);
			await t.controller.handleImagePathPaste(video);
		} finally {
			await Bun.file(video)
				.delete()
				.catch(() => {});
		}
		expect(t.insertText).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
		expect(t.editor.pendingImages.map(image => image.mimeType)).toEqual(["image/png"]);
		expect(t.editor.richText()).toEqual([
			expect.objectContaining({ type: "video", n: 1, dims: { w: 960, h: 480 } }),
			" ",
		]);
		expect(t.editor.expandedText()).toBe(`<VID id="1" size="960x480" path="${video}"/> `);
	});
});

describe("bracketed paste into the composer", () => {
	beforeEach(withImageSettings);

	/** A composer-focused context with the controller's input hooks installed, so pastes route as in the app. */
	function wired(clipboard: Clipboard = EMPTY_CLIPBOARD) {
		const t = createContext(clipboard);
		const handleImagePaste = vi.spyOn(t.controller, "handleImagePaste");
		const handleImagePathPaste = vi.spyOn(t.controller, "handleImagePathPaste");
		t.controller.setupKeyHandlers();
		return { ...t, handleImagePaste, handleImagePathPaste };
	}

	it("runs the smart reader for an empty bracketed paste and attaches an image-only clipboard's bytes", async () => {
		const t = wired(PNG_CLIPBOARD); // pbpaste returns empty for image-only pasteboards
		t.paste("");
		// The empty payload must not also reach the editor.
		expect(t.editor.text()).toBe("");
		await t.handleImagePaste.mock.results[0]?.value;
		expect(t.handleImagePaste).toHaveBeenCalledTimes(1);
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
		expect(t.editor.pendingImages.map(image => image.mimeType)).toEqual(["image/png"]);
	});

	it("keeps whitespace-only and text pastes as delivered (must NOT hijack indentation copies)", () => {
		for (const text of ["   ", "hello world"]) {
			const t = wired();
			t.paste(text);
			expect(t.handleImagePaste).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe(text);
		}
	});

	it("routes an explicit image-file path to the image-path paste", () => {
		const t = wired();
		t.handleImagePathPaste.mockResolvedValue();
		t.paste("/tmp/screenshot.png");
		expect(t.handleImagePathPaste).toHaveBeenCalledWith("/tmp/screenshot.png");
		expect(t.handleImagePaste).not.toHaveBeenCalled();
	});

	it.each(["bracketed paste", "OSC 5522"])(
		"pastes plain text instead of the staged RTFD path from %s",
		async source => {
			Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: "darwin" });
			const stagedPath = path.join(
				os.homedir(),
				"Library/Group Containers/group.com.apple.coreservices.useractivityd/example.rtfd",
			);
			const pastedPath = stagedPath.replace("Group Containers", "Group\\ Containers");
			const copiedText = "Text copied on iPhone";
			const readText = vi.fn(async () => copiedText);
			const t = wired({
				readImage: async () => null,
				readText,
				readMacFileUrls: async () => [stagedPath],
			});
			t.fn.shell.paste.mockImplementation((text: string) => {
				t.input.dispatch(t.ctx, { type: "paste", paste: { text } });
				return true;
			});
			const inserted = nextCall(t.insertText);

			if (source === "bracketed paste") {
				t.paste(pastedPath);
			} else {
				const textMime = Buffer.from("text/plain").toString("base64");
				for (const raw of [
					"\x1b]5522;type=read:status=OK\x07",
					`\x1b]5522;type=read:status=DATA:mime=${textMime}\x07`,
					"\x1b]5522;type=read:status=DONE\x07",
					"\x1b]5522;type=read:status=OK\x07",
					`\x1b]5522;type=read:status=DATA:mime=${textMime};${Buffer.from(pastedPath).toString("base64")}\x07`,
					"\x1b]5522;type=read:status=DONE\x07",
				])
					t.input.dispatch(t.ctx, { type: "osc", raw });
			}

			await inserted;
			expect(t.editor.text()).toBe(copiedText);
			expect(readText).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps a pasted RTFD path when the clipboard file URL belongs to another item", async () => {
		Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: "darwin" });
		const stagedPath = path.join(
			os.homedir(),
			"Library/Group Containers/group.com.apple.coreservices.useractivityd/staged-example.rtfd",
		);
		const pastedPath = stagedPath.replace("Group Containers", "Group\\ Containers");
		const readText = vi.fn(async () => "unrelated clipboard text");
		const t = wired({
			readImage: async () => null,
			readText,
			readMacFileUrls: async () => [path.join(path.dirname(stagedPath), "other.rtfd")],
		});
		const inserted = nextCall(t.insertText);

		t.paste(pastedPath);

		await inserted;
		expect(t.editor.text()).toBe(pastedPath);
		expect(readText).not.toHaveBeenCalled();
	});

	it("keeps a real RTFD file path outside the Universal Clipboard staging directory", async () => {
		Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: "darwin" });
		const pastedPath = "/tmp/Notes.rtfd";
		const readText = vi.fn(async () => "Notes.rtfd");
		const t = wired({
			readImage: async () => null,
			readText,
			readMacFileUrls: async () => [pastedPath],
		});
		const inserted = nextCall(t.insertText);

		t.paste(pastedPath);

		await inserted;
		expect(t.editor.text()).toBe(pastedPath);
		expect(readText).not.toHaveBeenCalled();
	});

	it("keeps the staged path if the clipboard changes between the file URL and text reads", async () => {
		Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: "darwin" });
		const stagedPath = path.join(
			os.homedir(),
			"Library/Group Containers/group.com.apple.coreservices.useractivityd/staged-example.rtfd",
		);
		const pastedPath = stagedPath.replace("Group Containers", "Group\\ Containers");
		const readMacFileUrls = vi
			.fn()
			.mockResolvedValueOnce([stagedPath])
			.mockResolvedValueOnce(["/tmp/replacement.rtfd"]);
		const t = wired({
			readImage: async () => null,
			readText: async () => "Replacement clipboard text",
			readMacFileUrls,
		});
		const inserted = nextCall(t.insertText);

		t.paste(pastedPath);

		await inserted;
		expect(t.editor.text()).toBe(pastedPath);
		expect(readMacFileUrls).toHaveBeenCalledTimes(2);
	});
});
