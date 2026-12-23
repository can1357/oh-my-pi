import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts, disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions, disposeKernelSessionsByOwner } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { formatEvalStateContext } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";

afterEach(async () => {
	await Promise.all([disposeAllKernelSessions(), disposeAllVmContexts()]);
});

describe("eval state across a session switch", () => {
	// AgentSession keeps one ToolSession across /new and /resume; only the eval session id it returns changes.
	it.each([
		{ language: "py", label: "Python", release: disposeKernelSessionsByOwner },
		{ language: "js", label: "JavaScript", release: disposeVmContextsByOwner },
	] as const)(
		"reports a $label runtime released after leaving its session as dead on return",
		async ({ language, label, release }) => {
			const ownerId = `switch-owner-${language}`;
			let evalSessionId = `switch-first-${language}`;
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getEvalSessionId: () => evalSessionId,
				getEvalKernelOwnerId: () => ownerId,
			};
			await new EvalTool(session).execute("call-define", { language, code: "ranked = 1", timeout: 60 });
			expect(formatEvalStateContext(session)).toContain(`- ${label}: alive; generation=1`);

			evalSessionId = `switch-second-${language}`;
			await release(ownerId);
			expect(formatEvalStateContext(session)).toBeUndefined();

			evalSessionId = `switch-first-${language}`;
			expect(formatEvalStateContext(session)).toContain(`- ${label}: dead; state is unavailable; generation=1`);
		},
		60_000,
	);
});
