import { expect, it } from "bun:test";
import { buildGrpcRequest, type CursorOptions } from "@oh-my-pi/pi-ai/providers/cursor";
import { AgentClientMessageSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { modelFixture, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "cursor-composer-2.5",
	api: "cursor-agent",
	provider: "cursor",
	baseUrl: "https://api2.cursor.sh",
});
const context = userContext("Say hello");
const keep = async () => undefined;
const drop: CursorOptions["onPayload"] = async payload => {
	const { customSystemPrompt: _dropped, ...rest } = payload as Record<string, unknown>;
	expect(_dropped).toBe("from-options");
	return rest;
};
const replace: CursorOptions["onPayload"] = async payload => ({
	...(payload as Record<string, unknown>),
	customSystemPrompt: "from-hook",
});

it.each<[string, CursorOptions, string | undefined]>([
	["keeps the original prompt", { onPayload: keep }, undefined],
	["uses the option by default", { customSystemPrompt: "from-options", onPayload: keep }, "from-options"],
	["lets a replacement drop the option", { customSystemPrompt: "from-options", onPayload: drop }, undefined],
	["lets a replacement overwrite the option", { customSystemPrompt: "from-options", onPayload: replace }, "from-hook"],
])("Cursor onPayload %s", async (_description, options, expected) => {
	const { requestBytes } = await buildGrpcRequest(model, context, options, {
		conversationId: "conv-1",
		blobStore: new Map(),
	});
	const { message } = fromBinary(AgentClientMessageSchema, requestBytes);
	expect(message.case).toBe("runRequest");
	if (message.case !== "runRequest") throw new Error("Expected a runRequest");
	expect(message.value.customSystemPrompt).toBe(expected);
});
