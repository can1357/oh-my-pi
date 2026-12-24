import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { planSubagentOutput, publishExpiredTranscript } from "@oh-my-pi/pi-coding-agent/cli/gc-subagent-output";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-gc-task-", "test/gc-subagent-output", { headless: true });

const bash = (command: string): MockContent[] => [{ type: "toolCall", name: "bash", arguments: { command } }];

/** Runs real Task subagents below a real root session and returns the root's transcript with all of its files. */
async function runFamily(runs: Record<string, MockContent[][]>): Promise<{ root: string; files: string[] }> {
	const cwd = workspace.join("home", "work");
	const owner = SessionManager.create(cwd, workspace.join("sessions"));
	owner.appendMessage({ role: "user", content: "go", timestamp: Date.now() });
	await owner.ensureOnDisk();
	const root = owner.getSessionFile()!;
	const artifactsDir = root.slice(0, -".jsonl".length);
	await fs.mkdir(artifactsDir, { recursive: true });
	for (const [id, turns] of Object.entries(runs)) {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		let turn = 0;
		const model = createMockModel({ id: "mock-model", handler: () => ({ content: turns[turn++] ?? ["done"] }) });
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, modelId) =>
			provider === "mock" ? model : find(provider, modelId),
		);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [model]);
		vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockResolvedValue(undefined);
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			sessionFile: root,
			parentArtifactManager: owner.getArtifactManager(),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["bash", "read"], source: "bundled" },
			task: "report done",
			index: 0,
			id,
			keepAlive: false,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({ modelRoles: { default: "mock/mock-model" } }),
			// Only a run with a schema gets the `yield` tool.
			outputSchema:
				id === "Yields" ? { type: "object", properties: { ok: { type: "string" } }, required: ["ok"] } : undefined,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode, JSON.stringify(result)).toBe(0);
		authStorage.close();
	}
	await owner.close();
	const names = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: artifactsDir, dot: true }));
	return { root, files: [root, ...names.map(name => path.join(artifactsDir, name))] };
}

test("expires the output of finished subagents as the Task path records them", async () => {
	const { root, files } = await runFamily({
		Text: [bash("seq 1 60000"), bash("seq 1 200"), ["all done"]],
		Reads: [
			bash("seq 1 50000"),
			[{ type: "toolCall", name: "read", arguments: { path: "local://1.log:1-3" } }],
			["all done"],
		],
		Fails: [bash("seq 1 40000; false"), ["all done"]],
		Yields: [bash("seq 1 30000"), [{ type: "toolCall", name: "yield", arguments: { data: { ok: "yes" } } }]],
		Last: [bash("seq 1 20000"), ["all done"]],
	});
	const plans = await planSubagentOutput(root, files);
	const planned = plans.map(plan => [
		path.basename(plan.file, ".jsonl"),
		plan.expire.size,
		plan.logs.map(log => path.basename(log.file)),
	]);
	// `Reads` keeps the log its own call names (its `read` result expires), `Fails` its failed run, `Last` the newest log.
	expect(planned.sort()).toEqual([
		["Reads", 1, []],
		["Text", 2, ["0.log"]],
		["Yields", 1, ["3.log"]],
	]);
	// The shell trace a bash result carries repeats what the command printed.
	const text = plans.find(plan => path.basename(plan.file) === "Text.jsonl")!;
	expect(await Bun.file(text.file).text()).toContain("59990");
	expect(await publishExpiredTranscript(text, new FileSessionStorage(workspace.join("sessions")))).toBe(true);
	expect(await Bun.file(text.file).text()).not.toContain("59990");
}, 30_000);
