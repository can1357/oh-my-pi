import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { DiscoveryResult } from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { createInputContext } from "./helpers/tcodingagen16";

function agent(name: string, mode: "primary" | "subagent"): AgentDefinition {
	return { name, description: name, systemPrompt: "", source: "user", mode } as AgentDefinition;
}

/** Let the controller's fire-and-forget discovery settle (mocked, so microtasks only). */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Controller with its key handlers installed; agent discovery answers `agents`. */
async function setup(agents: AgentDefinition[]) {
	const result: DiscoveryResult = { agents, projectAgentsDir: null };
	spyOn(taskDiscovery, "discoverAgents").mockResolvedValue(result);
	const t = createInputContext({ session: { settings: Settings.isolated() } });
	const controller = new InputController(t.ctx);
	const cycle = spyOn(controller, "cyclePersona").mockResolvedValue(undefined);
	controller.setupKeyHandlers();
	await settle();
	return { ...t, controller, cycle };
}

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("persona cycle keys", () => {
	it("cycles forward on Tab and backward on Ctrl+Tab while the composer is empty", async () => {
		const t = await setup([agent("build", "primary"), agent("plan", "primary")]);
		expect(t.input.press(t.ctx, "tab")).toBe("composer");
		expect(t.cycle).toHaveBeenLastCalledWith(1);
		expect(t.input.press(t.ctx, "ctrl+tab")).toBe("composer");
		expect(t.cycle).toHaveBeenLastCalledWith(-1);
	});

	it("leaves Tab to completion once the composer holds text", async () => {
		const t = await setup([agent("build", "primary")]);
		t.editor.setText("hello");
		t.input.press(t.ctx, "tab");
		t.input.press(t.ctx, "ctrl+tab");
		expect(t.cycle).not.toHaveBeenCalled();
	});

	it("lets Tab fall through once discovery finds no primary agent", async () => {
		const t = await setup([agent("helper", "subagent")]);
		t.input.press(t.ctx, "tab");
		t.input.press(t.ctx, "ctrl+tab");
		expect(t.cycle).not.toHaveBeenCalled();
	});

	it("keeps Shift+Tab on the thinking-level cycle", async () => {
		const t = await setup([agent("build", "primary")]);
		const thinking = spyOn(t.controller, "cycleThinkingFromComposer").mockImplementation(() => {});
		t.input.press(t.ctx, "shift+tab");
		expect(thinking).toHaveBeenCalledTimes(1);
		expect(t.cycle).not.toHaveBeenCalled();
	});
});
