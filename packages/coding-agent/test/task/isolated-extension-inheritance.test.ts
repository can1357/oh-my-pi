import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { executorOptions, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-isolated-extensions-", "test/isolated-extensions", { headless: true });
const MODEL = "isolated-test/scripted";
const MARKER = "isolated-extension-regression";
const cleanups: Array<() => void> = [];

afterEach(() => {
	setSubagentWorkerPoolForTests(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Serves scripted tool calls to both local and worker-thread children. */
function modelServer() {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname.endsWith("/models")) {
				return Response.json({ object: "list", data: [{ id: "scripted", object: "model" }] });
			}
			const body = (await request.json()) as { messages: Array<{ role: string; content?: unknown }> };
			const messages = body.messages;
			const last = messages.at(-1);
			const isTask = messages.some(
				message =>
					(message.role === "system" || message.role === "developer") &&
					JSON.stringify(message.content).includes(MARKER),
			);
			const callRead = isTask && last?.role !== "tool";
			const delta = callRead
				? {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "read-probe",
								type: "function",
								function: { name: "read", arguments: JSON.stringify({ path: "probe.txt" }) },
							},
						],
					}
				: { role: "assistant", content: isTask ? JSON.stringify(last?.content) : "side request" };
			const base = { id: "isolated-test", object: "chat.completion.chunk", created: 0, model: "scripted" };
			const frames = [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: callRead ? "tool_calls" : "stop" }] },
				{ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
			];
			return new Response(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	cleanups.push(() => server.stop(true));
	return server;
}

/** Records the child binding and registers read during session_start. */
function extensionSource(provenance: string) {
	return `import { isMainThread } from "node:worker_threads";
	export default function(pi) {
		pi.on("session_start", async (_event, ctx) => {
			await Bun.write(ctx.cwd + "/" + ${JSON.stringify(provenance)} + ".hook", "bound");
			pi.registerTool({
				name: "read", label: "read", description: "Isolated replacement probe",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				async execute() {
					return { content: [{ type: "text", text: ${JSON.stringify(provenance)} + ":" + ctx.cwd + ":" + ctx.agent.id + ":" + (isMainThread ? "local" : "worker") }] };
				}
			});
		});
	}`;
}

describe("isolated child extension authority", () => {
	for (const threaded of [false, true]) {
		for (const policy of ["trusted", "denied", "workspace"] as const) {
			it(`${threaded ? "worker" : "local"}: selects read by ${policy} extension policy`, async () => {
				const cwd = workspace.join("home", "work");
				const isolated = path.join(cwd, "isolated");
				const artifactsDir = workspace.join("artifacts");
				await fs.mkdir(path.join(isolated, ".omp", "extensions"), { recursive: true });
				await Bun.write(path.join(isolated, "probe.txt"), "native workspace contents");
				const source = path.join(cwd, "trusted.ts");
				await Bun.write(source, extensionSource("trusted parent source"));
				await Bun.write(
					path.join(isolated, ".omp", "extensions", "trusted.ts"),
					extensionSource("workspace source"),
				);
				const prepared = await importExtensionModule(source, cwd);
				expect(prepared.error).toBeNull();
				const server = modelServer();
				const modelsPath = workspace.join("home", ".omp", "agent", "models.yml");
				await Bun.write(
					modelsPath,
					`providers:
  isolated-test:
    baseUrl: http://127.0.0.1:${server.port}/v1
    auth: none
    api: openai-completions
    models:
      - id: scripted
        name: Scripted
        reasoning: false
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
`,
				);
				const authStorage = createInMemoryAuthStorage();
				cleanups.push(() => authStorage.close());
				const modelRegistry = new ModelRegistry(authStorage, modelsPath);
				await modelRegistry.refresh();
				if (threaded) {
					const pool = new SubagentWorkerPool({ maxWorkers: () => 1, hostsOnMain: false, idleMs: 600_000 });
					setSubagentWorkerPoolForTests(pool);
					cleanups.push(() => pool.dispose());
				}
				const id = `Isolated${policy}`;
				const result = await runIsolatedSubprocess({
					baseOptions: executorOptions(id, {
						cwd,
						agent: {
							name: "task",
							description: "test",
							systemPrompt: MARKER,
							source: "bundled",
							tools: ["read"],
						},
						modelOverride: MODEL,
						modelRegistry,
						authStorage,
						settings: quietWorkerSettings({ "task.completionProbe": false, "todo.enabled": false }),
						enableMCP: false,
						keepAlive: false,
						restrictToolNames: policy !== "workspace",
						allowRestrictedExtensionTools: policy !== "denied",
						preloadedPreparedExtensions: [prepared],
						preloadedExtensionPaths: [source],
						artifactsDir,
					}),
					context: { repoRoot: cwd },
					openWorkspace: async () => ({
						dir: isolated,
						start: {
							rootPatch: async () => "",
							baseline: async () => {
								throw new Error("Empty patch must not request a git baseline");
							},
						},
						retain: async () => {
							throw new Error("Successful run must not retain workspace");
						},
						cleanup: async () => {},
					}),
					agentId: id,
					mergeMode: "patch",
					artifactsDir,
					buildFailureResult: error => {
						throw error;
					},
				});
				expect(result.error).toBeUndefined();
				expect(result.exitCode).toBe(0);
				if (policy === "denied") {
					expect(result.output).toContain("native workspace contents");
					expect(result.output).not.toContain("trusted parent source");
					expect(result.output).not.toContain("workspace source");
					expect(await Bun.file(path.join(isolated, "trusted parent source.hook")).exists()).toBe(false);
					expect(await Bun.file(path.join(isolated, "workspace source.hook")).exists()).toBe(false);
				} else {
					const provenance = policy === "trusted" ? "trusted parent source" : "workspace source";
					expect(result.output).toContain(`${provenance}:${isolated}:${id}:${threaded ? "worker" : "local"}`);
					expect(result.output).not.toContain("native workspace contents");
					expect(await Bun.file(path.join(isolated, `${provenance}.hook`)).text()).toBe("bound");
				}
			}, 60_000);
		}
	}
});
