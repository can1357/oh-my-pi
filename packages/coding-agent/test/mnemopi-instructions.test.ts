/**
 * The Mnemopi instructions state whether automatic retention is enabled: only with `mnemopi.autoRetain`
 * on in a top-level session (a subagent aliases its parent's banks). A session renders its first system
 * prompt before its Mnemopi state exists, so these tests read the prompt each real request carries.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const model = getBundledModel("muse-code", "muse-spark-1.3-contributor");

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

/** What one request's system prompt says about automatic retention. */
function retentionClaim(systemPrompt: readonly string[]): "enabled" | "off" | "promised" | "silent" {
	const text = systemPrompt.join("\n");
	if (/\bnot retained automatically\b/.test(text)) return "off";
	if (/\bretained automatically\b/.test(text)) return "promised";
	if (/\bAutomatic retention of completed turns is enabled for this session\b/.test(text)) return "enabled";
	return "silent";
}

/**
 * Runs `body` with real SDK sessions on one Mnemopi store, capturing every request's system prompt.
 * Mnemopi starts in the background as in production; `started(n)` settles once the n-th start finished.
 */
async function withHarness(
	overrides: Record<string, unknown>,
	body: (harness: {
		systemPrompts: string[][];
		open: (name: string, subagentOf?: AgentSession) => Promise<AgentSession>;
		started: (n: number) => Promise<void>;
	}) => Promise<void>,
): Promise<void> {
	using dir = TempDir.createSync("mnemopi-instructions-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("muse-code", "test-key");
	const systemPrompts: string[][] = [];
	const mock = createMockModel({ handler: { content: [{ type: "text", text: "ok" }] } });
	const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		realStreamFactory(
			settings,
			(streamModel, context, options) => {
				systemPrompts.push([...(context.systemPrompt ?? [])]);
				return mock.stream(streamModel, context, options);
			},
			slow,
		),
	);
	const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const pending = [...starts];
	const realStart = mnemopiBackend.start;
	vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
		await realStart.call(mnemopiBackend, options);
		pending.shift()?.resolve();
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.recallRelevance": "off",
		// Every turn is a retain turn, so a test sees the first turn retained or not.
		"mnemopi.retainEveryNTurns": 1,
		...overrides,
	});
	const sessions: AgentSession[] = [];
	const open = async (name: string, subagentOf?: AgentSession): Promise<AgentSession> => {
		const parentState = subagentOf ? getMnemopiSessionState(subagentOf) : undefined;
		if (subagentOf && !parentState) throw new Error("the parent session has no Mnemopi state");
		const { session } = await sdk.createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml"), { settings, cacheDbPath: ":memory:" }),
			model,
			settings,
			sessionManager: SessionManager.create(dir.path(), dir.join(name)),
			toolNames: [],
			...LEAN_STARTUP,
			rules: [],
			...(subagentOf ? { taskDepth: 1, parentMnemopiSessionState: parentState } : {}),
		});
		sessions.push(session);
		return session;
	};
	try {
		await body({ systemPrompts, open, started: n => starts[n].promise });
	} finally {
		for (const session of sessions.reverse()) await session.dispose();
		auth.close();
	}
}

/** Sends one prompt and waits for the turn's auto-retain, so `lastRetainedTurn` shows whether it ran. */
async function promptAndRetain(session: AgentSession, text: string): Promise<void> {
	const state = getMnemopiSessionState(session);
	if (!state) throw new Error("the session has no Mnemopi state");
	const retains: Promise<void>[] = [];
	const realRetain = state.maybeRetainOnAgentEnd.bind(state);
	state.maybeRetainOnAgentEnd = messages => {
		const retain = realRetain(messages);
		retains.push(retain);
		return retain;
	};
	await session.prompt(text);
	await Promise.all(retains);
}

/** The session id of each transcript row auto-retain wrote to the session's bank, oldest first. */
function transcriptRowSessions(session: AgentSession): string[] {
	const state = getMnemopiSessionState(session);
	if (!state) throw new Error("the session has no Mnemopi state");
	using db = new Database(state.memory.dbPath!);
	return db
		.prepare<{ sessionId: string }, []>(
			"SELECT json_extract(metadata_json, '$.session_id') AS sessionId FROM working_memory WHERE source = 'coding-agent-transcript' ORDER BY rowid",
		)
		.all()
		.map(row => row.sessionId);
}

describe("Mnemopi memory instructions in the system prompt a real session sends", () => {
	it("say automatic retention is enabled in a top-level session with the default settings", async () => {
		await withHarness({}, async harness => {
			const session = await harness.open("main");
			await harness.started(0);
			await promptAndRetain(session, "Say ok.");
			expect(getMnemopiSessionState(session)?.lastRetainedTurn).toBe(1);
			// Rebuild the prompt with the Mnemopi state installed, as a recall or a settings edit does.
			await session.proposeHeadRefresh();
			await promptAndRetain(session, "Say ok again.");
			// The first request's prompt was built before the Mnemopi state existed, the second after it.
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["enabled", "enabled"]);
		});
	}, 60_000);

	it("say turns are not retained automatically with autoRetain off", async () => {
		await withHarness({ "mnemopi.autoRetain": false }, async harness => {
			const session = await harness.open("main");
			await harness.started(0);
			await promptAndRetain(session, "Say ok.");
			expect(getMnemopiSessionState(session)?.lastRetainedTurn).toBe(0);
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["off"]);
		});
	}, 60_000);

	it("say a subagent's turns are not retained automatically, and retain none of them", async () => {
		await withHarness({}, async harness => {
			const parent = await harness.open("main");
			await harness.started(0);
			// The parent's turn writes a transcript row, so the count below can see one.
			await promptAndRetain(parent, "Say ok.");
			const child = await harness.open("child", parent);
			await harness.started(1);
			// Another text than the parent's: Mnemopi folds an identical transcript into the stored row.
			await promptAndRetain(child, "Say ok as the subagent.");
			expect(harness.systemPrompts.map(retentionClaim)).toEqual(["enabled", "off"]);
			expect(transcriptRowSessions(parent)).toEqual([parent.sessionId]);
		});
	}, 60_000);
});
