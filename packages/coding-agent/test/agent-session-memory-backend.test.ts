import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAutolearnEnabled } from "@oh-my-pi/pi-coding-agent/autolearn/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	hindsightBackend,
	memoryBeforeCwdMove,
	rebindMemoryBackendForCwd,
} from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import {
	cfgHindsightApiUrl,
	cfgHindsightBankId,
	cfgHindsightMentalModelsEnabled,
} from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import * as resolveModule from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import { MEMORY_BACKEND_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/memory-backend/tool-names";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { computeMnemopiBankScope } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { cfgMnemopiBank, cfgMnemopiRecallLimit, cfgMnemopiScoping } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import * as sharpshooterModule from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import {
	flushSharpshooterExtraction,
	maybeStartSharpshooterExtraction,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/extract";
import { sharpshooterMemoryFilePath, writeSharpshooterState } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { tinyModelClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { BUILTIN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resetMemoryForTests } from "@oh-my-pi/pi-mnemopi";
import { getProjectAgentDir, getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { shortenPath } from "../src/utils/render-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

import {
	cfgSharpshooterEnabled,
	cfgSharpshooterInjectionTokenLimit,
	cfgSharpshooterModel,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/settings";

const MNEMOPI = { scoping: "global", autoRetain: false, noEmbeddings: true, llmMode: "none" };
const HINDSIGHT = { apiUrl: "http://127.0.0.1:1", mentalModelsEnabled: false };
const FACT = "Sam works at Globex.";

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} memory tool`,
		parameters: type({}),
		async execute() {
			return { content: [{ type: "text", text: name }] };
		},
	};
}

function writeConfig(cwd: string, config: object): Promise<number> {
	return Bun.write(path.join(getProjectAgentDir(cwd), "config.yml"), Bun.YAML.stringify(config));
}

function queryRows(dbPath: string, sql: string): unknown[] {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query(sql).all();
	} finally {
		db.close();
	}
}

function memoryReply(model: Model<Api>, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: FACT }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 8,
			output: 4,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0.000024, output: 0.00006, cacheRead: 0, cacheWrite: 0, total: 0.000084 },
		},
		stopReason,
		errorMessage: stopReason === "error" ? "Invalid request" : undefined,
		timestamp: Date.now(),
	};
}

/** Answers every remote memory call with `reply(candidate)`, reporting it as a billed attempt. */
function answerRemote(reply: (candidate: Model<Api>) => AssistantMessage) {
	return spyOn(ai, "completeSimple").mockImplementation(async (candidate, _context) => {
		const response = reply(candidate);
		return response;
	});
}

const sonnet = () => getBundledModel("anthropic", "claude-sonnet-4-6")!;

describe("AgentSession memory backend lifecycle", () => {
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let settings: Settings;
	let tempDir: TempDir;
	/** Counts base-prompt rebuilds; the memory host routes them away from the session object. */
	let promptRebuilds = 0;

	beforeEach(() => {
		tempDir = TempDir.createSync("memory-backend-lifecycle-");
		promptRebuilds = 0;
		authStorage = createInMemoryAuthStorage();
		settings = Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
		});
	});

	afterEach(async () => {
		// Restored here rather than at the end of each test, so a failing assertion
		// cannot leave a mock installed and hand its call history to the next test.
		mock.restore();
		await session?.dispose();
		session = undefined;
		resetMemoryForTests();
		vi.restoreAllMocks();
		authStorage.close();
		// `Settings.loadIsolated` opens agent.db under tempDir; close it before the directory goes away.
		AgentStorage.close();
		tempDir.removeSync();
	});

	function createSession(createMemoryTools: () => Promise<AgentTool[]> = async () => []): AgentSession {
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		// Without a runtime key the registry falls back to ambient env/~/.env credentials.
		authStorage.keys.setRuntime(model.provider, "test-key");
		const read = createTool("read");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["initial"], tools: [read] },
				streamFn: createMockModel({ responses: [{ content: ["ok"] }, { content: ["ok"] }] }).stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			memoryAgentDir: tempDir.path(),
			memoryTaskDepth: 0,
			createMemoryTools,
			toolRegistry: new Map([[read.name, read]]),
			builtInToolNames: [read.name],
			rebuildSystemPrompt: async toolNames => {
				promptRebuilds += 1;
				return { systemPrompt: [`backend:${cfgMemoryBackend.get(settings)};tools:${toolNames.sort().join(",")}`] };
			},
		});
		return session;
	}

	/** Memory tools only while the current backend is `backend`. */
	const toolsWhile =
		(backend: string, ...names: string[]) =>
		async () =>
			cfgMemoryBackend.get(settings) === backend ? names.map(createTool) : [];

	/** The real built-in memory tools, bound to the live session's backend state. */
	const builtinMemoryTools = (cwd: string) => async () => {
		const toolSession = {
			cwd,
			hasUI: false,
			settings,
			getHindsightSessionState: () => session?.getHindsightSessionState(),
			getMnemopiSessionState: () => session?.getMnemopiSessionState(),
		} as ToolSession;
		const tools = await Promise.all(MEMORY_BACKEND_TOOL_NAMES.map(name => BUILTIN_TOOLS[name](toolSession)));
		return tools.filter((tool): tool is AgentTool => tool !== null);
	};

	async function startMemoryCompletion(models: Model<Api>[], thinking: readonly (string | undefined)[] = []) {
		const selectors = models.map(
			(model, i) => `${model.provider}/${model.id}${thinking[i] ? `:${thinking[i]}` : ""}`,
		);
		settings = Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "mnemopi",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "smol",
			"mnemopi.autoRetain": false,
			modelRoles: { memory: selectors[0]! },
			"retry.fallbackChains": { memory: selectors.slice(1) },
		});
		const current = createSession();
		for (const model of models) authStorage.keys.setRuntime(model.provider, "test-key");
		spyOn(current.modelRegistry, "getAvailable").mockReturnValue(models);
		spyOn(current.modelRegistry, "getApiKeyForProvider").mockResolvedValue(undefined);
		await current.applyMemoryBackend();
		const llm = getMnemopiSessionState(current)!.config.providerOptions.llm;
		const complete = typeof llm === "function" ? llm : llm && "complete" in llm ? llm.complete : undefined;
		if (!complete) throw new Error("Expected managed memory completion");
		const usage = () => current.sessionManager.getBranch().filter(entry => entry.type === "model_usage");
		return { current, complete, usage };
	}

	/** Writes both projects' configs, loads the source, and applies its backend. */
	async function setupMove(source: object, destination: object, createMemoryTools?: () => Promise<AgentTool[]>) {
		const sourceCwd = tempDir.path();
		const destinationCwd = path.join(sourceCwd, "destination");
		await Promise.all([writeConfig(sourceCwd, source), writeConfig(destinationCwd, destination)]);
		settings = await Settings.loadIsolated({ cwd: sourceCwd, agentDir: path.join(sourceCwd, "agent") });
		const current = createSession(createMemoryTools);
		await current.applyMemoryBackend();
		return { current, sourceCwd, destinationCwd };
	}

	/** Runs headless `/move`, returning everything it reported. */
	async function move(current: AgentSession, destinationCwd: string, overrides: Partial<SlashCommandRuntime> = {}) {
		const output: string[] = [];
		const originalProjectDir = getProjectDir();
		try {
			await executeAcpBuiltinSlashCommand(`/move ${destinationCwd}`, {
				session: current,
				sessionManager: current.sessionManager,
				settings,
				cwd: tempDir.path(),
				output: text => {
					output.push(text);
				},
				refreshCommands: () => {},
				reloadPlugins: async () => {},
				...overrides,
			});
		} finally {
			setProjectDir(originalProjectDir);
		}
		return output;
	}

	const placement = (current: AgentSession) => ({
		cwd: current.sessionManager.getCwd(),
		disposed: current.isDisposed,
	});

	it.each([false, true])(
		"journals one remote memory completion with its usage on the active branch (after session switch: %p)",
		async switched => {
			const model = sonnet();
			const response = memoryReply(model);
			answerRemote(() => response);
			const { current, complete, usage } = await startMemoryCompletion([model]);
			const manager = current.sessionManager;
			if (switched) await manager.newSession();
			manager.appendMessage({ role: "user", content: "Remember Sam's employer.", timestamp: 1 });
			const leafBefore = manager.getLeafId();

			expect(await complete(FACT)).toBe(FACT);

			expect(usage()).toMatchObject([
				{
					parentId: leafBefore,
					purpose: "memory",
					role: "memory",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: response.usage,
					stopReason: "stop",
					completion: { prompt: FACT, reply: FACT },
				},
			]);
			expect(manager.getLeafId()).toBe(usage()[0]!.id);
		},
	);

	it("journals both the billed memory failure and its successful remote fallback", async () => {
		const model = sonnet();
		const backup = { ...model, id: "memory-backup" };
		const failed = memoryReply(model, "error");
		const succeeded = memoryReply(backup);
		answerRemote(candidate => (candidate.id === model.id ? failed : succeeded));
		const { current, complete } = await startMemoryCompletion([model, backup]);

		expect(await complete(FACT)).toBe(FACT);

		// Both attempts hang off the leaf the request started on, so the second is a sibling, off the branch.
		expect(current.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
			{
				purpose: "memory",
				model: model.id,
				usage: failed.usage,
				stopReason: "error",
				errorMessage: "Invalid request",
			},
			{ purpose: "memory", model: backup.id, usage: succeeded.usage, stopReason: "stop" },
		]);
	});

	it.each([
		{ thinking: [undefined], sent: [{ reasoning: undefined, disableReasoning: undefined }] },
		{
			thinking: ["off", "low"],
			sent: [
				{ reasoning: undefined, disableReasoning: true },
				{ reasoning: "low", disableReasoning: undefined },
			],
		},
	])("sends each memory candidate its own thinking suffix: $thinking", async ({ thinking, sent }) => {
		const model = sonnet();
		const models = [model, { ...model, id: "memory-backup" }].slice(0, thinking.length);
		const calls: Array<{ reasoning: unknown; disableReasoning: unknown }> = [];
		spyOn(ai, "completeSimple").mockImplementation(async (candidate, _context, options) => {
			calls.push({ reasoning: options?.reasoning, disableReasoning: options?.disableReasoning });
			return memoryReply(candidate, candidate.id === models.at(-1)!.id ? "stop" : "error");
		});
		const { complete } = await startMemoryCompletion(models, thinking);

		expect(await complete(FACT)).toBe(FACT);
		expect(calls).toEqual([...sent]);
	});

	it("journals a local-inference memory completion once with zero usage, and nothing when it produces no output", async () => {
		const model = getBundledModel("local", "qwen2.5-1.5b")!;
		spyOn(tinyModelClient, "complete").mockResolvedValueOnce(null).mockResolvedValue(FACT);
		const { complete, usage } = await startMemoryCompletion([model]);

		expect(await complete("Where does Sam work?")).toBeNull();
		expect(usage()).toEqual([]);

		expect(await complete("Where does Sam work?")).toBe(FACT);
		expect(usage()).toMatchObject([
			{
				purpose: "memory",
				provider: model.provider,
				model: model.id,
				usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
				stopReason: "stop",
				completion: { prompt: "Where does Sam work?", reply: FACT },
			},
		]);
	});

	it("drops a late memory usage entry after the session changes", async () => {
		const model = sonnet();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<AssistantMessage>();
		spyOn(ai, "completeSimple").mockImplementation(async (_model, _context) => {
			started.resolve();
			const message = await response.promise;
			return message;
		});
		const { current, complete, usage } = await startMemoryCompletion([model]);
		const pending = complete(FACT);
		await started.promise;
		await current.sessionManager.newSession();
		response.resolve(memoryReply(model));

		expect(await pending).toBe(FACT);
		expect(usage()).toEqual([]);
	});

	it("removes unusable Hindsight tools after a cwd reload clears the URL and restores them when configured", async () => {
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, HINDSIGHT.apiUrl);
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgAutolearnEnabled.override(settings, true);
		const current = createSession(builtinMemoryTools(tempDir.path()));
		const hindsightTools = expect.arrayContaining(["recall", "retain", "reflect", "learn"]);
		await current.applyMemoryBackend();
		expect(current.getActiveToolNames()).toEqual(hindsightTools);

		for (const [apiUrl, cwd] of [
			["", "destination"],
			[HINDSIGHT.apiUrl, "source"],
		]) {
			const leaving = await memoryBeforeCwdMove(current);
			cfgHindsightApiUrl.override(settings, apiUrl);
			await settings.reloadForCwd(path.join(tempDir.path(), cwd));
			await rebindMemoryBackendForCwd(current, leaving);
			if (apiUrl) {
				expect(current.getHindsightSessionState()).toBeDefined();
				expect(current.getActiveToolNames()).toEqual(hindsightTools);
			} else {
				expect(current.getHindsightSessionState()).toBeUndefined();
				expect(current.getAllToolNames()).toEqual(["read"]);
				expect(current.getActiveToolNames()).toEqual(["read"]);
			}
		}
	});

	/**
	 * Record every Sharpshooter install as `<reason> <cwd>`.
	 *
	 * The reason is half the assertion, not decoration: a start against the right
	 * project still files the source project's trailing prompt into the destination
	 * bank when it catches up, and a cwd-keyed check alone reads that as success.
	 * `afterEach` restores the mocks.
	 */
	function trackSharpshooterStarts(): string[] {
		const startedAt: string[] = [];
		spyOn(sharpshooterBackend, "start").mockImplementation(options => {
			startedAt.push(`${options.reason ?? "start"} ${options.settings.getCwd()}`);
		});
		return startedAt;
	}

	it("rebinds a paired Sharpshooter to the destination project when Hindsight owns the backend", async () => {
		// The rebind path skips the full apply while Hindsight state exists, so that
		// it does not retry a partially torn-down store. Sharpshooter keys its bank
		// and its per-bank scheduler on cwd, so without a rebind of its own it keeps
		// consolidating the project the session just left.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(current.getHindsightSessionState()).toBeDefined();
		expect(startedAt).toEqual([`start ${source}`]);

		await settings.reloadForCwd(destination);
		await rebindMemoryBackendForCwd(current, undefined);

		expect(startedAt).toEqual([`start ${source}`, `rebind ${destination}`]);
	});

	it("does not catch up on the source prompt when the destination changes the backend", async () => {
		// The paired rebind above is undone by what follows it: the selection moved,
		// so the scope rebuild re-applies the whole backend, and a full apply catches
		// up on a transcript that still ends in the source project's prompt. An
		// interrupted or failed turn is enough to leave it in that shape, and the
		// catch-up would file a decision the destination never earned.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(current.getHindsightSessionState()).toBeDefined();

		await settings.reloadForCwd(destination);
		current.sessionManager.setCwdWithoutRelocation(destination);
		cfgMemoryBackend.override(settings, "local");
		await rebindMemoryBackendForCwd(current, undefined);

		expect(current.getHindsightSessionState()).toBeUndefined();
		expect(startedAt.slice(1).every(entry => entry === `rebind ${destination}`)).toBe(true);
		expect(startedAt.length).toBeGreaterThan(1);
	});

	it("does not catch up when the scope hook schedules the rebuild before the move asks for it", async () => {
		// `reloadForCwd` fires the Hindsight scope hook while the move is still
		// inside it, so the rebuild task is queued as a microtask before the move
		// reaches `rebindMemoryBackendForCwd`, and it runs on that function's first
		// await. Anything the move tells the scheduler afterwards arrives too late
		// to change the apply that already ran, which is why the rebuild asks for
		// "rebind" itself rather than taking a reason from its caller. The
		// overrides below stand in for the destination project's own config: what
		// matters is that the hook fires before the rebind call, exactly as a
		// reload does.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		// `set`, not `override`: only `set` and the reload paths run SETTING_HOOKS,
		// and `hindsight.bankId` is one of the three paths whose hook fires the
		// scope signal.
		cfgHindsightBankId.set(settings, "source-bank");
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(current.getHindsightSessionState()).toBeDefined();

		await settings.reloadForCwd(destination);
		current.sessionManager.setCwdWithoutRelocation(destination);
		cfgMemoryBackend.override(settings, "local");
		// Fires `onHindsightScopeChanged`, which schedules the rebuild. Nothing
		// awaits between here and the rebind call, so the queued task is still
		// unrun when the move starts.
		cfgHindsightBankId.set(settings, "destination-bank");
		await rebindMemoryBackendForCwd(current, undefined);

		expect(startedAt.slice(1)).not.toContain(`start ${destination}`);
		expect(startedAt.slice(1).every(entry => entry === `rebind ${destination}`)).toBe(true);
	});

	it("does not catch up on the source prompt when a store backend moves", async () => {
		// Nothing about the catch-up is Hindsight's. A session on `local`, `mnemopi`
		// or `off` takes the full-apply branch of the same move and reaches the same
		// start, so the reason has to travel with that apply too.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "local");
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(startedAt).toEqual([`start ${source}`]);

		await settings.reloadForCwd(destination);
		await rebindMemoryBackendForCwd(current, undefined);

		expect(startedAt).toEqual([`start ${source}`, `rebind ${destination}`]);
	});

	it("keeps the live Hindsight store across a pairing toggle", async () => {
		// A full apply would dispose the store and build a new one, and a fresh
		// `HindsightSessionState` starts at `lastRetainedTurn: 0` with an empty
		// transcript cache, so the next `agent_end` re-retains the whole
		// conversation under a new document. Toggling a flag that the store does
		// not read must not cost that.
		const cwd = path.join(tempDir.path(), "project");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, false);
		await settings.reloadForCwd(cwd);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		const store = current.getHindsightSessionState();
		expect(store).toBeDefined();
		expect(startedAt).toEqual([]);
		// Progress a reset would erase, whether by replacing the state or by
		// clearing it in place: it decides what the next `agent_end` retains and
		// whether first-turn recall fires again.
		store!.lastRetainedTurn = 3;
		store!.hasRecalledForFirstTurn = true;
		const rebuildsBefore = promptRebuilds;

		cfgSharpshooterEnabled.override(settings, true);
		// No explicit apply: the live edit alone must start the paired leg, ordered
		// behind the next prompt rather than fired and forgotten by the UI.
		await current.settleMemoryBackend();

		expect(current.getHindsightSessionState()?.lastRetainedTurn).toBe(3);
		expect(current.getHindsightSessionState()?.hasRecalledForFirstTurn).toBe(true);
		expect(startedAt).toEqual([`start ${cwd}`]);
		expect(promptRebuilds).toBeGreaterThan(rebuildsBefore);
	});

	it("rebuilds the prompt with the updated budget when a paired Sharpshooter setting changes under another backend", async () => {
		// `sharpshooter.*` edits miss the selected backend's `<id>.` prefix because
		// the wrapper keeps the store's id; without their own route the injected
		// decision budget stays at its old value until some unrelated rebuild.
		const cwd = path.join(tempDir.path(), "project");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		cfgSharpshooterInjectionTokenLimit.override(settings, 50);
		await settings.reloadForCwd(cwd);
		trackSharpshooterStarts();

		const decisionText = [
			"- EARLY-DECISION: keep the queue monotonic.",
			...Array.from({ length: 20 }, (_, i) => `- Filler rule ${i}: preserve stable ordering across restarts.`),
			"- LATE-DECISION: verify the expanded token budget reaches the model.",
		].join("\n");
		await Bun.write(sharpshooterMemoryFilePath(tempDir.path(), cwd, "architecture.md"), decisionText);

		const deliveredSystemPrompts: string[] = [];
		const mockStream = createMockModel({ responses: [{ content: ["ok"] }, { content: ["ok"] }] }).stream;
		const model = buildModel({
			id: "mock",
			name: "mock",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		const read = createTool("read");
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["initial"], tools: [read] },
				streamFn: (m, context, options) => {
					deliveredSystemPrompts.push((context.systemPrompt ?? []).join("\n"));
					return mockStream(m, context, options);
				},
			}),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			memoryAgentDir: tempDir.path(),
			memoryTaskDepth: 0,
			createMemoryTools: async () => [],
			toolRegistry: new Map([[read.name, read]]),
			builtInToolNames: [read.name],
			rebuildSystemPrompt: async () => {
				const backend = await resolveModule.resolveMemoryBackend(settings);
				const instructions = await backend.buildDeveloperInstructions(tempDir.path(), cwd, settings, session);
				return { systemPrompt: instructions ? [instructions] : [] };
			},
		});
		await session.applyMemoryBackend();
		await session.prompt("first");
		expect(deliveredSystemPrompts).toHaveLength(1);
		expect(deliveredSystemPrompts[0]).toContain("EARLY-DECISION");
		expect(deliveredSystemPrompts[0]).not.toContain("LATE-DECISION");

		cfgSharpshooterInjectionTokenLimit.override(settings, 2000);
		await session.settleMemoryBackend();
		await session.prompt("second");
		expect(deliveredSystemPrompts).toHaveLength(2);
		expect(deliveredSystemPrompts[1]).toContain("EARLY-DECISION");
		expect(deliveredSystemPrompts[1]).toContain("LATE-DECISION");
	});

	it("releases Sharpshooter when the destination project turns pairing off", async () => {
		// The destination decides both ways. Left installed, the source project's
		// subscription would keep extracting from this session's messages and its
		// scheduler would keep consolidating a project the session has left.
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(path.join(tempDir.path(), "source"));
		const startedAt = trackSharpshooterStarts();
		const releaseSpy = spyOn(sharpshooterModule, "releaseSharpshooterSession").mockImplementation(() => {});

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(startedAt).toHaveLength(1);
		releaseSpy.mockClear();

		// Sharpshooter's decisions are injected as developer instructions, so the
		// prompt has to be rebuilt or the session keeps being told the source
		// project's rules after pairing was turned off. The Hindsight rebuild does
		// not do it when its own bank scope is unchanged.
		await settings.reloadForCwd(path.join(tempDir.path(), "destination"));
		cfgSharpshooterEnabled.override(settings, false);
		// The edit listener applies the toggle on its own; settle it so the move's
		// rebind is measured separately.
		await current.settleMemoryBackend();
		releaseSpy.mockClear();
		const rebuildsBefore = promptRebuilds;
		await rebindMemoryBackendForCwd(current, undefined);

		expect(releaseSpy).toHaveBeenCalledTimes(1);
		expect(startedAt).toHaveLength(1);
		expect(promptRebuilds).toBeGreaterThan(rebuildsBefore);
	});

	it("does not catch up on the source prompt when the destination turns pairing on", async () => {
		// The destination flips `sharpshooter.enabled` on while the primary stays. The settings
		// reload is drained by the move's first settle, before its explicit rebind, and starts
		// the leg itself: with a "start" reason it would file the source project's trailing
		// prompt into the destination bank.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, false);
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		expect(startedAt).toEqual([]);

		await settings.reloadForCwd(destination);
		current.sessionManager.setCwdWithoutRelocation(destination);
		cfgSharpshooterEnabled.override(settings, true);
		await rebindMemoryBackendForCwd(current, undefined);

		expect(startedAt.length).toBeGreaterThan(0);
		expect(startedAt.every(entry => entry === `rebind ${destination}`)).toBe(true);
	});

	/** A real extraction queue: the first prompt holds the slot behind `slow`, the second waits for it. */
	async function queueBehindSlowExtraction(current: AgentSession) {
		const model = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!model) throw new Error("Expected bundled Claude Haiku model");
		cfgSharpshooterModel.override(settings, `${model.provider}/${model.id}`);
		spyOn(current.modelRegistry, "getAll").mockReturnValue([model]);
		spyOn(current.modelRegistry, "getAvailable").mockReturnValue([model]);
		const slow = Promise.withResolvers<AssistantMessage>();
		const completion = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(() =>
				completion.mock.calls.length === 1 ? slow.promise : Promise.resolve(memoryReply(model)),
			);
		const enqueue = (text: string) =>
			maybeStartSharpshooterExtraction({
				session: current,
				settings,
				modelRegistry: current.modelRegistry,
				agentDir: tempDir.path(),
				message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as never,
			});
		enqueue("Keep the cyan status indicator on the first dashboard.");
		for (let attempt = 0; attempt < 200 && completion.mock.calls.length < 1; attempt++) await Bun.sleep(5);
		expect(completion).toHaveBeenCalledTimes(1);
		enqueue("Record that this project ships on Tuesdays only.");
		return { completion, slow, model };
	}

	it("never extracts a queued prompt when pairing is switched off while a full apply is suspended", async () => {
		// The queue is parked for the leg that a full apply restarts. If the extraction holding the
		// slot settles while the apply is suspended in backend resolution and pairing has just been
		// switched off, draining it would spend a model call and write a decision after the flag
		// was disabled.
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(path.join(tempDir.path(), "project"));
		const current = createSession(async () => []);
		// The leg's scheduler would otherwise consolidate the bank on its first tick.
		await writeSharpshooterState(tempDir.path(), current.sessionManager.getCwd(), {
			v: 1,
			lastConsolidatedAt: Date.now(),
		});
		await current.applyMemoryBackend();
		const { completion, slow, model } = await queueBehindSlowExtraction(current);

		const gate = gateBackendResolution([]);
		const applying = current.applyMemoryBackend();
		await Bun.sleep(20);
		cfgSharpshooterEnabled.override(settings, false);
		slow.resolve(memoryReply(model));
		await flushSharpshooterExtraction(current, 500);
		await flushSharpshooterExtraction(current, 500);
		gate.resolve();
		await applying;
		await current.settleMemoryBackend();
		await flushSharpshooterExtraction(current, 500);

		expect(completion).toHaveBeenCalledTimes(1);
	});

	it("extracts a queued prompt on the replacement leg when a full apply keeps pairing", async () => {
		// The carry that the test above must not extend: the restarted leg takes the queue.
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(path.join(tempDir.path(), "project"));
		const current = createSession(async () => []);
		await writeSharpshooterState(tempDir.path(), current.sessionManager.getCwd(), {
			v: 1,
			lastConsolidatedAt: Date.now(),
		});
		await current.applyMemoryBackend();
		const { completion, slow, model } = await queueBehindSlowExtraction(current);

		cfgMemoryBackend.override(settings, "local");
		await current.settleMemoryBackend();
		slow.resolve(memoryReply(model));
		for (let attempt = 0; attempt < 200 && completion.mock.calls.length < 2; attempt++) await Bun.sleep(5);

		expect(completion).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(completion.mock.calls[1])).toContain("ships on Tuesdays");
	});

	it("catches up on a destination prompt when pairing is enabled after a Hindsight move completed", async () => {
		// A Hindsight-to-Hindsight move never reaches the full apply that commits the applied
		// cwd, so the explicit rebind has to. Left at the source, every later toggle reads as
		// part of a move and skips the catch-up that a destination prompt needs.
		const source = path.join(tempDir.path(), "source");
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, false);
		await settings.reloadForCwd(source);
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		await settings.reloadForCwd(destination);
		current.sessionManager.setCwdWithoutRelocation(destination);
		await rebindMemoryBackendForCwd(current, undefined);
		expect(startedAt).toEqual([]);

		cfgSharpshooterEnabled.override(settings, true);
		await current.settleMemoryBackend();

		expect(startedAt).toEqual([`start ${destination}`]);
	});

	/** Replaces backend resolution with a gate, so a test can act while the apply is suspended in it. */
	function gateBackendResolution(events: string[]) {
		const gate = Promise.withResolvers<void>();
		const stub = {
			id: "off",
			start: (options: { reason?: string }) => {
				events.push(`start ${options.reason ?? "start"}`);
			},
		} as unknown as MemoryBackend;
		spyOn(resolveModule, "resolveMemoryBackend").mockImplementation(async () => {
			await gate.promise;
			events.push("resolved");
			return stub;
		});
		return gate;
	}

	it("starts as a rebind when the move lands while the backend is still resolving", async () => {
		// The reason used to be fixed before the teardown and the lazy store import, so a move that
		// landed in that window started the backend with a catch-up on the source project's prompt.
		const destination = path.join(tempDir.path(), "destination");
		cfgMemoryBackend.override(settings, "local");
		cfgSharpshooterEnabled.override(settings, false);
		await settings.reloadForCwd(path.join(tempDir.path(), "source"));
		const current = createSession(async () => []);
		await current.applyMemoryBackend();

		const events: string[] = [];
		const gate = gateBackendResolution(events);
		const applying = current.applyMemoryBackend();
		await Bun.sleep(20);
		current.sessionManager.setCwdWithoutRelocation(destination);
		gate.resolve();
		await applying;

		expect(events).toEqual(["resolved", "start rebind"]);
	});

	it("releases the queue when pairing is switched off while the backend is still resolving", async () => {
		// The queue is kept because a leg was due to restart. If the flag flips during the store
		// import, an extraction that settles before the queued settings edit applies would drain
		// that queue after pairing was disabled.
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, true);
		await settings.reloadForCwd(path.join(tempDir.path(), "project"));
		trackSharpshooterStarts();
		const current = createSession(async () => []);
		await current.applyMemoryBackend();

		const events: string[] = [];
		const gate = gateBackendResolution(events);
		spyOn(sharpshooterModule, "releaseSharpshooterSession").mockImplementation((_session, options) => {
			events.push(options?.keepPending ? "release keep" : "release");
		});
		const applying = current.applyMemoryBackend();
		await Bun.sleep(20);
		cfgSharpshooterEnabled.override(settings, false);
		gate.resolve();
		await applying;

		const afterResolve = events.slice(events.indexOf("resolved") + 1);
		expect(afterResolve.slice(0, 2)).toEqual(["release", "start start"]);
	});

	it("leaves Sharpshooter alone on a cwd move when the flag is off", async () => {
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightApiUrl.override(settings, "http://127.0.0.1:1");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		cfgSharpshooterEnabled.override(settings, false);
		await settings.reloadForCwd(path.join(tempDir.path(), "source"));
		const startedAt = trackSharpshooterStarts();

		const current = createSession(async () => []);
		await current.applyMemoryBackend();
		await settings.reloadForCwd(path.join(tempDir.path(), "destination"));
		await rebindMemoryBackendForCwd(current, undefined);

		expect(startedAt).toEqual([]);
	});

	it("applies memory settings edited mid-session before the next prompt", async () => {
		const current = createSession(toolsWhile("mnemopi", "retain"));

		cfgMemoryBackend.override(settings, "mnemopi");
		await current.prompt("first");
		const started = getMnemopiSessionState(current);
		expect(started?.config.recallLimit).toBe(8);
		expect(current.getActiveToolNames()).toEqual(["read", "retain"]);

		cfgMnemopiRecallLimit.override(settings, 2);
		await current.prompt("second");
		const rebuilt = getMnemopiSessionState(current);
		expect(rebuilt).not.toBe(started);
		expect(rebuilt?.config.recallLimit).toBe(2);
	});

	it("switches runtime state, memory tools, and prompt in one apply", async () => {
		const current = createSession(toolsWhile("mnemopi", "retain", "memory_edit"));

		cfgMemoryBackend.override(settings, "mnemopi");
		await current.applyMemoryBackend();
		expect(getMnemopiSessionState(current)).toBeDefined();
		expect(current.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "retain", "memory_edit"]));
		expect(current.systemPrompt).toEqual(["backend:mnemopi;tools:memory_edit,read,retain"]);

		cfgMemoryBackend.override(settings, "off");
		await current.applyMemoryBackend();
		expect(getMnemopiSessionState(current)).toBeUndefined();
		expect(current.getActiveToolNames()).toEqual(["read"]);
		expect(current.getAllToolNames()).toEqual(["read"]);
		expect(current.systemPrompt).toEqual(["backend:off;tools:read"]);
	});

	it.each([
		["mnemopi", "mnemopi"],
		["mnemopi", "off"],
		["off", "mnemopi"],
	] as const)("rebinds %s to %s on a cwd move without Hindsight", async (source, destination) => {
		cfgMemoryBackend.override(settings, source);
		await settings.reloadForCwd(path.join(tempDir.path(), "source"));
		const current = createSession(toolsWhile("mnemopi", "retain"));
		await current.applyMemoryBackend();

		const destinationCwd = path.join(tempDir.path(), "destination");
		const before = await memoryBeforeCwdMove(current);
		current.sessionManager.setCwdWithoutRelocation(destinationCwd);
		cfgMemoryBackend.override(settings, destination);
		await settings.reloadForCwd(destinationCwd);
		await rebindMemoryBackendForCwd(current, before);

		const state = getMnemopiSessionState(current);
		if (destination === "mnemopi") {
			const scope = computeMnemopiBankScope(
				cfgMnemopiBank.get(settings),
				destinationCwd,
				cfgMnemopiScoping.get(settings),
			);
			expect(state?.config.retainBank).toBe(scope.retainBank);
			expect(state?.config.recallBanks).toEqual(scope.recallBanks);
			expect(current.getActiveToolNames()).toEqual(["read", "retain"]);
			expect(current.systemPrompt).toEqual(["backend:mnemopi;tools:read,retain"]);
		} else {
			expect(state).toBeUndefined();
			expect(current.getAllToolNames()).toEqual(["read"]);
			expect(current.systemPrompt).toEqual(["backend:off;tools:read"]);
		}
	});

	it.each([false, true])("headless /move suppresses teardown retention (rollback: %s)", async rollback => {
		const config = {
			memory: { backend: "mnemopi" },
			mnemopi: { ...MNEMOPI, scoping: "per-project", autoRetain: true },
		};
		const { current, sourceCwd, destinationCwd } = await setupMove(config, config);
		current.sessionManager.appendMessage({
			role: "user",
			content: "The source project uses a dedicated release branch for production deployments.",
			timestamp: Date.now(),
		});
		const sourceDbPath = getMnemopiSessionState(current)!.memory.dbPath!;
		let destinationDbPath: string | undefined;
		const output = await move(current, destinationCwd, {
			// The last rescope step: a failure here exercises rollback after the memory rebind.
			refreshCommands: () => {
				if (current.sessionManager.getCwd() !== destinationCwd) return;
				destinationDbPath = getMnemopiSessionState(current)!.memory.dbPath!;
				if (rollback) throw new Error("destination plugin rescope failed");
			},
		});
		expect(current.sessionManager.getCwd()).toBe(rollback ? sourceCwd : destinationCwd);
		expect(output).toContainEqual(
			expect.stringContaining(rollback ? "destination plugin rescope failed" : destinationCwd),
		);
		expect(destinationDbPath).toBeDefined();
		expect(destinationDbPath).not.toBe(sourceDbPath);
		const transcriptRows = (dbPath: string) =>
			queryRows(
				dbPath,
				"SELECT json_extract(metadata_json, '$.cwd') AS cwd FROM working_memory WHERE source = 'coding-agent-transcript'",
			);
		expect(transcriptRows(sourceDbPath)).toEqual([]);
		expect(transcriptRows(destinationDbPath!)).toEqual([]);

		// Ordinary backend changes still retain once, in the committed project.
		cfgMemoryBackend.override(settings, "off");
		await current.applyMemoryBackend();
		expect(transcriptRows(sourceDbPath)).toEqual(rollback ? [{ cwd: sourceCwd }] : []);
		expect(transcriptRows(destinationDbPath!)).toEqual(rollback ? [] : [{ cwd: destinationCwd }]);
	});

	it.each(["mnemopi", "hindsight"] as const)(
		"headless /move rolls back from %s when destination Mnemopi cannot open its database",
		async source => {
			const sourceDbPath = path.join(tempDir.path(), "source.db");
			// An existing directory is not a SQLite database, regardless of filesystem permissions.
			const { current, sourceCwd, destinationCwd } = await setupMove(
				{ memory: { backend: source }, mnemopi: { ...MNEMOPI, dbPath: sourceDbPath }, hindsight: HINDSIGHT },
				{ memory: { backend: "mnemopi" }, mnemopi: { ...MNEMOPI, dbPath: tempDir.path() } },
				builtinMemoryTools(tempDir.path()),
			);
			const sourceTools = current.getActiveToolNames();
			const sourcePrompt = current.systemPrompt;
			const sourceBank = current.getHindsightSessionState()?.bankId;

			expect(await move(current, destinationCwd)).toContainEqual(expect.stringMatching(/Move failed:.*Mnemopi/));
			expect(current.sessionManager.getCwd()).toBe(sourceCwd);
			expect(cfgMemoryBackend.get(settings)).toBe(source);
			expect(current.getActiveToolNames()).toEqual(sourceTools);
			expect(current.systemPrompt).toEqual(sourcePrompt);
			if (source === "mnemopi") expect(current.getMnemopiSessionState()?.memory.dbPath).toBe(sourceDbPath);
			else expect(current.getHindsightSessionState()?.bankId).toBe(sourceBank);

			// Repair the destination and retry; the installed tool must really write there.
			const destinationDbPath = path.join(destinationCwd, "memory.db");
			await writeConfig(destinationCwd, {
				memory: { backend: "mnemopi" },
				mnemopi: { ...MNEMOPI, dbPath: destinationDbPath },
			});
			await move(current, destinationCwd);
			expect(current.sessionManager.getCwd()).toBe(destinationCwd);
			const content = "The destination project deploys from its release branch.";
			await current.getToolByName("retain")!.execute("after-move", { items: [{ content }] });
			expect(
				queryRows(destinationDbPath, "SELECT content FROM working_memory WHERE source = 'coding-agent-retain'"),
			).toEqual([{ content }]);
		},
	);

	// Startup is best-effort; a move that makes memory no worse must not fail over it, and the warning is reported
	// once the move settled, so a client that rejects that update cannot roll the move back.
	it.each([false, true])(
		"headless /move commits with memory off and a warning when Mnemopi had not started (client rejects warning: %p)",
		async rejectWarning => {
			// An existing directory is not a SQLite database, so Mnemopi fails in both projects.
			const config = { memory: { backend: "mnemopi" }, mnemopi: { ...MNEMOPI, dbPath: tempDir.path() } };
			const { current, destinationCwd } = await setupMove(config, config);
			expect(current.getMnemopiSessionState()).toBeUndefined();
			const output: string[] = [];
			const moving = move(current, destinationCwd, {
				output: async text => {
					output.push(text);
					if (rejectWarning) throw new Error("session update rejected");
				},
			});
			// The rejected update fails the command; the move it reports on stands. Awaited directly: Bun's
			// `expect(promise).rejects` waits synchronously, and a worker message arriving meanwhile wedges
			// delivery from the Mnemopi store worker for the rest of the process.
			if (rejectWarning) {
				const rejection = await moving.then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(rejection).toMatchObject({ message: "session update rejected" });
			} else await moving;

			expect(placement(current)).toEqual({ cwd: destinationCwd, disposed: false });
			expect(output[0]).toContain("Mnemopi");
			expect(output.join("\n")).not.toContain("Move failed");
			expect(current.getMnemopiSessionState()).toBeUndefined();
		},
	);

	// A return to the source never refuses over memory: it takes the session back with memory off, even when the
	// source's Mnemopi cannot start again.
	it("headless /move keeps the session in its directory with one warning when the rollback cannot restart Mnemopi", async () => {
		const sourceDbPath = path.join(tempDir.path(), "source.db");
		const { current, sourceCwd, destinationCwd } = await setupMove(
			{ memory: { backend: "mnemopi" }, mnemopi: { ...MNEMOPI, dbPath: sourceDbPath } },
			{ memory: { backend: "mnemopi" }, mnemopi: { ...MNEMOPI, dbPath: tempDir.path() } },
		);
		expect(current.getMnemopiSessionState()?.memory.dbPath).toBe(sourceDbPath);
		// From here no Mnemopi start installs a state: neither the destination's nor the source's in the rollback.
		spyOn(mnemopiBackend, "start").mockImplementation(async () => {});

		const output = await move(current, destinationCwd);

		expect(placement(current)).toEqual({ cwd: sourceCwd, disposed: false });
		expect(output).toContainEqual(expect.stringMatching(/Move failed:.*Mnemopi backend failed to initialise/));
		// Besides the refusal, one warning: it names Mnemopi and the directory the session is back in.
		const warnings = output.filter(line => !line.startsWith("Move failed"));
		expect(warnings).toEqual([expect.stringContaining("Mnemopi")]);
		expect(warnings[0]).toContain(shortenPath(sourceCwd));
		expect(warnings[0]).not.toContain(shortenPath(destinationCwd));
		expect(current.getMnemopiSessionState()).toBeUndefined();
	});

	// The destination's Mnemopi runs when the rollback returns to the source; that return must not be refused over it.
	it("headless /move returns to the source when the destination started Mnemopi and the move then failed", async () => {
		const { current, sourceCwd, destinationCwd } = await setupMove(
			{ memory: { backend: "mnemopi" }, mnemopi: { ...MNEMOPI, dbPath: tempDir.path() } },
			{
				memory: { backend: "mnemopi" },
				mnemopi: { ...MNEMOPI, dbPath: path.join(tempDir.path(), "destination.db") },
			},
		);
		expect(current.getMnemopiSessionState()).toBeUndefined();
		spyOn(current, "refreshProjectScope").mockRejectedValueOnce(new Error("destination project scope failed"));

		const output = await move(current, destinationCwd);

		expect(placement(current)).toEqual({ cwd: sourceCwd, disposed: false });
		// The one failure reported is the destination's; the rollback itself succeeded.
		expect(output.filter(line => line.startsWith("Move failed"))).toEqual([
			expect.stringContaining("destination project scope failed"),
		]);
		const warnings = output.filter(line => !line.startsWith("Move failed"));
		expect(warnings).toEqual([expect.stringContaining("Mnemopi")]);
		expect(warnings[0]).not.toContain(shortenPath(destinationCwd));
		expect(current.getMnemopiSessionState()).toBeUndefined();
	});

	// What a cwd move counts as memory that ran: Hindsight by its live state, `local` and `sharpshooter` always (they
	// keep no state), `off` never. Mnemopi, by its live state, is covered by the /move tests.
	it.each([
		["memory.backend off", false, "off", undefined],
		["local", true, "local", undefined],
		["sharpshooter", true, "sharpshooter", undefined],
		["Hindsight with no server URL", false, "hindsight", ""],
		["Hindsight with a server URL", true, "hindsight", HINDSIGHT.apiUrl],
	] as const)("a cwd move counts %s as memory that ran: %p", async (_label, ran, backend, apiUrl) => {
		cfgMemoryBackend.override(settings, backend);
		if (apiUrl !== undefined) {
			cfgHindsightApiUrl.override(settings, apiUrl);
			cfgHindsightMentalModelsEnabled.override(settings, false);
		}
		const current = createSession();
		await current.applyMemoryBackend();
		if (backend === "hindsight") expect(current.getHindsightSessionState() !== undefined).toBe(ran);
		expect(await memoryBeforeCwdMove(current)).toEqual({ memoryRan: ran });
	});

	// The re-scope's settings listener starts the backend switch; the rebind must judge the destination only once
	// that switch settled, however many microtasks separate the reload from the rebind.
	it.each([0, 1].flatMap(hops => [[hops, true] as const, [hops, false] as const]))(
		"headless /move from Hindsight settles a pending Mnemopi switch (%i reload hops, destination usable: %p)",
		async (hops, usable) => {
			const destinationDbPath = path.join(tempDir.path(), "destination", "memory.db");
			const { current, sourceCwd, destinationCwd } = await setupMove(
				{ memory: { backend: "hindsight" }, hindsight: HINDSIGHT },
				// An existing directory is not a SQLite database.
				{
					memory: { backend: "mnemopi" },
					mnemopi: { ...MNEMOPI, dbPath: usable ? destinationDbPath : tempDir.path() },
				},
				async () => [createTool(cfgMemoryBackend.get(settings) === "hindsight" ? "recall" : "retain")],
			);
			const sourceBank = current.getHindsightSessionState()?.bankId;
			const sourcePrompt = current.systemPrompt;
			expect(sourceBank).toBeDefined();

			// Park every backend startup behind a macrotask, so the switch the re-scope starts is still pending
			// wherever the rebind first looks.
			for (const backend of [mnemopiBackend, hindsightBackend]) {
				const start = backend.start;
				spyOn(backend, "start").mockImplementation(async options => {
					const parked = Promise.withResolvers<void>();
					setImmediate(parked.resolve);
					await parked.promise;
					await start.call(backend, options);
				});
			}
			const reload = settings.reloadForCwd;
			spyOn(settings, "reloadForCwd").mockImplementation(async cwd => {
				await reload.call(settings, cwd);
				for (let i = 0; i < hops; i++) await Promise.resolve();
			});
			const output = await move(current, destinationCwd);

			if (usable) {
				expect(output.join("\n")).not.toContain("Move failed");
				expect(current.sessionManager.getCwd()).toBe(destinationCwd);
				expect(current.getHindsightSessionState()).toBeUndefined();
				expect(getMnemopiSessionState(current)?.memory.dbPath).toBe(destinationDbPath);
				expect(current.getActiveToolNames()).toEqual(["read", "retain"]);
			} else {
				expect(output).toContainEqual(expect.stringMatching(/Move failed:.*Mnemopi/));
				expect(current.sessionManager.getCwd()).toBe(sourceCwd);
				expect(getMnemopiSessionState(current)).toBeUndefined();
				expect(current.getHindsightSessionState()?.bankId).toBe(sourceBank);
				expect(current.getActiveToolNames()).toEqual(["read", "recall"]);
				expect(current.systemPrompt).toEqual(sourcePrompt);
			}
		},
	);

	it("cancels a displaced local startup generation", async () => {
		const current = createSession();
		const localStartup = current.beginLocalMemoryStartup();
		await current.applyMemoryBackend();
		expect(localStartup.aborted).toBe(true);
	});

	it("serializes concurrent backend applies", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		let calls = 0;
		let running = 0;
		let maxRunning = 0;
		const current = createSession(async () => {
			calls++;
			maxRunning = Math.max(maxRunning, ++running);
			if (calls === 1) {
				firstStarted.resolve();
				await releaseFirst.promise;
			}
			running--;
			return [];
		});

		const first = current.applyMemoryBackend();
		await firstStarted.promise;
		const second = current.applyMemoryBackend();
		await Promise.resolve();
		expect(calls).toBe(1);
		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect({ calls, maxRunning }).toEqual({ calls: 2, maxRunning: 1 });
	});

	// A hook-triggered retry may find teardown already done; that no-op must preserve the failure.
	it.each([false, true])("reports destination rebind failures (coalesced no-op: %s)", async coalesced => {
		cfgMemoryBackend.override(settings, "hindsight");
		cfgHindsightMentalModelsEnabled.override(settings, false);
		let failToolBuild = false;
		const current = createSession(async () => {
			if (failToolBuild) throw new Error("destination memory tools unavailable");
			return cfgMemoryBackend.get(settings) === "hindsight" ? [createTool("recall")] : [];
		});
		await current.applyMemoryBackend();
		expect(current.getHindsightSessionState()).toBeDefined();
		const before = await memoryBeforeCwdMove(current);
		cfgMemoryBackend.override(settings, "off");
		failToolBuild = true;
		if (coalesced) await settings.reloadForCwd(path.join(tempDir.path(), "destination"));

		await expect(rebindMemoryBackendForCwd(current, before)).rejects.toThrow("destination memory tools unavailable");
	});
});
