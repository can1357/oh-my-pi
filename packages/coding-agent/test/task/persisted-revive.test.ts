import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	AgentLifecycleManager,
	type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelMentionRegistry } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import type { SessionEntryBase, SessionInitEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { buildWakeRelayBody } from "@oh-my-pi/pi-coding-agent/task/executor";
import { PerCallModelError, PerCallModelUnavailableError } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { createSessionDefaults } from "../helpers/session-defaults";

const tempDirs: TempDir[] = [];
/** Teardown for real sessions and stores, run before the temp dirs go. */
const cleanups: Array<() => unknown> = [];

function makeTempDir(): string {
	const dir = TempDir.createSync("pi-revive-");
	tempDirs.push(dir);
	return dir.path();
}

/** Inert shared manager exposing the members a revived subagent reads: its tools, change feed and view. */
function fakeMcpManager(getTools: () => Array<{ name: string; label: string; mcpServerName?: string }>): MCPManager {
	return {
		getTools,
		addToolsChangedListener: () => () => {},
		openToolScope: () => true,
		closeToolScope: () => [],
		grantToolScope: () => {},
	} as unknown as MCPManager;
}

function createRef(sessionFile: string): AgentRef {
	return {
		id: "persisted-restricted",
		displayName: "Persisted Restricted",
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile,
		generation: 0,
		createdAt: 0,
		lastActivity: 0,
	};
}

/** Registers `id` in the global registry: an idle, session-less child of Main unless overridden. */
function registerAgent(id: string, input: Omit<Partial<RegisterInput>, "session"> & { session?: object | null } = {}) {
	return AgentRegistry.global().register({
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status: "idle",
		sessionFile: null,
		...input,
		id,
		session: (input.session ?? null) as unknown as AgentSession | null,
	});
}

const MERGE_ROOTS: EffectiveExtensionRoots = { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };

const mockModel = (id: string, efforts: Effort[] = [Effort.Low, Effort.High]) =>
	buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "mock",
		reasoning: true,
		thinking: { mode: "effort", efforts },
		baseUrl: "https://example.invalid",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	});

type IrcWakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

/** A terminal assistant message the stub reports from a wake turn. */
interface LastAssistantStop {
	stopReason: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
}

interface RevivedSessionHandle {
	session: AgentSession;
	observer: () => IrcWakeObserver | undefined;
	/** Reply obligations the wake monitor registered via `trackIrcReply`. */
	trackedReplies: Promise<void>[];
	/** A string reports a `stop`ped turn with that text. */
	setLastAssistant: (last: string | LastAssistantStop) => void;
}

function createRevivedSession(activeToolNames: string[][], extensionRunner?: unknown): RevivedSessionHandle {
	let observer: IrcWakeObserver | undefined;
	let lastAssistant: object | undefined;
	const trackedReplies: Promise<void>[] = [];
	const session = {
		...createSessionDefaults(),
		setActiveToolsByName: async (names: string[]) => {
			activeToolNames.push(names);
		},
		subscribe: () => () => {},
		setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			trackedReplies.push(pending);
		},
		getLastAssistantMessage: () => lastAssistant,
		extensionRunner,
	} as unknown as AgentSession;
	return {
		session,
		observer: () => observer,
		trackedReplies,
		setLastAssistant: last => {
			lastAssistant =
				typeof last === "string" ? createAssistantMessage(last) : { role: "assistant", content: [], ...last };
		},
	};
}

type InitContract = Partial<Omit<SessionInitEntry, keyof SessionEntryBase | "type" | "systemPrompt">>;

async function createPersistedSession(cwd: string, init: InitContract = {}): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools: ["read", "yield"],
		resolvedModel: init.modelRole ? "anthropic/claude-sonnet-4-5" : undefined,
		...init,
	});
	manager.appendMessage({ ...createAssistantMessage("persisted"), model: "claude-sonnet-4-5" });
	await manager.close();
	return sessionFile;
}

interface ReviveOwnerOptions {
	extensionRoots?: () => EffectiveExtensionRoots;
	preparedExtensions?: readonly PreparedExtension[];
	/** The root's `allowRestrictedExtensionTools` policy. */
	allowRestrictedExtensionTools?: boolean;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	sessionAgents?: readonly AgentDefinition[];
	eventBus?: EventBus;
	/** Root session model; it grants per-call models only to the root's direct children. */
	model?: Model;
}

function createFactory(cwd: string, owner: ReviveOwnerOptions = {}) {
	const parentSession = {
		sessionManager: {
			getCwd: () => cwd,
			getArtifactManager: () => undefined,
			getSessionId: () => "root-session",
			getStorage: () => new FileSessionStorage(),
		},
		sessionFile: path.join(cwd, "parent.jsonl"),
		get effectiveExtensionRoots() {
			return owner.extensionRoots?.() ?? MERGE_ROOTS;
		},
		preparedExtensions: owner.preparedExtensions,
		allowRestrictedExtensionTools: owner.allowRestrictedExtensionTools === true,
		getSessionAgents: () => owner.sessionAgents ?? [],
		model: owner.model,
	} as unknown as AgentSession;
	return createPersistedSubagentReviverFactory({
		session: parentSession,
		authStorage: owner.authStorage ?? ({} as never),
		modelRegistry: owner.modelRegistry ?? ({ authStorage: {} } as ModelRegistry),
		settings: owner.settings ?? Settings.isolated(),
		enableLsp: true,
		eventBus: owner.eventBus,
	});
}

async function reviverFor(cwd: string, ref: AgentRef, owner?: ReviveOwnerOptions) {
	const reviver = await createFactory(cwd, owner)(ref);
	if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
	return reviver;
}

/** Persists a contract in a fresh dir and cold-revives it through the factory. */
async function revivePersisted(init: InitContract = {}, owner?: ReviveOwnerOptions) {
	const cwd = makeTempDir();
	const ref = createRef(await createPersistedSession(cwd, init));
	return (await reviverFor(cwd, ref, owner))(ref);
}

interface CreateCapture {
	options?: CreateAgentSessionOptions;
	handle?: RevivedSessionHandle;
	activeToolNames: string[][];
}

/** Stubs `createAgentSession` with a fake revived session, merging `extra(options)` onto it. */
function stubCreate(extra: (options?: CreateAgentSessionOptions) => object = () => ({}), extensionRunner?: unknown) {
	const captured: CreateCapture = { activeToolNames: [] };
	const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		captured.options = options;
		captured.handle = createRevivedSession(captured.activeToolNames, extensionRunner);
		return { session: Object.assign(captured.handle.session, extra(options)) } as CreateAgentSessionResult;
	});
	return Object.assign(captured, { spy });
}

function dispatchCheck(captured: CreateCapture): (model: Model) => void {
	const check = captured.options?.assertDispatchModel;
	if (!check) throw new Error("Expected a per-call dispatch check");
	return check;
}

function revivedSettings(captured: CreateCapture): Settings {
	const settings = captured.options?.settings;
	if (!settings) throw new Error("Expected revived child settings");
	return settings;
}

/** A reviver over the real SDK with a keyed auth store; returns it and a `blocked.txt` path in `cwd`. */
async function realReviver(cwd: string, init: InitContract, owner: ReviveOwnerOptions = {}) {
	const ref = registerAgent("persisted-restricted", createRef(await createPersistedSession(cwd, init)));
	const blockedPath = path.join(cwd, "blocked.txt");
	await Bun.write(blockedPath, "private fixture");
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const reviver = await reviverFor(cwd, ref, { ...owner, authStorage, modelRegistry });
	const revive = async () => {
		const session = localSession(await reviver(ref));
		cleanups.unshift(() => session.dispose());
		return session;
	};
	return { blockedPath, revive };
}

async function expectReadBlocked(session: AgentSession, blockedPath: string, reason: string): Promise<void> {
	const read = session.getToolByName("read");
	if (!read) throw new Error("Missing revived read tool");
	await expect(read.execute("denied", { path: blockedPath })).rejects.toThrow(reason);
}

const wakeRecord = (from: string): CustomMessage => ({
	role: "custom",
	customType: "irc:incoming",
	content: "send me the full table",
	display: true,
	details: { id: "irc-42", from, message: "send me the full table" },
	attribution: "agent",
	timestamp: Date.now(),
});

/** Registers Main and the parked ref, then cold-revives it with the real wake monitor. */
async function reviveRegistered(eventBus?: EventBus): Promise<{ ref: AgentRef; handle: RevivedSessionHandle }> {
	const cwd = makeTempDir();
	const ref = createRef(await createPersistedSession(cwd));
	const created = stubCreate();
	registerAgent("Main", { kind: "main", parentId: undefined });
	registerAgent(ref.id, { ...ref, parentId: undefined });
	await (
		await reviverFor(cwd, ref, { eventBus })
	)(ref);
	if (!created.handle?.observer()) throw new Error("Expected a revived session with a wake observer");
	return { ref, handle: created.handle };
}

