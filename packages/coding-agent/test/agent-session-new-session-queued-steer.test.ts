import { expect, it } from "bun:test";
import { useSessionHarness } from "./helpers/agent-session-9";

const OLD_USER = "OLD_SESSION_USER_SENTINEL";
const OLD_ASSISTANT = "OLD_SESSION_ASSISTANT_SENTINEL";
const HIDDEN_TOOL_COMMAND = "HIDDEN_TOOL_COMMAND_STEER_SENTINEL";
const LATE_OUTPUT = "LATE_OUTPUT_FROM_OLD_CONTINUE";
const h = useSessionHarness();

it("newSession() does not start an old-context turn from a queued hidden steer", async () => {
	const secondCallStarted = Promise.withResolvers<void>();
	const releaseSecondCall = Promise.withResolvers<void>();
	let secondRequest = "";
	let providerCalls = 0;
	const { session, agent } = h.create({
		mock: {
			handler: async context => {
				if (++providerCalls === 1) return { content: [OLD_ASSISTANT], stopReason: "stop" };
				// Stale turn: snapshot the request and hold the stream open so newSession() completes first.
				secondRequest = JSON.stringify(context.messages);
				secondCallStarted.resolve();
				await releaseSecondCall.promise;
				return { content: [LATE_OUTPUT], stopReason: "stop" };
			},
		},
	});
	await session.prompt(OLD_USER);
	await agent.waitForIdle();
	agent.steer({
		role: "custom",
		customType: "tool-command-mount-notice",
		content: HIDDEN_TOOL_COMMAND,
		display: false,
		timestamp: Date.now(),
	});
	expect(agent.hasQueuedMessages()).toBe(true);

	const newSessionDone = session.newSession();
	const raced = await Promise.race([
		secondCallStarted.promise.then(() => "second-started"),
		newSessionDone.then(() => "new-resolved"),
	]);
	await newSessionDone;
	expect(agent.hasQueuedMessages()).toBe(false);
	releaseSecondCall.resolve();
	await agent.waitForIdle();

	expect(raced).toBe("new-resolved");
	expect(providerCalls).toBe(1);
	expect(secondRequest).toBe("");
	const branch = JSON.stringify(agent.state.messages);
	for (const sentinel of [OLD_USER, OLD_ASSISTANT, HIDDEN_TOOL_COMMAND, LATE_OUTPUT])
		expect(branch).not.toContain(sentinel);
});
