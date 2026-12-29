/**
 * A slash command paints the typed text optimistically; its canonical user message carries the
 * expanded prompt, so `message_start` replaces the row instead of confirming it. The request can
 * already have mounted its reply view by then, and the replacement must still land above it (#23910).
 */
import { expect, it } from "bun:test";
import { useModeHarness } from "./helpers/tcodingagen19";
import { assistantMessage } from "./helpers/ucodingagen14";

const h = useModeHarness();

it("draws an expanded slash-command prompt above the reply already pending for it (#23910)", async () => {
	const { mode, model, session } = h;
	const { eventController } = mode;
	const transcript = mode.shell.transcript;
	transcript.clear();
	eventController.watchRequests(session);

	mode.startPendingSubmission({ text: "/tr" });
	session.requests.begin(model);
	// Let the queued request-start handler mount the reply view.
	await eventController.runSerialized(async () => {});
	expect(transcript.blocks()).toHaveLength(2);

	const prompt = {
		role: "user" as const,
		content: [{ type: "text" as const, text: "Translate the attached text.\nKeep the formatting." }],
		attribution: "user" as const,
		timestamp: Date.now(),
	};
	await eventController.handleEvent({ type: "message_start", message: prompt });
	await eventController.handleEvent({ type: "message_start", message: assistantMessage([]) });

	const promptBlock = mode.transcriptBlocks.get(prompt);
	const replyBlock = mode.streaming?.block;
	const order = transcript
		.blocks()
		.map(block => (block === promptBlock ? "prompt" : block === replyBlock ? "reply" : "other"));
	expect(order).toEqual(["prompt", "reply"]);
});
