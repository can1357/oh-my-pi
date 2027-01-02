/** A recording attached to a prompt comes back with it whenever the prompt returns to the editor. */
import { expect, test, vi } from "bun:test";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { Settings } from "../src/config/settings";
import { InputController } from "../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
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

test("messages queued during compaction are sent with their recordings once it ends", async () => {
	const session = {
		isStreaming: false,
		extensionRunner: undefined,
		customCommands: [],
		prompt: vi.fn(async () => true),
		followUp: vi.fn(async () => {}),
		dropQueuedMessages: () => {},
	};
	const ctx = {
		session,
		composer: new Composer({ text: "" }),
		compactionQueuedMessages: [],
		fileSlashCommands: new Set<string>(),
		isKnownSlashCommand: () => false,
		recordLocalSubmission: () => () => {},
		withLocalSubmission: <T>(_text: string, run: () => Promise<T>) => run(),
		updatePendingMessagesDisplay: () => {},
		showStatus: () => {},
		showError: () => {},
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	helpers.queueCompactionMessage("Transcribe", "followUp", undefined, { richText, audios: [sent] });
	helpers.queueCompactionMessage("Transcribe", "followUp", undefined, { richText, audios: [typed] });
	await helpers.flushCompactionQueue();
	expect(session.prompt.mock.calls).toMatchObject([["Transcribe ", { audios: [sent] }]]);
	expect(session.followUp.mock.calls).toMatchObject([["Transcribe ", undefined, { audios: [typed] }]]);
});

/** Enter on a `Transcribe` draft holding `sent`, opened with `head`. */
async function submitWithRecording(head: string, options: Parameters<typeof createInputContext>[0]) {
	const t = createInputContext(options);
	new InputController(t.ctx).setupEditorSubmitHandler();
	t.editor.setRichText([head, { type: "audio", n: 1 }], [], undefined, { audios: [sent] });
	await t.editor.onSubmit?.(t.editor.expandedText(), t.editor.richText());
	return t;
}

test("an extension command that fails gives its recording back", async () => {
	const prompt = vi.fn(async () => {
		throw new Error("command failed");
	});
	const extensionRunner = {
		getCommand: (name: string) => (name === "foo" ? {} : undefined),
		hasHandlers: () => false,
	};
	const t = await submitWithRecording("/foo Transcribe ", { session: { prompt, extensionRunner } });
	expect(prompt).toHaveBeenCalledTimes(1);
	expect(chips(t.editor)).toEqual([sent]);
});

test("a message to another agent or a tangent takes its recording along", async () => {
	const sendToAgent = vi.fn(async (..._args: unknown[]) => {});
	await submitWithRecording("agent://Peer Transcribe ", { ctx: { isAddressable: () => true, sendToAgent } });
	expect(sendToAgent.mock.calls[0]?.[4]).toEqual([sent]);

	const submitTangentMessage = vi.fn(async (..._args: unknown[]) => {});
	await submitWithRecording("Transcribe ", { ctx: { tangentFocus: "Peer", submitTangentMessage } });
	expect(submitTangentMessage.mock.calls[0]?.[3]).toEqual([sent]);
});

test("a message a viewed agent refuses gives its recording back, by Enter and as a follow-up", async () => {
	const prompt = vi.fn(async (..._args: unknown[]) => {
		throw new Error("no API key");
	});
	const viewSession = { isStreaming: true, queuedMessageCount: 0, prompt, abort: vi.fn() };
	const options = { ctx: { viewSession, focusedAgentId: "Worker" }, session: { isStreaming: true } };
	const entered = await submitWithRecording("Transcribe ", options);
	expect(chips(entered.editor)).toEqual([sent]);

	const followed = createInputContext(options);
	followed.editor.attachAudio(sent);
	await new InputController(followed.ctx).handleFollowUp();
	expect(chips(followed.editor)).toEqual([sent]);
	expect(prompt.mock.calls.map(call => call[1])).toMatchObject([
		{ streamingBehavior: "steer", audios: [sent] },
		{ streamingBehavior: "followUp", audios: [sent] },
	]);
});

test("a recording for a viewed agent steers it, not the text-only aside", async () => {
	const prompt = vi.fn(async (..._args: unknown[]) => true);
	const askBtwWhileWorking = vi.fn(async () => true);
	const viewSession = {
		isStreaming: true,
		isCompacting: false,
		prompt,
		sessionManager: { getSessionId: () => "worker" },
	};
	await submitWithRecording("Transcribe ", {
		ctx: {
			viewSession,
			focusedAgentId: "Worker",
			settings: Settings.isolated({ steeringTarget: "aside" }),
			askBtwWhileWorking,
		},
	});
	expect(askBtwWhileWorking).not.toHaveBeenCalled();
	expect(prompt.mock.calls[0]?.[1]).toMatchObject({ streamingBehavior: "steer", audios: [sent] });
});

test("stopping a viewed agent returns its queued message with the recording", async () => {
	const viewSession = {
		withdrawQueuedInput: async () => [toRestoredQueuedMessage(message)],
		abort: vi.fn(async () => {}),
	};
	const t = createInputContext({ ctx: { viewSession, focusedAgentId: "Worker", clearIdleAgentRow: () => {} } });
	await new InputController(t.ctx).stopAgent("Worker", t.ctx.viewSession);
	expect(chips(t.editor)).toEqual([sent]);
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
