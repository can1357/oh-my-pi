import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A client over the scripted RPC agent; `defaultOn` names the modes its settings turn on. */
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

it("get_state reports modes that settings turn on by default, and follows the slash commands that turn them off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-");
	const client = clientFor(dir.path(), ["extended-context", "computer", "stt"]);
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({
			extendedContextEnabled: true,
			computerActive: true,
			dictationAvailable: true,
		});

		for (const command of ["/extended-context off", "/computer off"]) {
			await client.promptAndWait(command);
		}
		expect(await client.getState()).toMatchObject({ extendedContextEnabled: false, computerActive: false });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports dictation as unavailable offline when no dictation model matches the session provider", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-stt-offline-");
	const client = clientFor(dir.path(), ["stt", "offline"]);
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ dictationAvailable: false });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports dictation as available offline when a dictation model matches the session provider", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-stt-offline-match-");
	const client = clientFor(dir.path(), ["stt", "offline", "stt-session-model"]);
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ dictationAvailable: true });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports where the session compacts, and nothing once automatic compaction is turned off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-compaction-");
	const client = clientFor(dir.path(), ["compaction"]);
	try {
		await client.start();
		expect((await client.getState()).compactionBoundaries).toEqual({
			thresholdPercent: 50,
			speculationPercent: 43.75,
		});

		await client.setAutoCompaction(false);
		expect((await client.getState()).compactionBoundaries).toBeNull();
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports no preparation point when background compaction is off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-compaction-sync-");
	const client = clientFor(dir.path(), ["compaction", "compaction-sync"]);
	try {
		await client.start();
		expect((await client.getState()).compactionBoundaries).toEqual({
			thresholdPercent: 50,
			speculationPercent: null,
		});
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports no compaction positions when no compaction method is configured", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-compaction-no-method-");
	const client = clientFor(dir.path(), ["compaction", "compaction-no-method"]);
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ autoCompactionEnabled: false, compactionBoundaries: null });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports no compaction positions when the configured method cannot run on the model", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-compaction-unusable-");
	const client = clientFor(dir.path(), ["compaction", "compaction-images", "text-only"]);
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({ autoCompactionEnabled: true, compactionBoundaries: null });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports every mode off when settings leave them off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-off-");
	const client = clientFor(dir.path());
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({
			extendedContextEnabled: false,
			computerActive: false,
			dictationAvailable: false,
		});
	} finally {
		await client.stop();
	}
}, 30_000);