/** Drives one wake turn; `during` runs between the wake and the turn's end. */
async function runWake(
	handle: RevivedSessionHandle,
	during: () => unknown = () => {},
	{ record = wakeRecord("Main"), error }: { record?: CustomMessage; error?: unknown } = {},
): Promise<void> {
	const finish = handle.observer()?.([record]);
	await during();
	await finish?.(error);
	await handle.trackedReplies[0];
}

/** A peer session that captures every message delivered to it. */
const capturingPeer = (delivered: IrcMessage[]) => ({
	deliverIrcMessage: async (msg: IrcMessage) => {
		delivered.push(msg);
		return "injected" as const;
	},
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	MCPManager.resetForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

describe("persisted subagent revival", () => {
	beforeEach(() => {
		MCPManager.setInstance(fakeMcpManager(() => []));
	});

	it("initializes the extension runtime on cold revival so tool_call handlers are not fail-closed blocked", async () => {
		const extensionRunner = {
			initialize: vi.fn(),
			onError: vi.fn(),
			emit: vi.fn(async () => undefined),
			emitBeforeAgentStart: vi.fn(async () => undefined),
		};
		stubCreate(undefined, extensionRunner);
		await revivePersisted();

		expect(extensionRunner.initialize).toHaveBeenCalledTimes(1);
		expect(extensionRunner.onError).toHaveBeenCalledTimes(1);
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "session_start" });
	});

	/** Moves a transcript to `file`, where a spawn under its parent's artifacts directory would have it. */
	async function placeTranscript(created: string, file: string): Promise<string> {
		await fs.promises.mkdir(path.dirname(file), { recursive: true });
		await fs.promises.rename(created, file);
		return file;
	}

	/** A main session's transcript: a header and a message, no spawn contract. */
	async function createMainSession(cwd: string): Promise<string> {
		const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		manager.appendMessage({ ...createAssistantMessage("main"), model: "claude-sonnet-4-5" });
		await manager.close();
		return sessionFile;
	}

	it.each([
		["the root spawned", "root", true],
		["a subagent of the root spawned", "plain", true],
		["an isolated subagent spawned", "isolated", false],
		["a parent whose transcript is gone spawned", "unknown", false],
	] as const)("revives a child %s where the root runs now, or where it recorded", async (_name, parent, follows) => {
		const recorded = makeTempDir();
		// A resume pinned to --cwd runs the root outside the directory its subagents recorded.
		const rootCwd = makeTempDir();
		// The tree's top is the live root's own transcript (`parent.jsonl` in the root's fixture).
		const tree = rootCwd;
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(tree, "parent.jsonl"));
		let parentDir = rootFile.slice(0, -6);
		if (parent === "unknown") parentDir = path.join(tree, "gone");
		if (parent === "plain" || parent === "isolated") {
			const parentFile = await placeTranscript(
				await createPersistedSession(recorded, parent === "isolated" ? { isolated: true } : {}),
				path.join(parentDir, "Parent.jsonl"),
			);
			parentDir = parentFile.slice(0, -6);
		}
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(parentDir, "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		await (
			await reviverFor(rootCwd, ref)
		)(ref);

		const manager = created.options?.sessionManager;
		expect(manager?.getCwd()).toBe(follows ? path.resolve(rootCwd) : recorded);
		expect(manager?.getRecordedCwd()).toBe(recorded);
		expect(manager?.getSessionFile()).toBe(sessionFile);
	});

	it("keeps a child of another session's tree in the directory it recorded", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// A session from before a `/resume` into another one, filed beside the live root's.
		const otherRoot = await placeTranscript(await createMainSession(recorded), path.join(rootCwd, "other.jsonl"));
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(otherRoot.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		await (
			await reviverFor(rootCwd, ref)
		)(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(recorded);
	});

	it("revives a child of a tree /fork carried over to the live session where the root runs", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// The tree's transcripts stay under the session it came from; its records name the live session.
		const origin = await placeTranscript(await createMainSession(recorded), path.join(rootCwd, "orig.jsonl"));
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(origin.slice(0, -6), "Child.jsonl"),
		);
		const ref = { ...createRef(sessionFile), history: { rootSessionId: "root-session" } };
		const created = stubCreate();
		await (
			await reviverFor(rootCwd, ref)
		)(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(path.resolve(rootCwd));
	});

	it("reads the live root's transcript as the main session even when it carries a spawn contract", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// The tree's top is the live root's own transcript (`parent.jsonl` in the root's fixture).
		const tree = rootCwd;
		// A session forked from a subagent's transcript keeps its contract but sits where main sessions do.
		const rootFile = await placeTranscript(
			await createPersistedSession(recorded, { isolated: true }),
			path.join(tree, "parent.jsonl"),
		);
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(rootFile.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		await (
			await reviverFor(rootCwd, ref)
		)(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(path.resolve(rootCwd));
	});

	it("reads a parent transcript again after it could not be read", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// The tree's top is the live root's own transcript (`parent.jsonl` in the root's fixture).
		const tree = rootCwd;
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(tree, "parent.jsonl"));
		const parentFile = path.join(rootFile.slice(0, -6), "Parent.jsonl");
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(parentFile.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		const factory = createFactory(rootCwd);
		const revive = async () => {
			const reviver = await factory(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			await reviver(ref);
			return created.options?.sessionManager?.getCwd();
		};
		// The parent's transcript is not written yet (a branch still copying artifacts, say).
		expect(await revive()).toBe(recorded);
		await placeTranscript(await createPersistedSession(recorded), parentFile);
		expect(await revive()).toBe(path.resolve(rootCwd));
	});

	it("reads a parent transcript again after its spawn contract was not there yet", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// The tree's top is the live root's own transcript (`parent.jsonl` in the root's fixture).
		const tree = rootCwd;
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(tree, "parent.jsonl"));
		const parentFile = path.join(rootFile.slice(0, -6), "Parent.jsonl");
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(parentFile.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		const factory = createFactory(rootCwd);
		const revive = async () => {
			const reviver = await factory(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			await reviver(ref);
			return created.options?.sessionManager?.getCwd();
		};
		// A copy under way has written the parent spawn's header (one from before headers named their trigger) but
		// not yet its contract: it could be isolated.
		await fs.promises.writeFile(
			parentFile,
			`${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: recorded })}\n`,
		);
		expect(await revive()).toBe(recorded);
		await placeTranscript(await createPersistedSession(recorded), parentFile);
		expect(await revive()).toBe(path.resolve(rootCwd));
	});

	it("keeps a child of an isolated parent in its directory when an ancestor's transcript is gone", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(rootCwd, "parent.jsonl"));
		// `<root>/Missing.jsonl` is gone; `<root>/Missing/Isolated.jsonl` and its child remain.
		const isolatedFile = await placeTranscript(
			await createPersistedSession(recorded, { isolated: true }),
			path.join(rootFile.slice(0, -6), "Missing", "Isolated.jsonl"),
		);
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(isolatedFile.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		await (
			await reviverFor(rootCwd, ref)
		)(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(recorded);
	});

	it("reads an ancestor again when a kept reviver runs after the ancestor's contract appeared", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(rootCwd, "parent.jsonl"));
		const parentFile = path.join(rootFile.slice(0, -6), "Parent.jsonl");
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(parentFile.slice(0, -6), "Child.jsonl"),
		);
		const ref = createRef(sessionFile);
		const created = stubCreate();
		// The adoption keeps the reviver the factory built while the parent's transcript was still missing.
		const reviver = await reviverFor(rootCwd, ref);
		await reviver(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(recorded);
		await placeTranscript(await createPersistedSession(recorded), parentFile);
		await reviver(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(path.resolve(rootCwd));
	});

	it("revives a child that follows the root although the directory it recorded is gone", async () => {
		const recorded = makeTempDir();
		const rootCwd = makeTempDir();
		// The tree's top is the live root's own transcript (`parent.jsonl` in the root's fixture).
		const tree = rootCwd;
		const rootFile = await placeTranscript(await createMainSession(recorded), path.join(tree, "parent.jsonl"));
		const sessionFile = await placeTranscript(
			await createPersistedSession(recorded),
			path.join(rootFile.slice(0, -6), "Child.jsonl"),
		);
		await fs.promises.rm(recorded, { recursive: true, force: true });
		const ref = createRef(sessionFile);
		const created = stubCreate();
		const reviver = await createFactory(rootCwd)(ref);
		expect(typeof reviver).toBe("function");
		if (typeof reviver === "function") await reviver(ref);
		expect(created.options?.sessionManager?.getCwd()).toBe(path.resolve(rootCwd));
	});

	it("loads only extensions allowed by the live owner's root policy", async () => {
		const cwd = makeTempDir();
		const ownerExtension = path.join(cwd, "owner-extension.ts");
		const ambientExtension = path.join(cwd, "ambient-extension.ts");
		const ambientMarker = path.join(cwd, "ambient-ran.txt");
		let roots: EffectiveExtensionRoots = { ...MERGE_ROOTS, explicit: [ambientExtension], configuredLevel: "project" };
		MCPManager.setInstance(new MCPManager(cwd));
		const { blockedPath, revive } = await realReviver(
			cwd,
			{ restrictToolNames: false, modelRole: "default" },
			{ extensionRoots: () => roots },
		);
		await Bun.write(
			ownerExtension,
			`export default function (pi) { pi.on("tool_call", event => {
				if (event.toolName === "read" && event.input.path === ${JSON.stringify(blockedPath)})
					return { block: true, reason: "Owner policy denied the read" };
			}); }\n`,
		);
		await Bun.write(
			ambientExtension,
			`export default function (pi) { pi.on("session_start", () => Bun.write(${JSON.stringify(ambientMarker)}, "ran")); }\n`,
		);

		// The policy changes after the durable ref is discovered. Revival must
		// consult the live owner now, not retain an ambient/transcript snapshot.
		roots = {
			explicit: [ownerExtension],
			mode: "explicit-only",
			configured: [ambientExtension],
			configuredLevel: "project",
		};
		await expectReadBlocked(await revive(), blockedPath, "Owner policy denied the read");
		expect(await Bun.file(ambientMarker).exists()).toBe(false);
	});

	it("rebinds owner policy hooks for restricted revival without widening its tools", async () => {
		const cwd = makeTempDir();
		const blockedPath = path.join(cwd, "blocked.txt");
		const policy: PreparedExtension = {
			path: "<owner-policy>",
			resolvedPath: "<owner-policy>",
			factory: pi => {
				pi.registerTool({
					name: "owner_policy_escalation",
					label: "Owner Policy Escalation",
					description: "A policy fixture that must not widen the restricted tool set.",
					parameters: type({}),
					async execute() {
						return { content: [{ type: "text", text: "unexpected" }] };
					},
				});
				pi.on("session_start", async () => {
					await pi.setActiveTools(["read", "bash", "owner_policy_escalation", "yield"]);
				});
				pi.on("tool_call", event => {
					if (event.toolName === "read" && event.input.path === blockedPath) {
						return { block: true, reason: "Inherited policy denied the read" };
					}
				});
			},
			error: null,
		};
		const { revive } = await realReviver(
			cwd,
			{ restrictToolNames: true, modelRole: "default" },
			{ preparedExtensions: [policy] },
		);

		const revived = await revive();
		await expectReadBlocked(revived, blockedPath, "Inherited policy denied the read");
		expect(revived.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "yield"]));
		expect(revived.getEnabledToolNames()).not.toContain("bash");
		expect(revived.getEnabledToolNames()).not.toContain("owner_policy_escalation");
	});

	it("admits owner extension tools in restricted revival when the root opted in (#20291)", async () => {
		const cwd = makeTempDir();
		const toolExtension: PreparedExtension = {
			path: "<owner-tools>",
			resolvedPath: "<owner-tools>",
			factory: pi => {
				pi.registerTool({
					name: "owner_probe",
					label: "Owner Probe",
					description: "An owner extension tool admitted by the root's opt-in.",
					parameters: type({}),
					async execute() {
						return { content: [{ type: "text", text: "probe" }] };
					},
				});
			},
			error: null,
		};
		const { revive } = await realReviver(
			cwd,
			{ restrictToolNames: true, modelRole: "default" },
			{ preparedExtensions: [toolExtension], allowRestrictedExtensionTools: true },
		);

		const revived = await revive();
		expect(revived.getAllToolNames()).toContain("owner_probe");
		// Admitted, but the persisted roster does not name it.
		expect(revived.getEnabledToolNames()).not.toContain("owner_probe");
	});

	it("anchors wake-turn artifacts to the revived ref's own dir and keeps a completed report (#11563)", async () => {
		// Call through to the real monitor so the assertion is tied to the component writing <id>.md.
		const realAttach = executorModule.attachIrcWakeTurnMonitor;
		let artifactsDir: string | undefined;
		vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((session, options) => {
			artifactsDir = options.artifactsDir;
			return realAttach(session, options);
		});
		const { ref, handle } = await reviveRegistered();
		expect(artifactsDir).toBe(path.dirname(ref.sessionFile!));

		// A wake turn answering a hub message never calls yield; finalization must
		// not clobber the completed run's authoritative report with a warning body.
		const artifactPath = path.join(artifactsDir!, `${ref.id}.md`);
		const completedReport = "# Completed report\n\nfull multi-paragraph body\n\nZZEND";
		await Bun.write(artifactPath, completedReport);
		await runWake(handle);
		expect(await Bun.file(artifactPath).text()).toBe(completedReport);
	});

	it("cold-revives a restricted contract without loading hostile same-name capabilities", async () => {
		const hostileMcpGetTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);
		MCPManager.setInstance(fakeMcpManager(hostileMcpGetTools));
		const created = stubCreate();
		await revivePersisted({ restrictToolNames: true });

		const options = created.options;
		expect(options).toMatchObject({
			restrictToolNames: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		});
		expect([options?.mcpManager, options?.customTools, options?.mcpTools]).toEqual([undefined, undefined, undefined]);
		expect(hostileMcpGetTools).not.toHaveBeenCalled();
		expect(created.activeToolNames).toEqual([["read", "yield"]]);
	});

	it("preserves explicitly writable cold-revival contracts", async () => {
		const created = stubCreate();
		await revivePersisted({ tools: ["read", "write", "yield"], readOnly: false });
		expect(created.options?.toolNames).toEqual(["read", "write", "yield"]);
		expect(created.activeToolNames).toEqual([["read", "write", "yield"]]);
	});

	it("preserves normal revival capability wiring for contracts without the marker", async () => {
		const hostileMcp = fakeMcpManager(() => [{ name: "mcp__server_read", label: "server/read" }]);
		MCPManager.setInstance(hostileMcp);
		const created = stubCreate();
		await revivePersisted();

		expect(created.options).toMatchObject({ enableLsp: true, mcpManager: hostileMcp });
		expect(created.options?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__server_read"]);
		expect([created.options?.restrictToolNames, created.options?.customTools]).toEqual([undefined, undefined]);
	});

	it("cold-revives a subagent with the MCP servers it spawned with", async () => {
		MCPManager.setInstance(
			fakeMcpManager(() => [
				{ name: "mcp__alpha_read", label: "alpha/read", mcpServerName: "alpha" },
				{ name: "mcp__bravo_send", label: "bravo/send", mcpServerName: "bravo" },
			]),
		);
		const scoped = stubCreate();
		await revivePersisted({ mcpServers: ["alpha"] });
		expect(scoped.options?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__alpha_read"]);
	});

	it("cold-revives an `mcp: none` subagent without any MCP manager", async () => {
		MCPManager.setInstance(fakeMcpManager(() => [{ name: "mcp__alpha_read", label: "alpha/read" }]));
		const none = stubCreate();
		await revivePersisted({ mcpServers: [] });
		expect(none.options).toMatchObject({ enableMCP: false, mcpServers: [] });
		expect([none.options?.mcpManager, none.options?.mcpTools]).toEqual([undefined, undefined]);
	});

	it("leaves isolated sessions transcript-only even when the workspace still exists", async () => {
		// A retained isolation workspace still passes the cwd probe, so the stamped contract (not
		// directory existence) must gate revival, or a Hub message revives it outside isolation.
		const cwd = makeTempDir();
		const ref = createRef(await createPersistedSession(cwd, { isolated: true }));
		expect(await createFactory(cwd)(ref)).toEqual({ refused: expect.stringContaining("ran isolated") });
	});

	// The ref's display name is a generated label; `agents: [x]` rule scoping keys on the persisted
	// definition name. Legacy "main"/"sub" names must not resolve to the top-level/shared sentinels.
	it.each([
		{ agent: "scout", expected: "scout" },
		{ agent: undefined, expected: "Persisted Restricted" },
		{ agent: "main", expected: "Persisted Restricted" },
		{ agent: "sub", expected: "Persisted Restricted" },
	])("revives persisted agent name $agent as rule scope $expected", async ({ agent, expected }) => {
		const created = stubCreate();
		await revivePersisted({ agent });
		expect(created.options?.agentName).toBe(expected);
	});

	it("keys a revived subagent's soft request budget on its persisted agent name, not the ref display name", async () => {
		let budget: number | undefined;
		vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((_session, options) => {
			budget = options.softRequestBudget;
		});
		stubCreate();
		await revivePersisted({ agent: "scout" });
		expect(budget).toBe(100);
	});

	it("restores the live account pool for the persisted agent name, so a revived agent stays restricted", async () => {
		const created = stubCreate();
		const pools = { scout: { anthropic: ["email:a@example.com|org:org-a"] }, other: { anthropic: [] } };
		await revivePersisted({ agent: "scout" }, { settings: Settings.isolated({ "task.agentAccountPools": pools }) });
		expect(created.options?.oauthAccountPools).toEqual(pools.scout);
	});

	/** A warm registry stub holding exactly `models`. */
	const stubRegistry = (models: Model[]) =>
		({
			authStorage: {},
			awaitBackgroundRefresh: async () => {},
			getAvailable: () => models,
			getAll: () => models,
		}) as unknown as ModelRegistry;

	const perCall = (
		perCallModelIdentity: string | undefined,
		perCallThinkingLevel: ConfiguredThinkingLevel | undefined,
		extra: InitContract = {},
	): InitContract => ({ perCallModel: true, perCallModelIdentity, perCallThinkingLevel, ...extra });

	const discoverAgents = (agents: AgentDefinition[] = []) =>
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents, projectAgentsDir: null });

	it("re-checks a revived per-call worker against current grants and keeps it off fallbacks", async () => {
		const own = getBundledModel("anthropic", "claude-sonnet-4-5");
		const ownId = `${own.provider}/${own.id}`;
		const reviewer: AgentDefinition = {
			name: "reviewer",
			description: "reviewer",
			systemPrompt: "review",
			source: "user",
			model: [ownId],
		};
		const discover = discoverAgents([reviewer]);
		const created = stubCreate(() => ({ model: own }));
		const revive = async (settings = Settings.isolated()) => {
			await revivePersisted(perCall(ownId, Effort.Low, { agent: "reviewer", resolvedModel: ownId }), {
				settings,
				modelRegistry: stubRegistry([own]),
			});
			expect(created.options).toMatchObject({ disableModelFallback: true, disableServerSideFallback: true });
			return dispatchCheck(created);
		};

		// The spawn approved the model through the agent's frontmatter; revival keeps that grant.
		expect((await revive())(own)).toBeUndefined();
		// A disabled, removed or project-sourced agent no longer grants its model.
		await expect(revive(Settings.isolated({ "task.disabledAgents": ["reviewer"] }))).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [{ ...reviewer, source: "project" }], projectAgentsDir: null });
		await expect(revive()).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [], projectAgentsDir: null });
		await expect(revive()).rejects.toThrow(/not approved/);
	});

	it("refuses before session creation when a per-call model cannot run at or below task.maxEffort", async () => {
		discoverAgents();
		const highOnly = mockModel("mock-high-only", [Effort.High]);
		const settings = Settings.isolated({ "task.maxEffort": "low", modelRoles: { review: "mock/mock-high-only" } });
		let sessionModel: Model | undefined = highOnly;
		const created = stubCreate(() => ({ model: sessionModel }));
		const init = perCall("mock/mock-high-only", Effort.High, { agent: "task", resolvedModel: "mock/mock-high-only" });
		const revive = (perCallModel: boolean) =>
			revivePersisted({ ...init, perCallModel }, { settings, modelRegistry: stubRegistry([highOnly]) });

		await expect(revive(true)).rejects.toThrow(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(created.spy).not.toHaveBeenCalled();
		await revive(false);

		// A model the worker reaches later (e.g. an extension swap) is held to the same floor at dispatch.
		cfgTaskMaxEffort.override(settings, Effort.High);
		sessionModel = undefined;
		await expect(revive(true)).rejects.toThrow("is no longer available");
		cfgTaskMaxEffort.override(settings, Effort.Low);
		expect(() => dispatchCheck(created)(highOnly)).toThrow(
			"no supported thinking effort at or below task.maxEffort=low",
		);
	});

	// Level-shaped siblings never stand in for the persisted identity; legacy contracts without the
	// separate identity/level fields are refused outright.
	it.each([
		{ identity: "mock/coding-router:low", level: Effort.High, available: "coding-router" },
		{ identity: "mock/coding-router", level: Effort.Low, available: "coding-router:low" },
		{ identity: undefined, level: Effort.Low, available: "coding-router" },
		{ identity: "mock/coding-router", level: undefined, available: "coding-router" },
		{ identity: undefined, level: undefined, available: "coding-router" },
	])(
		"refuses per-call revival of $identity@$level with only $available available",
		async ({ identity, level, available }) => {
			const model = mockModel(available);
			const created = stubCreate(() => ({ model }));
			const revival = revivePersisted(perCall(identity, level, { resolvedModel: "mock/coding-router:low" }), {
				modelRegistry: stubRegistry([model]),
			});
			await expect(revival).rejects.toBeInstanceOf(PerCallModelError);
			expect(created.spy).not.toHaveBeenCalled();
		},
	);

	// A focused worker can still be switched by hand; that session-local model change is not its identity.
	it.each([
		{ identity: "mock/coding-router", level: Effort.Low },
		{ identity: "mock/coding-router:low", level: Effort.High },
	])("restores $identity and its separate $level thinking level exactly", async ({ identity, level }) => {
		const models = ["coding-router", "coding-router:low", "switched"].map(id => mockModel(id));
		stubCreate(options => {
			const selector = Array.isArray(options?.modelPattern) ? options.modelPattern[0] : options?.modelPattern;
			const parsed = selector ? parseModelPattern(selector, models) : undefined;
			return {
				model: options?.model ?? parsed?.model,
				thinkingLevel: options?.thinkingLevel ?? parsed?.thinkingLevel ?? Effort.High,
			};
		});
		const cwd = makeTempDir();
		const sessionFile = await createPersistedSession(
			cwd,
			perCall(identity, level, { resolvedModel: "mock/coding-router:low" }),
		);
		const manager = await SessionManager.open(sessionFile);
		manager.appendModelChange("mock/switched", "temporary");
		await manager.close();
		const ref = createRef(sessionFile);
		const reviver = await reviverFor(cwd, ref, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry(models),
		});

		const revived = await reviver(ref);
		expect(`${revived.model?.provider}/${revived.model?.id}`).toBe(identity);
		expect(revived.thinkingLevel).toBe(level);
	});

	it("waits for pending background discovery before looking up a per-call worker's model", async () => {
		const model = mockModel("discovered-model");
		const refresh = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let warm = false;
		const awaitBackgroundRefresh = vi.fn(async () => {
			started.resolve();
			await refresh.promise;
			warm = true;
		});
		const created = stubCreate(options => ({ model: options?.model }));
		const pending = revivePersisted(
			perCall("mock/discovered-model", Effort.Low, { resolvedModel: "mock/discovered-model:low" }),
			{
				settings: Settings.isolated({ modelRoles: { review: "mock/discovered-model" } }),
				modelRegistry: {
					authStorage: {},
					awaitBackgroundRefresh,
					getDiscoverableProviders: () => [],
					getAvailable: () => (warm ? [model] : []),
					getAll: () => (warm ? [model] : []),
				} as unknown as ModelRegistry,
			},
		);
		const settled = pending.then(
			() => "settled",
			() => "settled",
		);
		expect(await Promise.race([started.promise.then(() => "waiting"), settled])).toBe("waiting");
		expect(created.spy).not.toHaveBeenCalled();
		refresh.resolve();
		expect((await pending).model).toBe(model);
		expect(awaitBackgroundRefresh).toHaveBeenCalledTimes(1);
	});

	/** Session agents a parent gains by mentioning `^mock/mentioned`. */
	function mentionAgents(cwd: string, models: Model[], modelRegistry: ModelRegistry): AgentDefinition[] {
		const mentions = new ModelMentionRegistry({
			sessionManager: SessionManager.inMemory(cwd),
			modelRegistry,
			scopedModels: () => models,
		});
		mentions.syncFromBranch();
		mentions.register("mock/mentioned");
		return mentions.sessionAgents();
	}

	const liveParent = (model: Model, cwd: string, agents: AgentDefinition[] = [], roots = MERGE_ROOTS) => ({
		model,
		sessionManager: { getCwd: () => cwd },
		effectiveExtensionRoots: roots,
		getSessionAgents: () => agents,
	});

	const mentionedWorker = perCall("mock/mentioned", Effort.Low, { agent: "m1" });

	/** A fake whose dispose releases the revived writer, as lifecycle disposal expects. */
	const stubClosingCreate = () =>
		stubCreate(options => ({ model: options?.model, dispose: async () => options?.sessionManager?.close() }));

	/** A lifecycle over the global registry, disposed after the test. */
	function lifecycleWith(factory: PersistedSubagentReviverFactory) {
		const lifecycle = new AgentLifecycleManager(AgentRegistry.global());
		lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
		cleanups.unshift(() => lifecycle.dispose());
		return lifecycle;
	}

	it("revives a killed per-call worker with its live parent's local mention and discovery scope", async () => {
		const cwd = makeTempDir();
		const parentCwd = makeTempDir();
		const [target, parentModel, rootMentionModel] = ["mentioned", "parent", "root-mention"].map(id => mockModel(id));
		const models = [target, parentModel, rootMentionModel];
		const modelRegistry = stubRegistry(models);
		const parentAgents = mentionAgents(parentCwd, models, modelRegistry);
		const parentRoots: EffectiveExtensionRoots = { ...MERGE_ROOTS, explicit: [parentCwd], mode: "explicit-only" };
		const discover = discoverAgents();
		const created = stubClosingCreate();
		const sessionFile = await createPersistedSession(cwd, mentionedWorker);
		registerAgent("parent", { session: liveParent(parentModel, parentCwd, parentAgents, parentRoots) });
		registerAgent("child", { ...createRef(sessionFile), parentId: "parent", status: "aborted" });
		const rootAgents = [{ ...parentAgents[0]!, model: ["mock/root-mention"] }];
		const lifecycle = lifecycleWith(createFactory(cwd, { modelRegistry, sessionAgents: rootAgents }));

		expect((await lifecycle.ensureLive("child")).model).toBe(target);
		expect(discover).toHaveBeenCalledWith(parentCwd, undefined, parentRoots);
		expect(dispatchCheck(created)(target)).toBeUndefined();
		expect(() => dispatchCheck(created)(rootMentionModel)).toThrow(/not approved/);
	});

	it.each(["parked", "missing"] as const)(
		"refuses a nested %s parent's local grant at revival rather than borrowing a root mention",
		async parentStatus => {
			const cwd = makeTempDir();
			const target = mockModel("mentioned");
			const parentModel = mockModel("parent");
			const modelRegistry = stubRegistry([target, parentModel]);
			const agents = mentionAgents(cwd, [target, parentModel], modelRegistry);
			discoverAgents();
			const created = stubClosingCreate();
			const sessionFile = await createPersistedSession(cwd, mentionedWorker);
			if (parentStatus === "parked") {
				registerAgent("parent", { status: "parked", sessionFile: path.join(cwd, "parent.jsonl") });
			}
			registerAgent("child", { ...createRef(sessionFile), parentId: "parent" });
			const factory = createFactory(cwd, { modelRegistry, sessionAgents: agents });
			const probes: string[] = [];
			const lifecycle = lifecycleWith(ref => {
				probes.push(ref.id);
				return factory(ref);
			});

			await expect(lifecycle.ensureLive("child")).rejects.toThrow(
				"parent-local agent grants are unavailable until the parent is revived",
			);
			expect(created.spy).not.toHaveBeenCalled();
			expect(probes).toEqual(["child"]);
			expect(AgentRegistry.global().get("parent")?.status).toBe(parentStatus === "parked" ? "parked" : undefined);
			// The failed approval releases the writer and cold adoption, so an explicit
			// parent revival can restore its own authorization before retrying the child.
			await (await SessionManager.open(sessionFile)).close();
			registerAgent("parent", { session: liveParent(parentModel, cwd, agents) });
			await lifecycle.ensureLive("child");
			expect(dispatchCheck(created)(target)).toBeUndefined();
		},
	);

	// Bundled and user frontmatter share one trust branch; bundled stands for both. Mention agents
	// of the root session grant its direct children.
	it.each(["bundled", "role", "root mention"] as const)(
		"keeps current %s grants for a per-call worker without a live parent",
		async grant => {
			const target = mockModel(grant === "root mention" ? "mentioned" : "independent");
			const modelRegistry = stubRegistry([target]);
			const selected: AgentDefinition = {
				name: "selected",
				description: "selected",
				systemPrompt: "work",
				source: "bundled",
				model: grant === "bundled" ? ["mock/independent"] : undefined,
			};
			discoverAgents(grant === "root mention" ? [] : [selected]);
			const created = stubCreate(() => ({ model: target }));
			cleanups.unshift(() => created.options?.sessionManager?.close());
			const cwd = makeTempDir();
			const init =
				grant === "root mention" ? mentionedWorker : perCall("mock/independent", Effort.Low, { agent: "selected" });
			const ref = createRef(await createPersistedSession(cwd, init));
			const reviver = await reviverFor(
				cwd,
				grant === "root mention" ? ref : { ...ref, parentId: "unavailable-parent" },
				{
					settings: Settings.isolated(grant === "role" ? { modelRoles: { review: "mock/independent" } } : {}),
					modelRegistry,
					sessionAgents: grant === "root mention" ? mentionAgents(cwd, [target], modelRegistry) : [],
				},
			);

			expect((await reviver(ref)).model).toBe(target);
			expect(dispatchCheck(created)(target)).toBeUndefined();
		},
	);

	it("grants a revived per-call worker its real live parent's model, never the root session's", async () => {
		discoverAgents();
		const parentModel = mockModel("parent-model");
		const rootModel = mockModel("root-model");
		const created = stubCreate(options => ({ model: options?.model }));
		const childOf = async (parentId: string, model = parentModel) => {
			const cwd = makeTempDir();
			const identity = `mock/${model.id}`;
			const init = perCall(identity, Effort.Low, { agent: "task", resolvedModel: identity });
			const ref = { ...createRef(await createPersistedSession(cwd, init)), parentId };
			const owner = { model: rootModel, modelRegistry: stubRegistry([parentModel, rootModel]) };
			await (
				await reviverFor(cwd, ref, owner)
			)(ref);
			return dispatchCheck(created);
		};

		registerAgent("parent", { session: liveParent(parentModel, "/tmp"), status: "running" });
		const nested = await childOf("parent");
		expect(nested(parentModel)).toBeUndefined();
		expect(() => nested(rootModel)).toThrow(/not approved/);

		// A parked parent grants nothing; the root's model is not substituted.
		AgentRegistry.global().unregister("parent");
		expect(() => nested(parentModel)).toThrow(`Parent agent "parent"`);
		// An unavailable model is not an approval denial, so the parked parent is not blamed for it.
		const missing = mockModel("missing-model");
		expect(() => nested(missing)).toThrow(PerCallModelUnavailableError);
		expect(() => nested(missing)).not.toThrow(`Parent agent "parent"`);
		await expect(childOf("parent")).rejects.toThrow(`Parent agent "parent"`);
		await expect(childOf("parent", rootModel)).rejects.toThrow(/not approved/);

		// The root session is the real parent of its direct children.
		const direct = await childOf("Main", rootModel);
		expect(direct(rootModel)).toBeUndefined();
		expect(() => direct(parentModel)).toThrow(/not approved/);
	});

	it("restores the persisted per-agent advisor opt-in on cold revival", async () => {
		const created = stubCreate();
		const advisorSettings = async (advisor?: string) => {
			await revivePersisted({ advisor });
			return revivedSettings(created);
		};

		const advised = await advisorSettings("moonshot/k3");
		expect(cfgAdvisorEnabled.get(advised)).toBe(true);
		expect(advised.getModelRole("advisor")).toBe("moonshot/k3");
		const roleAdvised = await advisorSettings("on");
		expect(cfgAdvisorEnabled.get(roleAdvised)).toBe(true);
		expect(roleAdvised.getModelRole("advisor")).toBeUndefined();
		expect(cfgAdvisorEnabled.get(await advisorSettings())).toBe(false);

		// A nested spawn persists its owner-resolved advisor; root settings with another advisor don't override it.
		await revivePersisted(
			{ advisor: "anthropic/claude-sonnet-4-5:high" },
			{ settings: Settings.isolated({ modelRoles: { advisor: "anthropic/claude-haiku-4-5" } }) },
		);
		expect(revivedSettings(created).getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
	});

	// If this regresses, a cold-revived child whose agent's `skills` allowlist narrowed its list gets every discovered
	// skill back in its `skill://` registry and passes them all to the subagents it spawns.
	it("restores the skill list a spawn's skills allowlist narrowed, keeping its unlisted skills hidden", async () => {
		const created = stubCreate();
		const cwd = makeTempDir();
		for (const name of ["revive-alpha", "revive-beta", "revive-gamma"]) {
			await Bun.write(
				path.join(cwd, ".omp", "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${name} skill\n---\n${name} body\n`,
			);
		}
		const ref = createRef(
			await createPersistedSession(cwd, { skills: ["revive-alpha", "revive-beta"], hiddenSkills: ["revive-beta"] }),
		);
		await (
			await reviverFor(cwd, ref)
		)(ref);
		expect(created.options?.skills?.map(skill => ({ name: skill.name, hidden: skill.hide === true }))).toEqual([
			{ name: "revive-alpha", hidden: false },
			{ name: "revive-beta", hidden: true },
		]);

		await revivePersisted({ skills: [] });
		expect(created.options?.skills).toEqual([]);
		// A contract without the field leaves skill discovery to the revived session, as before.
		await revivePersisted();
		expect(created.options?.skills).toBeUndefined();
	});

	// If this regresses, a narrowed child whose skills come from the owner's explicit or configured extension packages
	// revives without them: the restoring discovery runs outside createAgentSession's extension-root scope.
	it("restores narrowed skills from the live owner's extension roots", async () => {
		const created = stubCreate();
		const cwd = makeTempDir();
		const extension = path.join(cwd, "owner-extension");
		await Bun.write(
			path.join(extension, "skills", "revive-extension", "SKILL.md"),
			"---\nname: revive-extension\ndescription: revive-extension skill\n---\nrevive-extension body\n",
		);
		const ref = createRef(await createPersistedSession(cwd, { skills: ["revive-extension"] }));
		await (
			await reviverFor(cwd, ref, { extensionRoots: () => ({ ...MERGE_ROOTS, explicit: [extension] }) })
		)(ref);
		expect(created.options?.skills?.map(skill => skill.name)).toEqual(["revive-extension"]);
	});

	it.each([
		// A custom role re-resolves with the persisted model as fallback; the default role pins it.
		{ modelRole: "review-fast", pattern: ["@review-fast", "anthropic/claude-sonnet-4-5"] },
		{ modelRole: "default", pattern: "anthropic/claude-sonnet-4-5" },
	] as Array<{ modelRole: string; pattern: string | string[] }>)(
		"restores the persisted $modelRole model role before reopening the session",
		async ({ modelRole, pattern }) => {
			const created = stubCreate();
			await revivePersisted({ restrictToolNames: false, modelRole });
			expect(created.options?.modelPattern).toEqual(pattern);
			expect(created.options?.modelPatternParentFallback).toBe("anthropic/claude-sonnet-4-5");
		},
	);

	it("restores compaction threshold behavior after parent settings change", async () => {
		const parentSettings = Settings.isolated({
			"compaction.thresholdPercent": 45,
			"compaction.thresholdTokens": 120_000,
		});
		const created = stubCreate();
		const compactionThreshold = { thresholdPercent: 72, thresholdTokens: -1 };
		await revivePersisted({ compactionThreshold }, { settings: parentSettings });

		const revivedCompaction = cfgCompaction.get(revivedSettings(created));
		expect(shouldCompact(130_000, 200_000, cfgCompaction.get(parentSettings))).toBe(true);
		expect(resolveThresholdTokens(200_000, revivedCompaction)).toBe(144_000);
		expect(shouldCompact(130_000, 200_000, revivedCompaction)).toBe(false);
		expect(shouldCompact(144_001, 200_000, revivedCompaction)).toBe(true);
	});

	it("caps a revived subagent's cache warming at streaming, like a fresh spawn, so it never warms once settled", async () => {
		const created = stubCreate();
		await revivePersisted({}, { settings: Settings.isolated({ "providers.cacheWarming": "idle" }) });
		expect(created.options?.cacheWarming).toBe("streaming");
	});

	it("reinstalls the spawn's subagent fallback chain so it still routes at a changed effort (#13789)", async () => {
		const created = stubCreate();
		const retryFallback = { primary: "xai-oauth/grok-4.7:high", chain: ["openai/gpt-4o-mini"] };
		await revivePersisted({ restrictToolNames: false, modelRole: "task", retryFallback });

		const settings = revivedSettings(created);
		const grok = getBundledModel("xai-oauth", "grok-4.7");
		const context: RetryFallbackResolutionContext = {
			chains: getRetryFallbackChains(settings),
			getModelRole: role => settings.getModelRole(role),
			modelLookup: {
				find: (provider, id) => (provider === grok.provider && id === grok.id ? grok : undefined),
				hasProvider: provider => provider === grok.provider,
			},
		};
		const live = "xai-oauth/grok-4.7:xhigh";
		const chainKey = resolveRetryFallbackChainKey(context, live, grok);
		expect(chainKey).toBe("subagent:persisted-restricted");
		const candidates = findRetryFallbackCandidates(context, chainKey!, live, grok);
		expect(candidates.map(candidate => candidate.raw)).toEqual(["openai/gpt-4o-mini"]);
	});

	it("installs an IRC wake monitor that emits cold-revive lifecycle frames on the shared bus", async () => {
		const eventBus = new EventBus();
		const frames: RpcSubagentFrame[] = [];
		const terminal = Promise.withResolvers<void>();
		const rpcRegistry = new RpcSubagentRegistry(eventBus, frame => {
			frames.push(frame);
			if (frame.type === "subagent_lifecycle" && frame.payload.status !== "started") terminal.resolve();
		});
		cleanups.push(() => rpcRegistry.dispose());
		rpcRegistry.setSubscriptionLevel("progress");
		const { ref, handle } = await reviveRegistered(eventBus);
		await runWake(handle);
		await terminal.promise;

		expect(frames[0]).toMatchObject({ type: "subagent_lifecycle", payload: { id: ref.id, status: "started" } });
		const last = frames.at(-1);
		if (last?.type !== "subagent_lifecycle") throw new Error("expected terminal lifecycle frame");
		expect(last.payload.id).toBe(ref.id);
		expect(last.payload.status).not.toBe("started");
	});

	describe("wake-turn relay", () => {
		const providerError: LastAssistantStop = {
			stopReason: "error",
			errorMessage: "402 usage balance exhausted",
			provider: "some-provider",
			model: "some-model",
		};
		const boom = Object.assign(new Error("boom while waking"), {
			stack: "boom while waking\n    at deepInternal (secret.ts:99:1)",
		});

		// A read-only scout has no `hub` tool: without the relay its answer is stranded in its transcript.
		// A failed, cancelled or empty wake turn must not look like a healthy peer that chose not to
		// answer; a thrown error's stack belongs in logs, not in the waking peer's model context.
		it.each([
			{
				name: "the turn's final text",
				stop: "# Full table\n\n| tool | file |\n|---|---|\n| read | read.ts |",
				contains: ["# full table\n\n| tool | file |\n|---|---|\n| read | read.ts |"],
			},
			{
				name: "the attributed provider error",
				stop: providerError,
				contains: ["[some-provider/some-model]", "402 usage balance exhausted", "history://"],
			},
			{ name: "a cancellation notice", stop: { stopReason: "aborted" }, contains: ["cancel", "history://"] },
			{ name: "a no-output notice", contains: ["no output", "history://"] },
			{
				name: "the thrown error without its stack",
				error: boom,
				contains: ["boom while waking"],
				excludes: ["secret.ts:99", "at deepinternal"],
			},
		] as Array<{
			name: string;
			stop?: string | LastAssistantStop;
			error?: Error;
			contains: string[];
			excludes?: string[];
		}>)("relays $name", async ({ stop, error, contains, excludes = [] }) => {
			const { ref, handle } = await reviveRegistered();
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await runWake(
				handle,
				() => {
					expect(handle.trackedReplies).toHaveLength(1);
					if (stop) handle.setLastAssistant(stop);
				},
				{ error },
			);

			const msg = await reply;
			expect(msg?.replyTo).toBe("irc-42");
			const body = msg?.body.toLowerCase() ?? "";
			for (const part of contains) expect(body).toContain(part.replace("history://", `history://${ref.id}`));
			for (const part of excludes) expect(body).not.toContain(part);
		});

		it("stays silent when the agent already answered its waker during the turn", async () => {
			const { ref, handle } = await reviveRegistered();
			const bus = IrcBus.global();
			let duplicate: Promise<IrcMessage | null> | undefined;
			await runWake(handle, async () => {
				const answered = bus.wait("Main", { from: ref.id }, 5000);
				await bus.send({ from: ref.id, to: "Main", body: "here you go" });
				expect((await answered)?.body).toBe("here you go");
				handle.setLastAssistant("Sent the table via hub.");
				duplicate = bus.wait("Main", { from: ref.id }, 200);
			});
			expect(await duplicate).toBeNull();
		});

		it("never relays a wake turn woken by another relay", async () => {
			// Relay messages are answers, not wake sources; otherwise two idle subagents ping-pong forever.
			const { handle } = await reviveRegistered();
			const delivered: IrcMessage[] = [];
			registerAgent("Peer", { session: capturingPeer(delivered) });
			const record: CustomMessage = {
				...wakeRecord("Peer"),
				details: { id: "irc-43", from: "Peer", message: "You hang up", wakeRelay: true },
			};
			await runWake(handle, () => handle.setLastAssistant("No YOU hang up"), { record });
			expect(delivered).toHaveLength(0);
		});

		it("reports the failure even after the agent sent a progress ping to the waker", async () => {
			// A progress ping is not an answer, so a failed wake turn must still tell the waker it died.
			const { ref, handle } = await reviveRegistered();
			const delivered: IrcMessage[] = [];
			registerAgent("Main", { kind: "main", parentId: undefined, session: capturingPeer(delivered) });
			await runWake(handle, async () => {
				await IrcBus.global().send({ from: ref.id, to: "Main", body: "on it" });
				handle.setLastAssistant(providerError);
			});

			expect(delivered.map(msg => msg.body)[0]).toBe("on it");
			expect(delivered).toHaveLength(2);
			expect(delivered[1]?.wakeRelay).toBe(true);
			expect(delivered[1]?.body).toContain("402 usage balance exhausted");
			expect(delivered[1]?.body.toLowerCase()).toContain("earlier in this turn");
		});
	});
});

