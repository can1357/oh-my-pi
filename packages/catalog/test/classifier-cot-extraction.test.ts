import { expect, it } from "bun:test";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

it.each<[string, Api, string, true | undefined]>([
	["anthropic", "anthropic-messages", "claude-sonnet-4-5", true],
	["amazon-bedrock", "bedrock-converse-stream", "us.anthropic.claude-opus-4-1-20250805-v1:0", true],
	["openrouter", "openai-completions", "anthropic/claude-opus-4.5", true],
	["openai", "openai-responses", "gpt-5.5", undefined],
	["gitlab-duo", "anthropic-messages", "duo-chat-opus-4-6", true],
	["gitlab-duo", "anthropic-messages", "duo-chat-sonnet-4-5", true],
	["gitlab-duo", "anthropic-messages", "duo-chat-haiku-4-5", true],
	["gitlab-duo", "openai-responses", "duo-chat-gpt-5-codex", undefined],
])("classifierCotExtraction for %s/%s/%s is %p", (provider, api, id, expected) => {
	expect(resolveModelPolicy(spec(api, provider, id, { reasoning: true })).catalog.classifierCotExtraction).toBe(
		expected,
	);
});

it.each<[string, boolean]>([
	["anthropic/claude-fable-5.2", false],
	["anthropic/claude-opus-5.5", false],
	["anthropic/claude-sonnet-4.6", false],
	["openai/gpt-5", true],
	["deepseek/deepseek-v4-pro", true],
])("OpenRouter requiresReasoningContentForToolCalls for %s is %p", (id, expected) => {
	const policy = resolveModelPolicy(spec("openrouter", "openrouter", id, { reasoning: true }));
	expect(policy.compat.requiresReasoningContentForToolCalls).toBe(expected);
});
