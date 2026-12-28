/**
 * Contract: a guest prompt that arrives while the host agent is streaming is
 * steered AND becomes visible as a queued message. The host sends the guest text
 * as `queueChipText` on the queued custom message; the session derives
 * `queuedMessageCount` from the agent-core queue for host and guest UI state.
 */
import { afterEach, expect, it } from "bun:test";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

interface CapturedPrompt {
	details?: { from?: string; typedRequest?: string | true };
	options?: { streamingBehavior?: string; queueChipText?: string };
}

it("registers the steer as a queued message and reports it to guests via state", async () => {
	installInMemoryRelay();
	const { ctx } = hostFixture();
	const prompts: CapturedPrompt[] = [];
	// A host whose agent is mid-turn; queued steers count toward `queuedMessageCount`.
	Object.defineProperties(ctx.session, {
		isStreaming: { value: true },
		queuedMessageCount: { get: () => prompts.filter(prompt => prompt.options?.queueChipText).length },
	});
	Object.assign(ctx, { updatePendingMessagesDisplay: () => {} });
	ctx.session.promptCustomMessage = async (message, options) => {
		prompts.push({ details: message.details as CapturedPrompt["details"], options });
		return true;
	};
	const guest = (await startHost(ctx)).join("writer", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

	guest.socket.send({ t: "prompt", text: "steer the host" });
	await waitFor(() => prompts.length > 0, "the host never prompted the session");
	expect(prompts).toEqual([
		{
			details: { from: "writer", typedRequest: true },
			options: { streamingBehavior: "steer", queueChipText: "steer the host" },
		},
	]);
	// The queued steer must reach guests through state.queuedMessageCount — that
	// field drives the web composer's "queued ×N" badge.
	await waitFor(
		() => guest.frames.some(frame => frame.t === "state" && frame.state.queuedMessageCount === 1),
		"guests never saw the queued steer",
	);
});
