/**
 * Runs a kept-alive subagent to its finished state, parks it, drops the mock's session-bound recordings, and
 * prints whether the object its check watches was collected: the parked session (`session`) or the settings
 * overlay the run wrote (`settings`), with what the check also reads. `offline` runs under `models.offline`,
 * which installs a dispatch-model guard on the session spec. With `held`, the probe keeps the watched object
 * itself: the control, which must not be collected.
 *
 * Run it in a process of its own with `BUN_JSC_useConcurrentJIT=0`. With concurrent JIT on, an optimizing-JIT
 * plan still in the background compile worklist keeps what it refers to reachable until a compiler thread
 * finishes it; in a process whose earlier work made the session code hot, that kept the watched object for
 * seconds after the reviver let it go.
 */
import { vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgContextPromotionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { collected, liveAfterGc } from "../helpers/gc";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings } from "../helpers/Ucodingagen10";

const [watched, reference, mode] = process.argv.slice(2);
if (
	(watched !== "session" && watched !== "settings") ||
	(reference !== "dropped" && reference !== "held") ||
	(mode !== "default" && mode !== "offline")
) {
	throw new Error("usage: parked-subagent-release-probe <session|settings> <dropped|held> <default|offline>");
}
const offline = mode === "offline";

const AGENT_ID = "ParkedRelease";
const MOCK_API_SOURCE = "test/parked-subagent-session-release";
/**
 * How long the probe polls with full collections before it falls back to counting them. With concurrent JIT off,
 * 342 of 343 runs on a shared 2-CPU host released within 279 ms and one at 1.9 s; in the 223 of them that counted,
 * the first or second collection after the release found the object gone, whatever the pause between collections.
 */
const COLLECT_BOUND_MS = 2_000;

/** What the probe keeps itself in the `held` control. */
const held: object[] = [];

/** Kept out of the main flow so no strong local binding outlives the capture. */
function weakRefToLiveSession(id: string): WeakRef<AgentSession> {
	const session = AgentRegistry.global().get(id)?.session;
	if (!session) throw new Error(`subagent ${id} has no live session to observe`);
	const live = localSession(session);
	if (reference === "held") held.push(live);
	return new WeakRef(live);
}

/** Makes a settings write in the live session's own overlay, then observes the overlay weakly. */
function writeAndObserveLiveSettings(id: string): WeakRef<Settings> {
	const session = localSession(AgentRegistry.global().get(id)?.session);
	cfgContextPromotionEnabled.set(session, true);
	if (reference === "held") held.push(session.settings);
	return new WeakRef(session.settings);
}

/**
 * Whether `ref`'s target is collected, and how long the collections ran: polled for {@link COLLECT_BOUND_MS}, then
 * over {@link liveAfterGc}'s turns, so a slow host that used up the bound before its second collection still gets it.
 */
async function collect(ref: WeakRef<object>): Promise<{ collected: boolean; waitedMs: number }> {
	const started = performance.now();
	const done = (await collected(ref, COLLECT_BOUND_MS)) || (await liveAfterGc([ref])) === 0;
	return { collected: done, waitedMs: Math.round(performance.now() - started) };
}

/** Runs `AGENT_ID` to a finished keep-alive state; `release` drops the mock's session-bound recordings. */
async function runKeptAliveSubagent(workspace: TempDir): Promise<{ release(): void; close(): void }> {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({
		handler: context =>
			(context.tools ?? []).some(tool => tool.name === "yield")
				? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
				: { content: ["label"] },
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	const availableSpy = vi
		.spyOn(modelRegistry, "getAvailable")
		.mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	try {
		const result = await runSubprocess({
			cwd: workspace.join("home", "work"),
			artifactsDir: workspace.join("artifacts"),
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report done",
			index: 0,
			id: AGENT_ID,
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"async.enabled": false,
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
				...(offline ? { "models.offline": true } : {}),
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			...(offline ? { parentActiveProvider: "mock" } : {}),
		});
		if (result.exitCode !== 0) throw new Error(`the subagent run exited ${result.exitCode}: ${result.stderr}`);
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

const workspace = await TempDir.create("@omp-parked-release-");
const home = workspace.join("home");
// Keep project discovery under the isolated home, including on Windows.
await fs.mkdir(path.join(home, "work"), { recursive: true });
await fs.mkdir(workspace.join("artifacts"));
process.env.HOME = home;
Bun.env.HOME = home;
vi.spyOn(os, "homedir").mockReturnValue(home);
setAgentDir(path.join(home, ".omp", "agent"));
registerMockApi(MOCK_API_SOURCE);

let report: Record<string, unknown>;
try {
	const run = await runKeptAliveSubagent(workspace);
	try {
		if (watched === "session") {
			const sessionRef = weakRefToLiveSession(AGENT_ID);
			await AgentLifecycleManager.global().park(AGENT_ID);
			const entry = AgentRegistry.global().get(AGENT_ID);
			// The ref's session cannot cross the process boundary: report only whether it still has one.
			const parked = entry && { status: entry.status, session: entry.session && "attached" };
			const adoptedAtPark = AgentLifecycleManager.global().has(AGENT_ID);
			run.release();
			const collection = await collect(sessionRef);
			report = { ...collection, parked, adoptedAtPark, adoptedAfter: AgentLifecycleManager.global().has(AGENT_ID) };
		} else {
			// A write the subagent made to its own settings during the run.
			const settingsRef = writeAndObserveLiveSettings(AGENT_ID);
			await AgentLifecycleManager.global().park(AGENT_ID);
			run.release();
			const collection = await collect(settingsRef);
			const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
			report = { ...collection, revivedSetting: cfgContextPromotionEnabled.get(revived) };
		}
	} finally {
		run.close();
	}
} finally {
	await AgentLifecycleManager.global().dispose();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	// Release SQLite handles before deleting the workspace on Windows.
	AgentStorage.close();
	closeModelCache();
	await workspace.remove();
}

process.stdout.write(JSON.stringify(report));
