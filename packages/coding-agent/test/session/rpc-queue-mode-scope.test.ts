import { beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { applyRpcQueueModeCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgFollowUpMode, cfgInterruptMode, cfgSteeringMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "../helpers/agent-session-9";

// #11555: RPC queue-mode commands (`persist: false`) configure only the calling session, never config.yml or the
// shared Settings later sessions initialize from; the default (settings panel, SDK callers) still persists.
describe("AgentSession queue-mode controls", () => {
	const harness = useSessionHarness();
	let settings: Settings;
	let session: AgentSession;
	const configFile = () => Bun.file(harness.dir.join("config.yml"));

	beforeEach(async () => {
		const agentDir = harness.dir.path();
		settings = await Settings.loadIsolated({ agentDir, cwd: agentDir });
		session = harness.create({ settings }).session;
	});

	it("applies RPC queue-mode commands to the live agent only, without touching Settings", async () => {
		applyRpcQueueModeCommand(session, { type: "set_steering_mode", mode: "all" });
		applyRpcQueueModeCommand(session, { type: "set_follow_up_mode", mode: "all" });
		applyRpcQueueModeCommand(session, { type: "set_interrupt_mode", mode: "wait" });
		await settings.flush();

		expect([session.steeringMode, session.followUpMode, session.interruptMode]).toEqual(["all", "all", "wait"]);
		const settingsModes = [cfgSteeringMode, cfgFollowUpMode, cfgInterruptMode].map(cfg => cfg.get(settings));
		expect(settingsModes).toEqual(["one-at-a-time", "one-at-a-time", "immediate"]);
		expect(settings.getGlobalSettings()).toEqual({});
		expect(await configFile().exists()).toBe(false);
	});

	it("persists to global config.yml by default (settings panel and existing callers)", async () => {
		session.setSteeringMode("all");
		session.setFollowUpMode("all");
		session.setInterruptMode("wait");
		await settings.flush();

		expect(settings.getGlobalSettings()).toMatchObject({
			steeringMode: "all",
			followUpMode: "all",
			interruptMode: "wait",
		});
		const onDisk = await configFile().text();
		for (const line of ["steeringMode: all", "followUpMode: all", "interruptMode: wait"]) {
			expect(onDisk).toContain(line);
		}
	});
});
