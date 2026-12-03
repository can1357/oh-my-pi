import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";

const HOST_ID = "019ea530-5e55-7000-8000-00000000b001";
const UNKNOWN_ID = "019ea530-5e55-7000-8000-00000000b0ff";
// The scripted replies record a mock model the registry cannot restore; switch onto the fixture's real one.
const MODEL = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

it("a host names sessions with its own ids and switches between them by id", async () => {
	using dir = TempDir.createSync("@omp-rpc-session-ids-");
	const directory = dir.path();
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"), directory],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		await client.promptAndWait("first");
		const first = await client.getState();

		expect((await client.newSession({ sessionId: HOST_ID })).cancelled).toBe(false);
		await client.promptAndWait("second");
		const named = await client.getState();
		expect(named.sessionId).toBe(HOST_ID);

		expect((await client.switchSession({ sessionId: first.sessionId }, MODEL)).cancelled).toBe(false);
		expect(await client.getState()).toMatchObject({ sessionId: first.sessionId, sessionFile: first.sessionFile });

		expect((await client.switchSession({ sessionId: HOST_ID }, MODEL)).cancelled).toBe(false);
		expect(await client.getState()).toMatchObject({ sessionId: HOST_ID, sessionFile: named.sessionFile });

		expect(await rejectionOf(client.switchSession({ sessionId: UNKNOWN_ID }))).toMatchObject({
			message: `Session "${UNKNOWN_ID}" not found`,
		});
		expect(
			await rejectionOf(client.switchSession({ sessionPath: first.sessionFile!, sessionId: first.sessionId })),
		).toMatchObject({ message: "Give sessionPath or sessionId, not both" });
		expect((await client.getState()).sessionFile).toBe(named.sessionFile);
	} finally {
		await client.stop();
	}
}, 30_000);
