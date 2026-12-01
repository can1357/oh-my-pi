import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type MCPLoadResult, MCPManager, type MCPStartupStatus } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { MCP_DISCOVERY_TURN_WAIT_MS } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// Contract: UI/RPC sessions (`hasUI`) defer MCP discovery off startup. A prompt that arrives while MCP servers are
// still connecting must not send its first request without their routes: every later request (and, on resume, the
// previous process) carries them, so a first request without them changes the system prompt bytes and misses the
// provider prompt cache. That covers servers still connecting after discovery's startup window too. The wait is
// bounded, paid by the first turn only, and ends at once on abort.
//
// When the turn stops waiting is observed at `before_agent_start`, emitted right after the wait; the provider request
// follows a fake-time cooperative yield that would blur the deadline. Request contents are asserted at the provider.

const MCP_TOOL_NAME = "mcp__probe_lookup";
/** Margin around the deadline: Bun's fake clock fires a timer 1 ms before it is due. */
const DEADLINE_SLACK_MS = 5;
/** Fake-time ceiling for driving a started turn to its request: the loop's cooperative yield sleeps 20 ms. */
const SEND_MS = 1_000;
/**
 * Real event-loop turns a released turn gets to finish its I/O while fake time stands still (~10 s idle). Fake timers
 * freeze every clock Bun exposes, so only a turn count can bound the wait; 100k turns ran out under CI load.
 */
