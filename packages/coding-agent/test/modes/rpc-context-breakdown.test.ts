import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

it("get_context_breakdown splits the usage get_state reports, and follows the conversation", async () => {
	using dir = TempDir.createSync("omp-rpc-context-breakdown-");
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"), dir.path()],
		cwd: dir.path(),
		env: { PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
	});
	const read = async () => {
		const breakdown = await client.getContextBreakdown();
		const tokens = Object.fromEntries(breakdown.categories.map(category => [category.id, category.tokens]));
		return { breakdown, tokens };
	};
	try {
		await client.start();
		expect((await read()).tokens["user-messages"]).toBe(0);

		await client.promptAndWait("hello there");
		const { breakdown, tokens } = await read();
		const { contextUsage } = await client.getState();
		expect(breakdown.usedTokens).toBe(contextUsage!.tokens);
		expect(breakdown.contextWindow).toBe(contextUsage!.contextWindow);
		expect(breakdown.categories.reduce((sum, category) => sum + category.tokens, 0)).toBe(breakdown.usedTokens);
		expect(tokens["user-messages"]).toBeGreaterThan(0);
	} finally {
		await client.stop();
	}
}, 30_000);
