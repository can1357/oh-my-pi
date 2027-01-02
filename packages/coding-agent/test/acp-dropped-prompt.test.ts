import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/** Lets the last transport write release its lock; closing a locked stream rejects. */
async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

describe("ACP session/prompt dropped before its turn starts", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-acp-dropped-prompt-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Opens a session that already spent $1 and returns what the client gets back for `text`. */
	async function promptOutcome(
		text: string,
		maxCost: number,
		onSession?: (session: AgentSession) => void,
	): Promise<{ outcome: unknown; modelCalls: number }> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const baseDir = tempDir.join("demo");
		const filePath = `${baseDir}/SKILL.md`;
		await Bun.write(filePath, "---\nname: demo\ndescription: demo\n---\nSay hi.\n");
		const spent = createAssistantMessage("earlier answer");
		spent.usage.cost.total = 1;
		const sessionManager = SessionManager.inMemory(tempDir.path());
		sessionManager.appendMessage(spent);
		const mock = createMockModel({ responses: [] });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [spent] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"session.maxCost": maxCost,
			}),
			modelRegistry,
			skills: [{ name: "demo", description: "demo", filePath, baseDir, source: "test" }],
			skillsSettings: { enableSkillCommands: true },
		});
		onSession?.(session);

		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: async () => {},
			}),
			{ writable: clientToAgent.writable, readable: agentToClient.readable },
		);
		const server = createAcpConnection(
			{ writable: agentToClient.writable, readable: clientToAgent.readable },
			async () => session,
		);
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await client.newSession({ cwd: tempDir.path(), mcpServers: [] });
			const outcome = await client
				.prompt({ sessionId, prompt: [{ type: "text", text }] })
				.catch((error: unknown) => error);
			return { outcome, modelCalls: mock.calls.length };
		} finally {
			await session.dispose();
			await nextTurn();
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			await Promise.allSettled([client.closed, server.closed]);
		}
	}

	it.each(["hello", "/skill:demo"])("answers %s with the cost-cap refusal", async text => {
		const { outcome, modelCalls } = await promptOutcome(text, 0.5);
		expect(outcome).toMatchObject({
			code: -32603,
			message: expect.stringContaining("Cost cap reached"),
			data: { reason: "cost_cap" },
		});
		expect(modelCalls).toBe(0);
	});

	it("answers a prompt aborted during turn setup as cancelled", async () => {
		const { outcome, modelCalls } = await promptOutcome("hello", 10, session => {
			// What an extension's `ctx.abort()` does while the turn is being prepared.
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				void session.abort();
				return "test-key";
			});
		});
		expect(outcome).toMatchObject({ stopReason: "cancelled" });
		expect(modelCalls).toBe(0);
	});
});
