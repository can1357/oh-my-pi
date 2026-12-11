// Memory tools and the Mnemopi backend: Hindsight tests spy on `HindsightApi.prototype` with stubbed
// session state; Mnemopi tests run against real temp SQLite banks.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getManagedSkillsDir } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import type { MnemopiBank } from "@oh-my-pi/pi-coding-agent/mnemopi/bank";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import {
	getMnemopiScopedDbPaths,
	getMnemopiSessionState,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { MemoryEditTool } from "@oh-my-pi/pi-coding-agent/tools/memory-edit";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryReflectTool } from "@oh-my-pi/pi-coding-agent/tools/memory-reflect";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { SearchMentalModelsTool } from "@oh-my-pi/pi-coding-agent/tools/memory-search-mental-models";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { currentLoopPhase, isEnoent, logger, TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { asGlobalFetch } from "./helpers/fetch-mock";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

const TEST_SESSION_ID = "test-session-id";
const ALPHA = "/work/project-alpha";
const NOTE = { scope: "bank", extract: false, source: "test" } as const;
const NO_MEMORIES = "No relevant memories found.";
const NO_REFLECTION = "No relevant information found to reflect on.";
let registeredState: HindsightSessionState | undefined;
let registeredMnemopiState: MnemopiSessionState | undefined;
let tmp: TempDir;
let originalAgentDir: string;

beforeEach(() => {
	resetSettingsForTest();
	// Close any leaked default Mnemopi instance so its SQLite handle doesn't lock temp DBs on Windows.
	resetMemoryForTests();
	tmp = TempDir.createSync("memory-tools-");
	originalAgentDir = getAgentDir();
	setAgentDir(tmp.join("agent"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	registeredState?.dispose();
	registeredState = undefined;
	await registeredMnemopiState?.dispose();
	registeredMnemopiState = undefined;
	resetMemoryForTests();
	setAgentDir(originalAgentDir);
	await tmp.remove().catch(() => {});
});

const dbPath = () => tmp.join("mnemopi.db");

function makeSession(settings: Settings): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => TEST_SESSION_ID,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => registeredState,
		getMnemopiSessionState: () => registeredMnemopiState,
	} as unknown as ToolSession;
}

const HINDSIGHT_LEARN = { "hindsight.apiUrl": "http://localhost:8888", "autolearn.enabled": true };
const hindsightSession = (overrides: Record<string, unknown> = {}) =>
	makeSession(Settings.isolated({ "memory.backend": "hindsight", ...overrides }));
const mnemopiSession = (overrides: Record<string, unknown> = {}) =>
	makeSession(Settings.isolated({ "memory.backend": "mnemopi", ...overrides }));

const retain = (session: ToolSession, items: { content: string; context?: string; scope?: "global" | "project" }[]) =>
	MemoryRetainTool.createIf(session)!.execute("call", { items });
const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) => result.content[0]?.text;
const recallText = async (session: ToolSession, query: string) =>
	textOf(await MemoryRecallTool.createIf(session)!.execute("call", { query }));
const reflectText = async (session: ToolSession, query: string, context?: string) =>
	textOf(await MemoryReflectTool.createIf(session)!.execute("call", { query, context }));
const GLOBAL_LESSON = {
	memory: "A cross-project lesson must not become project-local.",
	scope: "global",
	skill: { action: "create", name: "global-lesson", description: "Shared lesson.", body: "# Shared lesson" },
} as const;
const skillMinted = () => Bun.file(path.join(getManagedSkillsDir(), "global-lesson", "SKILL.md")).exists();

interface RegisterStateOptions {
	retainTags?: string[];
	recallTags?: string[];
	recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	config?: Partial<HindsightConfig>;
	emitNotice?: (...args: unknown[]) => void;
}

function registerState(opts: RegisterStateOptions = {}): HindsightSessionState {
	const state = new HindsightSessionState({
		sessionId: TEST_SESSION_ID,
		client: new HindsightApi({ baseUrl: "http://localhost:8888" }),
		bankId: "test-bank",
		retainTags: opts.retainTags,
		recallTags: opts.recallTags,
		recallTagsMatch: opts.recallTagsMatch,
		config: { ...loadHindsightConfig(Settings.isolated()), scoping: "global", globalScope: false, ...opts.config },
		session: {
			sessionId: TEST_SESSION_ID,
			sessionManager: { getEntries: () => [] } as never,
			emitNotice: opts.emitNotice ?? (() => {}),
			getHindsightSessionState: () => registeredState,
		} as never,
		banksSet: new Set(),
		lastRetainedTurn: 0,
		hasRecalledForFirstTurn: false,
	});
	registeredState = state;
	return state;
}

/** Mocks bank creation and batch retention; `requests()` lists each call's `{ content, tags }` items. */
function spyRetainBatch() {
	vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
	const spy = vi.spyOn(HindsightApi.prototype, "retainBatch").mockResolvedValue({} as never);
	const requests = () => spy.mock.calls.map(([, items]) => items.map(({ content, tags }) => ({ content, tags })));
	return { spy, requests };
}

/** Undelivered outbox events, across destinations. */
async function outboxEvents(): Promise<string[]> {
	const names = await fs
		.readdir(path.join(getAgentDir(), "hindsight-outbox"), { recursive: true })
		.catch((error: unknown) => (isEnoent(error) ? [] : Promise.reject(error)));
	return names.filter(name => !name.startsWith("quarantine") && name.endsWith(".json"));
}

function makeMnemopiConfig(overrides: Partial<MnemopiBackendConfig> = {}): MnemopiBackendConfig {
	return {
		dbPath: dbPath(),
		bank: "test-bank",
		autoRecall: true,
		autoRetain: true,
		polyphonicRecall: false,
		enhancedRecall: false,
		proactiveLinking: false,
		retainEveryNTurns: 3,
		recallLimit: 10,
		recallContextTurns: 1,
		recallMaxQueryChars: 800,
		injectionTokenLimit: 1024,
		debug: false,
		providerOptions: { noEmbeddings: true, llm: false },
		llmMode: "none",
		...overrides,
	};
}

/** A project bank plus the shared `default` bank. */
const taggedConfig = (bank = "project-alpha") =>
	makeMnemopiConfig({
		scoping: "per-project-tagged",
		bank,
		globalBank: "default",
		retainBank: bank,
		recallBanks: [bank, "default"],
	});

const MNEMOPI_SETTINGS = { "memory.backend": "mnemopi", "mnemopi.noEmbeddings": true, "mnemopi.llmMode": "none" };
const MODEL_REGISTRY = { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined };

interface HostSessionOptions {
	sessionId?: string;
	settings?: Settings;
	cwd?: string;
	entries?: () => unknown[];
	listeners?: Set<AgentSessionEventListener>;
}

/** A minimal AgentSession stand-in accepted by the Mnemopi backend and state. */
function hostSession(options: HostSessionOptions = {}): never {
	const entries = options.entries ?? (() => []);
	const session = {
		sessionId: options.sessionId ?? TEST_SESSION_ID,
		settings: options.settings ?? Settings.isolated(MNEMOPI_SETTINGS),
		modelRegistry: MODEL_REGISTRY,
		sessionManager: {
			getEntries: entries,
			getBranch: entries,
			appendCustomEntry: () => "",
			getCwd: () => options.cwd ?? "/tmp",
		},
		emitNotice: () => {},
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => getMnemopiSessionState(session as never),
		subscribe: (listener: AgentSessionEventListener) => {
			options.listeners?.add(listener);
			return () => options.listeners?.delete(listener);
		},
	};
	return session as never;
}

