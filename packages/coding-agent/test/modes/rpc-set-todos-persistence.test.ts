import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

it("restores RPC todo edits and explicit clears after reloading the session", async () => {
	using dir = TempDir.createSync("@omp-rpc-todos-");
	const directory = dir.path();
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"), directory],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		await client.promptAndWait("seed");
		const { sessionFile } = await client.getState();
		if (!sessionFile) throw new Error("expected a persisted session file");
		const phases: TodoPhase[] = [{ name: "Plan", tasks: [{ content: "Review changes", status: "pending" }] }];

		await client.setTodos(phases);
		await client.switchSession({ sessionPath: sessionFile });
		expect((await client.getState()).todoPhases).toEqual(phases);

		await client.setTodos([]);
		await client.switchSession({ sessionPath: sessionFile });
		expect((await client.getState()).todoPhases).toEqual([]);
	} finally {
		await client.stop();
	}
}, 30_000);
