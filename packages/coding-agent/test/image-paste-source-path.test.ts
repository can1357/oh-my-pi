import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { imageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { ADVISOR_RENDER_OPTIONS } from "@oh-my-pi/pi-coding-agent/advisor/delta-split";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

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

	it("attaches lowercase macOS screenshot names with a narrow no-break space when pasted with an ASCII space", async () => {
		const storedPath = path.join(tmpDir, "Screenshot 2026-12-30 at 10.32.21\u202Fpm.png");
		const pastedPath = storedPath.replace("\u202F", " ");
		await Bun.write(storedPath, png());

		const { ctx, editor } = createPasteContext(SessionManager.inMemory(tmpDir));
		const controller = new InputController(ctx);
		await controller.handleImagePathPaste(pastedPath);

		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImageLinks[0]).toBe(storedPath);
		expect(imageAttachmentSource(editor.pendingImages[0]!)?.path).toBe(storedPath);
	});

	it("preserves a literal Unicode-space filename when an ASCII-space sibling also exists (#12805)", async () => {
		const unicodePath = path.join(tmpDir, "shot\u00A0name.png");
		const asciiPath = path.join(tmpDir, "shot name.png");
		await Bun.write(unicodePath, png());
		await Bun.write(asciiPath, png());

		const { ctx, editor } = createPasteContext(SessionManager.inMemory(tmpDir));
		const controller = new InputController(ctx);
		await controller.handleImagePathPaste(unicodePath);

		expect(editor.pendingImages).toHaveLength(1);
		expect(editor.pendingImageLinks[0]).toBe(unicodePath);
		expect(imageAttachmentSource(editor.pendingImages[0]!)?.path).toBe(unicodePath);
	});
});
