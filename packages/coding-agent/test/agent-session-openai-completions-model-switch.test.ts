import { expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { useSessionHarness } from "./helpers/agent-session-9";

// Regression (#3260, PR #3236): a /model switch must evict
// `openai-completions:<provider>:<baseUrl>:<modelId>` provider session entries of the old
// backend, or its strict-tools disable scopes and reasoning-effort fallbacks survive forever.
const h = useSessionHarness({ deepseek: "k", moonshot: "k", cerebras: "k" });

function completionsModel(provider: string, id: string): Model {
	const model = h.registry.find(provider, id)!;
	expect(model.api).toBe("openai-completions");
	return model;
}
const keyOf = (model: Model) => `openai-completions:${model.provider}:${model.baseUrl ?? ""}:${model.id}`;

/** Start on `from` with cached provider state under `keys`, switch to `to`; returns which keys survived and which were closed. */
async function switchWith(from: Model, to: Model, keys: string[]) {
	const { session } = h.create({ model: from });
	const closes = new Map(keys.map(key => [key, vi.fn()]));
	for (const [key, close] of closes) session.providerSessionState.set(key, { close });
	await session.setModel(to);
	expect(session.model?.id).toBe(to.id);
	// A switch parks the old backend's sessions; the next model call commits it and closes them.
	await session.prompt("next");
	return {
		kept: keys.filter(key => session.providerSessionState.has(key)),
		closed: keys.filter(key => closes.get(key)!.mock.calls.length === 1),
	};
}

it("evicts every cached entry under the old provider prefix and leaves unrelated state", async () => {
	const pro = completionsModel("deepseek", "deepseek-v4-pro");
	const flash = completionsModel("deepseek", "deepseek-v4-flash");
	const unrelated = "openai-completions:other-provider:https://other.example/v1:other-model";

	const result = await switchWith(pro, completionsModel("cerebras", "llama3.1-8b"), [
		keyOf(pro),
		keyOf(flash),
		unrelated,
	]);

	expect(result).toEqual({ kept: [unrelated], closed: [keyOf(pro), keyOf(flash)] });
});

it("evicts entries whose base URL was resolved at request time", async () => {
	const moonshot = completionsModel("moonshot", "kimi-k2-thinking");
	const resolved = `openai-completions:${moonshot.provider}:https://api.moonshot.cn/v1:${moonshot.id}`;

	const result = await switchWith(moonshot, completionsModel("cerebras", "llama3.1-8b"), [resolved]);

	expect(result).toEqual({ kept: [], closed: [resolved] });
});

it("keeps cached state when switching models on the same (provider, baseUrl)", async () => {
	const pro = completionsModel("deepseek", "deepseek-v4-pro");
	const flash = completionsModel("deepseek", "deepseek-v4-flash");
	expect(pro.baseUrl).toBe(flash.baseUrl);

	expect(await switchWith(pro, flash, [keyOf(pro)])).toEqual({ kept: [keyOf(pro)], closed: [] });
});
