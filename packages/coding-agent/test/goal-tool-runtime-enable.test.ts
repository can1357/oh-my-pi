import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGoalEnabled } from "@oh-my-pi/pi-coding-agent/goals/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";

it.each([[true], [false]])("enables the goal tool at startup or after launch (#9444; startup: %s)", async atStartup => {
	const state = beginSettingsTest();
	try {
		await using kit = new LeanSessionKit("@omp-goal-", { keys: ["anthropic"] });
		const settings = await Settings.init({ inMemory: true, cwd: kit.dir.path() });
		cfgGoalEnabled.set(settings, atStartup);
		const session = await kit.start({ settings, model: getBundledModel("anthropic", "claude-sonnet-4-5") });
		if (!atStartup) cfgGoalEnabled.set(settings, true);

		const tools = session.getEnabledToolNames().filter(name => name !== "goal");
		const goalState = await session.goalRuntime.createGoal({ objective: "test goal" });
		await session.setActiveToolsByName([...tools, "goal"]);
		session.setGoalModeState(goalState);

		expect(session.getEnabledToolNames()).toContain("goal");
		const goal = session.agent.state.tools.find(tool => tool.name === "goal");
		if (!goal) throw new Error("Goal missing as a top-level tool with bash active");
		const result = await goal.execute("goal-status", { op: "get" });
		expect(result.isError ?? false).toBe(false);
		expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining("test goal") });
	} finally {
		restoreSettingsTestState(state);
	}
});
