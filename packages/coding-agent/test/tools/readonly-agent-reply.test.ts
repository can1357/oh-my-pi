import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createTools, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";

// The executor gives createTools the agent's declared read-only tool list.
// It grants a restricted agent:// reply transport, not filesystem editing;
// filesystem writes, other internal URLs, model controls, and edit remain blocked.
const READ_ONLY_AGENT_TOOLS = ["read", "grep", "glob", "yield"];

const received = new Map<string, IrcMessage[]>();
let registry: AgentRegistryApi;

function registerPeer(id: string, kind: "main" | "sub" = "sub", status: "running" | "idle" = "running"): void {
	const messages: IrcMessage[] = [];
	received.set(id, messages);
	registry.register({
		id,
		displayName: id,
		kind,
		parentId: kind === "main" ? undefined : "Main",
		status,
		session: {
			deliverIrcMessage: async (message: IrcMessage) => {
				messages.push(message);
				return status === "idle" ? "woken" : "injected";
			},
		} as AgentSession,
	});
}

function readOnlySession(agentId = "ReadOnlyWorker", taskDepth = 1): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		taskDepth,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => agentId,
		agentRegistry: registry,
	} as unknown as ToolSession;
}

async function readOnlyTools(session = readOnlySession()): Promise<Tool[]> {
	return createTools(session, [...READ_ONLY_AGENT_TOOLS]);
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registry = AgentRegistry.global();
	registry.register({
		id: "ReadOnlyWorker",
		displayName: "ReadOnlyWorker",
		kind: "sub",
		parentId: "Main",
		session: null,
	});
	received.clear();
});

afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("read-only agent reply via write agent://", () => {
	it("allows write agent://<id>: delivers the reply to the peer", async () => {
		registerPeer("Main", "main");
		const write = (await readOnlyTools()).find(tool => tool.name === "write")!;
		expect(write.description).toContain("agent://");
		expect(write.description).not.toContain("agent://all");
		const result = await write.execute("call-reply", { path: "agent://Main", content: "reply: all clear" });
		expect(result.content).toEqual([{ type: "text", text: "Delivered to Main." }]);
		expect(received.get("Main")?.map(message => message.body)).toEqual(["reply: all clear"]);
	});

	it("allows write agent://all from a read-only main session, while subagent broadcasts stay rejected", async () => {
		registerPeer("Scout");
		registerPeer("Reviewer");
		const subWrite = (await readOnlyTools()).find(tool => tool.name === "write")!;
		const subBroadcast = await subWrite.execute("call-sub-broadcast", {
			path: "agent://all",
			content: "reply: done",
		});
		expect(subBroadcast.isError).toBe(true);
		expect(subBroadcast.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Only the main agent"),
		});

		registry.unregister("ReadOnlyMain");
		registry.register({ id: "ReadOnlyMain", displayName: "ReadOnlyMain", kind: "main", session: null });
		const mainWrite = (await readOnlyTools(readOnlySession("ReadOnlyMain", 0))).find(tool => tool.name === "write")!;
		expect(mainWrite.description).toContain("agent://all");
		const result = await mainWrite.execute("call-broadcast", { path: "agent://all", content: "reply: done" });
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Broadcast delivered") });
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["reply: done"]);
		expect(received.get("Reviewer")?.map(message => message.body)).toEqual(["reply: done"]);
	});

	it("still refuses local files, local:// scratch, and agent model controls (negative controls)", async () => {
		const write = (await readOnlyTools()).find(tool => tool.name === "write")!;
		const probe = "/tmp/readonly-reply-probe.txt";
		await expect(write.execute("call-file", { path: probe, content: "should never land" })).rejects.toThrow(
			/agent:\/\//,
		);
		expect(await Bun.file(probe).exists()).toBe(false);
		await expect(write.execute("call-local", { path: "local://note.md", content: "nope" })).rejects.toThrow(
			/agent:\/\//,
		);
		await expect(
			write.execute("call-model", { path: "agent://ReadOnlyWorker/model", content: "task:high" }),
		).rejects.toThrow(/unavailable in read-only sessions/);
	});

	it("keeps edit refused: edit is never mounted for a read-only tool list", async () => {
		const tools = await readOnlyTools();
		expect(tools.map(tool => tool.name)).not.toContain("edit");
	});

	it("does not grant write to a restricted session that owns its exact tool list", async () => {
		const session = { ...readOnlySession(), restrictToolNames: true } as ToolSession;
		const tools = await createTools(session, [...READ_ONLY_AGENT_TOOLS]);
		expect(tools.map(tool => tool.name)).not.toContain("write");
		expect(session.agentOnlyWrite).toBeUndefined();
	});

	it("still grants the agent-only write when externalThinking appends think to the plan", async () => {
		const session = readOnlySession();
		session.settings = Settings.isolated({ externalThinking: true });
		const model = getBundledModel("anthropic", "claude-fable-5");
		session.getActiveModel = () => model;
		const tools = await createTools(session, [...READ_ONLY_AGENT_TOOLS]);
		expect(tools.map(tool => tool.name)).toContain("think");
		expect(tools.map(tool => tool.name)).toContain("write");
		expect(session.agentOnlyWrite).toBe(true);
	});

	it("grants nothing when peer messaging is disabled, since agent:// writes would all be rejected", async () => {
		const session = { ...readOnlySession(), enableIrc: false } as ToolSession;
		const tools = await createTools(session, [...READ_ONLY_AGENT_TOOLS]);
		expect(tools.map(tool => tool.name)).not.toContain("write");
		expect(session.agentOnlyWrite).toBeUndefined();
	});

	it("does not mount write for a list with a mutating tool", async () => {
		const tools = await createTools(readOnlySession(), ["read", "bash"]);
		expect(tools.map(tool => tool.name)).not.toContain("write");
	});
});