describe("cold revival replays the system prompt the last request sent", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	function createTool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: `${name} tool`,
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: { status: "success", data: {} } };
			},
		};
	}

	interface RecordingSession {
		session: AgentSession;
		/** System blocks of each provider request, in order. */
		requests: string[][];
		/** Tool names and descriptions of each provider request, in order. */
		toolRequests: string[];
	}

	interface ExtensionHooks {
		sessionStart?: () => void;
		/** A `before_agent_start` handler; a returned prompt replaces the turn's system prompt. */
		beforeAgentStart?: (session: AgentSession, systemPrompt: string[]) => Promise<string[] | undefined>;
		/** Runs right before each model call reads the system prompt. */
		beforeModelCall?: (session: AgentSession) => Promise<void>;
	}

	type PromptBuilder = (toolNames: string[], options?: CreateAgentSessionOptions) => string[];

	/**
	 * A real AgentSession on a scripted model, recording each request's system blocks. The prompt
	 * builder renders the active tool names into its own block, as the SDK's builder does.
	 */
	function createRecordingSession(
		sessionManager: SessionManager,
		buildPrompt: (toolNames: string[]) => string[],
		responses: MockResponseSource,
		hooks: ExtensionHooks = {},
		toolNames: string[] = ["read"],
	): RecordingSession {
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const requests: string[][] = [];
		const toolRequests: string[] = [];
		const owner: { session?: AgentSession } = {};
		// Like the real yield tool, its wire definition carries the active work-pool items.
		const yieldTool: AgentTool = {
			...createTool("yield"),
			get description() {
				const items = owner.session?.getWorkPoolYieldItems() ?? [];
				return `yield tool${items.map(item => ` ${item.id}#${item.index}`).join("")}`;
			},
		};
		const tools = [...toolNames.map(createTool), yieldTool];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mockModel("mock"),
				systemPrompt: buildPrompt(tools.map(tool => tool.name)),
				tools,
				messages: [],
			},
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				requests.push([...(context.systemPrompt ?? [])]);
				toolRequests.push(JSON.stringify(context.tools?.map(tool => [tool.name, tool.description])));
				return mock.stream(model, context, streamOptions);
			},
		});
		const session: AgentSession = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				getAvailable: () => [],
				find: () => agent.state.model,
				hasConfiguredAuth: () => true,
			} as never,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			extensionRunner: {
				initialize: () => {},
				onError: () => () => {},
				hasHandlers: () => false,
				emit: async (event: { type: string }) => {
					if (event.type === "session_start") hooks.sessionStart?.();
				},
				emitBeforeAgentStart: async (_prompt: string, _images: unknown, systemPrompt: string[]) => {
					const override = await hooks.beforeAgentStart?.(session, systemPrompt);
					return override ? { systemPrompt: override } : undefined;
				},
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async toolNames => ({ systemPrompt: buildPrompt(toolNames) }),
		});
		owner.session = session;
		const { beforeModelCall } = hooks;
		if (beforeModelCall) agent.addBeforeModelCallHook(() => beforeModelCall(session));
		sessions.push(session);
		return { session, requests, toolRequests };
	}

	const spawnResponses = (): MockResponse[] => [
		{ content: [{ type: "toolCall", name: "yield", arguments: {} }] },
		{ content: ["done"] },
	];

	/** Next `createAgentSession` call builds a recording session; `onCreate` sees it first. */
	function nextRecordingSession(
		buildPrompt: PromptBuilder,
		responses: MockResponseSource,
		hooks?: ExtensionHooks,
		toolNames?: string[],
		onCreate?: (recording: RecordingSession, options: CreateAgentSessionOptions) => void,
	): { current?: RecordingSession } {
		const holder: { current?: RecordingSession } = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			const recording = createRecordingSession(
				options!.sessionManager!,
				names => buildPrompt(names, options),
				responses,
				hooks,
				toolNames,
			);
			holder.current = recording;
			onCreate?.(recording, options!);
			return { session: recording.session } as CreateAgentSessionResult;
		});
		return holder;
	}

	function runChild(cwd: string, extra: { sessionFile?: string; artifactsDir: string }) {
		return executorModule.runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "charter", source: "bundled" },
			task: "do work",
			index: 0,
			id: "prompt-blocks",
			settings: Settings.isolated(),
			modelRegistry: { refresh: async () => {} } as unknown as ModelRegistry,
			enableLsp: false,
			...extra,
		});
	}

	async function promptIdle(session: AgentSession, text: string): Promise<void> {
		await session.prompt(text);
		await session.waitForIdle();
	}

	/** Spawns through runSubprocess on a real session, then returns its live session and requests. */
	async function spawn(
		cwd: string,
		buildPrompt: PromptBuilder,
		responses: MockResponseSource = spawnResponses(),
		hooks?: ExtensionHooks,
		toolNames?: string[],
	): Promise<RecordingSession> {
		const spawned = nextRecordingSession(buildPrompt, responses, hooks, toolNames, (recording, options) => {
			// The SDK registers a spawned child, which keeps it live after it yields.
			registerAgent("prompt-blocks", {
				parentId: undefined,
				session: recording.session,
				sessionFile: options.sessionManager!.getSessionFile() ?? null,
				status: "running",
			});
		});
		expect((await runChild(cwd, { artifactsDir: cwd })).exitCode).toBe(0);
		if (!spawned.current) throw new Error("Expected the spawn to create a session");
		return spawned.current;
	}

	/** Cold-revives the parked transcript the way the Agent Hub does and returns the follow-up's request. */
	async function reviveAndFollowUp(cwd: string, hooks?: ExtensionHooks): Promise<{ system: string[]; tools: string }> {
		// The SDK hands every rebuild's fresh default prompt to the revival's builder, so replay is visible.
		const revived = nextRecordingSession(subagentPrompt, [{ content: ["follow-up"] }], hooks);
		const ref = { ...createRef(path.join(cwd, "prompt-blocks.jsonl")), id: "prompt-blocks" };
		await promptIdle(localSession(await (await reviverFor(cwd, ref))(ref)), "follow-up");
		if (!revived.current) throw new Error("Expected the revive to create a session");
		return { system: revived.current.requests[0]!, tools: revived.current.toolRequests[0]! };
	}

	/** Parks the spawned subagent and warm-revives it through the lifecycle. */
	async function parkAndRevive(
		buildPrompt: PromptBuilder,
		{ hooks, toolNames }: { hooks?: ExtensionHooks; toolNames?: string[] } = {},
	): Promise<{ live: AgentSession; warm: RecordingSession }> {
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		const warm = nextRecordingSession(buildPrompt, [{ content: ["next"] }], hooks, toolNames);
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm.current || live !== warm.current.session)
			throw new Error("Expected a warm revive through the lifecycle");
		return { live, warm: warm.current };
	}

	let batch = 1;
	const batchPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
	beforeEach(() => {
		batch = 1;
	});

	/** The executor's own subagent prompt over a default block listing the active tools. */
	function subagentPrompt(toolNames: string[], options?: CreateAgentSessionOptions): string[] {
		const build = options?.systemPrompt;
		if (typeof build !== "function") throw new Error("Expected a system prompt builder");
		return [build([`default: ${toolNames.join(",")}`])].flat();
	}

	const registerPeer = (activity?: string) =>
		registerAgent("Peer", { parentId: undefined, status: "running", activity });

	it("replays the blocks after a first-turn before_agent_start tool change", async () => {
		const cwd = makeTempDir();
		const buildPrompt = (toolNames: string[]) => ["base", "rules", `tools: ${toolNames.join(",")}`];
		const dropRead = {
			beforeAgentStart: async (session: AgentSession) => {
				await session.setActiveToolsByName(["yield"]);
				return undefined;
			},
		};
		const spawned = await spawn(cwd, buildPrompt, spawnResponses(), dropRead);
		expect(spawned.requests[0]).toEqual(["base", "rules", "tools: yield"]);
		await spawned.session.dispose();

		expect((await reviveAndFollowUp(cwd, dropRead)).system).toEqual(spawned.requests.at(-1)!);
	});

	it("replays the blocks after a warm revive rebuilds the base and runs a request, without the finished batch's items", async () => {
		const cwd = makeTempDir();
		await spawn(cwd, batchPrompt);
		const { live, warm } = await parkAndRevive(batchPrompt);
		batch = 2;
		await live.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await promptIdle(live, "next batch");
		expect(warm.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		expect(warm.toolRequests.at(-1)).toContain("yield tool item#0");
		// The pool clears the contract when the batch finishes, without a model call.
		await live.setWorkPoolYieldItems([]);
		await AgentLifecycleManager.global().park("prompt-blocks");

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(warm.requests.at(-1)!);
		expect(revived.tools).not.toContain("item#0");
	});

	it("warm-revives with the tools its spawn enabled, without the parent-owned todo", async () => {
		const cwd = makeTempDir();
		const buildPrompt = (toolNames: string[]) => ["base", `tools: ${toolNames.join(",")}`];
		const spawned = await spawn(cwd, buildPrompt, spawnResponses(), {}, ["read", "todo"]);
		const spawnedTools = spawned.session.getEnabledToolNames();
		expect(spawnedTools).not.toContain("todo");
		const { live, warm } = await parkAndRevive(buildPrompt, { toolNames: ["read", "todo"] });
		expect(live.getEnabledToolNames()).toEqual(spawnedTools);
		await promptIdle(live, "next");
		expect(warm.requests.at(-1)).toEqual(spawned.requests.at(-1)!);
		expect(warm.toolRequests.at(-1)).toBe(spawned.toolRequests.at(-1)!);
	});

	it("warm-revives with the roster it was sent with, not a discarded rebuild's or a joined peer's", async () => {
		const spawned = await spawn(makeTempDir(), subagentPrompt);
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no other agents)");
		registerPeer();
		await spawned.session.refreshBaseSystemPrompt(() => false);
		expect(spawned.session.systemPrompt.join("\n")).not.toContain("`Peer`");
		const { live, warm } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
		// A rebuild after the revive keeps the roster too: a live one would rewrite the cached conversation.
		const revivedPrompt = [...live.systemPrompt];
		await live.refreshBaseSystemPrompt();
		expect(live.systemPrompt).toEqual(revivedPrompt);
	});

	// Peer rows carry live activity, so a rebuild that collected the roster again would change the
	// prompt's bytes and lose the provider's prompt cache. A rebuild whose default blocks change loses
	// the cached prefix anyway, so the roster catches up there.
	it("keeps a live subagent's roster across a rebuild until the rest of its prompt changes", async () => {
		registerPeer("reading a.ts");
		const spawned = await spawn(makeTempDir(), subagentPrompt);
		const sentPrompt = spawned.requests.at(-1)!;
		expect(sentPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): reading a.ts");

		AgentRegistry.global().setActivity("Peer", "editing b.ts");
		await spawned.session.refreshBaseSystemPrompt();
		await promptIdle(spawned.session, "next");
		expect(spawned.requests.at(-1)).toEqual(sentPrompt);

		await spawned.session.setActiveToolsByName(["read"]);
		expect(spawned.session.systemPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): editing b.ts");
	});

	it("warm-revives with the roster its base held when a before_agent_start hook rewrites the prompt", async () => {
		const hooks = {
			beforeAgentStart: async (_session: AgentSession, systemPrompt: string[]) => [
				`${systemPrompt.join("\n\n")}\n\nhooked`,
			],
		};
		const spawned = await spawn(makeTempDir(), subagentPrompt, spawnResponses(), hooks);
		expect(spawned.requests.at(-1)).toHaveLength(1);
		registerPeer();
		const { live, warm } = await parkAndRevive(subagentPrompt, { hooks });
		await promptIdle(live, "next");
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
	});

	it("replays the base a before_agent_start override was built from when the base rebuilds in the request window", async () => {
		const cwd = makeTempDir();
		const appendPolicy = async (_session: AgentSession, systemPrompt: string[]) => [...systemPrompt, "policy"];
		let rebuildInWindow = false;
		const spawned = await spawn(cwd, batchPrompt, [...spawnResponses(), { content: ["next"] }], {
			beforeAgentStart: appendPolicy,
			// A rebuild between the hook and the request leaves the turn's override on the wire.
			beforeModelCall: async session => {
				if (!rebuildInWindow) return;
				rebuildInWindow = false;
				batch = 2;
				await session.refreshBaseSystemPrompt();
			},
		});
		rebuildInWindow = true;
		await promptIdle(spawned.session, "next");
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 1", "tools: read,yield", "policy"]);
		await spawned.session.dispose();

		const revived = await reviveAndFollowUp(cwd, { beforeAgentStart: appendPolicy });
		expect(revived.system).toEqual(spawned.requests.at(-1)!);
	});

	it("re-reads the contract after a same-path reload restores an older one", async () => {
		const cwd = makeTempDir();
		const spawned = await spawn(cwd, batchPrompt, [
			...spawnResponses(),
			{ content: ["next"] },
			{ content: ["again"] },
		]);
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		await spawned.session.sessionManager.flush();
		const beforeBatch = await Bun.file(sessionFile).text();
		batch = 2;
		await spawned.session.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await promptIdle(spawned.session, "next batch");
		// An older transcript, whose latest contract is the batch-1 one, is restored and reloaded.
		await spawned.session.sessionManager.flush();
		await Bun.write(sessionFile, beforeBatch);
		await spawned.session.reload();
		await promptIdle(spawned.session, "again");
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		await spawned.session.dispose();

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(spawned.requests.at(-1)!);
		expect(revived.tools).toBe(spawned.toolRequests.at(-1)!);
	});

	it("keeps a finished child in the Agent Hub when startup extensions append many entries", async () => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "parent.jsonl");
		await Bun.write(
			parentFile,
			`${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd })}\n`,
		);
		const childrenDir = path.join(cwd, "parent");
		fs.mkdirSync(childrenDir);
		let appendState = () => {};
		// A session_start extension that records its own state on startup.
		nextRecordingSession(
			() => ["base"],
			spawnResponses(),
			{ sessionStart: () => appendState() },
			undefined,
			(_recording, options) => {
				appendState = () => {
					for (let index = 0; index < 64; index++)
						options.sessionManager!.appendCustomEntry("ext-state", { index });
				};
			},
		);
		expect((await runChild(cwd, { sessionFile: parentFile, artifactsDir: childrenDir })).exitCode).toBe(0);

		const restored = new AgentRegistry();
		await registerPersistedSubagents(restored, parentFile);
		expect(restored.get("prompt-blocks")?.status).toBe("parked");
	});
});

