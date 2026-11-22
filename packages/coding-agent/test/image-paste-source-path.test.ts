import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { crc32 } from "node:zlib";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { ADVISOR_RENDER_OPTIONS } from "@oh-my-pi/pi-coding-agent/advisor/delta-split";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgImagesNoAutoResize } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { inspectImageContent } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const TINY_PNG = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1, 4).toString("base64");

import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const QUESTION = "What is in [Image #1]?";
const png = () => Buffer.from(TINY_PNG, "base64");

function createPasteContext(sessionManager: SessionManager) {
	const editor = new Composer();
	const ctx = {
		composer: editor,
		shell: { focused: () => editor.field },
		showStatus: vi.fn(),
		sessionManager,
	} as unknown as InteractiveModeContext;
	return { ctx, editor };
}

/** All text blocks the model would see for the session's non-assistant messages. */
function modelVisibleText(session: AgentSession): string {
	const parts: string[] = [];
	for (const message of convertToLlm(session.messages.filter(message => message.role !== "assistant"))) {
		if (typeof message.content === "string") {
			parts.push(message.content);
			continue;
		}
		for (const block of message.content) {
			if (block.type === "text") parts.push(block.text);
		}
	}
	return parts.join("\n");
}

describe("path-pasted image source path (#12244)", () => {
	let session: AgentSession;
	let authStorage: AuthStorage;
	let settingsState: SettingsTestState | undefined;
	let tmpDir: string;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		await Settings.init({ inMemory: true });
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-image-paste-"));
		// Keep blob materialization for clipboard payloads inside the temp dir.
		setAgentDir(tmpDir);
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		session = createSession(SessionManager.inMemory());
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		authStorage.close();
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
	});

	async function pasteImageFile(): Promise<{ editor: Composer; imagePath: string }> {
		const imagePath = path.join(tmpDir, "screenshot.png");
		await Bun.write(imagePath, png());
		const { ctx, editor } = createPasteContext(SessionManager.inMemory(tmpDir));
		const controller = new InputController(ctx);
		await controller.handleImagePathPaste(imagePath);
		expect(editor.pendingImages.length).toBe(1);
		return { editor, imagePath };
	}

	function makePngChunk(type: string, data: Uint8Array): Buffer {
		const chunk = Buffer.alloc(12 + data.length);
		chunk.writeUInt32BE(data.length, 0);
		chunk.write(type, 4, 4, "ascii");
		Buffer.from(data).copy(chunk, 8);
		chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
		return chunk;
	}

	function makeWebpChunk(fourcc: string, payload: Uint8Array): Buffer {
		const paddedLen = payload.length + (payload.length & 1);
		const chunk = Buffer.alloc(8 + paddedLen);
		chunk.write(fourcc, 0, 4, "ascii");
		chunk.writeUInt32LE(payload.length, 4);
		Buffer.from(payload).copy(chunk, 8);
		return chunk;
	}

	function makeWebpContainer(chunks: Buffer[]): Buffer {
		const body = Buffer.concat(chunks);
		const header = Buffer.alloc(12);
		header.write("RIFF", 0, 4, "ascii");
		header.writeUInt32LE(4 + body.length, 4);
		header.write("WEBP", 8, 4, "ascii");
		return Buffer.concat([header, body]);
	}

	async function pasteClipboardImage(bytes: Uint8Array, mimeType = "image/png") {
		cfgImagesNoAutoResize.set(settings, true);
		const sessionManager = SessionManager.create(tmpDir, path.join(tmpDir, "paste-sessions"));
		const { ctx, editor } = createPasteContext(sessionManager);
		const imageBytes = Buffer.from(bytes);
		const controller = new InputController(ctx, {
			readImage: async () => ({ data: imageBytes, mimeType }),
			readText: async () => "",
		});
		await controller.handleImagePaste();
		return { ctx, editor, showStatus: ctx.showStatus as ReturnType<typeof vi.fn>, sessionManager };
	}

	it("refuses and reports a fully transparent clipboard image", async () => {
		const blank = encodeRawPng(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]), 2, 1, 4);
		const { editor, showStatus, sessionManager } = await pasteClipboardImage(blank);

		expect(editor.pendingImages).toHaveLength(0);
		const savedPath = resolveLocalUrlToPath(
			`local://pasted-image-${Bun.hash(blank).toString(16)}.png`,
			localOptions(sessionManager),
		);
		expect(await Bun.file(savedPath).exists()).toBe(false);
		expect(showStatus).toHaveBeenCalledWith(
			"Pasted image is empty (2×1, fully transparent) — not attached. Copy the screenshot again.",
		);
	});

	it("refuses an opaque solid-color clipboard image and names its color", async () => {
		const black = encodeRawPng(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255]), 2, 1, 4);
		const { editor, showStatus, sessionManager } = await pasteClipboardImage(black);

		expect(editor.pendingImages).toHaveLength(0);
		const savedPath = resolveLocalUrlToPath(
			`local://pasted-image-${Bun.hash(black).toString(16)}.png`,
			localOptions(sessionManager),
		);
		expect(await Bun.file(savedPath).exists()).toBe(false);
		expect(showStatus).toHaveBeenCalledWith(
			"Pasted image is empty (2×1, solid color #000000) — not attached. Copy the screenshot again.",
		);
	});

	it("attaches an explicit file path paste of a solid-color PNG without rejecting it", async () => {
		cfgImagesNoAutoResize.set(settings, true);
		const solid = encodeRawPng(new Uint8Array(4 * 4 * 4).fill(255), 4, 4, 4);
		const imagePath = path.join(tmpDir, "solid-swatch.png");
		await Bun.write(imagePath, solid);
		const { ctx, editor } = createPasteContext(SessionManager.inMemory(tmpDir));
		const controller = new InputController(ctx);
		await controller.handleImagePathPaste(imagePath);

		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImageLinks[0]).toBe(imagePath);
		expect(ctx.showStatus).not.toHaveBeenCalled();
	});

	it("rejects solid RGB PNG and JPEG clipboard images without saving attachments", async () => {
		const rgb = encodeRawPng(new Uint8Array(8 * 8 * 3).fill(255), 8, 8, 3);
		const jpeg = await new Bun.Image(rgb).jpeg().bytes();
		for (const bytes of [rgb, jpeg]) {
			const { editor, showStatus, sessionManager } = await pasteClipboardImage(bytes);
			expect(editor.pendingImages).toHaveLength(0);
			expect(showStatus).toHaveBeenCalledWith(
				"Pasted image is empty (8×8, solid color #ffffff) — not attached. Copy the screenshot again.",
			);
			const savedPath = resolveLocalUrlToPath(
				`local://pasted-image-${Bun.hash(bytes).toString(16)}.png`,
				localOptions(sessionManager),
			);
			expect(await Bun.file(savedPath).exists()).toBe(false);
		}
	});

	it("attaches an animated GIF whose first frame is blank", async () => {
		const frame = (index: number) => [
			0x21,
			0xf9,
			0x04,
			0x00,
			0x0a,
			0x00,
			0x00,
			0x00,
			0x2c,
			0,
			0,
			0,
			0,
			1,
			0,
			1,
			0,
			0,
			0x02,
			0x02,
			index ? 0x4c : 0x44,
			0x01,
			0x00,
		];
		const gif = Buffer.from([
			...Buffer.from("GIF89a"),
			0x01,
			0x00,
			0x01,
			0x00,
			0x80,
			0x00,
			0x00,
			0xff,
			0xff,
			0xff,
			0xff,
			0x00,
			0x00,
			...frame(0),
			...frame(1),
			0x3b,
		]);
		const { editor, showStatus } = await pasteClipboardImage(gif, "image/gif");

		expect(editor.pendingImages).toHaveLength(1);
		expect(showStatus).not.toHaveBeenCalledWith(expect.stringContaining("is empty"));
	});

	it("does not reject a 2-frame APNG whose acTL chunk follows a >5000-byte tEXt chunk", async () => {
		const frame0 = encodeRawPng(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255]), 2, 1, 4);
		const frame1 = encodeRawPng(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255]), 2, 1, 4);
		const idatPayload = (pngBytes: Buffer) => {
			const len = pngBytes.readUInt32BE(33);
			expect(pngBytes.subarray(37, 41).toString("ascii")).toBe("IDAT");
			return pngBytes.subarray(41, 41 + len);
		};
		const makeFctl = (seq: number) => {
			const data = Buffer.alloc(26);
			data.writeUInt32BE(seq, 0);
			data.writeUInt32BE(2, 4);
			data.writeUInt32BE(1, 8);
			data.writeUInt16BE(1, 20);
			data.writeUInt16BE(10, 22);
			return makePngChunk("fcTL", data);
		};
		const actl = Buffer.alloc(8);
		actl.writeUInt32BE(2, 0);
		actl.writeUInt32BE(0, 4);
		const fdatPayload = Buffer.concat([Buffer.from([0, 0, 0, 2]), idatPayload(frame1)]);
		const apng = Buffer.concat([
			frame0.subarray(0, 33), // signature + IHDR
			makePngChunk("tEXt", Buffer.from(`Comment\0${"x".repeat(5200)}`, "ascii")),
			makePngChunk("acTL", actl),
			makeFctl(0),
			makePngChunk("IDAT", idatPayload(frame0)),
			makeFctl(1),
			makePngChunk("fdAT", fdatPayload),
			makePngChunk("IEND", Buffer.alloc(0)),
		]);

		expect(await inspectImageContent(apng)).toBeUndefined();
	});

	it("still inspects a static PNG whose tEXt chunk mentions acTL before IDAT", async () => {
		const black = encodeRawPng(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255]), 2, 1, 4);
		const withText = Buffer.concat([
			black.subarray(0, 33),
			makePngChunk("tEXt", Buffer.from("Comment\0fake acTL string inside metadata", "ascii")),
			black.subarray(33),
		]);

		expect(await inspectImageContent(withText)).toEqual({ width: 2, height: 1, kind: "solid", color: "#000000" });
	});

	it("detects animated WebP via VP8X animation flag or ANIM chunk", async () => {
		const vp8xAnimated = Buffer.alloc(10);
		vp8xAnimated[0] = 0x02;
		const animatedWebp = makeWebpContainer([makeWebpChunk("VP8X", vp8xAnimated)]);
		expect(await inspectImageContent(animatedWebp)).toBeUndefined();

		const animAfterLargeChunk = makeWebpContainer([
			makeWebpChunk("EXIF", Buffer.alloc(5001)),
			makeWebpChunk("ANIM", Buffer.alloc(6)),
		]);
		expect(await inspectImageContent(animAfterLargeChunk)).toBeUndefined();

		const solidPng = encodeRawPng(new Uint8Array(8 * 8 * 4).fill(255), 8, 8, 4);
		const staticWebpBody = (await new Bun.Image(solidPng).webp().bytes()).subarray(12);
		const vp8xStatic = Buffer.alloc(10);
		vp8xStatic[4] = 7;
		vp8xStatic[7] = 7;
		const staticWebp = makeWebpContainer([makeWebpChunk("VP8X", vp8xStatic), Buffer.from(staticWebpBody)]);
		expect(await inspectImageContent(staticWebp)).toEqual({ width: 8, height: 8, kind: "solid", color: "#ffffff" });
	});

	it("attaches a non-blank clipboard image with its original bytes", async () => {
		const visible = encodeRawPng(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1, 4);
		const { editor, showStatus } = await pasteClipboardImage(visible);

		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImages[0]).toMatchObject({
			type: "image",
			data: visible.toString("base64"),
			mimeType: "image/png",
		});
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("rejects a solid image when the encoder returns RGB scanlines", async () => {
		const rgb = encodeRawPng(new Uint8Array(8 * 8 * 3).fill(255), 8, 8, 3, 0);
		// Bun currently emits RGBA here; exercise the alternative valid encoder layout.
		vi.spyOn(Bun.Image.prototype, "bytes").mockResolvedValue(Uint8Array.from(rgb));
		const { editor, showStatus } = await pasteClipboardImage(rgb);
		expect(editor.pendingImages).toHaveLength(0);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("solid color #ffffff"));
	});

	it("keeps RGB content when the last pixel differs", async () => {
		const pixels = new Uint8Array(64 * 32 * 3).fill(255);
		pixels[pixels.length - 1] = 0;
		const visible = encodeRawPng(pixels, 64, 32, 3);
		const { editor, showStatus } = await pasteClipboardImage(visible);
		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImages[0]?.data).toBe(visible.toString("base64"));
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("keeps a large image with one visible pixel between the former sampling positions", async () => {
		const pixels = new Uint8Array(512 * 512 * 4);
		pixels[7] = 255;
		const visible = encodeRawPng(pixels, 512, 512, 4);
		const { editor, showStatus } = await pasteClipboardImage(visible);
		expect(editor.pendingImages).toHaveLength(1);
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("keeps a large opaque image with one different pixel between sampling positions", async () => {
		const pixels = new Uint8Array(512 * 512 * 4);
		for (let offset = 3; offset < pixels.length; offset += 4) pixels[offset] = 255;
		pixels[4] = 255;
		const visible = encodeRawPng(pixels, 512, 512, 4);
		const { editor, showStatus } = await pasteClipboardImage(visible);
		expect(editor.pendingImages).toHaveLength(1);
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("keeps an undecodable supported-MIME payload attached", async () => {
		const opaquePayload = Buffer.from("decoder-specific unsupported payload");
		const { editor } = await pasteClipboardImage(opaquePayload);

		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImages[0]).toMatchObject({
			type: "image",
			data: opaquePayload.toString("base64"),
			mimeType: "image/png",
		});
	});

	it("links the draft and delivers the original file path to the model and advisor (#12244)", async () => {
		const { editor, imagePath } = await pasteImageFile();

		expect(editor.pendingImageLinks[0]).toBe(imagePath);
		await session.prompt(QUESTION, { images: [...editor.pendingImages] });

		// The path rides in a hidden user-attributed companion, mirroring the
		// video-attachment mechanism; the visible bubble stays path-free.
		const hidden = session.messages.find(
			message => message.role === "custom" && message.customType === "image-attachment",
		);
		expect(hidden?.role).toBe("custom");
		if (hidden?.role !== "custom") throw new Error("Expected hidden image-attachment context");
		expect(hidden.display).toBe(false);
		expect(hidden.attribution).toBe("user");
		expect(hidden.content).toContain(imagePath);

		const user = session.messages.find(message => message.role === "user");
		if (user?.role !== "user" || typeof user.content === "string") throw new Error("Expected user content blocks");
		const visibleText = user.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n");
		expect(visibleText).toBe(QUESTION);

		expect(modelVisibleText(session)).toContain(imagePath);
		const advisorView = formatSessionHistoryMarkdown(session.messages, ADVISOR_RENDER_OPTIONS);
		expect(advisorView).toContain("[image]");
		expect(advisorView).toContain(`[image-attachment] Image #1: ${imagePath}`);

		// Sessions written by older builds stored only the rendered notice text.
		const legacyMessages = session.messages.map(message =>
			message.role === "custom" && message.customType === "image-attachment"
				? { ...message, details: undefined }
				: message,
		);
		expect(formatSessionHistoryMarkdown(legacyMessages, ADVISOR_RENDER_OPTIONS)).toContain(
			`[image-attachment] Image #1: ${imagePath}`,
		);
	});

	async function pasteClipboardBitmap(sessionManager: SessionManager): Promise<Composer> {
		const { ctx, editor } = createPasteContext(sessionManager);
		const controller = new InputController(ctx, {
			readImage: async () => ({ data: png(), mimeType: "image/png" }),
			readText: async () => "",
		});
		expect(await controller.handleImagePaste()).toBe(true);
		expect(editor.pendingImages.length).toBe(1);
		return editor;
	}

	function localOptions(sessionManager: SessionManager) {
		return {
			getArtifactsDir: () => sessionManager.getArtifactsDir(),
			getSessionId: () => sessionManager.getSessionId(),
		};
	}

	function createSession(sessionManager: SessionManager): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected test model and auth storage");
		return new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: createMockModel({ responses: [{ content: ["Done"] }] }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
	}

	it.each([true, false])(
		"saves a clipboard bitmap and forwards a local:// source (persistent: %s)",
		async persistent => {
			const manager = persistent
				? SessionManager.create(tmpDir, path.join(tmpDir, "sessions"))
				: SessionManager.inMemory(tmpDir);
			try {
				const editor = await pasteClipboardBitmap(manager);
				const image = editor.pendingImages[0]!;
				const source = imageAttachmentSource(image)?.path;
				if (!source) throw new Error("Expected a saved clipboard image source");
				expect(source).toMatch(/^local:\/\/pasted-image-[0-9a-f]+\.png$/);
				const saved = resolveLocalUrlToPath(source, localOptions(manager));
				if (persistent) expect(saved).toStartWith(manager.getArtifactsDir()!);
				expect(Buffer.from(await Bun.file(saved).arrayBuffer()).toBase64()).toBe(TINY_PNG);
				expect(image.data).not.toBe(TINY_PNG);
				const link = editor.pendingImageLinks[0]!;
				expect(Buffer.from(await Bun.file(link).arrayBuffer()).toBase64()).toBe(TINY_PNG);
				await session.prompt(QUESTION, { images: [image] });
				expect(modelVisibleText(session)).toContain(source);
			} finally {
				await manager.close();
			}
		},
	);

	it.each([true, false])(
		"keeps original clipboard bytes on retry of the first prompt (persistent: %s)",
		async persistent => {
			const manager = persistent
				? SessionManager.create(tmpDir, path.join(tmpDir, "sessions"))
				: SessionManager.inMemory(tmpDir);
			const original = createSession(manager);
			try {
				const editor = await pasteClipboardBitmap(manager);
				await original.prompt(QUESTION, { images: [...editor.pendingImages] });
				const source = imageAttachmentSource(editor.pendingImages[0]!)!.path;
				const oldPath = resolveLocalUrlToPath(source, localOptions(manager));
				const [turn] = original.getUserMessagesForBranching();
				// /fresh rotates the provider's ID, not the local:// namespace for this draft.
				original.freshSession();

				const { selectedImages } = await original.branch(turn!.entryId);
				const newPath = resolveLocalUrlToPath(source, localOptions(manager));
				expect(newPath).not.toBe(oldPath);
				expect(imageAttachmentSource(selectedImages[0]!)?.path).toBe(source);
				expect(Buffer.from(await Bun.file(newPath).arrayBuffer()).toBase64()).toBe(TINY_PNG);
				expect(modelVisibleText(original)).not.toContain(source);
			} finally {
				await original.dispose();
			}
		},
	);

	it("returns the draft image without a source notice if the original cannot be copied", async () => {
		const manager = SessionManager.create(tmpDir, path.join(tmpDir, "sessions"));
		const original = createSession(manager);
		try {
			const editor = await pasteClipboardBitmap(manager);
			const image = editor.pendingImages[0]!;
			await original.prompt(QUESTION, { images: [image] });
			const source = resolveLocalUrlToPath(imageAttachmentSource(image)!.path, localOptions(manager));
			await fs.unlink(source);
			await fs.mkdir(source);

			const [turn] = original.getUserMessagesForBranching();
			const draft = await original.branch(turn!.entryId);
			expect(draft.selectedText).toBe(QUESTION);
			expect(draft.selectedImages[0]!.data).toBe(image.data);
			expect(imageAttachmentSource(draft.selectedImages[0]!)).toBeUndefined();
		} finally {
			await original.dispose();
		}
	});

	it("keeps a pasted image and chip readable after /move (#14927)", async () => {
		const cwdA = path.join(tmpDir, "a");
		const cwdB = path.join(tmpDir, "b");
		await fs.mkdir(cwdA, { recursive: true });
		await fs.mkdir(cwdB, { recursive: true });
		const sessionManager = SessionManager.create(cwdA, path.join(tmpDir, "sessions"));
		const moving = createSession(sessionManager);
		try {
			const editor = await pasteClipboardBitmap(sessionManager);
			const source = imageAttachmentSource(editor.pendingImages[0]!)?.path;
			const link = editor.pendingImageLinks[0];
			if (!source || !link) throw new Error("Expected a linked saved clipboard image");
			await moving.prompt(QUESTION, { images: [...editor.pendingImages] });
			await sessionManager.ensureOnDisk();
			const pathBeforeMove = resolveLocalUrlToPath(source, localOptions(sessionManager));

			await sessionManager.moveTo(cwdB);

			// The persisted notice names the relocation-safe URL, not the old absolute path.
			expect(modelVisibleText(moving)).toContain(source);
			expect(modelVisibleText(moving)).not.toContain(pathBeforeMove);
			const pathAfterMove = resolveLocalUrlToPath(source, localOptions(sessionManager));
			expect(pathAfterMove).not.toBe(pathBeforeMove);
			expect(Buffer.from(await Bun.file(pathAfterMove).arrayBuffer()).toBase64()).toBe(TINY_PNG);
			// The chip opens a stable copy that survives the move.
			expect(Buffer.from(await Bun.file(link).arrayBuffer()).toBase64()).toBe(TINY_PNG);
			// Tools addressing `attachment://1` get the post-move filesystem path.
			expect(moving.getImageAttachments()[0]?.sourcePath).toBe(pathAfterMove);
		} finally {
			await moving.dispose();
		}
	});

	for (const dequeue of ["popLastQueuedMessage", "clearQueue"] as const) {
		it(`drops a queued image's hidden path notice with its prompt on ${dequeue}`, async () => {
			const { editor } = await pasteImageFile();
			const text = QUESTION;
			await session.followUp(text, [...editor.pendingImages]);
			expect(
				session.agent
					.peekFollowUpQueue()
					.map(message => (message.role === "custom" ? message.customType : message.role)),
			).toEqual(["image-attachment", "user"]);

			if (dequeue === "clearQueue")
				expect(session.clearQueue().followUp.map(message => message.text)).toEqual([text]);
			else expect(session.popLastQueuedMessage()?.text).toBe(text);

			// A notice left behind would be delivered later as its own orphaned turn.
			expect(session.agent.peekFollowUpQueue()).toEqual([]);
		});
	}
});
