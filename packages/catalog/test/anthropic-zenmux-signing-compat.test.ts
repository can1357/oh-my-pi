import { expect, it } from "bun:test";
import { resolveModelPolicy } from "../src/compat/resolve";
import { fixtureModel } from "./helpers/ucatalog1";

const proxy = "https://zenmux.ai/api/anthropic";
it.each([
	["zenmux", proxy, "anthropic/claude-sonnet-5"],
	["zenmux", proxy, "anthropic/claude-sonnet-5-free"],
	["zenmux", "https://mirror.example.com/zenmux/anthropic", "anthropic/claude-sonnet-5"],
	["custom", proxy, "anthropic/claude-sonnet-5"],
])("treats %s at %s as a signing proxy, not an official endpoint (#4192)", (provider, baseUrl, id) => {
	const { compat } = resolveModelPolicy(fixtureModel(id, "anthropic-messages", provider, { baseUrl }));
	expect(compat.replayUnsignedThinking).toBe(false);
	expect(compat.officialEndpoint).toBe(false);
});
