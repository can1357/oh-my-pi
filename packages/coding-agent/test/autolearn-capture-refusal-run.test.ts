import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { judgedRule } from "./helpers/ttsr-judged-rules";

afterEach(() => vi.restoreAllMocks());

const PROXY = {
	baseUrl: "https://capture-proxy.example/v1",
	api: "openai-completions",
	auth: "none",
	models: [{ id: "flash", contextWindow: 128_000, maxTokens: 16_384 }],
};
/** Opening of the auto-learn capture prompt (`autolearn-nudge-autocontinue.md`). */
const CAPTURE_MARKER = "Automated capture turn";

function sse(delta: Record<string, unknown>, finishReason: string): Response {
	const chunk = {
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

it("stops only the auto-learn capture whose calls a gate keeps refusing", async () => {
	await using kit = new LeanSessionKit("pi-autolearn-refusals-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "capture-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
	let captureRequests = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			if (!String(init?.body ?? "").includes(CAPTURE_MARKER)) return sse({ content: "ok" }, "stop");
			const id = ++captureRequests;
			const args = { action: "delete", name: `skill-${id}` };
			const toolCall = {
				index: 0,
				id: `call-${id}`,
				type: "function",
				function: { name: "manage_skill", arguments: JSON.stringify(args) },
			};
			return sse({ tool_calls: [toolCall] }, "tool_calls");
		}),
	);
	const session = await kit.start({
		settings: Settings.isolated({
			"compaction.enabled": false,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
			"tools.approvalMode": "yolo",
			"ttsr.judge": "off",
		}),
		model: kit.modelRegistry.find("capture-proxy", "flash"),
		rules: [
			judgedRule("no-skills", {
				gate: "before",
				question: "Does it change a skill?",
				scope: ["tool:manage_skill"],
				onJudgeError: "block",
			}),
		],
	});
	const { promise: stopped, resolve } = Promise.withResolvers<Agent>();
	const abort = Agent.prototype.abort;
	vi.spyOn(Agent.prototype, "abort").mockImplementation(function (this: Agent, reason?: unknown) {
		if (String(reason).includes("The tool guard refused 3 tool calls in a row")) resolve(this);
		abort.call(this, reason);
	});
	const sessionAbort = vi.spyOn(session, "abort").mockImplementation(async options => {
		if (options?.reason) resolve(session.agent);
	});

	await session.sendUserMessage("hello");

	// The capture runs in the background after the primary turn ends.
	expect(await stopped).not.toBe(session.agent);
	expect(sessionAbort).not.toHaveBeenCalled();
	expect(captureRequests).toBe(3);
});
