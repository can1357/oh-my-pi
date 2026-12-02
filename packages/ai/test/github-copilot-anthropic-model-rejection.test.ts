import { expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { COPILOT_GITHUB_HEADERS } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { captureFetch, copilotModel, jsonResponse } from "./helpers/tai10-copilot";

// Regression: GitHub's `model_not_supported` 400 was rerolled as fleet skew and its body replaced (#7819). It now
// takes exactly one CLI-identity retry (#11669), then surfaces GitHub's body as terminal.
it("retries a Copilot model rejection once as the Copilot CLI, then surfaces GitHub's 400 body as terminal", async () => {
	const model = copilotModel({
		id: "claude-fable-5.1",
		api: "anthropic-messages",
		headers: { ...COPILOT_GITHUB_HEADERS },
		reasoning: true,
	});
	const { fetch, requests } = captureFetch(() =>
		jsonResponse(400, {
			error: {
				message: "The requested model is not supported.",
				code: "model_not_supported",
				param: "model",
				type: "invalid_request_error",
			},
		}),
	);

	const result = await streamAnthropic(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
		{ apiKey: "ghu_test_copilot_token", fetch, providerRetryWait: async () => {} },
	).result();

	expect(requests.map(request => request.headers.get("Copilot-Integration-Id"))).toEqual([
		"copilot-chat",
		"copilot-developer-cli",
	]);
	expect(result.stopReason).toBe("error");
	expect(result.errorStatus).toBe(400);
	expect(result.errorMessage).toContain("The requested model is not supported.");
	expect(AIError.retriable(result.errorId)).toBe(false);
});
