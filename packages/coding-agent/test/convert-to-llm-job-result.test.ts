import { expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { replayPrompt } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { toolCall, toolResult } from "./helpers/tcodingagen25";
import {
	ASYNC_RESULT_MESSAGE_TYPE,
	buildAsyncResultBatchMessage,
} from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { buildAsyncNotifyBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";

it("retains the failure code that triggered a diagnosis ahead of bulk file reads", () => {
	const completion = buildAsyncResultBatchMessage([
		{ jobId: "test-42", result: "E_TEST_721".padEnd(5000, "."), job: undefined, durationMs: 100, epoch: 0 },
	]);
	if (!completion) throw new Error("Expected the test failure to be delivered");
	const history: AgentMessage[] = [
		{ role: "user", content: "When test-42 fails, diagnose its error code.", timestamp: 0 },
		completion,
	];
	for (let i = 0; i < 8; i++) {
		const id = `log-${i}`;
		history.push(toolCall(id, "read", { path: id }), toolResult(id, "read", `Output ${i}`.padEnd(18_250, ".")));
	}
	const sent = replayPrompt(convertToLlm(history)).flatMap(block => (block.type === "text" ? [block.text] : []));
	expect(sent.some(text => text.includes("E_TEST_721"))).toBe(true);
	expect(sent.some(text => text.startsWith("Output 7"))).toBe(true);
});

it("keeps the job identity, preview, standing rule and user instructions under output pressure", () => {
	const completion = buildAsyncResultBatchMessage([
		{ jobId: "compile", result: "old log".repeat(1600), job: undefined, durationMs: 100, epoch: 0 },
	]);
	const notice = buildAsyncNotifyBatchMessage([
		{
			id: "scan",
			type: "bash",
			command: "scan",
			pattern: "match",
			running: () => true,
			lines: ["matched".repeat(1600)],
			omitted: 0,
			stopped: false,
		},
	]);
	if (!completion || !notice) throw new Error("Expected delivery of the background job and its notification");
	const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
	const preview: CustomMessage = {
		...completion,
		content: [{ type: "text", text: "Job preview-37".padEnd(11_000, "x") }, image],
	};
	const request = "Compare the previews.".padEnd(145_000, " ");
	const sent = replayPrompt(
		convertToLlm([
			{ ...notice, customType: "advisor", content: "Keep the API stable." },
			{ ...notice, customType: ASYNC_NOTIFY_MESSAGE_TYPE, attribution: "user", content: "No network." },
			{ ...completion, customType: ASYNC_RESULT_MESSAGE_TYPE, attribution: "user", content: "No writes." },
			completion,
			notice,
			{ ...notice, customType: LAUNCH_COMPLETION_MESSAGE_TYPE, content: "old service".repeat(1000) },
			preview,
			{ role: "user", content: request, timestamp: 0 },
		]),
	);
	const texts = sent.flatMap(block => (block.type === "text" ? [block.text] : []));
	expect(texts).toContain("Keep the API stable.");
	expect(texts).toContain("No network.");
	expect(texts).toContain("No writes.");
	expect(texts.some(text => text.includes("compile"))).toBe(true);
	expect(texts.some(text => text.includes("Job preview-37"))).toBe(false);
	expect(sent).toContainEqual(image);
	expect(texts.at(-1)).toBe(request);
	expect(texts.some(text => /old log|matchedmatched|old service/.test(text))).toBe(false);
});
