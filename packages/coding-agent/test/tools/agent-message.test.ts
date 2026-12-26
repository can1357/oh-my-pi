import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { toolSession } from "../helpers/ucodingagen7";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sessionJsonl } from "../helpers/ucodingagen8";

const received = new Map<string, IrcMessage[]>();
let registry: AgentRegistryApi;

function peerSession(id: string, status: "running" | "idle"): AgentSession {
	const messages: IrcMessage[] = [];
	received.set(id, messages);
	return {
		deliverIrcMessage: async (message: IrcMessage) => {
			messages.push(message);
			return status === "idle" ? "woken" : "injected";
		},
	} as AgentSession;
}

function registerPeer(id: string, status: "running" | "idle" = "running", sessionFile?: string): void {
	registry.register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status,
		sessionFile,
		session: peerSession(id, status),
	});
}

function makeSession(options: { senderId?: string; planMode?: boolean } = {}): ToolSession {
	return toolSession("/tmp", {
		getSessionSpawns: () => "*",
		getAgentId: () => options.senderId ?? "Main",
		agentRegistry: registry,
		getPlanModeState: () => (options.planMode ? { enabled: true, planFilePath: "/tmp/plan.md" } : undefined),
	});
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
	received.clear();
});
afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("write agent:// messaging", () => {
	it("delivers the exact content to a live peer and reports a receipt", async () => {
		registerPeer("Scout");
		const tool = new WriteTool(makeSession());
		expect(tool.approval({ path: "agent://Scout", content: "question" })).toBe("read");
		const result = await tool.execute("send", { path: "agent://Scout", content: "question\nanswer?" });
		expect(result.content).toEqual([{ type: "text", text: "Delivered to Scout." }]);
		expect(result.details?.message).toMatchObject({
			op: "send",
			to: "Scout",
			receipts: [{ to: "Scout", outcome: "injected" }],
		});
		expect(received.get("Scout")?.map(message => [message.from, message.body])).toEqual([
			["Main", "question\nanswer?"],
		]);
	});

	it("broadcasts to live peers without reviving parked agents", async () => {
		registerPeer("Scout");
		registerPeer("Reviewer", "idle");
		registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "parked",
		});
		const result = await new WriteTool(makeSession()).execute("broadcast", {
			path: "agent://all",
			content: "update",
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Broadcast delivered to 2 of 2 peer(s)."),
		});
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["update"]);
		expect(received.get("Reviewer")?.map(message => message.body)).toEqual(["update"]);
		expect(result.details?.message?.receipts).toMatchObject([
			{ to: "Scout", outcome: "injected" },
			{ to: "Reviewer", outcome: "woken" },
		]);
		await expect(new AgentProtocolHandler().resolve(new URL("agent://all") as never)).rejects.toThrow("write-only");
	});

	it("marks ?progress writes as progress and rejects progress broadcasts", async () => {
		registerPeer("Scout");
		const tool = new WriteTool(makeSession());
		await tool.execute("ack", { path: "agent://Scout?progress", content: "on it" });
		expect(received.get("Scout")).toMatchObject([{ to: "Scout", body: "on it", progress: true }]);
		await expect(tool.execute("all", { path: "agent://all?progress", content: "on it" })).rejects.toThrow(
			"?progress",
		);
	});

	it("refuses a subagent's broadcast without waking anyone, while its direct messages still go through", async () => {
		registerPeer("Sender");
		registerPeer("Sibling", "idle");
		const tool = new WriteTool(makeSession({ senderId: "Sender" }));
		const refused = await tool.execute("broadcast", { path: "agent://all", content: "editing auth.ts" });
		expect(refused.isError).toBeTrue();
		expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("Only the main agent can broadcast") });
		expect(received.get("Sibling")).toEqual([]);
		const direct = await tool.execute("direct", { path: "agent://Sibling", content: "who owns auth.ts?" });
		expect(direct.isError).toBeFalsy();
		expect(received.get("Sibling")?.map(message => message.body)).toEqual(["who owns auth.ts?"]);
	});

	it("resolves agent://parent and a miscased id to the registered agent", async () => {
		registerPeer("Scout");
		registerPeer("Worker");
		const tool = new WriteTool(makeSession({ senderId: "Worker" }));
		const toParent = await tool.execute("to-parent", { path: "agent://parent", content: "done?" });
		expect(toParent.details?.message).toMatchObject({ to: "Main", receipts: [{ to: "Main" }] });
		const miscased = await tool.execute("to-scout", { path: "agent://scout", content: "found it" });
		expect(miscased.content).toEqual([{ type: "text", text: "Delivered to Scout." }]);
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["found it"]);
	});

	it.each([
		{ address: "older2047", foreign: undefined },
		{ address: "Older2047", foreign: "older2047" },
	])("delivers the first write to a cold Older2047 transcript via $address", async ({ address, foreign }) => {
		using dir = TempDir.createSync("irc-cold-recipient-");
		const root = dir.join("main.jsonl");
		const child = dir.join("main", "Older2047.jsonl");
		await Bun.write(root, sessionJsonl("main"));
		await Bun.write(
			child,
			sessionJsonl("retained-worker", [
				{ type: "session_init", id: "init", systemPrompt: "review", task: "old work", tools: ["read"] },
			]),
		);
		if (foreign) registerPeer(foreign, "running", dir.join("foreign", `${foreign}.jsonl`));
		const parkedSession = peerSession("Older2047", "idle");
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			async ref => (ref.sessionFile === child ? async () => parkedSession : undefined),
			() => 0,
		);
		expect(registry.get("Older2047")).toBeUndefined();

		const tool = new WriteTool({ ...makeSession(), cwd: dir.path(), getSessionFile: () => root });
		const result = await tool.execute("wake", { path: `agent://${address}`, content: "resume the review" });
		expect(result.details?.message?.receipts).toMatchObject([{ to: "Older2047", outcome: "revived" }]);
		expect(received.get("Older2047")?.map(message => message.body)).toEqual(["resume the review"]);
		if (foreign) expect(received.get(foreign)).toEqual([]);
	});

	it("acknowledges an exact queued agent before checking the saved caller's storage", async () => {
		using dir = TempDir.createSync("irc-queued-recipient-");
		const root = dir.join("main.jsonl");
		const storage = new MemorySessionStorage();
		storage.writeTextSync(root, sessionJsonl("main"));
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: null,
			sessionFile: root,
			sessionStorage: storage,
		});
		const lookupStarted = Promise.withResolvers<string>();
		const releaseLookup = Promise.withResolvers<void>();
		const realExists = storage.exists.bind(storage);
		const exists = spyOn(storage, "exists").mockImplementation(async file => {
			lookupStarted.resolve("storage lookup");
			await releaseLookup.promise;
			return realExists(file);
		});
		const manager = new AsyncJobManager({});
		const start = Promise.withResolvers<string>();
		manager.register("task", "Queued", async () => start.promise, {
			id: "Queued",
			agentId: "Queued",
			ownerId: "Main",
			queued: true,
		});
		const session = { ...makeSession(), cwd: dir.path(), getSessionFile: () => root, asyncJobManager: manager };
		try {
			const write = new WriteTool(session).execute("early", { path: "agent://Queued", content: "use v2" });
			const first = await Promise.race([lookupStarted.promise, write.then(() => "queued")]);
			releaseLookup.resolve();
			const result = await write;
			expect(first).toBe("queued");
			expect(result.isError).toBeFalsy();
			expect(IrcBus.global().unansweredSends("Main", 0)).toMatchObject([{ to: "Queued" }]);
			expect(IrcBus.global().take("Queued")).toMatchObject({ from: "Main", to: "Queued", body: "use v2" });
		} finally {
			releaseLookup.resolve();
			exists.mockRestore();
			start.resolve("done");
			await manager.dispose();
		}
	});

	it.each(["Missing", "Stopped"])("reports unavailable recipient %s without delivering", async id => {
		if (id === "Stopped") registry.register({ id, displayName: id, kind: "sub", session: null, status: "aborted" });
		const result = await new WriteTool(makeSession()).execute("unavailable", {
			path: `agent://${id}`,
			content: "hello",
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining(`Failed: ${id} is not running.`),
		});
		expect(result.isError).toBeTrue();
		expect(result.details?.message?.receipts).toMatchObject([{ to: id, outcome: "failed" }]);
	});

	it("rejects messaging when the session has no peer capability", async () => {
		registerPeer("Scout");
		const disabled = makeSession();
		disabled.enableIrc = false;
		await expect(
			new WriteTool(disabled).execute("disabled", { path: "agent://Scout", content: "hello" }),
		).rejects.toThrow("Peer messaging is unavailable in this session.");
		expect(received.get("Scout")).toEqual([]);
	});

	it("rejects subagent sends when task.peerMessaging is off, but not the main agent's", async () => {
		registerPeer("Worker");
		registerPeer("Scout");
		const settings = Settings.isolated({ "task.peerMessaging": false });
		const subagent = { ...makeSession({ senderId: "Worker" }), settings, taskDepth: 1 };
		await expect(
			new WriteTool(subagent).execute("peer", { path: "agent://Scout", content: "hello" }),
		).rejects.toThrow("Peer messaging is unavailable in this session.");
		const main = { ...makeSession(), settings };
		const result = await new WriteTool(main).execute("steer", { path: "agent://Scout", content: "steer" });
		expect(result.isError).toBeFalsy();
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["steer"]);
	});

	it("permits plan-mode messaging, but rejects path suffixes and empty content", async () => {
		registerPeer("Scout");
		const planMode = new WriteTool(makeSession({ planMode: true }));
		expect(
			(await planMode.execute("plan", { path: "agent://Scout", content: "from plan" })).content[0],
		).toMatchObject({ text: "Delivered to Scout." });
		await expect(planMode.execute("suffix", { path: "agent://Scout/result", content: "oops" })).rejects.toThrow(
			"JSON-path suffix",
		);
		await expect(
			new WriteTool(makeSession()).execute("empty", { path: "agent://Scout", content: "  " }),
		).rejects.toThrow("non-empty content");
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["from plan"]);
	});
});
