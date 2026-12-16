import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A client over the scripted RPC agent; `defaultOn` lists the modes the fixture's settings turn on. */
function clientFor(directory: string, defaultOn: string[] = []): RpcClient {
	return new RpcClient({
		command: [
			process.execPath,
			path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"),
			directory,
			defaultOn.join(","),
		],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
}

it("get_state reports an advisor that settings turn on by default, and follows /advisor off", async () => {
	using dir = TempDir.createSync("omp-rpc-advisor-state-");
	const client = clientFor(dir.path(), ["advisor"]);
	try {
		await client.start();
		const on = await client.getState();
		expect(on.advisorEnabled).toBe(true);
		expect(on.advisors).toMatchObject([{ status: "running" }]);
		// Only provider and id: transport fields such as credential headers stay off the wire.
		expect(on.advisors[0]?.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });

		await client.promptAndWait("/advisor off");
		expect(await client.getState()).toMatchObject({ advisorEnabled: false, advisors: [] });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports no advisor when settings leave it off", async () => {
	using dir = TempDir.createSync("omp-rpc-advisor-state-off-");
	const client = clientFor(dir.path());
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ advisorEnabled: false, advisors: [] });
	} finally {
		await client.stop();
	}
}, 30_000);
