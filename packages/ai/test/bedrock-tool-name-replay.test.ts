import { expect, it } from "bun:test";
import type { Context, ToolCall } from "@oh-my-pi/pi-ai/types";
import { bedrockTestModel } from "./helpers/bedrock-stream";
import { assistant } from "./helpers/tai7";
import { toolResult } from "./helpers/tai8";
import { bedrockRequest } from "./helpers/uai4";

it("replays only Bedrock-valid tool names and their paired results", async () => {
	const cases = [
		["call_colon", "ns.tool:v1", false],
		["call_url", "proc://*", false],
		["call_long", "t".repeat(65), false],
		["call_limit", "t".repeat(64), true],
		["call_read", "read", true],
	] as const;
	const calls = cases.map(([id, name]): ToolCall => ({ type: "toolCall", id, name, arguments: {} }));
	const context: Context = {
		messages: [
			{ role: "user", content: "Read a.txt", timestamp: 1 },
			assistant(calls, {
				api: "google-generative-ai",
				provider: "google",
				model: "gemini-2.5-pro",
				stopReason: "toolUse",
				timestamp: 2,
			}),
			...cases.map(([id, name, valid]) =>
				toolResult(id, valid ? "file contents" : "tool not found", {
					toolName: name,
					isError: !valid,
					timestamp: 3,
				}),
			),
			{ role: "user", content: "Continue", timestamp: 4 },
		],
	};
	const payload = await bedrockRequest<{ messages: unknown[] }>(bedrockTestModel(), context);
	const valid = cases.filter(([, , valid]) => valid);
	expect(payload.messages.slice(0, 3)).toMatchObject([
		{ role: "user", content: [{ text: "Read a.txt" }] },
		{ role: "assistant", content: valid.map(([toolUseId, name]) => ({ toolUse: { name, toolUseId } })) },
		{ role: "user", content: valid.map(([toolUseId]) => ({ toolResult: { toolUseId, status: "success" } })) },
	]);
});
