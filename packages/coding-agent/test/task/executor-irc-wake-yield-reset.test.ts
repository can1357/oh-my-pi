import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createSessionDefaults } from "../helpers/session-defaults";

const wakeAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

describe("IRC wake turn yield reset", () => {
	it("re-arms the data-less terminal yield guard at the start of an autonomous wake turn", async () => {
		// Autonomous IRC wake turns drive the same kept-alive yield tool through this observer. A prior
		// run's incremental sections must not let a later data-less {type:"result"} finalize stale state.
		const toolSession: ToolSession = {
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			outputSchema: {},
		};
		const yieldTool = new YieldTool(toolSession);
		let observer: ((records: unknown[]) => ((error?: unknown) => void | Promise<void>) | undefined) | undefined;
		const session = {
			...createSessionDefaults(),
			getToolByName: (name: string) => (name === "yield" ? yieldTool : undefined),
			subscribe: () => () => {},
			setIrcWakeTurnObserver: (obs: typeof observer) => {
				observer = obs;
			},
			trackIrcReply: () => {},
		} as unknown as AgentSession;

		attachIrcWakeTurnMonitor(session, { id: "wake-1", agent: wakeAgent, outputSchema: {} });
		if (!observer) throw new Error("wake-turn observer was not registered");

		// A prior run's incremental section makes a data-less terminal yield valid.
		await yieldTool.execute("prior-section", { type: ["findings"], data: "one finding" } as never);
		const finalized = await yieldTool.execute("prior-final", { type: "result" } as never);
		expect(finalized.details).toMatchObject({ status: "success", type: "result" });

		// Starting the wake turn must clear the submitted-sections state.
		observer([{ role: "user", content: "wake up" }]);

		await expect(yieldTool.execute("wake-empty", { type: "result" } as never)).rejects.toThrow(/none were submitted/);
	});
});