function registerMnemopiState(config = makeMnemopiConfig(), options: HostSessionOptions = {}): MnemopiSessionState {
	const state = new MnemopiSessionState({ sessionId: TEST_SESSION_ID, config, session: hostSession(options) });
	setMnemopiSessionState(state.session, state);
	registeredMnemopiState = state;
	return state;
}

/** Replaces the active Mnemopi state with one for `config`/`cwd`, then retains any `contents` through the tool. */
async function useBank(config: MnemopiBackendConfig, cwd: string, ...contents: string[]) {
	await registeredMnemopiState?.dispose();
	registerMnemopiState(config, { cwd });
	if (contents.length > 0)
		await retain(
			mnemopiSession(),
			contents.map(content => ({ content })),
		);
}

/** Opens a bank's SQLite file on this thread; the store worker's committed writes are visible (WAL). */
const bankDb = (memory: MnemopiBank) => new Database(memory.dbPath!);
const workingRows = async (memory: MnemopiBank | undefined) => {
	if (!memory) return undefined;
	// The worker creates the schema on open; a bank nothing has used yet may still be opening.
	await memory.opened();
	using db = bankDb(memory);
	return db.query("SELECT content FROM working_memory").all();
};
const userEntry = (content: string) => ({ type: "message", message: { role: "user", content } });
const userTurns = (count: number) => Array.from({ length: count }, (_, index) => userEntry(`turn ${index + 1}`));
const emit = (listeners: Set<AgentSessionEventListener>, event: Record<string, unknown>) => {
	for (const listener of listeners) listener(event as never);
};
/** The retain bank plus the distinct shared bank of a per-project-tagged state. */
const ownedBanks = (state: MnemopiSessionState) => [state.getScopedRetainTarget().memory, state.globalMemory!];
const transcriptCount = (db: Database) =>
	db
		.query<{ count: number }, []>(
			"SELECT COUNT(*) AS count FROM working_memory WHERE source = 'coding-agent-transcript'",
		)
		.get()?.count;
const sessionTranscriptRows = (state: MnemopiSessionState) => {
	using db = bankDb(state.memory);
	return db
		.prepare<{ content: string; retainedThroughUserTurn: number }, [string]>(`
			SELECT content,
				CAST(json_extract(metadata_json, '$.retained_through_user_turn') AS INTEGER) AS retainedThroughUserTurn
			FROM working_memory
			WHERE source = 'coding-agent-transcript' AND json_extract(metadata_json, '$.session_id') = ?
			ORDER BY rowid
		`)
		.all(TEST_SESSION_ID);
};

describe("memory tool factories", () => {
	it.each([
		[{ "memory.backend": "hindsight", "hindsight.apiUrl": "http://localhost:8888" }, [true, true, true, false]],
		[{ "memory.backend": "mnemopi" }, [true, true, true, true]],
		[{ "memory.backend": "local", "memories.enabled": false }, [false, false, false, false]],
		[{ "memory.backend": "off", "memories.enabled": false }, [false, false, false, false]],
	])("retain/recall/reflect/edit availability for %j", (overrides, expected) => {
		const session = makeSession(Settings.isolated(overrides));
		expect([
			MemoryRetainTool.createIf(session) instanceof MemoryRetainTool,
			MemoryRecallTool.createIf(session) instanceof MemoryRecallTool,
			MemoryReflectTool.createIf(session) instanceof MemoryReflectTool,
			MemoryEditTool.createIf(session) instanceof MemoryEditTool,
		]).toEqual(expected);
	});

	it.each([
		[{ "memory.backend": "hindsight", "hindsight.apiUrl": "http://localhost:8888" }, true],
		[{ "memory.backend": "mnemopi" }, false],
		[{ "memory.backend": "local", "memories.enabled": false }, false],
		[{ "memory.backend": "off", "memories.enabled": false }, false],
	])("search_mental_models is Hindsight-only for %j", (overrides, expected) => {
		const session = makeSession(Settings.isolated(overrides));
		expect(SearchMentalModelsTool.createIf(session) instanceof SearchMentalModelsTool).toBe(expected);
	});

	describe("search_mental_models over the wire", () => {
		const searchTool = () =>
			SearchMentalModelsTool.createIf(hindsightSession({ "hindsight.apiUrl": "http://localhost:8888" }))!;
		const spyFetch = (body: unknown, status = 200) =>
			vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json(body, { status })));

		it("throws when no state is registered, before any request", async () => {
			const spy = spyFetch({ results: [] });
			await expect(searchTool().execute("call", { query: "x" })).rejects.toThrow(/not initialised/i);
			expect(spy).not.toHaveBeenCalled();
		});

		it("sends a bank- and tag-scoped request with trimmed query and clamped limit, even with injection disabled", async () => {
			const spy = spyFetch({ results: [], total: 0 });
			registerState({
				recallTags: ["project:a", "team"],
				recallTagsMatch: "all_strict",
				config: { mentalModelsEnabled: false },
			});
			await searchTool().execute("call", { query: "  bun  ", limit: 500 });
			const url = new URL(String(spy.mock.calls[0]?.[0]));
			expect(spy.mock.calls[0]?.[1]?.method).toBe("GET");
			expect(url.pathname).toBe("/v1/default/banks/test-bank/mental-models/search");
			expect(url.searchParams.get("q")).toBe("bun");
			expect(url.searchParams.get("limit")).toBe("50");
			expect(url.searchParams.getAll("tags")).toEqual(["project:a", "team"]);
			expect(url.searchParams.get("tags_match")).toBe("all_strict");
		});

		it("keeps server rank order and surfaces each model's id, name, snippet and the count", async () => {
			spyFetch({
				results: [
					{ id: "mm-1", name: "Preferences", snippet: "  Prefers Bun.  ", score: 0.9 },
					{ id: "mm-2", name: "Conventions", snippet: "Use oxfmt.", score: 0.5 },
				],
				total: 2,
			});
			registerState();
			const found = await searchTool().execute("call", { query: "bun", limit: 2 });
			const text = textOf(found) ?? "";
			for (const needle of ["mm-1", "Preferences", "Prefers Bun.", "mm-2", "Conventions", "Use oxfmt."]) {
				expect(text).toContain(needle);
			}
			expect(text.indexOf("mm-1")).toBeLessThan(text.indexOf("mm-2"));
			expect(text).toContain("0.90");
			expect(text).toContain("0.50");
			expect(found.details).toEqual({ count: 2 });
		});

		it("reports an empty result as zero matches, not an error", async () => {
			spyFetch({ results: [], total: 0 });
			registerState();
			const found = await searchTool().execute("call", { query: "none" });
			expect(found.details).toEqual({ count: 0 });
			expect(textOf(found)).not.toMatch(/mm-/);
		});

		it("rejects a blank query without a request", async () => {
			const spy = spyFetch({ results: [] });
			registerState();
			await expect(searchTool().execute("call", { query: "   " })).rejects.toThrow();
			expect(spy).not.toHaveBeenCalled();
		});

		it("rejects a pre-1.3.2 response without results rather than reporting no matches", async () => {
			spyFetch({ id: "search", bank_id: "test-bank", name: "Search" });
			registerState();
			await expect(searchTool().execute("call", { query: "x" })).rejects.toThrow();
		});

		it("propagates server errors", async () => {
			spyFetch({ detail: "boom" }, 500);
			registerState();
			await expect(searchTool().execute("call", { query: "x" })).rejects.toThrow();
		});

		it("cancels an in-flight search through the caller's signal", async () => {
			let sent: AbortSignal | undefined;
			const started = Promise.withResolvers<void>();
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					const hang = Promise.withResolvers<Response>();
					sent = init?.signal ?? undefined;
					init?.signal?.addEventListener("abort", () => hang.reject(new Error("aborted")));
					started.resolve();
					return hang.promise;
				}),
			);
			registerState();
			const controller = new AbortController();
			const pending = searchTool().execute("call", { query: "x" }, controller.signal);
			const settled = pending.catch((e: unknown) => e);
			await started.promise;
			controller.abort();
			await settled;
			await expect(pending).rejects.toThrow();
			expect(sent?.aborted).toBe(true);
		});
	});

	it("every memory tool throws when no per-session state is registered", async () => {
		const mnemopi = mnemopiSession();
		const calls = [
			() => retain(hindsightSession(), [{ content: "x" }]),
			() => retain(mnemopi, [{ content: "x" }]),
			() => recallText(mnemopi, "anything"),
			() => reflectText(mnemopi, "anything"),
			() => MemoryEditTool.createIf(mnemopi)!.execute("call", { op: "forget", id: "anything" }),
		];
		for (const call of calls) await expect(call()).rejects.toThrow(/not initialised/i);
	});
});

