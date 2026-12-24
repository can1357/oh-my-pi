import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as agentsModule from "@oh-my-pi/pi-coding-agent/task/agents";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import * as nameGenerator from "@oh-my-pi/pi-coding-agent/task/name-generator";
import type { VibeCli } from "@oh-my-pi/pi-coding-agent/tools/details/vibe";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";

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
			expect(options.modelExplicit).toBe(true);
			expect(options.modelRole).toBe(override ? undefined : role);
		},
	);

	it("marks inherited parent model selections as not explicit", async () => {
		const bundled = agentsModule.getBundledAgent("task")!;
		vi.spyOn(agentsModule, "getBundledAgent").mockReturnValue({ ...bundled, model: undefined });
		const captured = Promise.withResolvers<ExecutorOptions>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			captured.resolve(options);
			return finishedVibeRun(options);
		});
		const settings = Settings.isolated({ modelRoles: { default: "anthropic/opus" } });
		await VibeSessionRegistry.global().spawn(
			vibeParent(new AsyncJobManager({ onJobComplete: () => {} }), {
				settings,
				getActiveModelString: () => "openai/gpt-5.5",
			}),
			{ cli: "good", prompt: "work" },
		);
		const options = await captured.promise;
		expect(options.modelOverride).toEqual(["openai/gpt-5.5"]);
		expect(options.modelExplicit).toBe(false);
		expect(options.modelRole).toBeUndefined();
	});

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

	it("stores, restores, and retains workers using the parent journal's storage", async () => {
		using dir = TempDir.createSync("omp-vibe-storage-");
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const jobs = new AsyncJobManager({ onJobComplete: () => {} });
			const parent = vibeParent(jobs, {
				cwd: dir.path(),
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => manager.getSessionFile() ?? null,
				sessionManager: manager,
			});
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const childFile = path.resolve(options.artifactsDir!, `${options.id}.jsonl`);
				await options.sessionStorage?.writeText(
					childFile,
					`${JSON.stringify({ type: "session", id: options.id, cwd: dir.path() })}\n` +
						`${JSON.stringify({ type: "session_init", id: "init", systemPrompt: ["worker"] })}\n`,
				);
				AgentRegistry.global().register({
					id: options.id,
					displayName: options.id,
					kind: "sub",
					parentId: options.parentAgentId,
					session: null,
					sessionFile: childFile,
					sessionStorage: options.sessionStorage,
					status: "parked",
				});
				return finishedVibeRun(options);
			});

			const { id } = await VibeSessionRegistry.global().spawn(parent, {
				cli: "good",
				name: "Worker",
				prompt: "work",
			});
			await jobs.waitForAll();

			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			const restored = VibeSessionRegistry.global();
			expect(await restored.rehydrate(parent)).toBe(1);
			expect(AgentRegistry.global().get(id)?.status).toBe("parked");

			// Without a live ref, kill can retain the transcript only by finding its persisted init.
			AgentRegistry.resetGlobalForTests();
			await restored.kill(parent, id);
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");

			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			expect(await VibeSessionRegistry.global().rehydrate(parent)).toBe(0);
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		} finally {
			await manager.close();
		}
	});

	it.each([
		["../My Worker!", "MyWorker"],
		["!!!", "GeneratedWorker"],
	])("sanitizes a custom worker name (%s), falling back when empty", async (name, id) => {
		vi.spyOn(nameGenerator, "generateTaskName").mockReturnValue("GeneratedWorker");
		expect((await spawnAndCaptureOptions("good", Settings.isolated(), name)).id).toBe(id);
	});
});
