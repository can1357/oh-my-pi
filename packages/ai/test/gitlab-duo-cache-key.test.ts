import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { type Api, Effort, type Context, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import {
	clearGitLabDuoDirectAccessCache,
	getGitLabDuoModels,
	streamGitLabDuo,
} from "@oh-my-pi/pi-ai/providers/gitlab-duo";
import * as registerBuiltins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveGitLabDuoModelIdentity } from "@oh-my-pi/pi-catalog/provider-models";

const context: Context = {
	systemPrompt: ["You are helpful."],
	messages: [{ role: "user", content: "Reply OK", timestamp: 0 }],
	tools: [],
};

afterEach(() => {
	clearGitLabDuoDirectAccessCache();
	mock.restore();
});

function duoModel(alias: string) {
	const model = getGitLabDuoModels().find(candidate => candidate.id === alias);
	if (!model) throw new Error(`GitLab Duo model ${alias} is missing`);
	return model;
}

/** Duo alias, the transport the catalog routes it to, and the API that transport speaks. */
type Route = readonly [string, "streamAnthropic" | "streamOpenAICompletions" | "streamOpenAIResponses", Api];
const ANTHROPIC: Route = ["duo-chat-sonnet-4-5", "streamAnthropic", "anthropic-messages"];
const COMPLETIONS: Route = ["duo-chat-gpt-5-1", "streamOpenAICompletions", "openai-completions"];
const RESPONSES: Route = ["duo-chat-gpt-5-codex", "streamOpenAIResponses", "openai-responses"];

/**
 * Streams the route's alias against a stubbed direct-access endpoint and returns the options the selected
 * transport received; the default payload hook throws so no proxy request is made.
 */
async function dispatch([alias, transport, api]: Route, options: SimpleStreamOptions = {}) {
	const spy = spyOn(registerBuiltins, transport);
	await streamGitLabDuo(duoModel(alias), context, {
		apiKey: "gitlab-token",
		fetch: async input => {
			if (String(input).includes("/direct_access"))
				return Response.json({ token: "direct-access-token", headers: {} });
			throw new Error("the payload hook should stop the proxy request before fetch");
		},
		onPayload: () => {
			throw new Error("stop after dispatch capture");
		},
		...options,
	}).result();
	expect(spy).toHaveBeenCalledTimes(1);
	const [model, , streamOptions] = spy.mock.calls[0] ?? [];
	spy.mockRestore();
	// The selected transport receives the catalog's upstream model id, not the Duo alias.
	expect(model).toMatchObject({ id: resolveGitLabDuoModelIdentity(alias)?.upstreamModelId, api });
	return streamOptions;
}

describe("GitLab Duo catalog mapping", () => {
	it("builds the complete alias roster from canonical metadata and KDL routes", () => {
		const expectedUpstreamIds: Readonly<Record<string, string>> = {
			"duo-chat-opus-4-6": "claude-opus-4-6",
			"duo-chat-sonnet-4-6": "claude-sonnet-4-6",
			"duo-chat-opus-4-5": "claude-opus-4-5-20251101",
			"duo-chat-sonnet-4-5": "claude-sonnet-4-5-20250929",
			"duo-chat-haiku-4-5": "claude-haiku-4-5-20251001",
			"duo-chat-gpt-5-1": "gpt-5.1-2025-11-13",
			"duo-chat-gpt-5-2": "gpt-5.2-2025-12-11",
			"duo-chat-gpt-5-mini": "gpt-5-mini-2025-08-07",
			"duo-chat-gpt-5-codex": "gpt-5-codex",
			"duo-chat-gpt-5-2-codex": "gpt-5.2-codex",
		};
		expect(getGitLabDuoModels()).toHaveLength(10);

		for (const alias in expectedUpstreamIds) {
			const model = duoModel(alias);
			const identity = resolveGitLabDuoModelIdentity(alias);
			expect(identity?.upstreamModelId).toBe(expectedUpstreamIds[alias]);
			if (!identity) continue;
			const reference = getBundledModel(identity.referenceProvider, identity.referenceModelId);
			expect(apiRouteFor("gitlab-duo", alias)?.api).toBe(model.api);
			expect(model).toMatchObject({
				reasoning: reference.reasoning,
				input: reference.input,
				cost: reference.cost,
				contextWindow: reference.contextWindow,
				maxTokens: reference.maxTokens,
			});
		}
	});
});

describe("GitLab Duo reasoning-off dispatch", () => {
	it("honors disableReasoning for capped Anthropic-routed requests", async () => {
		// Budget-mode thinking is the case that raises `max_tokens` from a
		// thinking budget, so the cap assertion has to run on this route.
		let payload: unknown;
		const controller = new AbortController();
		await dispatch(ANTHROPIC, {
			maxTokens: 32,
			reasoning: Effort.Medium,
			disableReasoning: true,
			signal: controller.signal,
			onPayload: captured => {
				payload = captured;
				controller.abort();
				return undefined;
			},
		});
		expect(payload).toMatchObject({ max_tokens: 32, thinking: { type: "disabled" } });
	});

	it.each([
		[COMPLETIONS, { disableReasoning: true }, { disableReasoning: true }],
		// forceReasoningOff has no completions-native field; the wrapper folds it.
		[COMPLETIONS, { forceReasoningOff: true }, { disableReasoning: true }],
		[
			RESPONSES,
			{ disableReasoning: true, forceReasoningOff: true },
			{ disableReasoning: true, forceReasoningOff: true },
		],
	])("forwards reasoning-off flags via %p (%o)", async (route, flags, expected) => {
		const streamOptions = await dispatch(route, { reasoning: Effort.Medium, ...flags });
		expect(streamOptions).toMatchObject({ reasoning: Effort.Medium, ...expected });
	});
});

describe("GitLab Duo prompt cache affinity", () => {
	it("forwards explicit cache affinity and disabled Responses chaining to the proxy", async () => {
		const cacheKey = "gitlab-duo-cache-key";
		let payload: unknown;
		const streamOptions = await dispatch(RESPONSES, {
			promptCacheKey: cacheKey,
			statefulResponses: false,
			onPayload: body => {
				payload = body;
				throw new Error("stop after payload capture");
			},
		});
		expect(streamOptions).toMatchObject({ promptCacheKey: cacheKey, statefulResponses: false });
		expect(payload).toMatchObject({ prompt_cache_key: cacheKey });
	});
});
