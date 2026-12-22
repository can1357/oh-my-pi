import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { holdSharedLsp } from "../lsp/client";
import { cfgLspShared } from "../lsp/settings";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { discoverAuthStorage } from "../sdk";
import { SessionManager } from "../session/session-manager";
import type { ToolSession } from "../tools";
import { EventBus } from "../utils/event-bus";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

/** The model spawns inherit when neither the request nor the agent names one. */
export interface InheritedModel {
	model: Model<Api>;
	/** Active selector; a `:level` suffix here overrides the agent's own level. */
	selector: string;
	/** Level for a spawn that inherits this model when its agent sets none. */
	thinkingLevel?: ConfiguredThinkingLevel;
}

export interface HeadlessSessionOptions {
	cwd: string;
	title: string;
	/** Custom entry type recorded when the session opens. */
	entryType: string;
	/** Data for the opening entry, given the resolved model. */
	entryData(model: Model<Api>): unknown;
	/** Agents this session may spawn, as `ToolSession.getSessionSpawns` reports them. */
	spawns: string;
	/** Pick the model spawns inherit; throws when none is usable. */
	resolveModel(modelRegistry: ModelRegistry, settings: Settings): InheritedModel | Promise<InheritedModel>;
}

/** Persisted parent session that only dispatches subagents and never prompts a model itself. */
export interface HeadlessSession {
	readonly toolSession: ToolSession;
	readonly sessionManager: SessionManager;
	readonly sessionFile: string;
	readonly model: Model<Api>;
	readonly selector: string;
	/** Release process-wide holds and close the session file. */
	close(): Promise<void>;
}

/** Open the parent session behind a command that spawns subagents without an interactive session. */
export async function createHeadlessSession(options: HeadlessSessionOptions): Promise<HeadlessSession> {
	const { cwd } = options;
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const modelRegistry = new ModelRegistry(authStorage);
	await modelRegistry.refresh();
	const { model, selector, thinkingLevel } = await options.resolveModel(modelRegistry, settings);
	const sessionManager = SessionManager.create(cwd);
	await sessionManager.setSessionName(options.title, "auto");
	sessionManager.appendCustomEntry(options.entryType, options.entryData(model));
	await sessionManager.ensureOnDisk();
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error(`${options.title} session could not be persisted`);
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		suppressSpawnAdvisory: true,
		enableLsp: true,
		enableIrc: true,
		enableMCP: false,
		eventBus: new EventBus(),
		getSessionFile: () => sessionFile,
		getSessionId: () => sessionManager.getSessionId(),
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getArtifactManager: () => sessionManager.getArtifactManager(),
		getAgentId: () => MAIN_AGENT_ID,
		getSessionSpawns: () => options.spawns,
		getModelString: () => selector,
		getActiveModelString: () => selector,
		getActiveModel: () => model,
		inheritedThinkingLevel: thinkingLevel,
		sessionManager,
		settings,
		authStorage,
		modelRegistry,
	};
	// Every worker here is a subagent, and only a session that binds process state
	// holds the process-wide shared-LSP mode, so hold it for them until closed.
	const sharedLsp = holdSharedLsp(cfgLspShared.get(settings));
	return {
		toolSession,
		sessionManager,
		sessionFile,
		model,
		selector,
		async close(): Promise<void> {
			sharedLsp.release();
			await sessionManager.close();
		},
	};
}
