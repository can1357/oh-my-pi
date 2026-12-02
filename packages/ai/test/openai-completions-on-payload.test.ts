// Regression: openai-completions ignored the onPayload replacement return value, so
// before_provider_request hooks could never transform the body sent upstream.
import { describe, expect, it } from "bun:test";
import { deltaStream, gpt4oMini, runStream, userContext } from "./helpers/tai8";

const replaced = [{ role: "user", content: "replacement" }];

describe("openai-completions onPayload replacement", () => {
	it.each([
		["async", async (payload: unknown) => ({ ...(payload as object), messages: replaced })],
		["sync", (payload: unknown) => ({ ...(payload as object), messages: replaced })],
	])(
		"sends a %s onPayload replacement body",
		async (_kind, onPayload) => {
			const { result, fetch } = await runStream(
				gpt4oMini,
				userContext("Say hello"),
				[deltaStream([{ content: "ok" }])],
				{
					onPayload,
				},
			);

			expect(result.stopReason).toBe("stop");
			expect(fetch.bodies[0]?.messages).toEqual(replaced);
		},
		10_000,
	);

	it("keeps the original body when onPayload returns undefined", async () => {
		const { fetch } = await runStream(gpt4oMini, userContext("Say hello"), [deltaStream([{ content: "ok" }])], {
			onPayload: async () => undefined,
		});

		expect(JSON.stringify(fetch.bodies[0]?.messages)).toContain("Say hello");
	}, 10_000);
});