describe("Hindsight memory tools", () => {
	it("persists a multi-item call to the outbox without the API, then flushes it as one retainBatch", async () => {
		const { spy } = spyRetainBatch();
		const retainSpy = vi.spyOn(HindsightApi.prototype, "retain").mockResolvedValue({} as never);
		const state = registerState({
			retainTags: ["project:pi"],
			config: { conversationTags: ["source:chat", "harness:omp"] },
		});

		const result = await retain(hindsightSession(), [
			{ content: "fact one" },
			{ content: "fact two", context: "user override" },
		]);
		expect(result.content[0]).toEqual({ type: "text", text: "2 memories queued." });
		// The tool returns before any HTTP work happens.
		expect(spy).not.toHaveBeenCalled();
		expect(await outboxEvents()).toHaveLength(2);
		await state.flushRetainQueue();
		expect(retainSpy).not.toHaveBeenCalled();

		expect(spy).toHaveBeenCalledTimes(1);
		const metadata = { session_id: TEST_SESSION_ID };
		expect(spy).toHaveBeenCalledWith(
			"test-bank",
			[
				expect.objectContaining({ content: "fact one", metadata, tags: ["project:pi"] }),
				expect.objectContaining({ content: "fact two", context: "user override", metadata, tags: ["project:pi"] }),
			],
			expect.objectContaining({ async: true }),
		);
		expect(await outboxEvents()).toEqual([]);
	});

	it("retains global items and lessons untagged apart from project-tagged ones, defaulting unscoped to project", async () => {
		const { spy, requests } = spyRetainBatch();
		const state = registerState({
			retainTags: ["project:pi"],
			config: { scoping: "per-project-tagged", globalScope: true },
		});

		await retain(hindsightSession(), [
			{ content: "pi uses tabs" },
			{ content: "zsh everywhere", scope: "global" },
			{ content: "pi builds with bun", scope: "project" },
		]);
		await state.flushRetainQueue();

		// One request per tag set, in the order of each set's first item; items keep the call's order.
		expect(requests()).toEqual([
			[
				{ content: "pi uses tabs", tags: ["project:pi"] },
				{ content: "pi builds with bun", tags: ["project:pi"] },
			],
			[{ content: "zsh everywhere", tags: undefined }],
		]);

		spy.mockClear();
		const learn = LearnTool.createIf(hindsightSession(HINDSIGHT_LEARN))!;
		await learn.execute("learn-project", { memory: "pi pins bun 1.3" });
		await learn.execute("learn-global", { memory: "Use isolated temp dirs.", scope: "global" });
		await state.retainQueue.enqueue("call-direct", [{ content: "direct caller fact", context: "direct context" }]);
		await state.flushRetainQueue();

		const retained = requests().flat();
		expect(retained).toHaveLength(3);
		expect(retained).toEqual(
			expect.arrayContaining([
				{ content: "pi pins bun 1.3", tags: ["project:pi"] },
				{ content: "Use isolated temp dirs.", tags: undefined },
				{ content: "direct caller fact", tags: ["project:pi"] },
			]),
		);
	});

	it("sends global and project items in one untagged request when the scope has no project tags", async () => {
		const { requests } = spyRetainBatch();
		const state = registerState({ config: { scoping: "global", globalScope: true } });

		await retain(hindsightSession(), [{ content: "shared fact" }, { content: "global fact", scope: "global" }]);
		await state.flushRetainQueue();

		expect(requests()).toEqual([
			[
				{ content: "shared fact", tags: undefined },
				{ content: "global fact", tags: undefined },
			],
		]);
	});

	// Hindsight configs that refuse `scope: "global"` writes, with the error each one raises.
	it.each([
		["while hindsight.globalScope is off", { scoping: "per-project-tagged" }, /set hindsight\.globalScope to true/],
		[
			"under per-project scoping",
			{ scoping: "per-project", globalScope: true },
			/requires global or per-project-tagged scoping/,
		],
	] as const)(
		"rejects global queue items, retain batches, and lessons %s before queueing or minting a skill",
		async (_label, config, error) => {
			const state = registerState({ config });

			await expect(state.retainQueue.enqueue("call", [{ content: "fact", scope: "global" }])).rejects.toThrow(error);
			await expect(
				retain(hindsightSession(), [{ content: "project fact" }, { content: "global fact", scope: "global" }]),
			).rejects.toThrow(error);
			const learn = LearnTool.createIf(hindsightSession(HINDSIGHT_LEARN))!;
			await expect(learn.execute("learn", GLOBAL_LESSON)).rejects.toThrow(error);
			expect(await outboxEvents()).toEqual([]);
			expect(await skillMinted()).toBe(false);
		},
	);

	it("keeps a failed delivery on disk, notifies once per outage, and delivers it on a later flush", async () => {
		const { spy } = spyRetainBatch();
		spy.mockRejectedValue(new Error("HTTP 503"));
		const noticeSpy = vi.fn();
		const state = registerState({ emitNotice: noticeSpy });

		await retain(hindsightSession(), [{ content: "kept fact" }]);
		await state.flushRetainQueue();
		await state.flushRetainQueue();

		expect(noticeSpy).toHaveBeenCalledTimes(1);
		expect(noticeSpy).toHaveBeenCalledWith("warning", expect.stringContaining("HTTP 503"), "Hindsight");
		expect(noticeSpy.mock.calls[0][1]).toContain("1 memory kept");
		expect(await outboxEvents()).toHaveLength(1);

		spy.mockResolvedValue({} as never);
		await state.flushRetainQueue();
		expect(spy.mock.calls.at(-1)?.[1].map(item => item.content)).toEqual(["kept fact"]);
		expect(await outboxEvents()).toEqual([]);
	});

	it("recall forwards tags and formats, empty, or failed results; reflect forwards context and handles blank text", async () => {
		const recall = vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({
			results: [
				{ text: "fact one", type: "world", id: "1" },
				{ text: "fact two", id: "2" },
			],
		} as never);
		registerState({ recallTags: ["project:pi"], recallTagsMatch: "any" });
		const session = hindsightSession();

		const block = await recallText(session, "anything");
		expect(block).toMatch(/^Found 2 relevant memories \(as of \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)/);
		expect(block).toContain("- fact one [world]");
		expect(block).toContain("- fact two");
		expect(recall).toHaveBeenCalledWith(
			"test-bank",
			"anything",
			expect.objectContaining({ tags: ["project:pi"], tagsMatch: "any" }),
		);
		recall.mockResolvedValue({ results: [] } as never);
		expect(await recallText(session, "anything")).toBe(NO_MEMORIES);
		recall.mockRejectedValue(new Error("HTTP 503"));
		await expect(recallText(session, "anything")).rejects.toThrow(/HTTP 503/);

		const reflect = vi
			.spyOn(HindsightApi.prototype, "reflect")
			.mockResolvedValue({ text: "Synthesised answer" } as never);
		expect(await reflectText(session, "what does the user prefer?", "background")).toBe("Synthesised answer");
		expect(reflect).toHaveBeenCalledWith(
			"test-bank",
			"what does the user prefer?",
			expect.objectContaining({ context: "background", budget: "mid" }),
		);
		reflect.mockResolvedValue({ text: "  " } as never);
		expect(await reflectText(session, "anything")).toBe(NO_REFLECTION);
	});
});

