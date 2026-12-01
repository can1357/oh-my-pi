import { expect, it, spyOn } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ResponsesWebSocketConnection } from "../src/providers/responses-websocket-connection";
import { withOfficialVendorEndpoints } from "./helpers";
import { chatSse, recordingFetch, responsesSse } from "./helpers/tai12";
import { userMessage } from "./helpers/uai7";

withOfficialVendorEndpoints();

const context = { messages: [userMessage("Say hello")] };
const apiKey = "test-key";

it("routes Chat Completions requests through the custom fetch", async () => {
	const model = {
		...getBundledModel<"openai-completions">("openai", "gpt-4o-mini"),
		api: "openai-completions",
	} as const;
	const { urls, fetch } = recordingFetch(() => chatSse("hi"));
	const result = await streamOpenAICompletions(model, context, { apiKey, fetch }).result();
	expect(result.stopReason).toBe("stop");
	expect(urls).toEqual(["https://api.openai.com/v1/chat/completions"]);
});

it("uses custom fetch for Responses without opening a WebSocket", async () => {
	const model = getBundledModel<"openai-responses">("openai", "gpt-5-mini");
	const { urls, fetch } = recordingFetch(() => responsesSse("hi"));
	const connect = spyOn(ResponsesWebSocketConnection.prototype, "connect").mockImplementation(() => {
		throw new Error("A custom fetch without WS opt-in must not open a socket");
	});
	try {
		const result = await streamOpenAIResponses(model, context, { apiKey, fetch }).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "hi" }));
		expect(urls).toEqual(["https://api.openai.com/v1/responses"]);
		expect(connect).not.toHaveBeenCalled();
	} finally {
		connect.mockRestore();
	}
});
