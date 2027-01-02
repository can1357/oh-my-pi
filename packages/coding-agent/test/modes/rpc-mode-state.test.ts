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

it("set_sleep_prevention changes the mode get_state reports, and keeps it across session changes", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-sleep-");
	const client = clientFor(dir.path());
	try {
		await client.start();
		expect((await client.getState()).sleepPrevention).toBe("idle");

		// A turn writes the first session to disk, so it can be reopened below.
		await client.promptAndWait("hi");
		expect(await client.setSleepPrevention("off")).toBe("off");
		const first = await client.getState();
		expect(first.sleepPrevention).toBe("off");

		await client.newSession();
		const second = await client.getState();
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(second.sleepPrevention).toBe("off");

		// The scripted model cannot be restored from the session file, so the switch names a bundled one.
		await client.switchSession(
			{ sessionPath: first.sessionFile! },
			{ provider: "anthropic", modelId: "claude-sonnet-4-5" },
		);
		expect(await client.getState()).toMatchObject({ sessionId: first.sessionId, sleepPrevention: "off" });
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state follows a model preset switch", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-preset-");
	const client = clientFor(dir.path(), ["model-preset"]);
	try {
		await client.start();
		expect((await client.getState()).modelPresets).toEqual({ names: ["alpha"], active: null });

		await client.promptAndWait("/modelpreset switch alpha");
		expect((await client.getState()).modelPresets).toEqual({ names: ["alpha"], active: "alpha" });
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
