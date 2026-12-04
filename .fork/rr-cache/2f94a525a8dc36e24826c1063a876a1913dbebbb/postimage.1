import { afterAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// An explicit `toolNames` whitelist would drop force-included tools from the active set, so the SDK must
// re-activate them (mirroring the `yield` invariant), or guidance points at a tool the model cannot call.
describe("createAgentSession force-included tool activation", () => {
	const kit = new LeanSessionKit("@pi-autolearn-active-");
	afterAll(() => kit[Symbol.asyncDispose]());

	it.each<{
		name: string;
		settings: Record<string, unknown>;
		options: Partial<CreateAgentSessionOptions>;
		active: string[];
		inactive?: string[];
	}>([
		{
			name: "activates autolearn_manage_skill in a restricted auto-learn session",
			settings: { "autolearn.enabled": true },
			options: { toolNames: ["read"] },
			active: ["read", "autolearn_manage_skill"],
		},
		{
			name: "omits autolearn_manage_skill from a restricted session when auto-learn is off",
			settings: {},
			options: { toolNames: ["read"] },
			active: ["read"],
			inactive: ["autolearn_manage_skill"],
		},
		{
			name: "activates checkpoint with an explicit rewind",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["rewind"], requireYieldTool: true },
			active: ["checkpoint", "rewind"],
		},
		{
			name: "activates rewind with an explicit checkpoint in a restricted session",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["checkpoint"], requireYieldTool: true, restrictToolNames: true },
			active: ["checkpoint", "rewind"],
		},
	])("$name", async ({ settings, options, active, inactive = [] }) => {
		const names = (await kit.start({ settings: Settings.isolated(settings), ...options })).getActiveToolNames();
		for (const name of active) expect(names).toContain(name);
		for (const name of inactive) expect(names).not.toContain(name);
	});

	it("initializes the selected memory backend before an auto-learn session can run", async () => {
		const session = await kit.start({
			settings: Settings.isolated({
				"autolearn.enabled": true,
				"memory.backend": "hindsight",
				"hindsight.apiUrl": "http://127.0.0.1:1",
				"hindsight.mentalModelsEnabled": false,
			}),
			toolNames: ["read"],
		});
		expect(session.getHindsightSessionState()).toBeDefined();
	});
});
