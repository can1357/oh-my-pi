import { expect, it } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createModeHarness } from "./helpers/tcodingagen19";

const partialReply = "The artifact passed validation.";
const completedReply = "The artifact is ready for review.";
const restartFailure = {
	content: [{ type: "toolCall", id: "interrupted-read", name: "read", arguments: { path: "task.md" } }],
	stopReason: "error",
	errorMessage:
		'Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusServiceRestart and reason = "")',
} satisfies MockResponse;

const tlsFrameReadFailure = {
	content: [{ type: "toolCall", id: "interrupted-read", name: "read", arguments: { path: "task.md" } }],
	stopReason: "error",
	errorMessage:
		"ChatGPT: connection lost mid-reply (codex websocket: failed to get reader: failed to read frame header: local error: tls: bad record MAC)",
} satisfies MockResponse;

const cases = [
	{
		name: "pauses an armed loop after a terminal provider error instead of duplicating its @file attachment",
		retryEnabled: false,
		responses: [
			{
				content: [],
				stopReason: "error",
				errorMessage: "This request would exceed your account's rate limit. Please try again later.",
			},
		],
	},
	{
		name: "resumes a Codex reply interrupted by EOF and submits the next loop iteration",
		retryEnabled: true,
		expectedRecovery: "text",
		responses: [
			{
				content: [partialReply],
				stopReason: "error",
				errorMessage: "Codex: connection lost mid-reply (unexpected EOF)",
			},
			{ content: [completedReply] },
		],
	},
	{
		name: "keeps a streamed tool call paired with its result across a Codex restart and advances Loop",
		retryEnabled: true,
		expectedRecovery: "tool",
		responses: [restartFailure, { content: [completedReply] }],
	},
	{
		name: "keeps a streamed tool call paired with its result across a ChatGPT TLS frame read drop and advances Loop",
		retryEnabled: true,
		expectedRecovery: "tool",
		responses: [tlsFrameReadFailure, { content: [completedReply] }],
	},
	{
		name: "pauses Loop on a Codex restart when auto-retry is disabled",
		retryEnabled: false,
		responses: [restartFailure],
	},
	{
		name: "pauses Loop after the Codex restart exhausts the retry budget",
		retryEnabled: true,
		responses: [restartFailure, { ...restartFailure, content: [] }],
	},
] satisfies {
	name: string;
	retryEnabled: boolean;
	expectedRecovery?: "text" | "tool";
	responses: MockResponse[];
}[];

it.each(cases)("$name", async ({ retryEnabled, expectedRecovery, responses }) => {
	const model = createMockModel({ responses });
	const { mode, session, dir, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		session: () => ({
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": retryEnabled,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 1,
				"todo.enabled": false,
			}),
		}),
	});
	try {
		await mode.init({ suppressWelcomeIntro: true });
		await Bun.write(path.join(dir, "task.md"), "Implement the task.\n");
		await mode.handleLoopCommand();
		mode.setLoopPrompt("@task.md");
		await session.prompt("@task.md");
		await session.waitForIdle();

		const recovered = expectedRecovery !== undefined;
		expect(model.calls).toHaveLength(responses.length);
		if (recovered) {
			const submitted = await withTimeout(
				mode.getUserInput(),
				2_000,
				new Error("Loop did not submit the next iteration"),
			);
			expect(submitted.text).toBe("@task.md");
		} else {
			expect(mode.loopPrompt).toBeUndefined();
		}
		expect(mode.loopModePaused).toBe(!recovered);
		if (expectedRecovery === "text") {
			const previousReply = model.calls[1]?.context.messages.findLast(message => message.role === "assistant");
			expect(previousReply?.content).toContainEqual(expect.objectContaining({ type: "text", text: partialReply }));
		} else if (expectedRecovery === "tool") {
			expect(model.calls[1]?.context.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolCallId: "interrupted-read", isError: true }),
			);
		}
		if (recovered) {
			const recoveredReply = session.getLastAssistantMessage();
			expect(recoveredReply?.content).toContainEqual(
				expect.objectContaining({ type: "text", text: completedReply }),
			);
		}
		const mentions = session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "message" && entry.message.role === "fileMention");
		expect(mentions).toHaveLength(1);
	} finally {
		mode.disableLoopMode();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await h.dispose();
	}
});
