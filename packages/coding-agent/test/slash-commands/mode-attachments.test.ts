import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type {
	InteractiveModeContext,
	ModeCommandResult,
	SubmittedUserInput,
} from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { Composer } from "../../src/ui/composer/composer";
import { draftComposer } from "../helpers/input-harness";
import { draftParts, submitDraft } from "../helpers/tcodingagen16";

type Attachments = Pick<SubmittedUserInput, "images" | "imageLinks">;
type InputResult = { images?: ImageContent[]; text?: string };

const laterImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/png" };

function replaceImages(
	composer: Composer,
	images: readonly ImageContent[],
	links: readonly (string | undefined)[],
): void {
	composer.pendingImages.splice(0, composer.pendingImages.length, ...images);
	composer.pendingImageLinks.splice(0, composer.pendingImageLinks.length, ...links);
}

function createHarness(inputResult: InputResult | Promise<InputResult>) {
	const handler = () => vi.fn(async (_prompt?: string, _input?: Attachments): Promise<ModeCommandResult> => true);
	const handlers = {
		handlePlanModeCommand: handler(),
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
		notifyComposerStash: vi.fn(),
		cancelComposerStashNotice: vi.fn(),
		showWarning: vi.fn(),
		showError,
		...handlers,
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	const rawSubmit = editor.onSubmit;
	editor.onSubmit = (text, richText) => {
		// Enter removes the submitted text before invoking its handler, but
		// leaves images for the controller to claim.
		editor.setText("");
		return rawSubmit?.(text, richText);
	};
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
	return { ctx, controller, editor, showError, submit, typeLaterDraft, attachments, ...handlers };
}

describe("mode command attachments", () => {
	for (const withImages of [false, true]) {
		it(`restores a rejected non-detached side command once with a stash (images=${withImages})`, async () => {
			const harness = createHarness({});
			harness.editor.setText("saved draft [Image #1]");
			harness.controller.handleStash();
			const images: ImageContent[] = withImages ? [{ type: "image", data: "bmV3", mimeType: "image/png" }] : [];
			const imageLinks = images.map(() => "file:///attempted.png");
			const command = withImages ? "/tan inspect [Image #1]" : "/tan";
			harness.editor.setText(command);
			replaceImages(harness.editor, images, imageLinks);
			const onAccepted = vi.fn();
			harness.ctx.handleTanCommand = vi.fn(async () => false);

			// Bare-word normalization can route to /tan after Enter has already
			// decided that this submission is non-detached.
			await executeBuiltinSlashCommand(command, {
				ctx: harness.ctx,
				input: { images, imageLinks, onAccepted },
				draftDetached: false,
			});

			expect(harness.editor.expandedText()).toBe(command);
			expect(harness.editor.pendingImages).toEqual(images);
			expect(harness.editor.pendingImageLinks).toEqual(imageLinks);
			expect(onAccepted).not.toHaveBeenCalled();
			harness.editor.clearDraft({ recall: false });
			harness.controller.handleStash();
			expect(harness.editor.expandedText()).toBe("saved draft [Image #1]");
			expect(harness.editor.pendingImages).toEqual([{ type: "image", data: "b2xk", mimeType: "image/png" }]);
		});
	}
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
		await h.submit("/goal blocked [Image #1]");
		expect(h.editor.expandedText()).toBe('/goal blocked <IMG id="1" path="file:///old.png"/>');
		expect(h.editor.pendingImages).toHaveLength(1);
		expect(h.editor.pendingImageLinks).toEqual(["file:///old.png"]);
	});

	for (const [command, handler] of [
		["/plan blocked [Image #1]", "handlePlanModeCommand"],
		["/vibe blocked [Image #1]", "handleVibeModeCommand"],
		["/guided-goal blocked [Image #1]", "handleGuidedGoalCommand"],
	] as const) {
		it(`keeps ${command} and its images when rejected, without consuming an existing stash`, async () => {
			const attemptedImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/png" };
			for (const withStash of [false, true]) {
				const harness = createHarness({});
				const stashedImage = harness.editor.pendingImages[0];
				if (withStash) {
					harness.editor.setText("original draft [Image #1]");
					harness.controller.handleStash();
				}
				harness.editor.setText(command);
				replaceImages(harness.editor, [attemptedImage], ["file:///attempted.png"]);
				harness[handler].mockResolvedValueOnce(false);

				await harness.submit(command);

				expect(harness.editor.expandedText()).toBe(
					command.replace("[Image #1]", '<IMG id="1" path="file:///attempted.png"/>'),
				);
				expect(harness.editor.pendingImages).toEqual([attemptedImage]);
				expect(harness.editor.pendingImageLinks).toEqual(["file:///attempted.png"]);
				if (withStash) {
					harness.editor.clearDraft({ recall: false });
					harness.controller.handleStash();
					expect(harness.editor.expandedText()).toBe("original draft [Image #1]");
					expect(harness.editor.pendingImages).toEqual([stashedImage]);
					expect(harness.editor.pendingImageLinks).toEqual(["file:///old.png"]);
				}
			}
		});
	}

	it("consumes a rejected text-only mode command when no stash exists", async () => {
		const harness = createHarness({});
		replaceImages(harness.editor, [], []);
		harness.editor.setText("/plan blocked");
		harness.handlePlanModeCommand.mockResolvedValueOnce(false);

		await harness.submit("/plan blocked");

		expect(harness.editor.expandedText()).toBe("");
		expect(harness.editor.pendingImages).toEqual([]);
	});

	for (const [command, handler] of [
		["/goal pause", "handleGoalModeCommand"],
		["/goal show", "handleGoalModeCommand"],
		["/goal resume", "handleGoalModeCommand"],
		["/goal drop", "handleGoalModeCommand"],
		["/goal budget 120", "handleGoalModeCommand"],
		["/plan exit", "handlePlanModeCommand"],
		["/vibe exit", "handleVibeModeCommand"],
	] as const) {
		it(`restores ${command} and its detached image when the mode command starts no turn`, async () => {
			const harness = createHarness({});
			harness[handler].mockResolvedValueOnce("consumed");
			await harness.submit(`${command} [Image #1]`);
			expect(harness.editor.expandedText()).toBe(`${command} <IMG id="1" path="file:///old.png"/>`);
			expect(harness.editor.pendingImages).toEqual([{ type: "image", data: "b2xk", mimeType: "image/png" }]);
			expect(harness.editor.pendingImageLinks).toEqual(["file:///old.png"]);
		});
	}

	it("consumes a text-only mode toggle without reviving its command", async () => {
		const harness = createHarness({});
		replaceImages(harness.editor, [], []);
		harness.editor.setText("/plan exit");
		harness.handlePlanModeCommand.mockResolvedValueOnce("consumed");

		await harness.submit("/plan exit");

		expect(harness.editor.expandedText()).toBe("");
		expect(harness.editor.pendingImages).toEqual([]);
	});

	it("returns a consumed mode command and its image beside typing added during dispatch", async () => {
		const harness = createHarness({});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		harness.handlePlanModeCommand.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			return "consumed";
		});
		const submitting = harness.submit("/plan inspect [Image #1]");
		await entered.promise;
		const newerImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/jpeg" };
		replaceImages(harness.editor, [newerImage], ["file:///newer.jpeg"]);
		harness.editor.setRichText(draftParts(harness.editor, "newer [Image #1]"));
		release.resolve();
		await submitting;

		expect(harness.editor.expandedText()).toBe(
			'/plan inspect <IMG id="2" path="file:///old.png"/>\n\nnewer <IMG id="1" path="file:///newer.jpeg"/>',
		);
		expect(harness.editor.pendingImages).toEqual([
			newerImage,
			{ type: "image", data: "b2xk", mimeType: "image/png" },
		]);
		expect(harness.editor.pendingImageLinks).toEqual(["file:///newer.jpeg", "file:///old.png"]);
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

	it("keeps an identical mode draft retyped while its input hook awaited", async () => {
		const inputResult = Promise.withResolvers<InputResult>();
		const harness = createHarness(inputResult.promise);
		const command = "/plan inspect [Image #1]";
		const submitting = harness.submit(command);
		const newerImage: ImageContent = { type: "image", data: "bmV3", mimeType: "image/png" };
		harness.editor.setText(command);
		harness.editor.pendingImages.push(newerImage);
		harness.editor.pendingImageLinks.push("file:///newer.png");
		inputResult.resolve({});
		await submitting;

		expect(harness.handlePlanModeCommand).toHaveBeenCalled();
		expect(harness.editor.expandedText()).toBe(command);
		expect(harness.editor.pendingImages).toEqual([newerImage]);
		expect(harness.editor.pendingImageLinks).toEqual(["file:///newer.png"]);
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
