import { expect, test } from "bun:test";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";

test("manual RPC compaction opens and closes its own progress events on success and skip", async () => {
	using dir = TempDir.createSync("@omp-rpc-progress-");
	const rpc = new RpcClient({
		command: [process.execPath, `${import.meta.dir}/fixtures/progress-events-rpc-agent.ts`],
		cwd: dir.path(),
		env: { PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
	});
	const events: AgentSessionEvent[] = [];
	rpc.onSessionEvent(event => {
		if (event.type.includes("_compaction_")) events.push(event);
	});
	try {
		await rpc.start();
		await rpc.promptAndWait("first turn");
		await rpc.promptAndWait("second turn");
		events.length = 0;
		const result = await rpc.compact();
		expect(result.summary).toBe("compacted by the test hook");
		expect(events).toEqual([
			{ type: "manual_compaction_start" },
			{ type: "manual_compaction_end", aborted: false, result },
		]);

		events.length = 0;
		await expect(rpc.compact()).rejects.toThrow("Already compacted");
		expect(events).toEqual([
			{ type: "manual_compaction_start" },
			{ type: "manual_compaction_end", aborted: false, skipped: true, errorMessage: "Already compacted" },
		]);
	} finally {
		await rpc.stop();
	}
}, 60_000);