describe("Mnemopi retain and learn", () => {
	it("stores memories synchronously; recall lists them with ids, reflect is empty before, stats name the bank", async () => {
		registerMnemopiState();
		const session = mnemopiSession();

		expect(await reflectText(session, "what does the user prefer?")).toBe(NO_REFLECTION);
		const result = await retain(session, [
			{ content: "fact one" },
			{ content: "fact two", context: "additional context" },
			{ content: "fact three" },
		]);

		expect(result.content[0]).toEqual({ type: "text", text: "3 memories stored." });
		const text = await recallText(session, "facts");
		expect(text).toContain("Found 3 relevant memories");
		expect(text).toMatch(/\(id: [^)]+\)/);
		for (const fact of ["fact one", "fact two", "fact three"]) expect(text).toContain(fact);
		const state = registeredMnemopiState!.session;
		expect(await mnemopiBackend.stats?.("/tmp/agent", "/tmp", state)).toMatch(
			/# Mnemopi Memory Stats[\s\S]*test-bank/,
		);
		expect(await mnemopiBackend.diagnose?.("/tmp/agent", "/tmp", state)).toMatch(
			/# Mnemopi Memory Diagnostics[\s\S]*test-bank/,
		);
	});

	// A failed write stored nothing, so reporting the whole batch as stored
	// misleads the caller about the failure, its cause, and what was kept.
	it("reports what a batch stored and why a later write failed instead of claiming success", async () => {
		const memory = registerMnemopiState().getScopedRetainTarget().memory;
		const remember = memory.remember.bind(memory);
		const storedIds: string[] = [];
		let writes = 0;
		vi.spyOn(memory, "remember").mockImplementation(async (content, options) => {
			writes += 1;
			if (writes === 2) throw new Error("database or disk is full");
			const id = await remember(content, options);
			storedIds.push(id);
			return id;
		});

		const error = await retain(mnemopiSession(), [
			{ content: "fact kept" },
			{ content: "fact lost" },
			{ content: "fact never tried" },
		]).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("did not store item 2 of 3: database or disk is full.");
		expect(message).toContain(`item 1 (id ${storedIds[0]})`);
		expect(message).toContain("Later items were not attempted.");
		expect(writes).toBe(2);
		expect(await memory.get(storedIds[0]!)).toMatchObject({ content: "fact kept" });
	});

	it("stores explicitly global items and lessons only in the shared bank, reporting its failures", async () => {
		const state = registerMnemopiState(taggedConfig(), { cwd: ALPHA });
		const session = mnemopiSession({ "autolearn.enabled": true });

		const result = await retain(session, [{ content: "zsh across projects", scope: "global" }]);
		await LearnTool.createIf(session)!.execute("learn", { memory: "Use isolated temp dirs.", scope: "global" });

		expect(result.content[0]).toEqual({ type: "text", text: "1 memory stored." });
		expect(await workingRows(state.memory)).toEqual([]);
		expect(await workingRows(state.globalMemory)).toEqual([
			{ content: "zsh across projects" },
			{ content: "Use isolated temp dirs." },
		]);

		vi.spyOn(state.globalMemory!, "remember").mockRejectedValue(new Error("global bank unavailable"));
		const error = await retain(session, [{ content: "global item", scope: "global" }]).catch(
			(caught: unknown) => caught,
		);
		// A failed sole item claims no untried items, and reads differently from unsupported scoping.
		expect((error as Error).message).toBe(
			"Mnemopi did not store item 1 of 1: global bank unavailable. Nothing was stored.",
		);
	});

	it("rejects an unsupported global scope before storing earlier batch items or minting a skill", async () => {
		const state = registerMnemopiState(makeMnemopiConfig({ scoping: "per-project", bank: "project-alpha" }));
		const session = mnemopiSession({ "autolearn.enabled": true });

		await expect(
			retain(session, [{ content: "must remain unstored" }, { content: "global item", scope: "global" }]),
		).rejects.toThrow(/requires global or per-project-tagged scoping/i);
		const error = await LearnTool.createIf(session)!
			.execute("learn", GLOBAL_LESSON)
			.catch((caught: unknown) => caught);

		expect((error as Error).message).toMatch(/requires global or per-project-tagged scoping/i);
		expect((error as Error).message).not.toContain("Mnemopi did not store the lesson");
		expect(await workingRows(state.memory)).toEqual([]);
		expect(await skillMinted()).toBe(false);
	});
});

