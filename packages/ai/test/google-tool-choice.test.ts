import { describe, expect, it } from "bun:test";
import {
	buildGoogleGenerateContentParams,
	type GoogleSharedStreamOptions,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import { mapGoogleToolChoice } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, ToolChoice } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { geminiModel } from "./helpers/uai7";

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

	// Vertex buffers a whole function call unless the caller opts in to streaming its arguments.
	const neon = geminiModel("google-vertex", { id: "gemini-4-neon" });
	it.each([
		["Vertex Gemini 4 without the opt-in", neon, undefined, false, undefined],
		["Vertex Gemini 4", neon, undefined, true, { streamFunctionCallArguments: true }],
		["a forced call on Vertex Gemini 4", neon, "any", true, { mode: "ANY", streamFunctionCallArguments: true }],
		["disabled calls on Vertex Gemini 4", neon, "none", true, { mode: "NONE" }],
		[
			"Vertex Gemini 3.1 Flash-Lite",
			geminiModel("google-vertex", { id: "gemini-3.1-flash-lite" }),
			undefined,
			true,
			undefined,
		],
		["Vertex Gemini 2.5", geminiModel("google-vertex", { id: "gemini-2.5-pro" }), undefined, true, undefined],
		["the Gemini API", geminiModel("google-generative-ai", { id: "gemini-4-neon" }), undefined, true, undefined],
	] satisfies [
		string,
		Model<"google-vertex" | "google-generative-ai">,
		GoogleSharedStreamOptions["toolChoice"],
		boolean,
		unknown,
	][])(
		"requests streamed function call arguments for %s as configured",
		(_name, model, toolChoice, streamFunctionCallArguments, expected) => {
			const { config } = buildGoogleGenerateContentParams(model, context, {
				apiKey: "fake",
				toolChoice,
				streamFunctionCallArguments,
			});
			expect<unknown>(config?.toolConfig).toEqual(
				expected === undefined ? undefined : { functionCallingConfig: expected },
			);
		},
	);
});
