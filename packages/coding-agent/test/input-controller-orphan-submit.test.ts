import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

/**
 * Regression: a submission arriving while the main loop has no input waiter
 * (`onInputCallback === undefined` — post-turn epilogue, retry backoff, or a
 * scheduled continue) and the session is neither streaming nor compacting fell
 * through every branch of the submit ladder and vanished. It must start a real
 * prompt directly, recorded as a local submission so its delivery does not
 * clobber the editor.
 */
function createContext(ctx: object = {}) {
	const t = createInputContext({ ctx });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		submitDraft(t.editor, text);
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, controller, submit };
}

describe("InputController orphaned submit", () => {
	it("starts an idle submit with no input waiter, forwarding images and counting them in the local signature", async () => {
		const t = createContext();
		await t.submit("do not lose me");
		expect(t.session.prompt).toHaveBeenCalledWith("do not lose me", {
			richText: ["do not lose me"],
			streamingBehavior: "steer",
			images: undefined,
			onPromptAdmitted: expect.any(Function),
		});
		expect(t.session.steer).not.toHaveBeenCalled();
		expect(t.ctx.locallySubmittedUserSignatures.has("do not lose me\u00000")).toBe(true);
		expect(t.ctx.updatePendingMessagesDisplay).toHaveBeenCalled();
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("do not lose me");

		const image = pngImage("abc");
		t.editor.pendingImages.push(image);
		await t.submit("look at this [Image #1]");
		expect(t.session.prompt).toHaveBeenLastCalledWith("look at this [Image #1]", {
			richText: ["look at this ", { type: "image", n: 1 }],
			streamingBehavior: "steer",
			images: [image],
			onPromptAdmitted: expect.any(Function),
		});
		expect(t.ctx.locallySubmittedUserSignatures.has("look at this [Image #1]\u00001")).toBe(true);
		expect(t.editor.pendingImages).toHaveLength(0);
	});

	it("reports a dispatch exception in the UI, preserves the draft and accepts the next Enter", async () => {
		const t = createContext();
		t.fn.flushPendingExecRuns.mockImplementationOnce(() => {
			throw new Error("Could not flush pending commands");
		});
		t.editor.setText("check my draft");
		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.editor.text()).toBe("check my draft");
		expect(t.ctx.showError).toHaveBeenCalledWith("Could not flush pending commands");
		expect(t.session.prompt).not.toHaveBeenCalled();

		t.editor.submit();
		await t.controller.waitForSubmissionDispatches();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		expect(t.editor.text()).toBe("");
	});

	it("starts a real idle session even when steer drain would be non-resumable", async () => {
		const tempDir = TempDir.createSync("pi-orphan-submit-");
		let session: AgentSession | undefined;
		let authStorage: AuthStorage | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected built-in anthropic model to exist");
			authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
			authStorage.keys.setRuntime("anthropic", "test-key");
			const messages = [{ role: "user" as const, content: "stale prompt", timestamp: Date.now() }];
			session = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages } }),
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				settings: Settings.isolated({}),
				modelRegistry: new ModelRegistry(authStorage),
			});
			const prompt = vi.spyOn(session.agent, "prompt").mockResolvedValue();
			const resume = vi.spyOn(session.agent, "continue").mockResolvedValue();
			const t = createContext({ session, viewSession: session, settings: session.settings });
			await t.submit("wake from orphan state");

			expect(prompt).toHaveBeenCalledTimes(1);
			expect(resume).not.toHaveBeenCalled();
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			await session?.dispose();
			authStorage?.close();
			tempDir.removeSync();
		}
	});

	it("restores text and images to the editor when prompt dispatch rejects", async () => {
		const t = createContext();
		const image = pngImage("abc");
		t.editor.pendingImages.push(image);
		t.session.prompt.mockRejectedValueOnce(new Error("queue exploded"));
		await t.submit("doomed message [Image #1]");

		expect(t.ctx.showError).toHaveBeenCalledWith("queue exploded");
		expect(t.editor.expandedText()).toBe(`doomed message <IMG id="1"/>`);
		expect(t.editor.pendingImages).toEqual([image]);
		// The signature must not leak for a message that never started.
		expect(t.ctx.locallySubmittedUserSignatures.has("doomed message [Image #1]\u00001")).toBe(false);
	});

	it("returns queued images to the pending-image buffer on queue restore", () => {
		const t = createContext();
		const image = pngImage("abc");
		t.session.clearQueue.mockReturnValue({
			steering: [{ text: "queued with image", images: [image] }],
			followUp: [],
		} as never);
		expect(t.controller.restoreQueuedMessagesToEditor()).toBe(1);
		expect(t.editor.expandedText()).toBe("queued with image");
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual([undefined]);
	});
});
