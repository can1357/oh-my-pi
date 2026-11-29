import { expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { Context, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, toolResult } from "./helpers/tai8";
import { geminiModel, userMessage } from "./helpers/uai7";

const direct = geminiModel("google-generative-ai", { id: "gemini-3.5-flash", input: ["text", "image"] });
const vertex = geminiModel("google-vertex", { id: "gemini-3.5-flash", input: ["text", "image"] });
const legacy = geminiModel("google-generative-ai", { id: "gemini-2.5-flash", input: ["text", "image"] });
const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });

function history(calls: ToolCall[], results: ToolResultMessage[]): Context {
	return {
		messages: [
			userMessage("Call the tool", 1000),
			assistantMessage(calls, {
				api: "google-generative-ai",
				provider: "google",
				model: "gemini-2.5-flash",
				timestamp: 2000,
			}),
			...results,
		],
	};
}

const lookup: ToolCall = {
	type: "toolCall",
	id: "call_12345_abc",
	name: "actual_tool_name",
	arguments: { query: "pi" },
};

it.each([
	["GenerateContent", direct, lookup.id],
	["Vertex", vertex, undefined],
] as const)(
	"matches response names to the emitted %s function call and sends only supported IDs",
	(_route, model, id) => {
		const contents = convertMessages(
			model,
			history([lookup], [toolResult(lookup.id, "result", { toolName: "stale_tool_name" })]),
		);
		const parts = contents.flatMap(turn => turn.parts ?? []);
		const call = parts.find(p => p.functionCall)?.functionCall;
		const reply = parts.find(p => p.functionResponse)?.functionResponse;
		expect(call?.name).toBe("actual_tool_name");
		expect(reply?.name).toBe("actual_tool_name");
		expect(call?.id).toBe(id);
		expect(reply?.id).toBe(id);
	},
);

it("keeps multimodal tool output inside Gemini 3 functionResponse parts", () => {
	const result = toolResult(lookup.id, "result", { toolName: lookup.name });
	result.content.push(image("base64-image-data"));
	const contents = convertMessages(direct, history([lookup], [result]));
	const reply = contents.flatMap(turn => turn.parts ?? []).find(part => part.functionResponse)?.functionResponse;
	expect(reply?.parts).toEqual([{ inlineData: { mimeType: "image/png", data: "base64-image-data" } }]);
});

function parallelHistory(name: string, output: (label: string) => ToolResultMessage["content"]): Context {
	const calls: ToolCall[] = ["a", "b"].map(label => ({
		type: "toolCall",
		id: `call_${label}`,
		name,
		arguments: { path: `/${label}` },
	}));
	const results = ["b", "a"].map((label, index) =>
		toolResult(`call_${label}`, "", { toolName: name, content: output(label), timestamp: 3000 + index }),
	);
	return history(calls, results);
}

it.each([
	["Gemini 2.5", legacy],
	["Vertex", vertex],
	["Gemini 3.5", direct],
] as const)("sends same-name %s results in call order", (_route, model) => {
	const contents = convertMessages(
		model,
		parallelHistory("read", label => [{ type: "text", text: `${label} body` }]),
	);
	const responses = contents.filter(turn => turn.parts?.some(part => part.functionResponse));
	expect(responses).toHaveLength(1);
	expect(responses[0]?.parts?.map(part => part.functionResponse?.response)).toEqual([
		{ output: "a body" },
		{ output: "b body" },
	]);
});

it("orders buffered Gemini < 3 tool-result images by call order", () => {
	const contents = convertMessages(
		legacy,
		parallelHistory("shot", label => [image(`image-${label}`)]),
	);
	const images = contents.flatMap(turn =>
		(turn.parts ?? []).flatMap(part => (part.inlineData ? [part.inlineData.data] : [])),
	);
	expect(images).toEqual(["image-a", "image-b"]);
});
