import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient, RpcCommandError } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const command = [process.execPath, path.join(import.meta.dir, "fixtures", "predict-prompt-rpc-agent.ts")];

describe("RPC predict_prompt", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start() {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-predict-prompt-"));
		const rpc = new RpcClient({
			command,
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		client = rpc;
		await rpc.start();
		const readCalls = async () => {
			const text = await fs.readFile(path.join(directory!, "ephemeral-calls.jsonl"), "utf8").catch(() => "");
			return text
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { minimizeEffort?: boolean; hasTools: boolean; purpose?: string });
		};
		const exists = (name: string) =>
			fs
				.access(path.join(directory!, name))
				.then(() => true)
				.catch(() => false);
		const waitForFile = async (name: string) => {
			const deadline = Date.now() + 5_000;
			while (!(await exists(name))) {
				if (Date.now() > deadline) throw new Error(`Timed out waiting for ${name}`);
				await Bun.sleep(10);
			}
		};
		return { rpc, readCalls, exists, waitForFile };
	}

	test("returns empty list on empty session without invoking ephemeral turn", async () => {
		const { rpc, readCalls } = await start();
		expect(await rpc.predictPrompt()).toEqual([]);
		expect(await readCalls()).toEqual([]);
	}, 30_000);

	test("returns single and multiple suggestions with cache-preserving options and honors skip", async () => {
		const { rpc, readCalls } = await start();
		await rpc.promptAndWait("hello");
		expect(await rpc.predictPrompt()).toEqual(["Run the test suite"]);

		const calls = await readCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ minimizeEffort: true, hasTools: false, purpose: "composer-prediction" });

		await rpc.promptAndWait("trigger-multi");
		expect(await rpc.predictPrompt({ alternatives: true })).toEqual(["First guess", "Second guess", "Third guess"]);

		await rpc.promptAndWait("trigger-skip");
		expect(await rpc.predictPrompt()).toEqual([]);
	}, 30_000);

	test("honors expectedLeafId staleness guard", async () => {
		const { rpc, readCalls } = await start();
		await rpc.promptAndWait("hello");
		const entries = await rpc.getEntries();
		expect(entries.leafId).toBeTruthy();

		expect(await rpc.predictPrompt({ expectedLeafId: "stale-leaf" })).toEqual([]);
		expect(await readCalls()).toEqual([]);

		expect(await rpc.predictPrompt({ expectedLeafId: entries.leafId! })).toEqual(["Run the test suite"]);
		expect(await readCalls()).toHaveLength(1);
	}, 30_000);

	test("supersedes an earlier slow in-flight prediction", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const first = rpc.predictPrompt();
		await waitForFile("prediction-started");
		const second = rpc.predictPrompt();
		expect(await first).toEqual([]);
		expect(await second).toEqual(["Second winner"]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("cancels an in-flight prediction immediately when a new prompt arrives", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const pending = rpc.predictPrompt();
		await waitForFile("prediction-started");
		await rpc.promptAndWait("follow up");
		expect(await pending).toEqual([]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("cancels an in-flight prediction on new_session", async () => {
		const { rpc, exists, waitForFile } = await start();
		await rpc.promptAndWait("trigger-slow");
		const pending = rpc.predictPrompt();
		await waitForFile("prediction-started");
		await rpc.newSession();
		expect(await pending).toEqual([]);
		expect(await exists("prediction-aborted")).toBe(true);
	}, 30_000);

	test("rejects invalid parameter types", async () => {
		const { rpc } = await start();
		let err: unknown;
		try {
			await rpc.predictPrompt({ alternatives: "yes" as unknown as boolean });
		} catch (caught) {
			err = caught;
		}
		expect(err).toBeInstanceOf(RpcCommandError);

		err = undefined;
		try {
			await rpc.predictPrompt({ expectedLeafId: 123 as unknown as string });
		} catch (caught) {
			err = caught;
		}
		expect(err).toBeInstanceOf(RpcCommandError);
	}, 30_000);
});
