import { Database, type Statement } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { extendRecallWithLegacyBanks, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import * as content from "@oh-my-pi/pi-coding-agent/hindsight/content";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { currentLoopPhase, TempDir } from "@oh-my-pi/pi-utils";
import { memoryRelevanceJudge } from "./helpers/memory-relevance-judge";

// Main still resolves bank paths and clips recall previews with the preloaded modules.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const SESSION_ID = "loop-phase-session";
let checking = false;
let monitoredExecutions = 0;
let violations: { method: string; sql: string; stack: string | undefined }[] = [];
const spies: { mockRestore(): void }[] = [];
let state: MnemopiSessionState | undefined;
let root: TempDir | undefined;
const featureEnv = ["MNEMOPI_POLYPHONIC_RECALL", "MNEMOPI_ENHANCED_RECALL", "MNEMOPI_PROACTIVE_LINKING"];
let savedEnv: (string | undefined)[] = [];

function record(method: string, sql: string): void {
	if (!checking) return;
	monitoredExecutions++;
	if (!currentLoopPhase()?.startsWith("mnemopi.")) {
		violations.push({ method, sql, stack: new Error().stack?.split("\n").slice(1, 7).join("\n") });
	}
}

function spyOnSql(): void {
	const wrapped = new WeakSet<Statement>();
	const wrap = (statement: Statement): Statement => {
		if (wrapped.has(statement)) return statement;
		wrapped.add(statement);
		// Bun installs execution methods on each statement, and query() caches instances.
		for (const method of ["all", "get", "run", "values", "iterate", "raw"] as const) {
			const original = statement[method];
			spies.push(
				spyOn(statement, method).mockImplementation((...args: unknown[]) => {
					record(`Statement.${method}`, String(statement));
					return Reflect.apply(original, statement, args);
				}),
			);
		}
		return statement;
	};
	for (const method of ["query", "prepare"] as const) {
		const original = Database.prototype[method];
		spies.push(
			spyOn(Database.prototype, method).mockImplementation(function (
				this: Database,
				...args: Parameters<typeof original>
			) {
				return wrap(Reflect.apply(original, this, args));
			} as typeof original),
		);
	}
	for (const method of ["run", "exec"] as const) {
		const original = Database.prototype[method];
		spies.push(
			spyOn(Database.prototype, method).mockImplementation(function (
				this: Database,
				...args: Parameters<typeof original>
			) {
				record(`Database.${method}`, args[0]);
				return Reflect.apply(original, this, args);
			} as typeof original),
		);
	}
}

function makeMnemopiConfig(): MnemopiBackendConfig {
	return {
		dbPath: root!.join("mnemopi.db"),
		bank: "project-alpha",
		scoping: "per-project-tagged",
		globalBank: "default",
		autoRecall: true,
		autoRetain: true,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: true,
		retainEveryNTurns: 2,
		recallLimit: 10,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: {
			noEmbeddings: true,
			embeddingModel: undefined,
			embeddingApiUrl: undefined,
			embeddingApiKey: undefined,
			llm: false,
		},
		llmMode: "none",
		llmBaseUrl: undefined,
		llmApiKey: undefined,
		llmModel: undefined,
	};
}

function registerMnemopiState(entries: () => unknown[]): MnemopiSessionState {
	const registered = new MnemopiSessionState({
		sessionId: SESSION_ID,
		config: makeMnemopiConfig(),
		automaticRecallJudge: memoryRelevanceJudge(),
		session: {
			sessionId: SESSION_ID,
			settings: Settings.isolated({
				"memory.backend": "mnemopi",
				"mnemopi.noEmbeddings": true,
				"mnemopi.llmMode": "none",
				"mnemopi.recallRelevance": "on",
			}),
			modelRegistry: {
				getApiKeyForProvider: async () => undefined,
				hasIdleLogin: async () => false,
				resolver: () => async () => undefined,
			} as never,
			sessionManager: {
				getEntries: entries,
				getBranch: entries,
				appendCustomEntry: () => {},
				getCwd: () => "/work/project-alpha",
			} as never,
			getToolCommandEntries: () => [],
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(registered.session, registered);
	return registered;
}

beforeEach(() => {
	checking = false;
	monitoredExecutions = 0;
	violations = [];
	resetSettingsForTest();
	resetMemoryForTests();
	savedEnv = featureEnv.map(key => process.env[key]);
	for (const key of featureEnv) delete process.env[key];
	spyOnSql();
	expect(currentLoopPhase()).toBeUndefined();
	checking = true;
	try {
		using control = new Database(":memory:");
		control.query("SELECT 1").get();
	} finally {
		checking = false;
	}
	expect(violations).toHaveLength(1);
	violations = [];
	monitoredExecutions = 0;
	root = TempDir.createSync("mnemopi-agent-loop-phase-");
});

afterEach(async () => {
	checking = false;
	try {
		await state?.dispose();
	} finally {
		state = undefined;
		for (const spy of spies.splice(0).reverse()) spy.mockRestore();
		resetMemoryForTests();
		resetSettingsForTest();
		for (const [index, key] of featureEnv.entries()) {
			if (savedEnv[index] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[index];
		}
		await root?.remove();
		root = undefined;
	}
});

// The store worker owns every bank connection, so a large or locked store cannot stall the TUI (#22061).
it("runs no SQLite on the main thread across scoped session memory flows", async () => {
	const entries = Array.from({ length: 5 }, (_, index) => ({
		type: "message",
		message: { role: "user", content: `espresso launch checklist turn ${index + 1}` },
	}));
	let visibleTurns = 1;
	expect(currentLoopPhase()).toBeUndefined();
	checking = true;
	try {
		state = registerMnemopiState(() => entries.slice(0, visibleTurns));
		await state.opened();
		await state.promoteEligibleWorkingMemory();
		await state.maybeRetainOnAgentEnd([] as never); // Gate turn.
		expect(state.lastRetainedTurn).toBe(0);
		visibleTurns = 2;
		await state.maybeRetainOnAgentEnd([] as never); // Retain turn.
		expect(state.lastRetainedTurn).toBe(2);
		visibleTurns = 3;
		await state.forceRetainCurrentSession();
		expect(state.lastRetainedTurn).toBe(3);

		const remember = (text: string) => state!.rememberScoped(text, { source: "test", scope: "bank", extract: false });
		const wiki = "espresso launch checklist lives in the ops wiki";
		const preference = "The user prefers espresso while preparing the launch checklist";
		const updateId = await remember(wiki);
		const invalidateId = await remember("espresso checklist has an obsolete rotation");
		const forgetId = await remember("espresso checklist has a temporary note");
		await state.rememberScoped(
			preference,
			{ source: "test", scope: "global", extract: false },
			state.getGlobalRetainTarget(),
		);
		const prepared = await state.beforeAgentStartPrompt("espresso launch checklist");
		expect(prepared?.context).toContain("espresso");
		expect(prepared?.commit()).toBe(true);
		expect(
			await state.recallForCompaction([{ role: "user", content: "espresso launch checklist" }] as never),
		).toContain("espresso");
		const recalled = await state.recallResultsScoped("project alpha espresso launch checklist");
		expect(recalled.map(result => result.content)).toEqual(expect.arrayContaining([wiki, preference]));
		expect(state.formatScopedRecallWithIds(recalled)).toContain(updateId);
		expect(await state.formatContextScoped(recalled)).toContain("espresso");
		expect(await state.formatContextScoped(recalled, "json")).toContain("espresso");
		expect((await state.getScopedMemory(updateId))?.row.content).toContain("ops wiki");
		expect(await state.getScopedStats()).toHaveLength(2);
		expect(await state.editScopedMemory("update", updateId, { content: "espresso checklist moved" })).toMatchObject({
			status: "updated",
		});
		expect(await state.editScopedMemory("invalidate", invalidateId)).toMatchObject({ status: "invalidated" });
		expect(await state.editScopedMemory("forget", forgetId)).toMatchObject({ status: "deleted" });

		visibleTurns = 4;
		await state.consolidate({ full: true, retain: true });
		expect(state.lastRetainedTurn).toBe(4);
		visibleTurns = 5;
		const sleepSpy = spyOn(Bun, "sleep").mockReturnValue(Promise.withResolvers<void>().promise);
		try {
			await state.dispose({ timeoutMs: 30_000 });
		} finally {
			sleepSpy.mockRestore();
		}
		state = undefined;
	} finally {
		checking = false;
	}
	expect(currentLoopPhase()).toBeUndefined();
	expect(violations).toEqual([]);
	expect(monitoredExecutions).toBe(0);
});

it("labels the SQLite statements diagnostics and legacy-bank discovery run on the main thread", async () => {
	const activeCwd = path.resolve("/work/project-alpha");
	const legacyBank = "legacy-label-probe";
	const legacyBankDir = root!.join("banks", legacyBank);
	await fs.mkdir(legacyBankDir, { recursive: true });
	{
		using db = new Database(path.join(legacyBankDir, "mnemopi.db"), { create: true });
		db.exec("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, metadata_json TEXT)");
		db.run("INSERT INTO working_memory (id, content, metadata_json) VALUES (?, ?, ?)", [
			"legacy-row",
			"legacy espresso checklist",
			JSON.stringify({ cwd: activeCwd }),
		]);
	}
	state = registerMnemopiState(() => []);
	await state.rememberScoped("espresso launch checklist lives in the ops wiki", { source: "test", extract: false });
	expect(currentLoopPhase()).toBeUndefined();
	checking = true;
	try {
		const diagnostics = await mnemopiBackend.diagnose?.(root!.path(), activeCwd, state.session);
		expect(diagnostics).toContain("project-alpha");
		const afterDiagnostics = monitoredExecutions;
		expect(afterDiagnostics).toBeGreaterThan(0);
		expect(extendRecallWithLegacyBanks(["project-alpha", "default"], state.config.dbPath, activeCwd)).toContain(
			legacyBank,
		);
		expect(monitoredExecutions).toBeGreaterThan(afterDiagnostics);
	} finally {
		checking = false;
	}
	expect(currentLoopPhase()).toBeUndefined();
	expect(violations).toEqual([]);
});

it("labels recall query truncation on every recall path", async () => {
	const truncate = content.truncateRecallQuery;
	const phases: (string | undefined)[] = [];
	spies.push(
		spyOn(content, "truncateRecallQuery").mockImplementation((...args: Parameters<typeof truncate>) => {
			phases.push(currentLoopPhase());
			return truncate(...args);
		}),
	);
	const entries = [{ type: "message", message: { role: "user", content: "espresso launch checklist" } }];
	state = registerMnemopiState(() => entries);
	await state.beforeAgentStartPrompt("espresso launch checklist");
	await state.recallForCompaction([{ role: "user", content: "espresso launch checklist" }] as never);
	await state.maybeRecallOnAgentStart();
	expect(phases).toEqual(["mnemopi.recall", "mnemopi.recall", "mnemopi.recall"]);
});
