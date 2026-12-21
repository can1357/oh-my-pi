/**
 * A subagent is routable for IRC as soon as its session attaches to the registry, before the
 * executor finishes startup and dispatches the assignment. A message that lands in that window
 * must not start a turn the assignment never reaches (#17587).
 */
import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { IrcBus, type IrcSend } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "EarlyIrc";
const IRC_BODY = "which files do you own?";
const ASSIGNMENT = "Target: src/gate.ts. Change: add the ownership gate.";
const MOCK_API_SOURCE = "test/subagent-irc-before-assignment";
const workspace = useMockWorkspace("omp-irc-before-assignment-", MOCK_API_SOURCE, { irc: true });

it.each([
	{ label: "the parent", from: MAIN_AGENT_ID, ownTurn: false },
	{ label: "a peer", from: "SiblingScout", ownTurn: true },
	{ label: "a parent progress note", from: MAIN_AGENT_ID, ownTurn: false, progress: true },
	{ label: "a direct parent notice", from: MAIN_AGENT_ID, ownTurn: false, notice: true },
	{ label: "a parked parent notice", from: MAIN_AGENT_ID, ownTurn: false, notice: true, parked: true },
])(
	"delivers the assignment when $label reaches the subagent during startup",
	async ({ from, ownTurn, notice, parked, progress }) => {
		const cwd = workspace.join("home", "work");
		const artifactsDir = workspace.join("artifacts");

		// `session_start` runs after the session is IRC-routable and before the assignment dispatches;
		// a slow extension start widens that window the way a slow MCP/plugin start does.
		const startup = Promise.withResolvers<void>();
		const startupEntered = Promise.withResolvers<void>();
		const slowStart: ExtensionFactory = pi => {
			pi.on("session_start", async () => {
				startupEntered.resolve();
				await startup.promise;
			});
		};

		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const body = notice ? "Build finished." : progress ? "Build started." : IRC_BODY;
		const message = { from, to: AGENT_ID, body, notice, progress } satisfies IrcSend;
		const requests: string[] = [];
		const ircSeen = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: context => {
				// Everything the model was sent besides its own turns.
				const sent = context.messages
					.filter(message => message.role !== "assistant")
					.map(message => JSON.stringify(message.content))
					.join("\n");
				requests.push(sent);
				if (sent.includes(message.body)) ircSeen.resolve();
				if (!sent.includes(ASSIGNMENT)) return { content: ["Context arrived without a task."] };
				return { content: [requests.length === 1 ? "done" : "src/gate.ts"] };
			},
		});
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		const settings = quietWorkerSettings({
			"todo.enabled": false,
			modelRoles: { default: "mock/mock-model" },
		});

		try {
			const bus = IrcBus.global();
			if (parked) bus.park(message);
			const running = runSubprocess({
				cwd,
				artifactsDir,
				agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
				task: ASSIGNMENT,
				index: 0,
				id: AGENT_ID,
				modelOverride: "mock/mock-model",
				parentAgentId: MAIN_AGENT_ID,
				authStorage,
				modelRegistry,
				preloadedPreparedExtensions: [
					{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: slowStart, error: null },
				],
				settings,
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			await startupEntered.promise;
			const handle = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!handle) throw new Error(`${AGENT_ID} is not routable during startup`);
			const session = localSession(handle);
			if (!parked) await bus.send(message);
			mockSchedulerWaitWithClock();
			startup.resolve();

			const result = await running;
			expect(result.exitCode).toBe(0);
			if (ownTurn) await ircSeen.promise;
			await session.waitForIdle();
			// Every turn sees the assignment. The parent's message rides the assignment's turn; a peer's
			// waits for a turn of its own after the run, whose result must not answer the peer.
			expect(requests.every(request => request.includes(ASSIGNMENT))).toBe(true);
			expect(requests[0]!.includes(message.body)).toBe(!ownTurn);
			if (notice) expect(requests[0]).toContain("no reply is expected");
			if (progress) expect(requests[0]).toContain("reply follows later");
			if (notice || progress) expect(requests).toHaveLength(1);
		} finally {
			authStorage.close();
		}
	},
	30_000,
);
