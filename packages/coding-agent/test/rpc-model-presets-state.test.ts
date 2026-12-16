import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const PRESETS = ["alpha", "bravo", "team"];

describe("RPC model presets state", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(): Promise<RpcClient> {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-model-presets-"));
		await fs.mkdir(path.join(directory, ".omp"), { recursive: true });
		await Bun.write(
			path.join(directory, ".omp", "config.yml"),
			`modelPresets:\n  team:\n    modelRoles:\n      default: anthropic/claude-sonnet-4-5\n    defaultThinkingLevel: high\n`,
		);
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "model-presets-rpc-agent.ts")],
			cwd: directory,
			env: { PI_NO_TITLE: "1" },
		});
		await client.start();
		return client;
	}

	test("get_state reports saved presets and the active one, and a switch updates it", async () => {
		const rpc = await start();
		expect((await rpc.getState()).modelPresets).toEqual({ names: PRESETS, active: null });

		await rpc.promptAndWait("/modelpreset switch alpha");
		expect((await rpc.getState()).modelPresets).toEqual({ names: PRESETS, active: "alpha" });

		await rpc.promptAndWait("/modelpreset clear");
		expect((await rpc.getState()).modelPresets).toEqual({ names: PRESETS, active: null });
	}, 30_000);

	test("get_state reflects a saved preset and a deleted preset changing names and active", async () => {
		const rpc = await start();
		await rpc.promptAndWait("/modelpreset save delta");
		expect((await rpc.getState()).modelPresets).toEqual({
			names: ["alpha", "bravo", "delta", "team"],
			active: "delta",
		});

		await rpc.promptAndWait("/modelpreset delete delta");
		expect((await rpc.getState()).modelPresets).toEqual({ names: PRESETS, active: null });
	}, 30_000);
});
