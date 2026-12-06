import { expect, it } from "bun:test";
import { resolveModelPolicy } from "../src/compat/resolve";
import type { ModelSpec } from "../src/types";
import { fixtureModel } from "./helpers/ucatalog1";

const claude = "claude-opus-4.8";
const signingHosts = [
	["github-copilot", "https://api.githubcopilot.com", claude],
	["github-copilot", "https://copilot-api.ghe.example.com", claude],
	["cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com/v1/acct/gate/anthropic", claude],
	[
		"google-vertex",
		"https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict",
		"claude-sonnet-4@20250514",
	],
	[
		"custom-bedrock",
		"https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-opus-4-8-v1:0/invoke-with-response-stream",
		"anthropic.claude-opus-4-8-v1:0",
	],
	["bedrock-mantle", "https://bedrock-mantle.us-east-1.api.aws/anthropic", "anthropic.claude-opus-5-5"],
	["custom-azure", "https://my-project.inference.ai.azure.com/anthropic/v1", claude],
	["custom-azure", "https://foundry-project.services.ai.azure.com/anthropic/v1", claude],
] as const;

// A signing proxy rejects replayed unsigned thinking with a 400 (#2851).
it.each(signingHosts)("requires signatures on %s at %s without treating it as official", (provider, baseUrl, id) => {
	const { compat } = resolveModelPolicy(fixtureModel(id, "anthropic-messages", provider, { baseUrl }));
	expect(compat).toMatchObject({ replayUnsignedThinking: false, signingEndpoint: true, officialEndpoint: false });
});

it.each([
	["custom", "https://llm.example.com/anthropic", claude],
	["my-proxy", "http://localhost:6655/anthropic", "anthropic--claude-4.6-opus"],
	["cf-anthropic", "https://opencode.cloudflare.dev/anthropic", "cf-anthropic/claude-opus-4-8"],
	["umans", "https://api.code.umans.ai/anthropic", "glm-5.2"],
	["minimax", "https://api.minimax.io/anthropic", "minimax-m2"],
	["minimax-cn", "https://api.minimaxi.com/anthropic", "minimax-m2"],
])("retains unsigned thinking on %s at %s (#2005)", (provider, baseUrl, id) => {
	expect(
		resolveModelPolicy(fixtureModel(id, "anthropic-messages", provider, { baseUrl })).compat.replayUnsignedThinking,
	).toBe(true);
});

it("keeps an unsigned replay that models.yml sets beside a declared signing endpoint", () => {
	const spec = fixtureModel(claude, "anthropic-messages", "custom", {
		compat: { signingEndpoint: true, replayUnsignedThinking: true },
	});
	expect(resolveModelPolicy(spec).compat.replayUnsignedThinking).toBe(true);
});

const exceptions: Partial<ModelSpec<"anthropic-messages">>[] = [
	{ provider: "anthropic", baseUrl: "https://api.anthropic.com" },
	{ reasoning: false },
	{ compat: { replayUnsignedThinking: false } },
	// models.yml declares a proxy the URL does not identify as signing (#21933).
	{ compat: { signingEndpoint: true } },
];
it.each(exceptions)(
	"omits unsigned replay for official, non-reasoning, declared signing or opt-out (%p)",
	overrides => {
		const { compat } = resolveModelPolicy(fixtureModel(claude, "anthropic-messages", "custom", overrides));
		expect(compat.replayUnsignedThinking).toBe(false);
		expect(compat.officialEndpoint).toBe(overrides.provider === "anthropic");
	},
);
