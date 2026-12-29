import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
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
import { cfgHindsightApiUrl, cfgHindsightMentalModelsEnabled } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgActiveMemoryBackend, cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { MEMORY_BACKEND_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/memory-backend/tool-names";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { computeMnemopiBankScope } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	cfgMnemopiBank,
	cfgMnemopiExcludedDirectories,
	cfgMnemopiRecallLimit,
	cfgMnemopiScoping,
} from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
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

	beforeEach(() => {
		tempDir = TempDir.createSync("memory-backend-lifecycle-");
		authStorage = createInMemoryAuthStorage();
		settings = Settings.isolated({
			"compaction.enabled": false,
			"memory.backend": "off",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
		});
	});

	afterEach(async () => {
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
			rebuildSystemPrompt: async toolNames => ({
				systemPrompt: [`backend:${cfgActiveMemoryBackend.get(settings)};tools:${toolNames.sort().join(",")}`],
			}),
		});
		return session;
	}

	/** Memory tools only while the current backend is `backend`. */
	const toolsWhile =
		(backend: string, ...names: string[]) =>
		async () =>
			cfgActiveMemoryBackend.get(settings) === backend ? names.map(createTool) : [];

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

	it("skips Mnemopi in excluded directories and restores it outside the subtree", async () => {
		const root = tempDir.join("scratch");
		const child = tempDir.join("alias", "worker");
		await fs.mkdir(path.join(root, "worker"), { recursive: true });
		await fs.symlink(root, tempDir.join("alias"), "junction");
		const sibling = tempDir.join("scratch-project");
		await fs.mkdir(sibling);
		const link = path.join(root, "outside");
		await fs.symlink(sibling, link, "junction");
		const dbPath = tempDir.join("memory.db");
		const agentDir = tempDir.join("agent");
		await Bun.write(
			path.join(agentDir, "config.yml"),
			Bun.YAML.stringify({
				memory: { backend: "mnemopi" },
				mnemopi: { ...MNEMOPI, dbPath, excludedDirectories: [root] },
			}),
		);
		settings = await Settings.loadIsolated({ cwd: child, agentDir });
		const current = createSession(builtinMemoryTools(child));
		current.sessionManager.setCwdWithoutRelocation(child);
		await current.applyMemoryBackend();
		expect(await Bun.file(dbPath).exists()).toBe(false);
		expect(getMnemopiSessionState(current)).toBeUndefined();
		expect(current.getAllToolNames()).not.toContain("recall");

		for (const cwd of [sibling, link, root]) {
			const before = await memoryBeforeCwdMove(current);
			current.sessionManager.setCwdWithoutRelocation(cwd);
			await settings.reloadForCwd(cwd);
			await rebindMemoryBackendForCwd(current, before);
			if (cwd === sibling) {
				expect(getMnemopiSessionState(current)?.memory.dbPath).toBe(dbPath);
				expect(current.getActiveToolNames()).toContain("recall");
				cfgMnemopiExcludedDirectories.override(settings, [sibling]);
				await current.settleMemoryBackend();
				expect(getMnemopiSessionState(current)).toBeUndefined();
				expect(current.getAllToolNames()).not.toContain("recall");
				cfgMnemopiExcludedDirectories.clearOverride(settings);
				await current.settleMemoryBackend();
				expect(current.getActiveToolNames()).toContain("recall");
			} else {
				expect(getMnemopiSessionState(current)).toBeUndefined();
				expect(current.getAllToolNames()).not.toContain("recall");
			}
		}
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
