import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { reachesBudgetedHost, reachesOfficialEndpoint } from "../src/providers/anthropic-state";
describe("reachesBudgetedHost", () => {
	it("follows reachesOfficialEndpoint for every other provider", () => {
		const opus = getBundledModel("anthropic", "claude-opus-5-5");
		const proxied = buildModel({ ...toModelSpec(opus), baseUrl: "https://proxy.example/v1" });
		const openrouter = getBundledModel("openrouter", "anthropic/claude-opus-5.5");
		for (const model of [opus, proxied, openrouter]) {
			expect(reachesBudgetedHost(model)).toBe(reachesOfficialEndpoint(model));
		}
		expect(reachesBudgetedHost(opus)).toBe(true);
		expect(reachesBudgetedHost(proxied)).toBe(false);
	});

	it("treats MiniMax bundled endpoints and the api.minimax.cn alias as official budgeted hosts", () => {
		const intl = getBundledModel("minimax", "MiniMax-M4");
		const cn = getBundledModel("minimax-cn", "MiniMax-M4");
		const cnCode = getBundledModel("minimax-code-cn", "MiniMax-M4");
		expect(reachesBudgetedHost(intl)).toBe(true);
		expect(reachesBudgetedHost(cn)).toBe(true);
		expect(reachesBudgetedHost(buildModel({ ...toModelSpec(cn), baseUrl: "https://api.minimax.cn/anthropic" }))).toBe(
			true,
		);
		expect(
			reachesBudgetedHost(buildModel({ ...toModelSpec(cnCode), baseUrl: "https://api.minimax.cn/anthropic" })),
		).toBe(true);
		expect(
			reachesBudgetedHost(buildModel({ ...toModelSpec(intl), baseUrl: "https://minimax-proxy.example/anthropic" })),
		).toBe(false);
	});
});