describe("global memory scope exposure", () => {
	const offersScope = (tool: MemoryRetainTool | LearnTool) => ({
		schema: JSON.stringify(tool.parameters.toJsonSchema()).includes('"scope"'),
		prompt: tool.description.includes("scope: global"),
	});
	const expectOffered = (session: ToolSession, offered: boolean) => {
		expect(offersScope(LearnTool.createIf(session)!)).toEqual({ schema: offered, prompt: offered });
		expect(offersScope(MemoryRetainTool.createIf(session)!)).toEqual({ schema: offered, prompt: offered });
	};

	it.each([
		["per-project", false],
		["per-project-tagged", true],
		["global", true],
	] as const)("mnemopi backend with %s scoping offers scope: %p", (scoping, offered) => {
		expectOffered(mnemopiSession({ "autolearn.enabled": true, "mnemopi.scoping": scoping }), offered);
	});

	it("local backend never offers scope", () => {
		const session = makeSession(
			Settings.isolated({
				...HINDSIGHT_LEARN,
				"memory.backend": "local",
				"hindsight.globalScope": true,
				"mnemopi.scoping": "per-project-tagged",
			}),
		);
		expect(offersScope(LearnTool.createIf(session)!)).toEqual({ schema: false, prompt: false });
	});

	// Live settings enable global scope throughout: only the session's Hindsight state decides, since a
	// keep-alive subagent alias keeps the config its parent started with and the queue enforces that config.
	it.each([
		["no state yet", undefined, false],
		["global scope off", { scoping: "per-project-tagged" }, false],
		["global scope on under per-project", { scoping: "per-project", globalScope: true }, false],
		["global scope on under per-project-tagged", { scoping: "per-project-tagged", globalScope: true }, true],
		["global scope on under global", { scoping: "global", globalScope: true }, true],
	] as const)("hindsight with %s offers scope: %p", (_label, config, offered) => {
		if (config) registerState({ config });
		expectOffered(
			hindsightSession({ ...HINDSIGHT_LEARN, "hindsight.globalScope": true, "hindsight.scoping": "global" }),
			offered,
		);
	});

	it("requires write approval only for global writes", () => {
		const session = mnemopiSession({ "mnemopi.scoping": "per-project-tagged", "autolearn.enabled": true });
		const retainTool = MemoryRetainTool.createIf(session)!;
		const learn = LearnTool.createIf(session)!;
		expect(retainTool.approval({ items: [{ content: "x" }, { content: "y", scope: "global" }] })).toBe("write");
		expect(retainTool.approval({ items: [{ content: "x", scope: "project" }] })).toBe("read");
		expect(learn.approval({ memory: "x", scope: "global" })).toBe("write");
		expect(learn.approval({ memory: "x" })).toBe("read");
	});
});

