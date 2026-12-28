import { expect, it } from "bun:test";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogleVertex } from "@oh-my-pi/pi-ai/providers/google-vertex";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { sseResponse } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";

const context = { messages: [userMessage("hi", 1)] };
const base = { id: "gemini-3-flash", reasoning: true };
const gemini = testModel({
	...base,
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
});
const vertex = testModel({ ...base, api: "google-vertex", provider: "google-vertex" });

function capture() {
	const wire: { headers?: Headers; body?: { serviceTier?: string; generationConfig?: { thinkingConfig?: unknown } } } =
		{};
	const fetch: FetchImpl = async (_url, init) => {
		wire.headers = new Headers(init?.headers);
		wire.body = JSON.parse(String(init?.body));
		return sseResponse([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]);
	};
	return { fetch, wire };
}

it.each([
	["Gemini", "priority", "priority", null],
	["Gemini", undefined, undefined, null],
	["Vertex", "priority", undefined, "priority"],
	["Vertex", "flex", undefined, null],
] as const)(
	"encodes %s service tier %s in the documented location only",
	async (api, serviceTier, expectedBody, expectedHeader) => {
		const { fetch, wire } = capture();
		const options = { apiKey: "k", fetch, serviceTier };
		await (
			api === "Vertex" ? streamGoogleVertex(vertex, context, options) : streamGoogle(gemini, context, options)
		).result();
		expect(wire.body?.serviceTier).toBe(expectedBody);
		expect(wire.headers?.get("X-Vertex-AI-LLM-Shared-Request-Type")).toBe(expectedHeader);
	},
);

it("keeps high thinking but omits summaries when requested", async () => {
	const { fetch, wire } = capture();
	await streamGoogle(gemini, context, {
		apiKey: "k",
		fetch,
		thinking: { enabled: true, level: "HIGH" },
		hideThinkingSummary: true,
	}).result();
	expect(wire.body?.generationConfig?.thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: "HIGH" });
});
