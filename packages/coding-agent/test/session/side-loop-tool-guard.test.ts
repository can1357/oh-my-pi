import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

afterEach(() => vi.restoreAllMocks());

const PROXY = {
	baseUrl: "https://side-proxy.example/v1",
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

function startKit() {
	return new LeanSessionKit("pi-side-loop-guard-", {
		registry: (authStorage, modelsPath) => {
			fs.writeFileSync(modelsPath, Bun.YAML.stringify({ providers: { "side-proxy": PROXY } }));
			return new ModelRegistry(authStorage, modelsPath);
		},
	});
}

/** A judge that refuses every call, and a model that keeps making `name` calls in requests holding `marker`. */
function refuseCalls(marker: string, name: string, args: (id: number) => object) {
	vi.spyOn(judgment, "resolveJudge").mockReturnValue({
		judge: async () => ({
			answers: {
				risk: { type: "choice", choice: "destroys_data", probabilities: { destroys_data: 1 }, confidence: 1 },
				asked: { type: "noul", noul: 0 },
			},
		}),
	} as unknown as judgment.ChainJudge);
	const requests = { side: 0 };
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((_input, init) => {
			if (!String(init?.body ?? "").includes(marker)) return sse({ content: "ok" }, "stop");
			const id = ++requests.side;
			const call = { name, arguments: JSON.stringify(args(id)) };
			return sse({ tool_calls: [{ index: 0, id: `call-${id}`, type: "function", function: call }] }, "tool_calls");
		}),
	);
	return requests;
}

const guarded = { "compaction.enabled": false, "tools.guard.enabled": true, "tools.approvalMode": "yolo" } as const;

it("stops only the auto-learn capture whose calls the guard keeps refusing", async () => {
	await using kit = startKit();
	const requests = refuseCalls(CAPTURE_MARKER, "manage_skill", id => ({ action: "delete", name: `skill-${id}` }));
	const session = await kit.start({
		settings: Settings.isolated({
			...guarded,
			"autolearn.enabled": true,
			"autolearn.autoContinue": true,
			"autolearn.minToolCalls": 0,
		}),
		model: kit.modelRegistry.find("side-proxy", "flash"),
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
	expect(requests.side).toBe(3);
});

it("stops only the side turn whose reads the guard keeps refusing, and says why", async () => {
	await using kit = startKit();
	const requests = refuseCalls("What does the page say?", "read", id => ({ path: `https://example.test/${id}` }));
	const session = await kit.start({
		settings: Settings.isolated(guarded),
		model: kit.modelRegistry.find("side-proxy", "flash"),
	});
	const sessionAbort = vi.spyOn(session, "abort");

	const turn = session.runEphemeralTurn({ promptText: "What does the page say?", readTools: { names: ["read"] } });

	await expect(turn).rejects.toThrow("The tool guard refused 3 tool calls in a row");
	expect(sessionAbort).not.toHaveBeenCalled();
	expect(requests.side).toBe(3);
});
