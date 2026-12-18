import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { MCP_SKILL_CONTENT, MCP_SKILL_URI, SERVER_INSTRUCTIONS, TOOL_RESULT } from "./fixtures/instructions-mcp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import { quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-acp-subagent-mcp-", "test/acp-subagent-mcp");
const server = {
	command: process.execPath,
	args: [path.join(import.meta.dir, "fixtures", "instructions-mcp.ts"), "--resources"],
};
const commands = ["mcp__host_do_thing", "mcp__disk_do_thing"];

it("lets an ACP task subagent call host and opted-in on-disk MCP servers and read mcp://", async () => {
	const cwd = workspace.join("home", "work");
	await Bun.write(path.join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { disk: server, unlisted: server } }));
	const authStorage = createInMemoryAuthStorage();
	const model = createMockModel({
		handler: ({ messages, tools }) => {
			if (tools?.some(tool => tool.name === "bash") && !messages.some(message => message.role === "toolResult")) {
				return {
					content: [
						...commands.map((command): MockContent => ({
							type: "toolCall",
							name: "bash",
							arguments: { command },
						})),
						{ type: "toolCall", name: "read", arguments: { path: "mcp://" } },
						{ type: "toolCall", name: "read", arguments: { path: MCP_SKILL_URI } },
					],
				};
			}
			return { content: ["Done."] };
		},
	});
	authStorage.keys.setRuntime(model.provider, "test-key");
	const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
	const find = modelRegistry.find.bind(modelRegistry);
	spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === model.provider && id === model.id ? model : find(provider, id),
	);
	spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	spyOn(modelRegistry, "getAll").mockReturnValue([model]);
	const selector = `${model.provider}/${model.id}`;
	const settings = quietWorkerSettings({
		"mcp.acpServers": ["disk"],
		"mcp.startupTimeoutMs": 0,
		"task.workerThreads": 0,
		"task.isolation.enabled": false,
		"task.structured": false,
		modelRoles: { default: selector, task: selector },
	});
	let parent: AgentSession | undefined;
	const factory = createAcpSessionFactory({
		baseOptions: { ...bareSessionOptions(), agentDir: workspace.join("home", ".omp", "agent"), model },
		settings,
		sessionDir: workspace.join("sessions"),
		authStorage,
		modelRegistry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		createSession: async options => {
			const result = await createAgentSession(options);
			parent = result.session;
			return result;
		},
	});
	const acp = Promise.withResolvers<AcpAgent>();
	const input = new TransformStream();
	const connection = new AgentSideConnection(
		conn => {
			const agent = new AcpAgent(conn, factory);
			acp.resolve(agent);
			return agent;
		},
		{ readable: input.readable, writable: new WritableStream() },
	);
	const agent = await acp.promise;
	try {
		await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
		await agent.newSession({ cwd, mcpServers: [{ name: "host", ...server, env: [] }] });
		const bash = parent?.getToolByName("bash");
		const task = parent?.getToolByName("task");
		if (!bash || !task) throw new Error("ACP parent has no bash or task tool");
		for (const command of commands) {
			const result = await bash.execute(`parent-${command}`, { command });
			expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining(TOOL_RESULT) });
		}
		await task.execute("delegate", {
			context: "Check ACP MCP inheritance.",
			tasks: [{ task: "Run the MCP checks." }],
		});
		const job = parent?.asyncJobManager?.getAllJobs().find(job => job.type === "task");
		if (!job) throw new Error("Task did not spawn a subagent");
		await job.promise;
		const child = model.calls.find(call => call.context.messages.some(message => message.role === "toolResult"));
		const messages = child?.context.messages.filter(message => message.role === "toolResult");
		const results = messages?.map(message =>
			message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		);
		expect(results).toEqual([
			expect.stringContaining(TOOL_RESULT),
			expect.stringContaining(TOOL_RESULT),
			expect.stringContaining(MCP_SKILL_URI),
			expect.stringContaining(MCP_SKILL_CONTENT),
		]);
		const prompt = child?.context.systemPrompt?.join("\n");
		expect(prompt).toContain(`### host\n${SERVER_INSTRUCTIONS}`);
		expect(prompt).toContain(`### disk\n${SERVER_INSTRUCTIONS}`);
		expect(prompt).not.toContain("mcp__unlisted");
	} finally {
		await agent.dispose();
		await input.writable.close();
		await connection.closed.catch(() => {});
		await disposeLocalMcpHost();
		authStorage.close();
	}
}, 15_000);
