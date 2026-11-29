import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as nameGenerator from "@oh-my-pi/pi-coding-agent/task/name-generator";
import type { VibeCli } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

/** Spawn one worker and capture the ExecutorOptions the vibe path hands the executor. */
async function spawnAndCaptureOptions(cli: VibeCli, settings: Settings, name?: string): Promise<ExecutorOptions> {
	const captured = Promise.withResolvers<ExecutorOptions>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		captured.resolve(options);
		return finishedVibeRun(options);
	});

	const registry = VibeSessionRegistry.global();
	await registry.spawn(vibeParent(new AsyncJobManager({ onJobComplete: () => {} }), { settings }), {
		cli,
		name,
		prompt: "work",
	});
	return captured.promise;
}

describe("vibe worker spawn options", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it.each([
		["good", "task", "anthropic/sonnet", undefined],
		["fast", "smol", "fast/hy3", undefined],
		["good", "task", "anthropic/sonnet", "openai-codex/sol"],
	] as const)(
		"preserves the %s worker's routing role unless a concrete override replaces it (%s)",
		async (cli, role, model, override) => {
			const options = await spawnAndCaptureOptions(
				cli,
				Settings.isolated({
					modelRoles: { default: "anthropic/opus", [role]: model },
					...(override && { "task.agentModelOverrides": { task: override } }),
				}),
			);
			expect(options.modelOverride).toEqual([override ?? model]);
			expect(options.modelRole).toBe(override ? undefined : role);
		},
	);

	it("restricts the first spawn to the worker agent's account pool, as revival does", async () => {
		// Without it a worker runs unrestricted until it is parked and revived.
		const options = await spawnAndCaptureOptions(
			"good",
			Settings.isolated({
				modelRoles: { default: "anthropic/opus", task: "anthropic/sonnet" },
				"task.agentAccountPools": {
					task: { anthropic: ["email:a@example.com|org:org-a"] },
					sonic: { anthropic: [] },
				},
			}),
		);

		expect(options.oauthAccountPools).toEqual({ anthropic: ["email:a@example.com|org:org-a"] });
	});

	it.each([
		["../My Worker!", "MyWorker"],
		["!!!", "GeneratedWorker"],
	])("sanitizes a custom worker name (%s), falling back when empty", async (name, id) => {
		vi.spyOn(nameGenerator, "generateTaskName").mockReturnValue("GeneratedWorker");
		expect((await spawnAndCaptureOptions("good", Settings.isolated(), name)).id).toBe(id);
	});
});
