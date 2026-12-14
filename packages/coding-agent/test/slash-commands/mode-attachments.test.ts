import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext, SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { draftComposer } from "../helpers/input-harness";
import { draftParts, submitDraft } from "../helpers/tcodingagen16";

type Attachments = Pick<SubmittedUserInput, "images" | "imageLinks">;
type InputResult = { images?: ImageContent[]; text?: string };

const laterImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/png" };

function createHarness(inputResult: InputResult | Promise<InputResult>) {
	const handler = () => vi.fn(async (_prompt?: string, _input?: Attachments) => true);
	const handlers = {
		handlePlanModeCommand: handler(),
		handleDesignModeCommand: handler(),
		handleVibeModeCommand: handler(),
		handlePreciseModeCommand: handler(),
		handleGoalModeCommand: handler(),
		handleGuidedGoalCommand: handler(),
	};
	const editor = draftComposer([{ type: "image", data: "b2xk", mimeType: "image/png" }], ["file:///old.png"]);
	vi.spyOn(editor, "addToHistory");
	const showError = vi.fn();
	const ctx = {
		composer: editor,
		settings: Settings.isolated(),
		isGuidedGoalInterviewActive: () => false,
		planModeEnabled: false,
		vibeModeEnabled: false,
		preciseModeEnabled: false,
		goalModeEnabled: false,
		goalModePaused: false,
		skillCommands: new Map(),
		fileSlashCommands: new Set(),
		session: {
			isStreaming: false,
			isCompacting: false,
			queuedMessageCount: 0,
			customCommands: [],
			promptTemplates: [],
			extensionRunner: {
				hasHandlers: (event: string) => event === "input",
				emitInput: vi.fn(async () => inputResult),
				getCommand: () => undefined,
			},
		},
		sessionManager: { putBlob: vi.fn(async () => ({ displayPath: "file:///replacement.png" })) },
		focusedAgentId: undefined,
		collabGuest: undefined,
		compactionQueuedMessages: [],
		updatePendingMessagesDisplay: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError,
		...handlers,
	} as unknown as InteractiveModeContext;
	new InputController(ctx).setupEditorSubmitHandler();
	const submit = (text: string) => {
		const submission = submitDraft(editor, text);
		if (!submission) throw new Error("expected editor submit handler");
		return submission;
	};
	/** Simulates the user starting a new draft with its own image while the submission is in flight. */
	const typeLaterDraft = (text: string) => {
		editor.pendingImages.push(laterImage);
		editor.pendingImageLinks.push("file:///later.png");
		editor.setRichText(draftParts(editor, text));
	};
	const attachments = () => [editor.pendingImages, editor.pendingImageLinks];
	return { editor, showError, submit, typeLaterDraft, attachments, ...handlers };
}

describe("mode command attachments", () => {
	it("uses extension-replaced images and regenerated links", async () => {
		const replacements: ImageContent[] = [{ type: "image", data: "bmV3", mimeType: "image/jpeg" }];
		const h = createHarness({ images: replacements });
		await h.submit("/plan inspect this");
		const input = h.handlePlanModeCommand.mock.calls[0]?.[1];
		expect(input?.images).toBe(replacements);
		expect(input?.imageLinks).toEqual(["file:///replacement.png"]);
		expect(h.attachments()).toEqual([[], []]);
	});

	it("does not submit images removed by an extension", async () => {
		const h = createHarness({ text: "/goal keep this private", images: [] });
		await h.submit("/goal keep this private [Image #1]");
		expect(h.handleGoalModeCommand).toHaveBeenCalledWith(
			"keep this private",
			expect.objectContaining({ images: [] }),
		);
		expect(h.attachments()).toEqual([[], []]);
	});

	it("preserves source links when an extension leaves attachments unchanged", async () => {
		const h = createHarness({});
		await h.submit("/vibe inspect this [Image #1]");
		expect(h.handleVibeModeCommand).toHaveBeenCalledWith(
			"inspect this [Image #1]",
			expect.objectContaining({ imageLinks: ["file:///old.png"] }),
		);
		expect(h.attachments()).toEqual([[], []]);
	});

	it("restores attachments when a mode command does not submit", async () => {
		const h = createHarness({});
		h.handleGoalModeCommand.mockResolvedValueOnce(false);
		await h.submit("/goal show [Image #1]");
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.pendingImageLinks).toEqual(["file:///old.png"]);
	});

	it.each([
		["detaches a mode command's images before awaiting input extensions", "/plan inspect this [Image #1]", {}],
		[
			"keeps later images when an extension rewrites input into a mode command",
			"inspect this",
			{ text: "/plan inspect this" },
		],
	])("%s", async (_case, submitted, rewrite: InputResult) => {
		const inputResult = Promise.withResolvers<InputResult>();
		const h = createHarness(inputResult.promise);
		const submission = h.submit(submitted);
		h.typeLaterDraft("later draft");
		inputResult.resolve(rewrite);
		await submission;
		expect(h.handlePlanModeCommand).toHaveBeenCalled();
		if (!rewrite.text) expect(h.handlePlanModeCommand.mock.calls[0]?.[1]?.images).toHaveLength(1);
		expect(h.editor.expandedText()).toBe("later draft");
		expect(h.attachments()).toEqual([[laterImage], ["file:///later.png"]]);
	});

	it("restores a failed mode command into an empty editor", async () => {
		const h = createHarness({});
		h.handlePlanModeCommand.mockRejectedValueOnce(new Error("plan setup failed"));
		await h.submit("/plan inspect this [Image #1]");
		expect(h.editor.expandedText()).toBe(`/plan inspect this <IMG id="1" path="file:///old.png"/>`);
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.pendingImageLinks).toEqual(["file:///old.png"]);
		expect(h.showError).toHaveBeenCalledWith("plan setup failed");
	});

	it.each([
		["/plan", "handlePlanModeCommand"],
		["/vibe", "handleVibeModeCommand"],
		["/precise", "handlePreciseModeCommand"],
		["/goal", "handleGoalModeCommand"],
		["/guided-goal", "handleGuidedGoalCommand"],
	] as const)("restores a failed %s beside a later draft, remapping its image markers", async (command, handler) => {
		const h = createHarness({});
		h[handler].mockImplementationOnce(async () => {
			h.typeLaterDraft("later [Image #1]");
			throw new Error("setup failed");
		});
		await h.submit(`${command} inspect this [Image #1]`);
		expect(h.editor.expandedText()).toBe(
			`${command} inspect this <IMG id="2" path="file:///old.png"/>\n\nlater <IMG id="1" path="file:///later.png"/>`,
		);
		expect(h.editor.pendingImages).toHaveLength(2);
		expect(h.editor.pendingImages[0]).toBe(laterImage);
		expect(h.editor.pendingImageLinks).toEqual(["file:///later.png", "file:///old.png"]);
		expect(h.showError).toHaveBeenCalledWith("setup failed");
	});
});
