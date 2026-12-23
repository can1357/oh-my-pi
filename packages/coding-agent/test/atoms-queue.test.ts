import { expect, test } from "bun:test";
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
	composer.setRichText(["Current draft ", draft], [draftImage]);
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

test("a queued message stored as text keeps its math through dequeue, editor and submit", async () => {
	const text = "In $$2026$$ now";
	const queued = { role: "user" as const, timestamp: 1, content: text };
	const { ctx, editor, session } = createInputContext({
		session: {
			isStreaming: true,
			clearQueue: () => ({ steering: [toRestoredQueuedMessage(queued)], followUp: [] }),
		},
	});
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();

	expect(controller.restoreQueuedMessagesToEditor()).toBe(1);
	expect(editor.richText()).toEqual([text]);
	await submitDraft(editor, editor.expandedText());
	expect(session.prompt.mock.calls[0]![0]).toBe(text);
});
