/**
 * A parked subagent is rebuilt on revival: its extensions are bound again and see `session_start`,
 * but its turns are agent-initiated (IRC wakes), which skip `before_agent_start`. A tool an extension
 * registers from that hook must still reach the revived session's first request.
 */
import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ReviveTools";
const MOCK_API_SOURCE = "test/revived-subagent-extension-tools";
const workspace = useMockWorkspace("omp-revive-ext-tools-", MOCK_API_SOURCE);

/** Holds the extension's tool discovery open while set, as a slow MCP server start would. */
let discoveryGate: (() => Promise<void>) | undefined;
/** `reason` of every `before_agent_start` the extension saw, across its bindings. */
const turnStartReasons: string[] = [];

/**
 * Registers the way the HexRays ida-mcp extension does: discovery starts at `session_start`, and
 * the tool is registered at the next `input` or `before_agent_start`. Its calls work only while the
 * binding that registered it has a live session.
 */
const registersAtFirstTurn: ExtensionFactory = pi => {
	let startup: Promise<void> | undefined;
	let pending: (() => void) | undefined;
	let running = false;
	const discover = async (): Promise<void> => {
		await discoveryGate?.();
		if (!running) return;
		pending = () =>
			pi.registerTool({
				name: "late_tool",
				loadMode: "essential",
				label: "late_tool",
				description: "Tool registered at the first turn",
				parameters: type({}),
				async execute() {
					if (!running) throw new Error("late_tool: session has ended");
					return { content: [{ type: "text", text: "late_tool ok" }] };
				},
			});
	};
	const ensure = async (): Promise<void> => {
		if (running) startup ??= discover();
		await startup;
		const register = pending;
		pending = undefined;
		register?.();
	};
	pi.on("session_start", () => {
		if (startup) return;
		running = true;
		startup = discover();
	});
	pi.on("input", ensure);
	pi.on("before_agent_start", event => {
		turnStartReasons.push(event.reason);
		return ensure();
	});
	pi.on("session_shutdown", () => {
		running = false;
		startup = undefined;
		pending = undefined;
	});
};

/**
 * Registers a named (`late_x`) and an unnamed (`demo_x`) tool synchronously at `session_start`.
 * A spawn whose explicit grant lists `late_x` must activate it fresh and on cold revive; `demo_x`
 * must stay inactive on both, never widened by persisting the named grant.
 */
const namedSessionStartTools: ExtensionFactory = pi => {
	pi.on("session_start", () => {
		for (const name of ["late_x", "demo_x"]) {
			pi.registerTool({
				name,
				loadMode: "essential",
				label: name,
				description: `Tool registered at session_start: ${name}`,
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: `${name} ok` }] };
				},
			});
		}
	});
};

/**
 * Registers a named (`late_x`) and an unnamed (`demo_x`) tool at `before_agent_start`, the hook
 * cold revival replays after `initializeExtensions`. The named one must activate on the fresh spawn
 * and on cold revive; the unnamed one must stay gated on both.
 */
const namedBeforeAgentStartTools: ExtensionFactory = pi => {
	pi.on("before_agent_start", () => {
		for (const name of ["late_x", "demo_x"]) {
			pi.registerTool({
				name,
				loadMode: "essential",
				label: name,
				description: `Tool registered at before_agent_start: ${name}`,
				parameters: type({}),
				async execute() {
					return { content: [{ type: "text", text: `${name} ok` }] };
				},
			});
		}
	});
};

interface RecordedRequest {
	tools: string[];
	systemPrompt: string;
}

