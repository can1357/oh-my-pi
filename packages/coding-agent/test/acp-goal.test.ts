import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GOAL_ALREADY_ACTIVE } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/goal";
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

function nextTick(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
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

	async function open(responses: MockHandler[], options?: { continuationModes?: string[]; planEnabled?: boolean }) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses });
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.join(`acp-goal-${Math.random()}`));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"plan.enabled": options?.planEnabled ?? true,
			...(options?.continuationModes !== undefined ? { "goal.continuationModes": options.continuationModes } : {}),
		});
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
			settings,
			modelRegistry,
		});
		session.subscribe(() => {});

		const notifications: SessionNotification[] = [];
		const commandWaiters = new Set<(names: string[]) => void>();
		const client: Client = {
			requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
			sessionUpdate: async update => {
				notifications.push(update);
				if (update.update.sessionUpdate === "available_commands_update") {
					const names = update.update.availableCommands.map(command => command.name);
					for (const resolve of commandWaiters) {
						commandWaiters.delete(resolve);
						resolve(names);
					}
				}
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
			setMode: (modeId: string) => {
				if (!acp) throw new Error("Expected ACP agent to be initialized");
				return acp.setSessionMode({ sessionId, modeId });
			},
			nextGoalCommands: (): Promise<string[]> => {
				const { promise, resolve } = Promise.withResolvers<string[]>();
				commandWaiters.add(resolve);
				return promise;
			},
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
			if (!("_meta" in update) || typeof update._meta !== "object" || update._meta === null) return [];
			const meta = update._meta;
			return "omp/goal" in meta ? [meta["omp/goal"]] : [];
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

	it("advertises /goal and /guided-goal in ACP available commands", async () => {
		const opened = await open([], { continuationModes: [] });
		try {
			const names = await opened.nextGoalCommands();
			expect(names).toContain("goal");
			expect(names).toContain("guided-goal");
			expect((await opened.prompt("/goal show")).stopReason).toBe("end_turn");
			expect(assistantTexts(opened.notifications).join("")).toContain("No goal set.");
		} finally {
			await opened.cleanup();
		}
	});

	it("runs /goal continuations inside one session/prompt turn and reports goal snapshots", async () => {
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				{ content: ["second step"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
		try {
			const result = await opened.prompt("/goal Ship the release");
			expect(result.stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);
			expect(assistantTexts(opened.notifications)).toEqual(expect.arrayContaining(["first step", "second step"]));
			expect(goalUpdates(opened.notifications)).toContainEqual(
				expect.objectContaining({ objective: "Ship the release", status: "active", tokenBudget: null }),
			);
		} finally {
			await opened.cleanup();
		}
	});

	it("does not auto-continue ACP goals under default goal.continuationModes", async () => {
		const opened = await open([{ content: ["only step"], stopReason: "stop" }]);
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(1);
			expect(opened.session.getGoalModeState()?.goal.status).toBe("active");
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
		const opened = await open([{ content: ["first step"], stopReason: "stop" }, held], {
			continuationModes: ["interactive", "acp"],
		});
		try {
			const running = opened.prompt("/goal Ship the release");
			await requested.promise;
			await opened.cancel();
			expect((await running).stopReason).toBe("cancelled");
			await opened.session.waitForIdle();
			await nextTick();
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
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				held,
				{ content: ["steered step"], stopReason: "stop" },
				{ content: ["continued after steer"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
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

	it("drives a continuation turn for /goal resume and matches show/pause/drop", async () => {
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				{ content: ["continued step"], stopReason: "stop" },
				{ content: ["resumed step"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
		try {
			// Continuation turn with plain text and no tool calls makes no progress, so it stops after one.
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);

			expect((await opened.prompt("/goal pause")).stopReason).toBe("end_turn");
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ status: "paused" }));
			const pausedBudgetBefore = opened.notifications.length;
			await opened.prompt("/goal budget 900");
			expect(assistantTexts(opened.notifications.slice(pausedBudgetBefore)).join("")).toContain(
				"Resume the goal before adjusting the budget.",
			);
			expect(opened.mock.calls).toHaveLength(2);

			const beforeShow = opened.notifications.length;
			expect((await opened.prompt("/goal show")).stopReason).toBe("end_turn");
			expect(assistantTexts(opened.notifications.slice(beforeShow)).join("")).toContain(
				"Objective: Ship the release",
			);
			expect(opened.mock.calls).toHaveLength(2);

			// resume returns a status line (no first-turn prompt); its continuation still runs inside this prompt turn.
			expect((await opened.prompt("/goal resume")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(3);
			expect(assistantTexts(opened.notifications)).toContain("resumed step");
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ status: "active" }));

			expect((await opened.prompt("/goal drop")).stopReason).toBe("end_turn");
			expect(opened.session.getGoalModeState()).toBeUndefined();
			expect(goalUpdates(opened.notifications).at(-1)).toBeNull();
		} finally {
			await opened.cleanup();
		}
	});

	it("uses shared budget grammar and refuses bare replace while a goal is active", async () => {
		// Keep continuation disabled so budget command checks only observe state and first-turn prompts.
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				{ content: ["new step"], stopReason: "stop" },
			],
			{
				continuationModes: [],
			},
		);
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			const original = opened.session.getGoalModeState()?.goal;
			expect(original?.objective).toBe("Ship the release");
			expect(opened.mock.calls).toHaveLength(1);

			expect((await opened.prompt("/goal budget 500")).stopReason).toBe("end_turn");
			expect(opened.session.getGoalModeState()?.goal.tokenBudget).toBe(500);
			expect(goalUpdates(opened.notifications)).toContainEqual(expect.objectContaining({ tokenBudget: 500 }));

			expect((await opened.prompt("/goal budget off")).stopReason).toBe("end_turn");
			expect(opened.session.getGoalModeState()?.goal.tokenBudget).toBeUndefined();

			const badBefore = opened.notifications.length;
			await opened.prompt("/goal budget 12k");
			await opened.prompt("/goal budget none");
			expect(assistantTexts(opened.notifications.slice(badBefore)).join("")).toContain(
				"Goal budget must be a positive integer or `off`.",
			);
			expect(opened.session.getGoalModeState()?.goal.tokenBudget).toBeUndefined();

			const dupBefore = opened.notifications.length;
			expect((await opened.prompt("/goal Another objective")).stopReason).toBe("end_turn");
			expect(assistantTexts(opened.notifications.slice(dupBefore)).join("")).toContain(GOAL_ALREADY_ACTIVE);
			expect(opened.session.getGoalModeState()?.goal.objective).toBe("Ship the release");

			expect((await opened.prompt("/goal set New objective")).stopReason).toBe("end_turn");
			const replaced = opened.session.getGoalModeState()?.goal;
			expect(replaced?.objective).toBe("New objective");
			expect(replaced?.id).not.toBe(original?.id);
			expect(opened.mock.calls).toHaveLength(2);
			expect(goalUpdates(opened.notifications)).toContainEqual(
				expect.objectContaining({ objective: "New objective" }),
			);
			expect(assistantTexts(opened.notifications)).toContain("new step");
		} finally {
			await opened.cleanup();
		}
	});

	it("blocks Plan mode and goal mode against each other", async () => {
		const opened = await open([{ content: ["goal turn"], stopReason: "stop" }], {
			continuationModes: [],
		});
		try {
			await opened.setMode("plan");
			expect(opened.session.getPlanModeState()?.enabled).toBe(true);
			const refusedGoal = opened.notifications.length;
			await opened.prompt("/goal Cannot start in plan");
			expect(assistantTexts(opened.notifications.slice(refusedGoal)).join("")).toContain(
				"Exit plan mode before starting a goal.",
			);
			expect(opened.session.getGoalModeState()).toBeUndefined();

			await opened.setMode("default");
			await opened.prompt("/goal Now start in default mode");
			expect(opened.session.getGoalModeState()?.goal.objective).toBe("Now start in default mode");
			await expect(opened.setMode("plan")).rejects.toThrow("Exit goal mode first.");
			expect(opened.session.getPlanModeState()?.enabled).not.toBe(true);
		} finally {
			await opened.cleanup();
		}
	});

	it("runs the /guided-goal interview kickoff through ACP without starting a goal", async () => {
		const opened = await open([{ content: ["Which part of the editor first?"], stopReason: "stop" }], {
			continuationModes: ["interactive", "acp"],
		});
		const promptSpy = spyOn(opened.session, "prompt");
		const toolsSpy = spyOn(opened.session, "setActiveToolsByName");
		try {
			expect((await opened.prompt("/guided-goal Ship an editor")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(1);
			expect(opened.session.getGoalModeState()).toBeUndefined();
			expect(promptSpy.mock.calls[0]?.[0]).toContain("Ship an editor");
			expect(toolsSpy.mock.calls.some(call => call[0].includes("goal"))).toBe(true);
			expect(assistantTexts(opened.notifications)).toContain("Which part of the editor first?");
		} finally {
			await opened.cleanup();
		}
	});

	it("journals a completed goal and publishes a final null omp/goal snapshot", async () => {
		const sessionRef: { current: AgentSession | undefined } = { current: undefined };
		const completeThenAnswer: MockHandler = async () => {
			await sessionRef.current?.goalRuntime.completeGoalFromTool();
			return { content: ["Goal summary"], stopReason: "stop" };
		};
		const opened = await open([{ content: ["first step"], stopReason: "stop" }, completeThenAnswer], {
			continuationModes: ["interactive", "acp"],
		});
		sessionRef.current = opened.session;
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);
			expect(opened.session.getGoalModeState()).toBeUndefined();
			expect(goalUpdates(opened.notifications).at(-1)).toBeNull();
			expect(assistantTexts(opened.notifications)).toContain("Goal summary");
		} finally {
			await opened.cleanup();
		}
	});

	it("reconciles the goal and clears omp/goal when /session delete replaces the transcript", async () => {
		const opened = await open([{ content: ["only step"], stopReason: "stop" }], {
			continuationModes: [],
		});
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.session.getGoalModeState()?.goal.objective).toBe("Ship the release");
			const previousSessionId = opened.session.sessionId;

			expect((await opened.prompt("/session delete")).stopReason).toBe("end_turn");
			expect(opened.session.sessionId).not.toBe(previousSessionId);
			expect(opened.session.getGoalModeState()).toBeUndefined();
			expect(opened.mock.calls).toHaveLength(1);
			expect(goalUpdates(opened.notifications).at(-1)).toBeNull();
		} finally {
			await opened.cleanup();
		}
	});

	it("re-arms a no-progress-stopped goal when a host prompt turn runs", async () => {
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				{ content: ["no progress"], stopReason: "stop" },
				{ content: ["host task reply"], stopReason: "stop" },
				{ content: ["continued after host turn"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
		try {
			expect((await opened.prompt("/goal Ship the release")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);
			expect((await opened.prompt("Host check-in")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(4);
			expect(assistantTexts(opened.notifications)).toEqual(
				expect.arrayContaining(["host task reply", "continued after host turn"]),
			);
		} finally {
			await opened.cleanup();
		}
	});

	it("surfaces a continuation dispatch failure to the open prompt and leaves later commands working", async () => {
		const opened = await open(
			[
				{ content: ["first step"], stopReason: "stop" },
				{ content: ["unused"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
		spyOn(opened.session, "promptCustomMessage").mockRejectedValueOnce(new Error("continuation preflight failed"));
		try {
			const failure: unknown = await opened.prompt("/goal Ship the release").catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect(
				failure && typeof failure === "object" && "data" in failure ? JSON.stringify(failure.data) : "",
			).toContain("continuation preflight failed");
			expect(opened.session.getGoalModeState()?.goal.objective).toBe("Ship the release");
			expect((await opened.prompt("/goal show")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(1);
		} finally {
			await opened.cleanup();
		}
	});

	it("drives continuation when a locally handled command runs an extension turn that latches goal settlement", async () => {
		const opened = await open(
			[
				{ content: ["nested turn reply"], stopReason: "stop" },
				{ content: ["continuation after local command"], stopReason: "stop" },
			],
			{ continuationModes: ["interactive", "acp"] },
		);
		await opened.session.goalRuntime.createGoal({ objective: "Existing goal" });
		spyOn(opened.session, "prompt").mockImplementationOnce(async text => {
			await opened.session.promptCustomMessage({ customType: "extension-turn", content: text, display: false });
			return false;
		});
		try {
			expect((await opened.prompt("Run extension command")).stopReason).toBe("end_turn");
			expect(opened.mock.calls).toHaveLength(2);
			expect(assistantTexts(opened.notifications)).toEqual(
				expect.arrayContaining(["nested turn reply", "continuation after local command"]),
			);
		} finally {
			await opened.cleanup();
		}
	});
});
