import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { hostContext, joinWelcomed, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { useSettingsSandbox } from "../helpers/tcodingagen35-settings";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const box = useSettingsSandbox();

beforeEach(installInMemoryRelay);

afterEach(async () => {
	try {
		await runDeferred();
		await disposeTestSessions();
	} finally {
		uninstallInMemoryRelay();
	}
});

it("tells guests when the active preset changes, even if no effective setting does", async () => {
	await Bun.write(box.configPath, "modelPresets:\n  alpha:\n    modelRoles: {}\n");
	const settings = await Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir });
	const { session } = createTestSession({ settings });
	const host = await startHost(hostContext({ settings, session, sessionManager: session.sessionManager }));
	const presets: unknown[] = [];
	await joinWelcomed(host.link, {
		name: "guest",
		onFrame: (frame: CollabFrame) => {
			if (frame.t === "welcome" || frame.t === "state") presets.push(frame.state.modelPresets);
		},
	});
	expect(presets.at(-1)).toEqual({ names: ["alpha"], active: null });

	session.setModelPreset({ preset: "alpha" });
	await until(
		() => Bun.deepEquals(presets.at(-1), { names: ["alpha"], active: "alpha" }),
		"no state after the switch",
	);

	// The project entry shadows the global preset whole and is invalid, but merges to the same effective settings.
	await Bun.write(path.join(box.cwd, ".omp", "config.yml"), "modelPresets:\n  alpha: {}\n");
	await settings.reloadFromDisk();
	await until(() => Bun.deepEquals(presets.at(-1), { names: ["alpha"], active: null }), "no state after the reload");
});
