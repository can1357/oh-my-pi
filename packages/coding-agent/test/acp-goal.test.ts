import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type Client, ClientSideConnection, type SessionNotification } from "@oh-my-pi/pi-utils/acp";

async function closeTransport(writable: WritableStream<unknown>): Promise<void> {
	for (let i = 0; i < 100 && writable.locked; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
	await Promise.allSettled([writable.close()]);
}

describe("ACP goal mode", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-acp-goal-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	async function open(responses: MockHandler[]) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses });
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join(`acp-goal-${Math.random()}`));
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

		const notifications: SessionNotification[] = [];
		const client: Client = {
			requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			sessionUpdate: async update => {
				notifications.push(update);
			},
			createTerminal: async () => ({ terminalId: "test-terminal" }),
		};
		const clientToAgent = new TransformStream();
		const agentToClient = new TransformStream();
		const clientConnection = new ClientSideConnection(() => client, {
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
		await clientConnection.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await clientConnection.newSession({ cwd: tempDir.path(), mcpServers: [] });
		const cleanup = async () => {
			if (acp) await acp.dispose();
			await session.dispose();
			await closeTransport(clientToAgent.writable);
			await closeTransport(agentToClient.writable);
			await Promise.allSettled([clientConnection.closed, serverConnection.closed]);
		};
		return {
			session,
			mock,
			sessionId,
			notifications,
			prompt: (text: string) => clientConnection.prompt({ sessionId, prompt: [{ type: "text", text }] }),
			cancel: () => clientConnection.cancel({ sessionId }),
			steer: (text: string) => {
				if (!acp) throw new Error("Expected ACP agent to be initialized");
				return acp.extMethod("_session/steering", {
					sessionId,
					prompt: [{ type: "text", text }],
				});
			},
			cleanup,
		};
	}

	function goalUpdates(notifications: SessionNotification[]): unknown[] {
		return notifications.flatMap(notification => {
			const update = notification.update;
			if (update.sessionUpdate !== "session_info_update") return [];
			const meta = (update as { _meta?: Record<string, unknown> })._meta;
			return meta && Object.hasOwn(meta, "omp/goal") ? [meta["omp/goal"]] : [];
		});
	}

	function assistantTexts(notifications: SessionNotification[]): string[] {
		return notifications.flatMap(notification => {
			const update = notification.update;
			return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
				? [update.content.text]
				: [];
		});
	}

	it("runs /goal continuations under one prompt turn and reports goal state", async () => {
		const opened = await open([
			{ content: ["first step"], stopReason: "stop" },
			{ content: ["second step"], stopReason: "stop" },
		]);
		try {
			const result = await opened.prompt("/goal Ship the release");
			expect(result.stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);
			expect(assistantTexts(opened.notifications)).toEqual(expect.arrayContaining(["first step", "second step"]));
			const goals = goalUpdates(opened.notifications) as Array<Record<string, unknown> | null>;
			expect(goals).toContainEqual(
				expect.objectContaining({
					objective: "Ship the release",
					status: "active",
				}),
			);
		} finally {
			await opened.cleanup();
		}
	});

	it("cancels a running goal continuation and pauses the goal", async () => {
		const requested = Promise.withResolvers<void>();
		const abort = Promise.withResolvers<void>();
		const held: MockHandler = async (_context, options) => {
			const signal = options?.signal;
			if (!signal) throw new Error("Expected model request abort signal");
			const onAbort = () => abort.resolve();
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			requested.resolve();
			try {
				await abort.promise;
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
			return { stopReason: "aborted" };
		};
		const opened = await open([{ content: ["first step"], stopReason: "stop" }, held]);
		try {
			const running = opened.prompt("/goal Ship the release");
			await requested.promise;
			await opened.cancel();
			expect((await running).stopReason).toBe("cancelled");
			await opened.session.waitForIdle();
			const settled = Promise.withResolvers<void>();
			setImmediate(settled.resolve);
			await settled.promise;
			expect(opened.mock.calls).toHaveLength(2);
			expect(opened.session.getGoalModeState()?.goal.status).toBe("paused");
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ status: "paused" }));
		} finally {
			await opened.cleanup();
		}
	});

	it("steers a running goal continuation under the same prompt turn", async () => {
		const requested = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const held: MockHandler = async () => {
			requested.resolve();
			await release.promise;
			return { content: ["second step"], stopReason: "stop" };
		};
		const opened = await open([
			{ content: ["first step"], stopReason: "stop" },
			held,
			{ content: ["steered step"], stopReason: "stop" },
			{ content: ["continued after steer"], stopReason: "stop" },
		]);
		try {
			const running = opened.prompt("/goal Ship the release");
			await requested.promise;
			expect(await opened.steer("Focus on tests")).toEqual({ outcome: "injected", queue: "steering" });
			release.resolve();
			expect((await running).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(4);
			expect(assistantTexts(opened.notifications)).toEqual(
				expect.arrayContaining(["first step", "second step", "steered step", "continued after steer"]),
			);
		} finally {
			await opened.cleanup();
		}
	});

	it("supports pause, resume, and clear after a goal stopped on no progress", async () => {
		const opened = await open([
			{ content: ["started"], stopReason: "stop" },
			{ content: ["continued step"], stopReason: "stop" },
			{ content: ["resumed step"], stopReason: "stop" },
		]);
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);

			expect((await opened.prompt("/goal pause")).stopReason).toBe("end_turn");
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ status: "paused" }));

			expect((await opened.prompt("/goal resume")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(3);
			expect(assistantTexts(opened.notifications)).toContain("resumed step");
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ status: "active" }));

			expect((await opened.prompt("/goal clear")).stopReason).toBe("end_turn");
			expect(goalUpdates(opened.notifications).at(-1)).toBeNull();
		} finally {
			await opened.cleanup();
		}
	});
});