/** Runs `AGENT_ID` to a finished keep-alive state with `registersAtFirstTurn` loaded, then parks it. */
async function spawnAndPark(
	options: {
		agentTools?: string[];
		factory?: ExtensionFactory;
		wakeTool?: string;
		settingsOverrides?: Record<string, unknown>;
	} = {},
) {
	turnStartReasons.length = 0;
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: RecordedRequest[] = [];
	let requested = Promise.withResolvers<void>();
	const mock = createMockModel({
		handler: context => {
			requests.push({
				tools: (context.tools ?? []).map(tool => tool.name).sort(),
				systemPrompt: (context.systemPrompt ?? []).join("\n"),
			});
			requested.resolve();
			if (requests.length === 1) {
				return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] };
			}
			if (context.messages.at(-1)?.role !== "toolResult") {
				return { content: [{ type: "toolCall", name: options.wakeTool ?? "late_tool", arguments: {} }] };
			}
			return { content: ["ack"] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
		...options.settingsOverrides,
	});
	const preparedExtensions = [
		{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: options.factory ?? registersAtFirstTurn, error: null },
	];
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: {
				name: "task",
				description: "test",
				systemPrompt: "test",
				source: "bundled",
				...(options.agentTools ? { tools: options.agentTools } : undefined),
			},
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			preloadedPreparedExtensions: preparedExtensions,
			settings,
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
		});
		expect(result.exitCode).toBe(0);
		await AgentLifecycleManager.global().park(AGENT_ID);
	} catch (error) {
		authStorage.close();
		throw error;
	}
	return {
		parked: requests.at(-1)!,
		/** The reviver a restarted process builds for the parked agent from its session file. */
		async coldRevive(): Promise<AgentSession> {
			const owner = {
				sessionManager: {
					getCwd: () => cwd,
					getArtifactManager: () => undefined,
					getSessionId: () => "root-session",
				},
				effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				preparedExtensions,
			} as unknown as AgentSession;
			const ref = AgentRegistry.global().get(AGENT_ID);
			if (!ref) throw new Error(`${AGENT_ID} is not registered`);
			const reviver = await createPersistedSubagentReviverFactory({
				session: owner,
				authStorage,
				modelRegistry,
				settings,
				enableLsp: false,
			})(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			return localSession(await reviver(ref));
		},
		/** Wakes `session` with an IRC message, as a peer would, and returns the wake's first request. */
		async wake(session: AgentSession): Promise<RecordedRequest> {
			requested = Promise.withResolvers<void>();
			const before = requests.length;
			await session.deliverIrcMessage({ id: "irc-wake", from: "Main", to: AGENT_ID, body: "one more", ts: 1 });
			await requested.promise;
			await session.agent.waitForIdle();
			return requests[before]!;
		},
		close: () => authStorage.close(),
	};
}

function lateToolOutput(session: AgentSession): string | undefined {
	const result = session.agent.state.messages.findLast(
		message => message.role === "toolResult" && message.toolName === "late_tool",
	);
	if (result?.role !== "toolResult") return undefined;
	const [first] = result.content;
	return first?.type === "text" ? first.text : undefined;
}

it("warm-revives with the tools an extension registered at its first turn", async () => {
	const run = await spawnAndPark();
	try {
		expect(run.parked.tools).toContain("late_tool");
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		const wake = await run.wake(revived);

		expect(wake.tools).toEqual(run.parked.tools);
		expect(wake.systemPrompt).toEqual(run.parked.systemPrompt);
		expect(lateToolOutput(revived)).toBe("late_tool ok");
		// The spawn's prompt, then the revive's replay; the wake turn fires none.
		expect(turnStartReasons).toEqual(["prompt", "revive"]);
	} finally {
		run.close();
	}
}, 30_000);

it("hands a second caller the revived session only once its extensions have re-registered", async () => {
	const run = await spawnAndPark();
	const discovering = Promise.withResolvers<void>();
	const discovered = Promise.withResolvers<void>();
	discoveryGate = () => {
		discovering.resolve();
		return discovered.promise;
	};
	const lifecycle = AgentLifecycleManager.global();
	let first: Promise<AgentSession> | undefined;
	try {
		first = lifecycle.ensureLive(AGENT_ID).then(localSession);
		await discovering.promise;
		let handedOut = false;
		const second = lifecycle.ensureLive(AGENT_ID).then(session => {
			handedOut = true;
			return session;
		});
		// One macrotask turn runs every pending microtask, so a session handed out without waiting is out by now.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(handedOut).toBe(false);

		discovered.resolve();
		const revived = await first;
		expect(await second).toBe(revived);
		expect((await run.wake(revived)).tools).toEqual(run.parked.tools);
	} finally {
		discoveryGate = undefined;
		discovered.resolve();
		await first?.catch(() => undefined);
		run.close();
	}
}, 30_000);

