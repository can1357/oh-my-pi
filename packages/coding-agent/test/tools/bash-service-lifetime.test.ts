import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgLaunchPersist } from "@oh-my-pi/pi-coding-agent/tools/settings";

it("tells the model whether named services outlive the session, following launch.persist", () => {
	const settings = Settings.isolated({ "launch.enabled": true });
	const tool = new BashTool({
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		settings,
	} as unknown as ToolSession);

	// Interactive default: the broker stops session services once the last omp process exits.
	const sessionScoped = tool.description;
	expect(sessionScoped).toContain("Services stop when the last omp session in this project exits");
	expect(sessionScoped).toContain("write `persist` to `proc://<name>/mode`");
	expect(sessionScoped).toContain("nohup cmd > /tmp/x.log 2>&1 &");

	// Print, RPC and ACP hosts turn it on: services run until stopped.
	cfgLaunchPersist.override(settings, true);
	const persistent = tool.description;
	expect(persistent).toContain("Services keep running after this session ends, until stopped.");
	expect(persistent).not.toContain("proc://<name>/mode");
	expect(persistent).not.toContain("nohup cmd");
});
