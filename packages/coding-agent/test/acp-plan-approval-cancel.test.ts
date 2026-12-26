import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { specialToolCommands } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, type CreateElicitationResponse } from "@oh-my-pi/pi-utils/acp";
import { toolSession } from "./helpers/ucodingagen7";

/** Lets the last transport write release its lock; closing a locked stream rejects. */
async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

describe("ACP session/cancel while a plan approval is open", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-acp-plan-cancel-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	it("keeps plan mode on when the stopped turn's form is approved afterwards", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"plan.enabled": true,
		});
		const propose = specialToolCommands(
			toolSession(tempDir.path(), {
				settings,
				peekPlanProposalHandler: () => session.peekPlanProposalHandler(),
			}),
		).find(tool => tool.name === "propose");
		if (!propose) throw new Error("Expected the propose tool");
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", name: "propose", arguments: { title: "demo" } }] }],
		});
		const session: AgentSession = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map([[propose.name, propose]]),
		});
		await Bun.write(
			resolveLocalUrlToPath("local://demo-plan.md", {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			}),
			"# Demo\n\n1. Do it\n",
		);

		const formOpened = Promise.withResolvers<void>();
		const formAnswer = Promise.withResolvers<CreateElicitationResponse>();
		const modeUpdates: string[] = [];
		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: async ({ update }) => {
					if (update.sessionUpdate === "current_mode_update") modeUpdates.push(update.currentModeId);
				},
				unstable_createElicitation: () => {
					formOpened.resolve();
					return formAnswer.promise;
				},
			}),
			{ writable: clientToAgent.writable, readable: agentToClient.readable },
		);
		const server = createAcpConnection(
			{ writable: agentToClient.writable, readable: clientToAgent.readable },
			async () => session,
		);
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
			const cwd = tempDir.path();
			const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
			await client.setSessionMode({ sessionId, modeId: "plan" });
			// Without `bash` to run it as a command, `propose` joins the roster when it is next applied.
			await session.setActiveToolsByName([]);
			const running = client.prompt({ sessionId, prompt: [{ type: "text", text: "plan it" }] });
			await formOpened.promise;
			const planState = session.getPlanModeState();

			await client.cancel({ sessionId });
			expect(await running).toMatchObject({ stopReason: "cancelled" });
			formAnswer.resolve({ action: "accept", content: { value: "Approve and execute" } });
			// Round trips after the late answer: the agent has read it before it answers these.
			await client.listSessions({ cwd });
			const { modes } = await client.resumeSession({ sessionId, cwd, mcpServers: [] });

			expect(modes?.currentModeId).toBe("plan");
			expect(modeUpdates).toEqual(["plan"]);
			expect(planState?.planFilePath).toBe("local://PLAN.md");
			expect(session.getPlanModeState()).toEqual(planState);
		} finally {
			await session.dispose();
			await nextTurn();
			await Promise.allSettled([clientToAgent.writable.close(), agentToClient.writable.close()]);
			await Promise.allSettled([client.closed, server.closed]);
		}
	});
});