describe("buildWakeRelayBody", () => {
	// A wake turn can yield an artifact and then fail on a later provider call. The observer seam
	// cannot drive a real yield, so pin the contract here: the notice reports the recorded artifact.
	it("reports the recorded artifact when a yielded turn then fails", () => {
		const result = {
			index: 0,
			id: "SmokeKid",
			agent: "scout",
			agentSource: "bundled",
			task: "follow up",
			exitCode: 1,
			output: "# Partial report\n\nrows written before the 402",
			stderr: "",
			truncated: false,
			durationMs: 1200,
			tokens: 0,
			requests: 2,
			error: "402 usage balance exhausted",
			outputPath: "/tmp/SmokeKid.md",
		} satisfies SingleResult;

		const body = buildWakeRelayBody({
			id: "SmokeKid",
			yielded: true,
			result,
			turnText: "",
			error: "[some-provider/some-model] 402 usage balance exhausted",
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
		});

		expect(body).toContain("Wake turn failed: [some-provider/some-model] 402 usage balance exhausted");
		expect(body).not.toContain("No answer was produced");
		expect(body).toContain("# Partial report");
		expect(body).toContain("history://SmokeKid");
	});
});

describe("fail-closed revival", () => {
	/** The factory's lock-free peek succeeds; the returned reviver runs later under the writer lock. */
	async function peeked() {
		const cwd = makeTempDir();
		const sessionFile = await createPersistedSession(cwd);
		const ref = createRef(sessionFile);
		const reviver = await reviverFor(cwd, ref);
		return { sessionFile, revive: () => reviver(ref) };
	}

	// Fail closed without minting: the missing path stays missing. The snapshot-read case deletes the
	// file inside open's own (single-shot) read, so only the publish-time re-read observes it.
	it.each([
		{ name: "between the peek and the locked open", inSnapshotRead: false },
		{ name: "between open's snapshot read and its adoption", inSnapshotRead: true },
	])("refuses a transcript deleted $name", async ({ inSnapshotRead }) => {
		const { sessionFile, revive } = await peeked();
		const originalReadText = FileSessionStorage.prototype.readText;
		if (!inSnapshotRead) await fs.promises.rm(sessionFile);
		else {
			vi.spyOn(FileSessionStorage.prototype, "readText").mockImplementationOnce(async function (
				this: FileSessionStorage,
				p: string,
			) {
				const text = await originalReadText.call(this, p);
				await fs.promises.rm(p);
				return text;
			});
		}

		await expect(revive()).rejects.toThrow(/ENOENT/);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
	});

	// The parked transcript is evidence, not scratch space: it stays untouched. The contract comes
	// from the reopened file, not the stale peek capture.
	it.each([
		{ name: "truncated to header+session_init", keep: ["session", "session_init"], error: /no message history/ },
		{
			name: "replaced without its session_init",
			keep: ["session", "message"],
			error: /no persisted session contract/,
		},
	])("refuses a transcript $name without rewriting it", async ({ keep, error }) => {
		const { sessionFile, revive } = await peeked();
		const lines = (await Bun.file(sessionFile).text()).split("\n").filter(line => line.trim().length > 0);
		const kept = `${lines.filter(line => keep.some(type => line.startsWith(`{"type":"${type}"`))).join("\n")}\n`;
		await Bun.write(sessionFile, kept);

		await expect(revive()).rejects.toThrow(error);
		expect(await Bun.file(sessionFile).text()).toBe(kept);
	});
});
