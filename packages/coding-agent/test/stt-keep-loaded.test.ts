/**
 * `stt.keepLoaded` end to end against a real isolated daemon: a config-file setting resolves into the session's
 * settings, the speech unit opens kept (persistent, survive none) and switches live when the setting turns off, and
 * a newer client replaces an idle kept unit spawned by an older build.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { daemonBuildId } from "../src/daemon/build";
import { daemonClient } from "../src/daemon/client";
import {
	SPEECH_INFO_METHOD,
	SPEECH_MODULE_KIND,
	speechUnitKey,
	speechUnitParams,
} from "../src/daemon/modules/speech-frames";
import { GLOBAL_SCOPE } from "../src/daemon/protocol";
import { SttClient, STT_WORKER_ARG } from "../src/stt/asr-client";
import { cfgSttEnabled, cfgSttKeepLoaded } from "../src/stt/settings";
import { tinyWorkerEnv } from "../src/tiny/title-client";
import { resolveWorkerSpawnCmd } from "../src/subprocess/worker-client";
import { IsolatedDaemon, isAlive, waitFor } from "./fixtures/daemon-harness";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

describe("stt.keepLoaded reaches the daemon speech unit", () => {
	let state: SettingsTestState | undefined;
	let daemon: IsolatedDaemon | undefined;
	let client: SttClient | undefined;
	let tempDir: string | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-keep-e2e-"));
		// An empty agent dir: the worker runs in isolation and has no cached model.
		process.env.PI_CODING_AGENT_DIR = path.join(tempDir, "agent");
	});

	afterEach(async () => {
		await client?.terminate();
		client = undefined;
		await daemon?.dispose();
		daemon = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	it("opens the speech unit kept from the session's config-file setting and switches it live when the setting turns off", async () => {
		const dir = tempDir!;
		const config = path.join(dir, "config.yml");
		await Bun.write(config, "stt:\n  enabled: true\n  keepLoaded: true\n");
		const sessionSettings = await Settings.init({
			inMemory: true,
			agentDir: path.join(dir, "agent"),
			cwd: dir,
			configFiles: [config],
		});
		expect(cfgSttEnabled.get(sessionSettings)).toBe(true);
		expect(cfgSttKeepLoaded.get(sessionSettings)).toBe(true);

		daemon = await IsolatedDaemon.create();
		client = new SttClient();
		client.syncKeepLoaded(cfgSttKeepLoaded.get(sessionSettings));
		// Any request opens the unit; ping waits for the worker to answer.
		await client.ping(30_000);

		const daemonLink = await daemonClient();
		const unitOf = async () => {
			const { units } = await daemonLink.request({ op: "list", kind: "speech" });
			return units.find(unit => unit.state === "ready");
		};
		const kept = await waitFor(unitOf, "speech unit ready");
		expect(kept.policy).toMatchObject({ hold: "persist", survive: "none" });

		cfgSttKeepLoaded.override(sessionSettings, false);
		expect(cfgSttKeepLoaded.get(sessionSettings)).toBe(false);
		client.syncKeepLoaded(cfgSttKeepLoaded.get(sessionSettings));
		const released = await waitFor(async () => {
			const unit = await unitOf();
			return unit?.policy.hold === "leases" ? unit : undefined;
		}, "speech unit to follow keepLoaded off");
		expect(released.policy).toMatchObject({ hold: "leases", survive: "none" });
		expect(released.pids).toEqual(kept.pids);
	}, 90_000);

	it("replaces an idle kept unit spawned by an older build with a worker of this build", async () => {
		daemon = await IsolatedDaemon.create();
		const daemonLink = await daemonClient();
		const env = tinyWorkerEnv();
		const key = speechUnitKey("stt", env);
		const command = resolveWorkerSpawnCmd(STT_WORKER_ARG);
		const old = await daemonLink.open({
			kind: SPEECH_MODULE_KIND,
			scope: GLOBAL_SCOPE,
			key,
			params: speechUnitParams(command, env, os.homedir(), true, "1.0.0+1"),
		});
		daemon.track(...old.unit.pids);
		await daemonLink.release(old.lease!);
		expect(old.unit.policy).toMatchObject({ hold: "persist", survive: "none" });

		client = new SttClient();
		client.syncKeepLoaded(true);
		await client.ping(30_000);

		const live = await waitFor(async () => {
			const { units } = await daemonLink.request({ op: "list", kind: "speech" });
			return units.find(unit => unit.key === key && unit.state === "ready" && unit.id !== old.unit.id);
		}, "a fresh speech unit");
		expect(live.pids).not.toEqual(old.unit.pids);
		expect(live.policy).toMatchObject({ hold: "persist", survive: "none" });
		await waitFor(() => (isAlive(old.unit.pids[0]!) ? undefined : true), "the old worker to exit");
		const info = await daemonLink.call<{ build?: string }>(SPEECH_MODULE_KIND, SPEECH_INFO_METHOD, undefined, {
			unit: live.id,
		});
		expect(info.build).toBe(daemonBuildId());
	}, 90_000);
});
