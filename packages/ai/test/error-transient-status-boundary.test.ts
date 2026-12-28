import { expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";

it("does not retry a context overflow because the diagnostic filename contains 503", () => {
	const detail =
		'Summarization failed: 400 {"type":"error","error":{"type":"invalid_request_error",' +
		'"message":"prompt is too long: 3030000 tokens > 1000000 maximum"}}\n' +
		"raw-http-request=/home/u/.omp/logs/http-400-requests/1787022540720-3o503gxo48bvb.json";
	const id = AIError.classify(new Error(detail), "anthropic-messages");
	expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
	expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
});

it.each([
	["503 Service Unavailable", true],
	["HTTP 429 from provider", true],
	["auth-gateway 524: <none>", true],
	["auth-gateway 404: not found", false],
	["model gpt-500x rejected the request", false],
] as const)("classifies %j as transient=%s", (text, transient) => {
	const id = AIError.classify(new Error(text), "anthropic-messages");
	expect(AIError.is(id, AIError.Flag.Transient)).toBe(transient);
});
