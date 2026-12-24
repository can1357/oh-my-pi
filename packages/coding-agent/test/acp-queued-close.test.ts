import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection } from "@oh-my-pi/pi-utils/acp";

const testClient: Client = {
	requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
	sessionUpdate: async () => {},
	createTerminal: async () => ({ terminalId: "test-terminal" }),
};

async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

type Outcome =
	| { status: "fulfilled"; value: unknown }
	| { status: "rejected"; reason: unknown }
	| { status: "pending" };

describe("ACP session/close with several queued prompts", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-acp-queued-close-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function open(sessionManager: SessionManager, responses: MockHandler[]) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionManager.buildSessionContext().messages,
				},
				streamFn: mock.stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});
		return { session, mock };
	}

	it("settles every queued prompt when the session is closed", async () => {
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("acp-queued-close"));
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let aborted = false;
		const held: MockHandler = async (_context, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Expected model request abort signal");
			const onAbort = () => {
				aborted = true;
				release.resolve();
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			requested.resolve();
			try {
				await release.promise;
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
			return { stopReason: "aborted" };
		};
		const { session } = open(sessionManager, [held]);

		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const clientConnection = new ClientSideConnection(() => testClient, {
			writable: clientToAgent.writable,
			readable: agentToClient.readable,
		});
		let acp: AcpAgent | undefined;
		const serverConnection = createAcpConnection(
			{ writable: agentToClient.writable, readable: clientToAgent.readable },
			async () => session,
			undefined,
			agent => {
				acp = agent;
			},
		);

		try {
			await clientConnection.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await clientConnection.newSession({ cwd: tempDir.path(), mcpServers: [] });
			if (!acp) throw new Error("Expected ACP agent to be initialized");
			const agent: AcpAgent = acp;
			const prompt = (text: string) => agent.prompt({ sessionId, prompt: [{ type: "text", text }] });

			const running = prompt("running");
			await requested.promise;

			const outcomes: Outcome[] = Array.from({ length: 3 }, () => ({ status: "pending" }));
			[prompt("queued 1"), prompt("queued 2"), prompt("queued 3")].forEach((promise, index) => {
				void promise.then(
					value => {
						outcomes[index] = { status: "fulfilled", value };
					},
					(reason: unknown) => {
						outcomes[index] = { status: "rejected", reason };
					},
				);
			});
			const closing = agent.closeSession({ sessionId });
			const [runningOutcome, closeOutcome] = await Promise.all([running, closing]);
			await nextTurn();

			expect(aborted).toBe(true);
			expect(runningOutcome).toEqual(expect.objectContaining({ stopReason: "cancelled" }));
			expect(closeOutcome).toEqual({});
			expect(outcomes.map(outcome => outcome.status)).toEqual(["rejected", "rejected", "rejected"]);
			for (const outcome of outcomes) {
				if (outcome.status === "rejected") expect(outcome.reason).toMatchObject({ code: -32002 });
			}
		} finally {
			release.resolve();
			if (acp) await acp.dispose();
			await nextTurn();
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			await Promise.allSettled([clientConnection.closed, serverConnection.closed]);
		}
	});
});
