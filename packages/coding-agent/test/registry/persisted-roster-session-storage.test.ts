/**
 * The callers that list a session's persisted subagents read them through
 * that session's storage, not the process default: the Agent Hub's
 * `loadPersisted`, `AgentSession.hydratePersistedSubagents`, and
 * `restoreSession` given the session's storage. Under `session.storage: sql`
 * a child transcript is a row with no file behind it, so a caller that falls
 * back to the default file storage finds no children: the hub and the resumed
 * session's spend miss them, and `omp --restore` restarts none of them.
 *
 * Each case keeps the process default on file storage and puts the session and
 * its child, cut off mid-turn, in a SQLite store only.
 */
import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { taskResult } from "../helpers/Ucodingagen10";

const CHILD_ID = "Stored";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result, no exit record). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];

// File scope, so its teardown (agent dir back, temp dir removed) runs after each case's own cleanups.
const dirs = useTempAgentDir("@omp-persisted-roster-storage-");

describe("persisted subagents read through the session's own storage", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		const previous = defaultSessionStorage();
		setDefaultSessionStorage(new FileSessionStorage());
		cleanups.push(() => setDefaultSessionStorage(previous));
	});

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		// Every cleanup runs, newest first; one that rejects skips neither the others nor the registry reset.
		const failures: unknown[] = [];
		for (const cleanup of cleanups.splice(0).reverse()) {
			try {
				await cleanup();
			} catch (error) {
				failures.push(error);
			}
		}
		AgentRegistry.resetGlobalForTests();
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "test cleanups failed");
	});

	async function sqliteStorage(): Promise<SqlSessionStorage> {
		const client = new SQL("sqlite::memory:");
		cleanups.push(() => client.end());
		const storage = await SqlSessionStorage.create({ client });
		cleanups.push(() => storage.drain());
		return storage;
	}

	/**
	 * A main session in `storage` whose last process started before child {@link CHILD_ID} was cut off
	 * mid-turn (two activations around it), and the child's transcript beside it in the same store.
	 */
	async function storedTree(storage: SessionStorage): Promise<{ root: string; child: string }> {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const main = SessionManager.create(dirs.cwd, path.join(dirs.dir, "sessions"), storage);
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const root = main.getSessionFile();
		if (!root) throw new Error("Expected a persisted session file");
		const child = path.join(root.slice(0, -".jsonl".length), `${CHILD_ID}.jsonl`);
		const writer = await SessionManager.open(child, undefined, storage, {
			initialCwd: dirs.cwd,
			parentSession: root,
			suppressBreadcrumb: true,
		});
		writer.appendSessionInit({ systemPrompt: ["sub prompt"], task: `${CHILD_ID} task`, tools: ["read", "yield"] });
		for (const message of cutOff) writer.appendMessage(message);
		await writer.close();
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		// The child exists only in the store: the process default (file storage) holds neither transcript.
		expect(await storage.exists(child)).toBe(true);
		expect(fs.existsSync(child)).toBe(false);
		expect(fs.existsSync(root)).toBe(false);
		return { root, child };
	}

	it("registers the child when the Agent Hub loads the persisted roster", async () => {
		const storage = await sqliteStorage();
		const { root, child } = await storedTree(storage);
		const registry = new AgentRegistry();

		await createAgentHubRuntime({ registry, sessionFile: root, storage }).loadPersisted(() => true);

		expect(registry.get(CHILD_ID)).toMatchObject({ kind: "sub", status: "parked", sessionFile: child });
	});

	it("registers the child when a resumed session hydrates its persisted subagents", async () => {
		const storage = await sqliteStorage();
		const { root, child } = await storedTree(storage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(root, undefined, storage, { suppressBreadcrumb: true }),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
		});
		cleanups.push(() => session.dispose());

		await session.hydratePersistedSubagents();

		expect(AgentRegistry.global().get(CHILD_ID)).toMatchObject({
			kind: "sub",
			status: "parked",
			sessionFile: child,
		});
	});

	it("restores the interrupted child when restoreSession is given the session's storage", async () => {
		const storage = await sqliteStorage();
		const { root } = await storedTree(storage);
		const active = await SessionManager.open(root, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => active.close());
		const manager = new AsyncJobManager({});
		cleanups.push(async () => {
			await manager.dispose({ timeoutMs: 1000 });
		});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockResolvedValue(taskResult(CHILD_ID, CHILD_ID, { agentSource: "user", task: `${CHILD_ID} task` }));
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session, { storage });

		expect(outcome.subagents).toEqual([CHILD_ID]);
		await manager.getJob(CHILD_ID)!.promise;
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: CHILD_ID, restore: true, message: `${CHILD_ID} task` });
	});
});
