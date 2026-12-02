import { describe, expect, it } from "bun:test";
import {
	buildGoogleGenerateContentParams,
	type GoogleSharedStreamOptions,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import { mapGoogleToolChoice } from "@oh-my-pi/pi-ai/stream";
import type { Context, ToolChoice } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const named: { mode: "ANY"; allowedFunctionNames: [string] } = { mode: "ANY", allowedFunctionNames: ["search"] };

describe("Google tool choice (F7)", () => {
	it.each([
		["required" as unknown as ToolChoice, "any"],
		[{ type: "tool", name: "search" }, named],
		[{ type: "function", name: "search" }, named],
		[{ type: "function", function: { name: "search" } }, named],
		[undefined, undefined],
	] as const)("maps %j to the Google tool choice", (choice, expected) => {
		expect(mapGoogleToolChoice(choice)).toEqual(expected);
	});

	const model = getBundledModel<"google-generative-ai">("google", "gemini-1.5-pro");
	const context: Context = {
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
		tools: [{ name: "search", description: "Search the web", parameters: { type: "object", properties: {} } }],
	};
	it.each([
		["any", { mode: "ANY" }],
		[{ mode: "ANY", allowedFunctionNames: ["search"] }, named],
		["auto", undefined],
		[undefined, undefined],
	] satisfies [GoogleSharedStreamOptions["toolChoice"], unknown][])(
		"serializes toolConfig for %j",
		(toolChoice, expected) => {
			const { config } = buildGoogleGenerateContentParams(model, context, { apiKey: "fake", toolChoice });
			expect<unknown>(config?.toolConfig).toEqual(
				expected === undefined ? undefined : { functionCallingConfig: expected },
			);
		},
	);
});
