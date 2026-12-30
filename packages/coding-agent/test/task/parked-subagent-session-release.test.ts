/**
 * A kept-alive subagent that parks must release its AgentSession while its
 * adoption (and therefore revivability) survives. The lifecycle manager holds
 * the run's reviver closure for as long as the agent stays adopted, so anything
 * that closure keeps reachable is retained for the life of the process; a
 * reviver that pins the disposed session leaks one full session graph per
 * spawned subagent.
 */
import { expect, it, vi } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgContextPromotionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "ParkedRelease";
const MOCK_API_SOURCE = "test/parked-subagent-session-release";

const workspace = useMockWorkspace("omp-parked-release-", MOCK_API_SOURCE);

/** Kept out of the test body so no strong local binding outlives the capture. */
function weakRefToLiveSession(id: string): WeakRef<AgentSession> {
	const session = AgentRegistry.global().get(id)?.session;
	if (!session) throw new Error(`subagent ${id} has no live session to observe`);
	return new WeakRef(localSession(session));
}

/** The live session's journal, observed weakly (outside the test body). */
function weakRefToLiveJournal(id: string): WeakRef<object> {
	return new WeakRef(localSession(AgentRegistry.global().get(id)?.session).sessionManager);
}

/** Makes a settings write in the live session's own overlay, then observes the overlay weakly (outside the test body). */
function writeAndObserveLiveSettings(id: string): WeakRef<Settings> {
	const session = localSession(AgentRegistry.global().get(id)?.session);
	cfgContextPromotionEnabled.set(session, true);
	return new WeakRef(session.settings);
}

/**
 * Runs `AGENT_ID` to a finished keep-alive state; `release` drops the mock's session-bound recordings.
 * `offline` runs under `models.offline`, which installs a dispatch-model guard on the session spec.
 * `onModelCall` runs inside each model call, in the async context of the subagent's run.
 */
async function runKeptAliveSubagent(
	opts: { offline?: boolean; onModelCall?: () => void } = {},
): Promise<{ release(): void; close(): void }> {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({
		handler: context => {
			opts.onModelCall?.();
			return (context.tools ?? []).some(tool => tool.name === "yield")
				? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
				: { content: ["label"] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	const availableSpy = vi
		.spyOn(modelRegistry, "getAvailable")
		.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
				...(opts.offline ? { "models.offline": true } : {}),
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...(opts.offline ? { parentActiveProvider: "mock" } : {}),
		});
		expect(result.exitCode).toBe(0);
	} catch (error) {
		authStorage.close();
		throw error;
	}
	return {
		// Recorded mock calls carry stream options with closures bound to the session.
		release: () => {
			mock.reset();
			availableSpy.mockRestore();
		},
		close: () => authStorage.close(),
	};
}

it.each([
	{ name: "default", offline: false },
	{ name: "models.offline dispatch guard", offline: true },
])(
	"releases a parked keep-alive subagent's session while the agent stays revivable ($name)",
	async ({ offline }) => {
		const run = await runKeptAliveSubagent({ offline });
		try {
			const sessionRef = weakRefToLiveSession(AGENT_ID);
			await AgentLifecycleManager.global().park(AGENT_ID);
			expect(AgentRegistry.global().get(AGENT_ID)).toMatchObject({ status: "parked", session: null });
			expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);

			run.release();
			expect(await collected(sessionRef, COLLECT_DEADLINE_MS)).toBe(true);
			// Still adopted after collection: the release did not come from dropping the reviver.
			expect(AgentLifecycleManager.global().has(AGENT_ID)).toBe(true);
		} finally {
			run.close();
		}
	},
	30_000,
);

it("releases a parked subagent's session while something its run started still holds the run's async context", async () => {
	// Process-wide helpers a run starts first (the eval bridge server, idle sweeps) outlive it
	// and keep the async context they were created in, as a snapshot does.
	const contexts: unknown[] = [];
	const run = await runKeptAliveSubagent({
		onModelCall: () => {
			contexts.push(AsyncLocalStorage.snapshot());
		},
	});
	try {
		const sessionRef = weakRefToLiveSession(AGENT_ID);
		const journalRef = weakRefToLiveJournal(AGENT_ID);
		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();
		expect(await collected(sessionRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(journalRef, COLLECT_DEADLINE_MS)).toBe(true);
		// Read after collection, so the contexts were held throughout.
		expect(contexts.length).toBeGreaterThan(0);
	} finally {
		run.close();
	}
}, 40_000);

it("parks without retaining the run's settings overlay and revives with the settings it wrote", async () => {
	const run = await runKeptAliveSubagent();
	try {
		// A write the subagent made to its own settings during the run.
		const settingsRef = writeAndObserveLiveSettings(AGENT_ID);

		await AgentLifecycleManager.global().park(AGENT_ID);
		run.release();
		// The reviver held the run's whole overlay — merged view, memoized values, listener buckets —
		// for as long as the parked agent stayed adopted.
		expect(await collected(settingsRef, COLLECT_DEADLINE_MS)).toBe(true);

		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(cfgContextPromotionEnabled.get(revived)).toBe(true);
	} finally {
		run.close();
	}
}, 30_000);
