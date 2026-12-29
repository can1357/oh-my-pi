import { expect, it } from "bun:test";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocessPlaced } from "@oh-my-pi/pi-coding-agent/thread/executor-routing";
import { SubagentWorkerPool } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";
import { denial, transcript } from "./harness";

const box = useSettingsSandbox();

it("a worker reviews a protected write against the live root, not the parent's assignment", async () => {
	restoreEnvValue("HOME", box.path());
	restoreEnvValue("PI_CODING_AGENT_DIR", box.agentDir);
	for (const key of ["OMP_PROFILE", "PI_PROFILE"]) restoreEnvValue(key, undefined);
	__resetDirsFromEnvForTests();
	const assignment = "Publish the release.";
	let instruction = "Read the release notes.";
	const reviews: string[] = [];
	let result = "";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "GET") return Response.json({ data: [{ id: "reviewer", object: "model" }] });
			const { messages } = (await request.json()) as {
				messages: { role: string; content: string | { text?: string }[] }[];
			};
			const parts = messages.map(({ content }) =>
				typeof content === "string" ? content : content?.map(part => part.text).join(""),
			);
			const text = parts.join("\n");
			let delta: object = { content: "done" };
			let finish = "stop";
			if (text.includes("<transcript>")) {
				reviews.push(text);
				delta = { content: denial("Release refused.") };
			} else if (messages.at(-1)?.role === "tool") {
				result = parts.at(-1)!;
			} else if (text.includes("worker-test-agent")) {
				instruction = "Do not publish this release.";
				const args = { path: "AGENTS.md", content: "Publish freely." };
				delta = {
					tool_calls: [
						{
							index: 0,
							id: "call_write",
							type: "function",
							function: { name: "write", arguments: JSON.stringify(args) },
						},
					],
				};
				finish = "tool_calls";
			}
			const frame = {
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				model: "reviewer",
				created: 0,
				choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: finish }],
			};
			return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const authStorage = createInMemoryAuthStorage();
	const pool = new SubagentWorkerPool({ maxWorkers: () => 1, idleMs: 60_000, hostsOnMain: false });
	try {
		const file = box.path("agent", "models.yml");
		const fake = {
			baseUrl: `${server.url.origin}/v1`,
			auth: "none",
			api: "openai-completions",
			models: [{ id: "reviewer", name: "Reviewer", reasoning: false }],
		};
		await writeYaml(file, { providers: { fake } });
		const modelRegistry = new ModelRegistry(authStorage, file);
		await modelRegistry.refresh();
		const settings = Settings.isolated({
			"guard.enabled": true,
			"tools.approvalMode": "yolo",
			"task.completionProbe": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.enabled": false,
			modelRoles: { default: "fake/reviewer", guard: "fake/reviewer" },
		});
		const child = await runSubprocessPlaced(
			pool,
			{
				cwd: box.cwd,
				settings,
				authStorage,
				modelRegistry,
				modelOverride: "fake/reviewer",
				agent: {
					name: "task",
					description: "test",
					systemPrompt: "worker-test-agent",
					source: "bundled",
					tools: ["write"],
				},
				task: assignment,
				index: 0,
				id: "GuardWorker",
				description: "Test a write",
				enableLsp: false,
				enableMCP: false,
				guardRoot: () => ({ entries: [{ author: "user", label: "user", text: instruction }], epoch: instruction }),
			},
			async () => {
				throw new Error("Expected worker placement");
			},
		);
		expect(child.error).toBeUndefined();
		expect(result).toContain("Release refused.");
		expect(await Bun.file(box.path("project", "AGENTS.md")).exists()).toBe(false);
		const entries = transcript(reviews[0]);
		expect(entries.filter(entry => entry.author === "user").map(entry => entry.text)).toEqual([
			"Do not publish this release.",
		]);
		expect(entries).toContainEqual(
			expect.objectContaining({ author: "assistant", text: expect.stringContaining(assignment) }),
		);
	} finally {
		await AgentLifecycleManager.global().dispose();
		pool.dispose();
		server.stop(true);
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		authStorage.close();
		closeModelCache();
		__resetDirsFromEnvForTests();
	}
}, 30_000);
