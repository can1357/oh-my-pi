import { expect, test } from "bun:test";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { isRichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { queueChipRichText, toRestoredQueuedMessage } from "../src/session/queued-messages";
import { Composer } from "../src/ui/composer/composer";
import { createInputContext, pngImage, submitDraft } from "./helpers/tcodingagen16";

test("dequeue keeps secret, model and mention atoms and the correct image after merging with a draft", () => {
	const draftImage = pngImage("ZHJhZnQ=");
	const queuedImage = pngImage("cXVldWU=");
	const media = { type: "image", n: 1, dims: { w: 800, h: 600 }, blob: "blob:sha256:example" } as const;
	const secret = { type: "secret", id: "deploy-token", n: 3, ephemeral: true } as const;
	const model = { type: "model", selector: "fast", agent: "m2", name: "Fast" } as const;
	const mention = { type: "mention", url: "agent://a2", category: "chat", label: "Builder", agent: "a2" } as const;
	const skill = { type: "skill", name: "test/review", path: "/tmp/test/review/SKILL.md" } as const;
	const draft = { type: "image", n: 1, dims: { w: 16, h: 8 } } as const;
	const richText = [
		"Use ",
		secret,
		" with ",
		model,
		" and ",
		mention,
		" on ",
		media,
		" for ",
		skill,
	] satisfies readonly RichTextPart[];
	const queued = {
		role: "user" as const,
		timestamp: 1,
		richText,
		content: [{ type: "text" as const, text: "Use the attached image" }, queuedImage],
	};
	const composer = new Composer({ text: "" });
	composer.setRichText(["Current draft ", draft], { images: [draftImage] });
	const ctx = {
		composer,
		session: { clearQueue: () => ({ steering: [toRestoredQueuedMessage(queued)], followUp: [] }) },
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		updatePendingMessagesDisplay: () => {},
		showStatus: () => {},
	} as unknown as InteractiveModeContext;

	expect(queueChipRichText(queued)).toEqual(richText);
	expect(new InputController(ctx).restoreQueuedMessagesToEditor()).toBe(1);
	const atoms = composer.richText().filter(isRichTextAtom);
	expect(atoms.filter(atom => atom.type !== "image")).toEqual([secret, model, mention, skill]);
	const images = atoms.filter(atom => atom.type === "image");
	expect(images.map(atom => [atom.dims, atom.blob, composer.pendingImages[atom.n - 1]])).toEqual([
		[media.dims, media.blob, queuedImage],
		[draft.dims, undefined, draftImage],
	]);
});

test.each([
	["plain text", undefined],
	["rich text that names no audio", ["compare these"] satisfies readonly RichTextPart[]],
])("a queued prompt with audio and %s sends its audio again after a restore", async (_label, richText) => {
	const audio = (data: string): AudioContent => ({ type: "audio", data, mimeType: "audio/mpeg" });
	const first = audio("Zmlyc3Q=");
	const second = audio("c2Vjb25k");
	const queued = {
		role: "user" as const,
		timestamp: 1,
		...(richText ? { richText } : {}),
		content: [{ type: "text" as const, text: "compare these" }, first, second],
	};
	const t = createInputContext({
		session: { clearQueue: () => ({ steering: [toRestoredQueuedMessage(queued)], followUp: [] }) },
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();

	expect(controller.restoreQueuedMessagesToEditor()).toBe(1);
	await submitDraft(t.editor, t.editor.expandedText());

	// Submitting keeps only the attachments the draft's chips name.
	expect(t.session.prompt).toHaveBeenCalledTimes(1);
	expect(t.session.prompt.mock.calls[0]![1]).toMatchObject({ audios: [first, second] });
});

test("restoring a queued prompt does not bring back audio the user removed from the draft", () => {
	const removed: AudioContent = { type: "audio", data: "cmVtb3ZlZA==", mimeType: "audio/mpeg" };
	const kept: AudioContent = { type: "audio", data: "a2VwdA==", mimeType: "audio/mpeg" };
	const t = createInputContext({
		session: {
			clearQueue: () => ({
				steering: [
					toRestoredQueuedMessage({
						role: "user",
						timestamp: 1,
						content: [{ type: "text", text: "listen" }, kept],
					}),
				],
				followUp: [],
			}),
		},
	});
	t.editor.setRichText([{ type: "audio", n: 1 }], { audios: [removed] });
	// The removed clip stays in the composer's slots so an undo can bring it back.
	t.editor.setRichText("draft");

	new InputController(t.ctx).restoreQueuedMessagesToEditor();

	const chips = t.editor.richText().filter(isRichTextAtom);
	expect(chips.map(chip => chip.type === "audio" && t.editor.pendingAudios[chip.n - 1])).toEqual([kept]);
});