describe("Mnemopi backend lifecycle", () => {
	it.each([
		["turn-end retention", "agent_end", "Mnemopi bank is closed."],
		["agent_start recall", "agent_start", "session journal unavailable"],
	])("contains %s failures from lifecycle listeners", async (operation, type, error) => {
		const listeners = new Set<AgentSessionEventListener>();
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 1 }), {
			listeners,
			entries: () => {
				if (type === "agent_start") throw new Error(error);
				return [userEntry("turn one")];
			},
		});
		state.attachSessionListeners();
		if (type === "agent_end") await state.memory.close();
		const warning = Promise.withResolvers<void>();
		const warn = vi.spyOn(logger, "warn").mockImplementation(message => {
			if (message === "Mnemopi: lifecycle hook failed") warning.resolve();
		});

		emit(listeners, { type, messages: [] });
		await warning.promise;

		expect(warn).toHaveBeenCalledWith("Mnemopi: lifecycle hook failed", { banks: ["test-bank"], operation, error });
	});

	it("auto-retains on a yielded agent_pause but not a non-yielded one", async () => {
		const listeners = new Set<AgentSessionEventListener>();
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: 1 }), {
			entries: () => [userEntry("turn one")],
			listeners,
		});
		state.attachSessionListeners();
		const retained = Promise.withResolvers<void>();
		const retainSpy = vi.spyOn(state, "retainMessages").mockImplementation(async () => retained.resolve());

		emit(listeners, { type: "agent_pause", messages: [], yielded: false, awaiting: false });
		expect(retainSpy).not.toHaveBeenCalled();
		emit(listeners, { type: "agent_pause", messages: [], yielded: true, awaiting: true });
		await retained.promise;

		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(retainSpy.mock.calls[0][0]).toEqual([{ role: "user", content: "turn one" }]);
	});

	it.each([
		[4, 0],
		[1, 1],
	])("labels the retain gate and turn history reads as mnemopi.retain (every %i turns)", async (every, retains) => {
		let observing = false;
		const phases: (string | undefined)[] = [];
		const state = registerMnemopiState(makeMnemopiConfig({ retainEveryNTurns: every }), {
			cwd: ALPHA,
			entries: () => {
				if (observing) phases.push(currentLoopPhase());
				return userTurns(1);
			},
		});
		const retainSpy = vi.spyOn(state, "retainMessages");

		observing = true;
		await state.maybeRetainOnAgentEnd([] as never);
		observing = false;

		// A skipped turn still labels the gate's cursor scan and turn count.
		expect(retainSpy).toHaveBeenCalledTimes(retains);
		expect(phases.length).toBeGreaterThan(0);
		expect(phases.every(phase => phase === "mnemopi.retain")).toBe(true);
		expect(currentLoopPhase()).toBeUndefined();
	});

	it("with auto-retain disabled, retains only on explicit enqueue, not on dispose", async () => {
		const entries = [userEntry("explicitly retained turn")];
		const state = registerMnemopiState(makeMnemopiConfig({ autoRetain: false }), { entries: () => entries });
		const retainMemory = state.getScopedRetainTarget().memory;
		const sleepSpy = vi.spyOn(retainMemory, "sleep");

		await mnemopiBackend.enqueue(tmp.path(), "/tmp", state.session);
		{
			using db = bankDb(retainMemory);
			expect(transcriptCount(db)).toBe(1);
		}
		expect(sleepSpy).toHaveBeenCalledTimes(1);
		expect(sleepSpy).toHaveBeenCalledWith({ allSessions: true });

		entries.push(userEntry("private turn"));
		await state.dispose();
		registeredMnemopiState = undefined;
		const db = new Database(state.memory.dbPath!, { readonly: true });
		expect(transcriptCount(db)).toBe(1);
		db.close();
	});

	it("promotes aged working memory when the backend starts a top-level session (#10770)", async () => {
		// `global` scoping with the shared `default` bank maps seed and started session to the same db.
		const settings = Settings.isolated({
			...MNEMOPI_SETTINGS,
			"mnemopi.scoping": "global",
			"mnemopi.bank": "default",
			"mnemopi.dbPath": dbPath(),
		});
		const seed = registerMnemopiState(makeMnemopiConfig({ scoping: "global", bank: "default" }));
		const seedMemory = seed.getScopedRetainTarget().memory;
		const retainId = await seedMemory.remember("aged durable lesson", {
			source: "coding-agent-retain",
			scope: "bank",
			extract: false,
		});
		{
			using db = bankDb(seedMemory);
			db.run("UPDATE working_memory SET timestamp = ? WHERE id = ?", [
				new Date(Date.now() - 48 * 3_600_000).toISOString(),
				retainId,
			]);
		}
		await seed.dispose({ consolidate: false });
		registeredMnemopiState = undefined;
		resetMemoryForTests();

		const session = hostSession({ settings });
		await mnemopiBackend.start({
			session,
			settings,
			modelRegistry: MODEL_REGISTRY as never,
			agentDir: tmp.path(),
			taskDepth: 0,
		});

		registeredMnemopiState = getMnemopiSessionState(session);
		const memory = registeredMnemopiState!.getScopedRetainTarget().memory;
		// start promoted the row to episodic, so the TTL trim triggered by a later write skips it.
		expect(await memory.get(retainId)).not.toBeNull();
		await memory.remember("a fresh note after start", { source: "coding-agent-transcript", scope: "bank" });
		expect(await memory.get(retainId)).not.toBeNull();
	});

	it("does not re-store retained turns during consolidation or after resume", async () => {
		const entries = userTurns(6);
		let visibleTurns = 2;
		const config = makeMnemopiConfig({ retainEveryNTurns: 2 });
		const options = { cwd: ALPHA, entries: () => entries.slice(0, visibleTurns) };
		const state = registerMnemopiState(config, options);

		await state.maybeRetainOnAgentEnd([] as never);
		visibleTurns = 4;
		await state.maybeRetainOnAgentEnd([] as never);
		await state.forceRetainCurrentSession();
		await state.dispose({ consolidate: false });
		visibleTurns = 6;
		const resumed = registerMnemopiState(config, options);
		await resumed.forceRetainCurrentSession();

		const rows = sessionTranscriptRows(resumed);
		expect(rows.map(row => row.content.match(/turn \d+/g))).toEqual([
			["turn 1", "turn 2"],
			["turn 3", "turn 4"],
			["turn 5", "turn 6"],
		]);
		expect(rows.map(row => row.retainedThroughUserTurn)).toEqual([2, 4, 6]);
	});

	it("does not over-count legacy cumulative resumed rows when restoring the cursor", async () => {
		const config = makeMnemopiConfig({ retainEveryNTurns: 2 });
		const seed = registerMnemopiState(config, { cwd: ALPHA });
		const turns = (...indices: number[]) => indices.map(index => ({ role: "user", content: `turn ${index}` }));
		// Legacy bank: two incremental rows plus a cumulative row from a resumed session whose cursor had
		// reset to zero. None carry retained_through_user_turn metadata.
		await seed.retainMessages(turns(1, 2), `${TEST_SESSION_ID}-1`);
		await seed.retainMessages(turns(3, 4), `${TEST_SESSION_ID}-2`);
		await seed.retainMessages(turns(1, 2, 3, 4, 5, 6), `${TEST_SESSION_ID}-3`);
		await seed.dispose({ consolidate: false });

		const resumed = registerMnemopiState(config, { cwd: ALPHA, entries: () => userTurns(8) });
		await resumed.maybeRetainOnAgentEnd([] as never);

		const rows = sessionTranscriptRows(resumed);
		expect(rows).toHaveLength(4);
		expect(rows.at(-1)?.content.match(/turn \d+/g)).toEqual(["turn 7", "turn 8"]);
	});

	it("retains the full transcript but extracts and embeds clean projections", async () => {
		const state = registerMnemopiState(makeMnemopiConfig(), { cwd: ALPHA });
		const rememberSpy = vi.spyOn(state, "rememberInScope").mockResolvedValue("memory-id");

		await state.retainMessages(
			[
				{ role: "user", content: "I always prefer tabs" },
				{ role: "assistant", content: "the parser never initializes and reorder never activates" },
				{ role: "user", content: "I never use semicolons" },
			],
			"source-1",
		);

		// The retain's loop-phase label does not leak past it.
		expect(currentLoopPhase()).toBeUndefined();
		expect(rememberSpy).toHaveBeenCalledTimes(1);
		const [storedTranscript, options] = rememberSpy.mock.calls[0];
		expect(storedTranscript).toContain("[role: assistant]");
		expect(storedTranscript).toContain("reorder never activates");
		expect(options).toMatchObject({ extract: true, extractEntities: true });
		expect(options?.extractText).toContain("I always prefer tabs");
		expect(options?.extractText).toContain("I never use semicolons");
		expect(options?.extractText).not.toContain("parser never initializes");
		for (const part of ["I always prefer tabs", "parser never initializes", "I never use semicolons"]) {
			expect(options?.embedText).toContain(part);
		}
		expect(options?.embedText).not.toContain("[role:");
		expect(options?.embedText).not.toContain(":end]");
	});

	it("flushes extractions and closes every owned bank on shutdown, retaining without extraction (#2320)", async () => {
		const state = registerMnemopiState(taggedConfig(), { cwd: ALPHA });
		// Seed each owned bank so the consolidation path has rows to walk.
		await state.rememberInScope("project-alpha note", NOTE);
		await state.globalMemory?.remember("default-bank note", NOTE);
		const retainSpy = vi.spyOn(state, "forceRetainCurrentSession").mockResolvedValue();
		const perBank = ownedBanks(state).map(memory => ({
			flush: vi.spyOn(memory, "flushExtractions"),
			sleep: vi.spyOn(memory, "sleep"),
			close: vi.spyOn(memory, "close"),
		}));

		await state.dispose();
		registeredMnemopiState = undefined;

		expect(retainSpy).toHaveBeenCalledTimes(1);
		expect(retainSpy).toHaveBeenCalledWith({ extract: false });
		for (const bank of perBank) {
			expect(bank.flush).toHaveBeenCalledTimes(1);
			expect(bank.sleep).not.toHaveBeenCalled();
			expect(bank.close).toHaveBeenCalledTimes(1);
			const closedAt = bank.close.mock.invocationCallOrder[0];
			expect(bank.flush.mock.invocationCallOrder[0]).toBeLessThan(closedAt);
			expect(retainSpy.mock.invocationCallOrder[0]).toBeLessThan(closedAt);
		}
	});

	it("dispose({ timeoutMs }) returns within the budget when consolidate stalls (#3641)", async () => {
		const state = registerMnemopiState();
		registeredMnemopiState = undefined;
		// A shutting-down session's banks are long open; keep the worker's bank open out of the budget.
		await state.opened();
		const retainMemory = state.getScopedRetainTarget().memory;
		const flushReached = Promise.withResolvers<void>();
		const flushStall = Promise.withResolvers<void>();
		const flushSpy = vi.spyOn(retainMemory, "flushExtractions").mockImplementation(() => {
			flushReached.resolve();
			return flushStall.promise;
		});
		const closeDone = Promise.withResolvers<void>();
		const close = retainMemory.close.bind(retainMemory);
		const closeSpy = vi.spyOn(retainMemory, "close").mockImplementation(async () => {
			await close();
			closeDone.resolve();
		});

		const BUDGET_MS = 20;
		const start = Bun.nanoseconds();
		await state.dispose({ timeoutMs: BUDGET_MS });
		const elapsedMs = (Bun.nanoseconds() - start) / 1_000_000;

		// The in-flight consolidate is detached, not awaited; the ceiling only catches a hang.
		expect(elapsedMs).toBeLessThan(BUDGET_MS + 1_000);
		expect(elapsedMs).toBeGreaterThanOrEqual(BUDGET_MS - 10);
		await flushReached.promise;
		expect(flushSpy).toHaveBeenCalledTimes(1);
		// `close()` is deferred so SQLite writes don't race a closed handle, and runs once consolidate settles.
		expect(closeSpy).not.toHaveBeenCalled();
		flushStall.resolve();
		await closeDone.promise;
		expect(closeSpy).toHaveBeenCalledTimes(1);
	});

	it("bounds SQLite lock waits on every owned bank so a locked bank cannot stall teardown (#7351)", async () => {
		// Lock the shared bank so a retain-only busy-timeout fix would still stall teardown.
		const config = taggedConfig();
		const state = registerMnemopiState(config, { cwd: ALPHA, entries: () => [userEntry("hello")] });
		registeredMnemopiState = undefined;
		// Opening a bank writes its schema: open both before locking, so only teardown's write waits.
		await state.opened();
		const lock = new Database(getMnemopiScopedDbPaths(config).find(owned => owned === config.dbPath)!);
		lock.exec("BEGIN IMMEDIATE");
		const shared = state.globalMemory!;
		const sharedFlushCalled = Promise.withResolvers<void>();
		const sharedFlushSpy = vi.spyOn(shared, "flushExtractions").mockImplementation(async () => {
			// Signal first: this write (a pending extraction commit) waits on the lock, then throws SQLITE_BUSY.
			sharedFlushCalled.resolve();
			await shared.remember("pending extraction commit", NOTE);
		});
		const closed = ownedBanks(state).map(memory => {
			const close = memory.close.bind(memory);
			const done = Promise.withResolvers<void>();
			vi.spyOn(memory, "close").mockImplementation(async () => {
				try {
					await close();
				} finally {
					done.resolve();
				}
			});
			return done.promise;
		});

		const started = performance.now();
		let disposedMs: number;
		let closedMs: number;
		try {
			await state.dispose({ timeoutMs: 50 });
			disposedMs = performance.now() - started;
			// A budget expiry detaches consolidate (#3641); it must still reach the shared bank.
			await sharedFlushCalled.promise;
			// A lock wait holds the store worker, so an unbounded one (SQLite's 5s default) would delay
			// every later bank call there, the final close included, while the lock is still held.
			await Promise.all(closed);
			closedMs = performance.now() - started;
		} finally {
			lock.exec("ROLLBACK");
			lock.close();
		}

		expect(disposedMs).toBeLessThan(500);
		expect(closedMs).toBeLessThan(2_000);
		expect(sharedFlushSpy).toHaveBeenCalledTimes(1);
	});

	it("an aliased subagent's enqueue consolidates the parent's banks; its dispose leaves them alone (#2320, #2327)", async () => {
		const parent = registerMnemopiState();
		const settings = Settings.isolated({ "memory.backend": "mnemopi" });
		const childSession = hostSession({ sessionId: "child-session-id", settings });
		await mnemopiBackend.start({
			session: childSession,
			settings,
			modelRegistry: {} as never,
			agentDir: tmp.path(),
			taskDepth: 1,
			parentMnemopiSessionState: parent,
		});
		const child = getMnemopiSessionState(childSession)!;
		expect(child.aliasOf).toBe(parent);
		const parentMemory = parent.getScopedRetainTarget().memory;
		const flush = vi.spyOn(parentMemory, "flushExtractions");
		const sleep = vi.spyOn(parentMemory, "sleep");
		const close = vi.spyOn(parentMemory, "close");
		const parentRetain = vi.spyOn(parent, "forceRetainCurrentSession");
		const childRetain = vi.spyOn(child, "forceRetainCurrentSession");

		await mnemopiBackend.enqueue(tmp.path(), "/tmp", childSession);

		// The alias guard skips only the transcript retain (the parent's concern); flush and sleep
		// must reach every shared bank or the user's enqueue silently no-ops.
		expect(flush).toHaveBeenCalledTimes(1);
		expect(sleep).toHaveBeenCalledTimes(1);
		expect(sleep).toHaveBeenCalledWith({ allSessions: true });
		expect(childRetain).toHaveBeenCalledTimes(1);
		expect(parentRetain).not.toHaveBeenCalled();

		for (const spy of [flush, sleep, close, parentRetain]) spy.mockClear();
		await child.dispose();
		for (const spy of [flush, sleep, close, parentRetain]) expect(spy).not.toHaveBeenCalled();
	});

	it("clear() wipes scoped banks without consolidating; clear and enqueue rehydrate state with listeners (#2327)", async () => {
		const listeners = new Set<AgentSessionEventListener>();
		const state = registerMnemopiState(taggedConfig(), { cwd: ALPHA, listeners });
		await state.rememberInScope("project clear marker", NOTE);
		await state.globalMemory?.remember("global clear marker", NOTE);
		const skipped = [
			vi.spyOn(state, "forceRetainCurrentSession"),
			vi.spyOn(state, "consolidate"),
			...ownedBanks(state).flatMap(memory => [vi.spyOn(memory, "flushExtractions"), vi.spyOn(memory, "sleep")]),
		];
		const closes = ownedBanks(state).map(memory => vi.spyOn(memory, "close"));

		await mnemopiBackend.clear(tmp.path(), ALPHA, state.session);

		// `/memory clear` deletes the SQLite files, so consolidating them first is wasted work.
		for (const spy of skipped) expect(spy).not.toHaveBeenCalled();
		for (const spy of closes) expect(spy).toHaveBeenCalledTimes(1);
		const rehydrated = getMnemopiSessionState(state.session)!;
		registeredMnemopiState = rehydrated;
		expect(rehydrated).not.toBe(state);
		expect(listeners.size).toBe(1);
		const remaining = await rehydrated.recallResultsScoped("clear marker");
		expect(remaining.some(hit => String(hit.content).includes("clear marker"))).toBe(false);
		expect(await rehydrated.rememberScoped("after-clear", NOTE)).toEqual(expect.any(String));

		// enqueue likewise rehydrates a missing state and attaches its listeners.
		setMnemopiSessionState(state.session, undefined);
		await rehydrated.dispose({ consolidate: false });
		registeredMnemopiState = undefined;
		expect(listeners.size).toBe(0);
		await mnemopiBackend.enqueue(tmp.path(), ALPHA, state.session);
		registeredMnemopiState = getMnemopiSessionState(state.session);
		expect(registeredMnemopiState).toBeDefined();
		expect(listeners.size).toBe(1);
	});

	it("exposes status, search, and stated, credential-redacted saves; reports aborts and failed saves", async () => {
		const state = registerMnemopiState(taggedConfig(), { cwd: ALPHA });
		const ctx = { agentDir: tmp.path(), cwd: ALPHA, session: state.session };
		const token = `npm_${"aB3dEfGh1JkLmN0pQrStUvWxYz2345678901"}`;

		const save = await mnemopiBackend.save!(ctx, {
			content: `the user prefers dark mode and publishes with ${token}`,
			source: "test-source",
			context: `registry auth uses ${token}`,
		});
		expect(save).toMatchObject({ backend: "mnemopi", stored: 1, ids: [expect.any(String)] });
		using db = bankDb(state.getScopedRetainTarget().memory);
		const row = db
			.query<{ content: string; embed_text: string | null; metadata_json: string | null; veracity: string }, []>(
				"SELECT content, embed_text, metadata_json, veracity FROM working_memory WHERE source = 'test-source'",
			)
			.get();
		// An explicit save is stored as stated, not as an unlabelled transcript row, and never keeps credentials.
		expect(row).toMatchObject({
			content: "the user prefers dark mode and publishes with [REDACTED]",
			veracity: "stated",
		});
		expect(row?.embed_text ?? "").not.toContain("npm_");
		expect(JSON.parse(row?.metadata_json ?? "{}").context).toBe("registry auth uses [REDACTED]");
		const ftsHits = db
			.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM fts_working WHERE fts_working MATCH ?")
			.get(token);
		expect(ftsHits?.count ?? 0).toBe(0);

		const status = await mnemopiBackend.status!(ctx);
		expect(status).toMatchObject({
			backend: "mnemopi",
			active: true,
			writable: true,
			searchable: true,
			retainBank: "project-alpha",
		});
		expect(status.recallBanks).toEqual(expect.arrayContaining(["project-alpha", "default"]));
		const search = await mnemopiBackend.search!(ctx, "dark mode");
		expect(search.backend).toBe("mnemopi");
		expect(search.count).toBeGreaterThan(0);
		expect(search.items[0]).toMatchObject({
			content: expect.stringContaining("dark mode"),
			source: "test-source",
			score: expect.any(Number),
		});

		await expect(mnemopiBackend.search!(ctx, "anything", { signal: AbortSignal.abort() })).resolves.toMatchObject({
			backend: "mnemopi",
			count: 0,
			message: "Search aborted.",
		});
		vi.spyOn(state, "rememberScoped").mockRejectedValue(new Error("database or disk is full"));
		await expect(mnemopiBackend.save!(ctx, { content: "memory that fails" })).resolves.toMatchObject({
			backend: "mnemopi",
			stored: 0,
			message: "Mnemopi did not store the memory: database or disk is full",
		});
	});

	it("derives valid project banks from the absolute project root", async () => {
		const root = tmp.join("banks");
		const alphaCwd = path.join(root, "a", "api");
		const betaCwd = path.join(root, "b", "api");
		await Promise.all([fs.mkdir(alphaCwd, { recursive: true }), fs.mkdir(betaCwd, { recursive: true })]);
		const base = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "per-project",
			"mnemopi.bank": "../../bad bank name with spaces and punctuation!",
		});

		const alpha = loadMnemopiConfig(await base.cloneForCwd(alphaCwd), root);
		const beta = loadMnemopiConfig(await base.cloneForCwd(betaCwd), root);

		expect(alpha.bank).not.toBe(beta.bank);
		for (const bank of [alpha.bank, beta.bank, alpha.globalBank, beta.globalBank])
			expect(bank).toMatch(/^[\w-]{1,64}$/);
		expect(alpha.globalBank).toBe("bad-bank-name-with-spaces-and-punctuation");
	});
});

