/** A recording attached to a prompt comes back with it whenever the prompt returns to the editor. */
import { expect, test, vi } from "bun:test";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { toRestoredQueuedMessage } from "../src/session/queued-messages";
import { SessionManager } from "../src/session/session-manager";
import { userTurnForRewind } from "../src/session/user-turn-rewind";
import { Composer } from "../src/ui/composer/composer";
import { createInputContext } from "./helpers/tcodingagen16";

const recording = (name: string): AudioContent => ({
	type: "audio",
	data: Buffer.from(name).toString("base64"),
	mimeType: "audio/mpeg",
	sourcePath: `/tmp/${name}.mp3`,
});
const sent = recording("sent");
const typed = recording("typed");
const richText: readonly RichTextPart[] = ["Transcribe ", { type: "audio", n: 1 }];
const message = {
	role: "user" as const,
	timestamp: 1,
	richText,
	content: [{ type: "text" as const, text: "Transcribe" }, sent],
};

/** The recordings the draft's audio chips stand for, in reading order. */
function chips(composer: Composer): (AudioContent | undefined)[] {
	return composer
		.richText()
		.flatMap(part => (typeof part !== "string" && part.type === "audio" ? [composer.pendingAudios[part.n - 1]] : []));
}

test("a queued message returns to the editor with its recording, ahead of the one in the draft", () => {
	const composer = new Composer({ text: "" });
	composer.attachAudio(typed);
	const ctx = {
		composer,
		session: { clearQueue: () => ({ steering: [toRestoredQueuedMessage(message)], followUp: [] }) },
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		updatePendingMessagesDisplay: () => {},
		showStatus: () => {},
	} as unknown as InteractiveModeContext;
	expect(new InputController(ctx).restoreQueuedMessagesToEditor()).toBe(1);
	expect(chips(composer)).toEqual([sent, typed]);
});

test("rewinding to a prompt hands its recording back", () => {
	const session = SessionManager.inMemory();
	const id = session.appendMessage(message);
	expect(userTurnForRewind(session, session.getEntry(id) as never)).toMatchObject({ audios: [sent] });
});

test("a follow-up that fails to send gives its recording back", async () => {
	const t = createInputContext({ session: { isStreaming: true } });
	t.session.prompt.mockRejectedValue(new Error("no API key"));
	t.editor.attachAudio(sent, { link: "/tmp/sent.mp3" });
	await new InputController(t.ctx).handleFollowUp();
	expect(chips(t.editor)).toEqual([sent]);
	expect(t.editor.pendingAudioLinks).toEqual(["/tmp/sent.mp3"]);
});

test("a message queued during compaction keeps its recording", async () => {
	const queueCompactionMessage = vi.fn();
	const t = createInputContext({ ctx: { queueCompactionMessage }, session: { isCompacting: true } });
	t.editor.attachAudio(sent);
	await new InputController(t.ctx).handleFollowUp();
	expect(queueCompactionMessage.mock.calls[0]?.[3]).toMatchObject({ audios: [sent] });
});

test("a restored follow-up sent after the run stopped still carries its recording", async () => {
	const t = createInputContext({ session: { isStreaming: false } });
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	t.editor.setRichText(["=> ", { type: "audio", n: 1 }, " Transcribe"], [], undefined, { audios: [sent] });
	const started = vi.spyOn(t.ctx, "startPendingSubmission");
	await t.editor.onSubmit?.(t.editor.expandedText(), t.editor.richText());
	const delivered = started.mock.calls[0]?.[0] ?? t.session.prompt.mock.calls[0]?.[1];
	expect(delivered).toMatchObject({ audios: [sent] });
});
