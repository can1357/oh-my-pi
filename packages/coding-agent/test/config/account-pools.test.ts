import { describe, expect, it } from "bun:test";
import { validateAgentAccountPools } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTaskAgentAccountPools } from "@oh-my-pi/pi-coding-agent/task/settings";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("task.agentAccountPools", () => {
	it("keeps an empty provider list as a deny-all pool and lets null clear an agent", () => {
		expect(validateAgentAccountPools(null)).toEqual({});
		const reviewer = { anthropic: ["email:a@example.com|org:org-a"], "openai-codex": [] };
		expect(validateAgentAccountPools({ reviewer, cleared: null })).toEqual({ reviewer });
	});

	it.each<[unknown, string]>([
		["reviewer", ""],
		[[], ""],
		[{ reviewer: ["email:a@example.com"] }, ".reviewer"],
		[{ reviewer: { anthropic: "email:a@example.com" } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: null } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [""] } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [" email:a@example.com"] } }, ".reviewer.anthropic"],
		[{ reviewer: { anthropic: [42] } }, ".reviewer.anthropic"],
	])("rejects malformed pool %j instead of widening the agent to all accounts", (value, at) => {
		expect(() => validateAgentAccountPools(value)).toThrow(`Invalid task.agentAccountPools${at}:`);
	});

	it("fails settings load on a malformed pool", async () => {
		const overrides = { "task.agentAccountPools": { reviewer: { anthropic: "email:a@example.com" } } };
		await expect(Settings.loadIsolated({ inMemory: true, overrides })).rejects.toThrow(
			"Invalid task.agentAccountPools.reviewer.anthropic:",
		);
	});

	it("keeps an agent named __proto__ restricted across settings layers", async () => {
		// YAML parses `__proto__` as an own key; layer merging and validation must keep it one.
		const tempDir = TempDir.createSync("@pi-account-pools-");
		try {
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, "task:\n  agentAccountPools:\n    __proto__:\n      anthropic: []\n");
			const settings = await Settings.loadIsolated({
				inMemory: true,
				configFiles: [overlay],
				overrides: { "task.agentAccountPools": { reviewer: { anthropic: [] } } },
			});
			const pools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(settings));
			expect(Object.getOwnPropertyDescriptor(pools, "__proto__")?.value).toEqual({ anthropic: [] });
			expect(pools.reviewer).toEqual({ anthropic: [] });
		} finally {
			tempDir.removeSync();
		}
	});
});