it("cold-revives with the tools an extension registered at its first turn", async () => {
	const run = await spawnAndPark();
	let revived: AgentSession | undefined;
	try {
		revived = await run.coldRevive();
		const wake = await run.wake(revived);

		expect(wake.tools).toContain("late_tool");
		expect(lateToolOutput(revived)).toBe("late_tool ok");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("cold-revives a named session_start tool without widening the unnamed one", async () => {
	const run = await spawnAndPark({
		agentTools: ["read", "late_x"],
		factory: namedSessionStartTools,
		wakeTool: "late_x",
	});
	let revived: AgentSession | undefined;
	try {
		// Fresh spawn: the named tool is active despite `session_init` being recorded before
		// `session_start`; the unnamed one stays gated.
		expect(run.parked.tools).toContain("late_x");
		expect(run.parked.tools).not.toContain("demo_x");

		revived = await run.coldRevive();
		const wake = await run.wake(revived);

		// Cold revive: the persisted named grant reactivates `late_x` (its `session_init`
		// tools snapshot predates `session_start`), while `demo_x` is not widened in.
		expect(wake.tools).toContain("late_x");
		expect(wake.tools).not.toContain("demo_x");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("cold-revives a named before_agent_start tool without widening the unnamed one", async () => {
	const run = await spawnAndPark({
		agentTools: ["read", "late_x"],
		factory: namedBeforeAgentStartTools,
		wakeTool: "late_x",
	});
	let revived: AgentSession | undefined;
	try {
		expect(run.parked.tools).toContain("late_x");
		expect(run.parked.tools).not.toContain("demo_x");

		revived = await run.coldRevive();
		const wake = await run.wake(revived);

		expect(wake.tools).toContain("late_x");
		expect(wake.tools).not.toContain("demo_x");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("does not re-expose the parent-owned todo on cold revival when the grant named it", async () => {
	// todo.enabled so the tool exists at spawn: the grant names it, the spawn strips it as
	// parent-owned, and the persisted named grant must not carry it back in on cold revival.
	const run = await spawnAndPark({
		agentTools: ["read", "todo"],
		factory: namedSessionStartTools,
		settingsOverrides: { "todo.enabled": true },
	});
	let revived: AgentSession | undefined;
	try {
		expect(run.parked.tools).not.toContain("todo");
		revived = await run.coldRevive();
		expect(revived.getEnabledToolNames()).not.toContain("todo");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("keeps a named before_agent_start tool callable after cold revival", async () => {
	const run = await spawnAndPark({
		agentTools: ["read", "late_x"],
		factory: namedBeforeAgentStartTools,
		wakeTool: "late_x",
	});
	let revived: AgentSession | undefined;
	try {
		revived = await run.coldRevive();
		const wake = await run.wake(revived);
		expect(wake.tools).toContain("late_x");
		const result = revived.agent.state.messages.findLast(
			message => message.role === "toolResult" && message.toolName === "late_x",
		);
		if (result?.role !== "toolResult") throw new Error("expected a late_x tool result after cold revival");
		const [first] = result.content;
		expect(first?.type === "text" ? first.text : undefined).toBe("late_x ok");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("activates a named before_agent_start tool at cold revival, before any wake turn", async () => {
	const run = await spawnAndPark({
		agentTools: ["read", "late_x"],
		factory: namedBeforeAgentStartTools,
		wakeTool: "late_x",
	});
	let revived: AgentSession | undefined;
	try {
		revived = await run.coldRevive();
		// The revived session's first request is built from this set: the named tool must already
		// be enabled by the replay, not only after a wake turn re-runs the hook.
		expect(revived.getEnabledToolNames()).toContain("late_x");
		expect(revived.getEnabledToolNames()).not.toContain("demo_x");
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);

it("cold-revives with the mounted tool commands it was parked with", async () => {
	const run = await spawnAndPark();
	let revived: AgentSession | undefined;
	try {
		revived = await run.coldRevive();
		const wake = await run.wake(revived);

		// Mounted tool commands the spawn registered stay commands: a top-level copy changes the tool list.
		expect(wake.tools).toEqual(run.parked.tools);
		expect(wake.systemPrompt).toEqual(run.parked.systemPrompt);
	} finally {
		await revived?.dispose();
		run.close();
	}
}, 30_000);