describe("Mnemopi recall, reflect, and edit", () => {
	it("tolerates a failing scoped recall target but surfaces the failure when every target fails", async () => {
		const [project, shared] = registerMnemopiState(taggedConfig()).getScopedRecallTargets();
		const failure = new TypeError("mmrRerankIndices is not a function");
		vi.spyOn(project.memory, "recallEnhanced").mockRejectedValue(failure);

		expect(await recallText(mnemopiSession(), "nonexistent query")).toBe(NO_MEMORIES);
		vi.spyOn(shared.memory, "recallEnhanced").mockRejectedValue(failure);
		await expect(recallText(mnemopiSession(), "existing memory")).rejects.toThrow(
			/^Mnemopi recall failed for all scoped targets \(project-alpha: mmrRerankIndices/,
		);
	});

	it("rethrows a sole recall target's failure from the tool but contains it in background auto-recall", async () => {
		const state = registerMnemopiState(makeMnemopiConfig({ autoRecall: true }), {
			entries: () => [userEntry("existing memory")],
		});
		const failure = new TypeError("mmrRerankIndices is not a function");
		vi.spyOn(state.getScopedRecallTargets()[0].memory, "recallEnhanced").mockRejectedValue(failure);

		await expect(recallText(mnemopiSession(), "existing memory")).rejects.toThrow(failure);
		await expect(state.maybeRecallOnAgentStart()).resolves.toBeUndefined();
		expect(state.hasRecalledForFirstTurn).toBe(false);
	});

	it("isolates project banks under per-project scoping and shares one bank under global scoping", async () => {
		const alpha = makeMnemopiConfig({ scoping: "per-project", bank: "project-alpha" });
		await useBank(alpha, ALPHA, "alpha uses tabs");
		await useBank(makeMnemopiConfig({ scoping: "per-project", bank: "project-beta" }), "/work/project-beta");
		expect(await recallText(mnemopiSession(), "tabs")).toBe(NO_MEMORIES);
		await useBank(alpha, ALPHA);
		expect(await recallText(mnemopiSession(), "tabs")).toContain("alpha uses tabs");

		const global = makeMnemopiConfig({ scoping: "global", bank: "default", globalBank: "default" });
		await useBank(global, ALPHA, "global memory survives project switches");
		// Under global scoping, explicitly global items land in the one shared retain bank.
		await retain(mnemopiSession(), [{ content: "fish across projects", scope: "global" }]);
		expect(registeredMnemopiState!.globalMemory).toBeUndefined();
		await useBank(global, "/work/project-beta");
		expect(await workingRows(registeredMnemopiState!.memory)).toEqual([
			{ content: "global memory survives project switches" },
			{ content: "fish across projects" },
		]);
		expect(await recallText(mnemopiSession(), "project switches")).toContain(
			"global memory survives project switches",
		);
	});

	it("merges global and project-local memories on recall and reflect under per-project-tagged scoping", async () => {
		const shared = "the user likes concise CLI output";
		const local = "project alpha uses pnpm workspaces";
		await useBank(makeMnemopiConfig({ scoping: "global", bank: "default", globalBank: "default" }), ALPHA, shared);
		await useBank(taggedConfig("project-beta"), "/work/project-beta", "project beta deploys to staging first");
		await useBank(taggedConfig(), ALPHA, local);
		const session = mnemopiSession();

		const recalled = await recallText(session, "what should I know about this user and project alpha?");
		expect(recalled).toContain(shared);
		expect(recalled).toContain(local);
		expect(recalled).not.toContain("project beta deploys to staging first");
		const reflected = await reflectText(session, "what matters for this user working in project alpha?");
		expect(reflected).toContain("Based on recalled memories");
		expect(reflected).toContain(shared);
		expect(reflected).toContain(local);
	});

	it.each([
		[
			"update",
			{ content: "editor accent color is green", importance: 2 },
			"updated",
			["editor accent color is green"],
		],
		["forget", {}, "deleted", []],
		["invalidate", {}, "invalidated", []],
	] as const)(
		"memory_edit %s acts on a working memory by recall id and reports unknown ids",
		async (op, extra, reply, remaining) => {
			const state = registerMnemopiState();
			const session = mnemopiSession();
			await retain(session, [{ content: "editor accent color is blue" }]);
			const [{ id }] = await state.recallResultsScoped("accent color");

			const result = await MemoryEditTool.createIf(session)!.execute("call", { op, id, ...extra });

			expect(textOf(result)).toContain(reply);
			expect((await state.recallResultsScoped("accent color")).map(memory => memory.content)).toEqual([
				...remaining,
			]);
			const missing = await MemoryEditTool.createIf(session)!.execute("call", {
				op,
				id: "missing-memory-id",
				...extra,
			});
			expect(missing.details).toEqual({ status: "not_found" });
			expect(textOf(missing)).toContain("not found");
		},
	);
});