const RELEASED_TURNS = 20_000_000;
type MCPTools = MCPLoadResult["tools"];

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Spins real event-loop turns (I/O included) without advancing fake timers. */
async function yieldUntil(done: () => boolean, turns = RELEASED_TURNS): Promise<void> {
	for (let turn = 0; turn < turns && !done(); turn++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Advances fake time 1 ms at a time, running real I/O between steps, until `done` or `ms` elapse. */
async function stepUntil(done: () => boolean, ms: number): Promise<void> {
	for (let step = 0; step < ms && !done(); step++) {
		await yieldUntil(done, 20);
		if (!done()) vi.advanceTimersByTime(1);
	}
	await yieldUntil(done, 20);
}

/** Runs the turn's real setup until it parks on its first fake timer (the bounded MCP wait) or starts. */
function parkOnFirstTimer(started: () => boolean): Promise<void> {
	return yieldUntil(() => vi.getTimerCount() > 0 || started());
}

const probeTools = (): MCPTools => [
	{
		name: MCP_TOOL_NAME,
		label: "probe/lookup",
		description: "Look a value up.",
		parameters: type({ q: "string" }),
		mcpServerName: "probe",
		mcpToolName: "lookup",
		execute: async () => ({ content: [{ type: "text", text: "found" }] }),
	},
];

/** Fake server connections: discovery settles when the test closes its window; `getTools` serves what connected. */
function fakeServers() {
	let connected: MCPTools = [];
	const discovery = Promise.withResolvers<MCPLoadResult>();
	const connect = vi.spyOn(MCPManager.prototype, "discoverAndConnect").mockImplementation(() => discovery.promise);
	vi.spyOn(MCPManager.prototype, "getTools").mockImplementation(() => connected);
	return {
		connect,
		/** Closes discovery's startup window with `tools` connected. */
		closeStartupWindow(tools: MCPTools): void {
			connected = tools;
			discovery.resolve({
				tools,
				errors: new Map(),
				connectedServers: tools.length > 0 ? ["probe"] : [],
				exaApiKeys: [],
			});
		},
		/** A server that missed the startup window registers its tools. */
		connectLate(tools: MCPTools): void {
			connected = [...connected, ...tools];
		},
	};
}

async function createDeferredSession(options?: { deferStartupWork?: boolean }) {
	const servers = fakeServers();
	const kit = new LeanSessionKit("@pi-mcp-first-turn-", { keys: ["mock"] });
	cleanups.push(() => kit[Symbol.asyncDispose]());
	const mock = createMockModel({ handler: { content: ["done"] } });
	let turnsStarted = 0;
	const { session, startDeferredInteractiveWork } = await kit.create({
		deferInteractiveStartupWork: options?.deferStartupWork,
		model: mock,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		enableMCP: true,
		hasUI: true,
		extensions: [pi => void pi.on("before_agent_start", () => void turnsStarted++)],
	});
	const systemPrompts: string[] = [];
	session.agent.streamFn = (model, context, streamOptions) => {
		systemPrompts.push((context.systemPrompt ?? []).join("\n"));
		return mock.stream(model, context, streamOptions);
	};
	return { session, servers, startDeferredInteractiveWork, systemPrompts, turnsStarted: () => turnsStarted };
}

/** Drives a started turn to its `count`-th provider request under fake time, then lets it finish for real. */
async function finishTurn(prompted: Promise<unknown>, systemPrompts: string[], count = 1) {
	await stepUntil(() => systemPrompts.length >= count, SEND_MS);
	vi.useRealTimers();
	await prompted;
}

describe("createAgentSession deferred MCP discovery and the first turn", () => {
	it("an early first turn starts MCP discovery without waiting for interactive warmup", async () => {
		const { session, servers, startDeferredInteractiveWork, systemPrompts, turnsStarted } =
			await createDeferredSession({ deferStartupWork: true });
		const started = () => turnsStarted() > 0;
		expect(servers.connect).not.toHaveBeenCalled();
		vi.useFakeTimers();
		const prompted = session.prompt("hello");
		await parkOnFirstTimer(started);
		expect(servers.connect).toHaveBeenCalledTimes(1);
		startDeferredInteractiveWork?.();
		// Without the wait the turn starts within this window, still lacking MCP.
		await stepUntil(started, MCP_DISCOVERY_TURN_WAIT_MS - DEADLINE_SLACK_MS);
		expect(turnsStarted()).toBe(0);
		servers.closeStartupWindow(probeTools());
		vi.useRealTimers();
		await prompted;
		expect(systemPrompts[0]).toContain(MCP_TOOL_NAME);
		expect(servers.connect).toHaveBeenCalledTimes(1);
	});

	it("holds the first turn for servers still connecting after discovery's startup window", async () => {
		const startup = Promise.withResolvers<MCPStartupStatus>();
		vi.spyOn(MCPManager.prototype, "waitForStartup").mockImplementation(() => startup.promise);
		const { session, servers, systemPrompts, turnsStarted } = await createDeferredSession();
		const started = () => turnsStarted() > 0;
		// Discovery returns while the probe server is still connecting.
		servers.closeStartupWindow([]);
		vi.useFakeTimers();
		const prompted = session.prompt("hello");
		await stepUntil(started, 100);
		expect(turnsStarted()).toBe(0);
		// The probe connects within the turn's budget; releasing the startup barrier starts the turn.
		servers.connectLate(probeTools());
		startup.resolve({ connected: ["probe"], pending: [], failed: [] });
		// Fake time stands still, so only the barrier release can start the turn.
		await yieldUntil(started);
		expect(turnsStarted()).toBe(1);
		await finishTurn(prompted, systemPrompts);
		expect(systemPrompts[0]).toContain(MCP_TOOL_NAME);
	});

	it("publishes the tools discovery returned before waiting on slower servers", async () => {
		// A slower server never finishes connecting, so the startup barrier never releases.
		const { promise: neverReady } = Promise.withResolvers<MCPStartupStatus>();
		const barrierReached = Promise.withResolvers<void>();
		vi.spyOn(MCPManager.prototype, "waitForStartup").mockImplementation(() => {
			barrierReached.resolve();
			return neverReady;
		});
		const { session, servers } = await createDeferredSession();
		// Discovery's startup window closes with the probe's tools (e.g. its cached routes) available.
		servers.closeStartupWindow(probeTools());
		await barrierReached.promise;
		// A turn that runs out its wait builds from this prompt, so the routes must already be in it.
		expect(session.agent.state.systemPrompt.join("\n")).toContain(MCP_TOOL_NAME);
	});

	it("starts the first turn at the deadline and does not hold later turns", async () => {
		const { session, systemPrompts, turnsStarted } = await createDeferredSession();
		const started = () => turnsStarted() > 0;
		vi.useFakeTimers();
		const first = session.prompt("first");
		await parkOnFirstTimer(started);
		await stepUntil(started, MCP_DISCOVERY_TURN_WAIT_MS - DEADLINE_SLACK_MS);
		expect(turnsStarted()).toBe(0);
		vi.advanceTimersByTime(2 * DEADLINE_SLACK_MS);
		await yieldUntil(started);
		expect(turnsStarted()).toBe(1);
		await finishTurn(first, systemPrompts);
		expect(systemPrompts).toHaveLength(1);
		expect(systemPrompts[0]).not.toContain(MCP_TOOL_NAME);

		// Discovery is still connecting, but the first turn already paid the wait.
		vi.useFakeTimers();
		const second = session.prompt("second");
		// No fake time passes, so the turn starts only if it does not wait again.
		await yieldUntil(() => turnsStarted() > 1);
		expect(turnsStarted()).toBe(2);
		await finishTurn(second, systemPrompts, 2);
	});

	it("ends the wait at once when the turn is aborted", async () => {
		const { session, systemPrompts, turnsStarted } = await createDeferredSession();
		const started = () => turnsStarted() > 0;
		vi.useFakeTimers();
		let settled = false;
		const prompted = session.prompt("hello").finally(() => {
			settled = true;
		});
		await parkOnFirstTimer(started);
		const aborted = session.abort();
		// Fake time stands still, so only the abort can release the turn.
		await yieldUntil(() => settled);
		expect(settled).toBe(true);
		expect(turnsStarted()).toBe(0);
		vi.useRealTimers();
		await aborted;
		await prompted;
		expect(systemPrompts).toHaveLength(0);
	});
});
