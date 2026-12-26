import { expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir, spillUrl } from "@oh-my-pi/pi-utils";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-gc-task-", "test/gc-subagent-output", { headless: true });

const bash = (command: string): MockContent[] => [{ type: "toolCall", name: "bash", arguments: { command } }];

/** Runs real Task subagents below a real root session and returns the root's transcript with all of its files. */
async function runFamily(runs: Record<string, MockContent[][]>): Promise<{ root: string; files: string[] }> {
	const cwd = workspace.join("home", "work");
	const owner = SessionManager.create(cwd, path.join(getSessionsDir(workspace.join("agent")), "project"));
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

test("--apply rewrites only the finished subagents the Task path recorded", async () => {
	const { root, files } = await runFamily({
		Text: [bash("seq 1 60000"), bash("seq 1 200"), ["all done"]],
		Reads: [
			bash("seq 1 50000"),
			[{ type: "toolCall", name: "read", arguments: { path: "local://1.log:1-3" } }],
			["all done"],
		],
		Fails: [bash("seq 1 40000; false"), ["all done"]],
		Yields: [bash("seq 1 30000"), [{ type: "toolCall", name: "yield", arguments: { data: { ok: "yes" } } }]],
	});
	const old = new Date(Date.now() - 120 * 86_400_000);
	for (const file of files) await fs.utimes(file, old, old);
	const read = async () =>
		new Map(await Promise.all(files.map(async file => [file, await Bun.file(file).text()] as const)));
	const before = await read();
	expect(files.filter(file => file.endsWith(".log"))).toHaveLength(4);

	spyOn(process.stdout, "write").mockImplementation(() => true);
	const { subagentOutput } = await runGcCommand({
		flags: { agentDir: workspace.join("agent"), subagentOutput: true, apply: true },
	});

	expect(subagentOutput).toMatchObject({ wouldExpire: 3, expired: 3, records: 3, errors: [] });
	const after = await read();
	const changed = files.filter(file => after.get(file) !== before.get(file));
	expect(changed.map(file => path.basename(file)).sort()).toEqual(["Reads.jsonl", "Text.jsonl", "Yields.jsonl"]);
	const left = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: root.slice(0, -".jsonl".length), dot: true }));
	expect(left).toHaveLength(files.length - 1);
	// The shell trace a bash result carries repeats what the command printed.
	const text = files.find(file => path.basename(file) === "Text.jsonl")!;
	expect(before.get(text)).toContain("59500");
	expect(after.get(text)).not.toContain("59500");
	expect(after.get(text)).toContain("59990");
	expect(after.get(text)).toContain(`Logs it referred to: ${spillUrl(0)}]`);
}, 30_000);
