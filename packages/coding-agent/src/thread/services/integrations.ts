/**
 * Integrations bridged into subagent worker threads.
 *
 * - **MCP** (`"mcp-manager"`): a main `MCPManager` crosses by reference; the worker gets a
 *   {@link RemoteMCPManager}. Tools come back as plain views ({@link toWorkerCustomTool}), re-sent
 *   only when main's tool views changed since the worker's last read for that view, whose
 *   `execute` runs the main-side MCP tool (streaming `onUpdate` and abort signals cross), tool and
 *   notification subscriptions are held on main per worker and dropped when it exits, the tool views
 *   it opens are closed when it exits (their grants kept on their agents' records), and the
 *   worker's `MCPManager.instance()/load()/available()` answer from main's process global. A worker
 *   never connects MCP servers itself (`createAgentSession` skips discovery off the main thread).
 * - **Tool contexts** (`"custom-tool-context"`, see `./tool-context`): main-thread tools called from a
 *   worker child receive a snapshot context instead of the worker's live objects.
 * - **`LocalProtocolOptions`** (`"local-protocol-options"`): a main-side options object reaches a
 *   worker with synchronous getters (`rpcSync`), since `resolveLocalRoot` reads them synchronously;
 *   a worker-side one reaches main as a snapshot of its current values.
 * - **Prepared extensions** (`"prepared-extension"`): a module-backed `PreparedExtension` crosses as
 *   its module path; the receiver re-imports the module on first bind, so the factory runs in the
 *   receiving thread against that thread's `ExtensionAPI`. An inline factory has no module to import
 *   (its `<inline-N>` path is only a source id): it crosses without a factory, and the sender warns
 *   once per extension that worker-thread subagents run without it. Model providers such factories
 *   register in a worker are dropped by the worker's model-registry mirror: the parent bound the same
 *   prepared extensions to main's registry, which the mirror follows (see `./auth`).
 *
 * Main-side values that are plain functions (no type to match a codec on) are converted by
 * {@link bridgeIntegrationOptions} before an `ExecutorOptions` object crosses a link.
 */
import type { ImageContent, TSchema } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { CustomTool } from "../../extensibility/custom-tools/types";
import { importExtensionModule } from "../../extensibility/extensions/loader";
import type {
	ExtensionFactory,
	ExtensionFormDialogResult,
	PreparedExtension,
} from "../../extensibility/extensions/types";
import {
	type AskDialogHost,
	type AskDialogHostOptions,
	brandAskDialogHost,
	isAskDialogHost,
} from "../../tools/ask-host";
import type { OptionNote } from "../../tools/html-form/data";
import { type ImageAttachmentSource, imageAttachmentSource, tagImageAttachmentSource } from "../../utils/image-source";
import type { LocalProtocolOptions } from "../../internal-urls/local-protocol";
import {
	MCPManager,
	type MCPManagerApi,
	type MCPManagerGlobal,
	type MCPToolGrant,
	type MCPToolScope,
} from "../../mcp/manager";
import { AgentRegistry } from "../../registry/agent-registry";
import type { ExecutorOptions } from "../../task/executor";
import { isMainThread } from "../identity";
import type { MainThreadLink, WorkerThreadLink } from "../protocol";
import { RpcClosedError, type RpcCodec, type RpcServe, rpcSync } from "../rpc";
import { isFilesystemSourcePath } from "../../tools/path-utils";
import { trackWorkerSubscription } from "./support";
import type { ThreadService, WorkerPeer } from "../services";
import { MCP_MANAGER_KIND, type McpManagerProtocol, type McpToolsReply, RemoteMCPManager } from "./mcp-remote";
import { toWorkerTelemetryConfig } from "./telemetry";
import { toolContextCodec } from "./tool-context";

/** Codec kind of `LocalProtocolOptions`. */
export const LOCAL_PROTOCOL_OPTIONS_KIND = "local-protocol-options";
/** Codec kind of `PreparedExtension`. */
export const PREPARED_EXTENSION_KIND = "prepared-extension";
/** Codec kind of `AskDialogHost`. */
export const ASK_DIALOG_HOST_KIND = "ask-dialog-host";

/** Boot globals of {@link integrationsThreadService}. */
export interface IntegrationsThreadGlobals {
	/** Main's process-global MCP manager accessors; `instance`/`available` are synchronous for the worker. */
	readonly mcp: MCPManagerGlobal;
}

// ─────────────────────────────────────────────────────────────────────────────
// Custom tool views
// ─────────────────────────────────────────────────────────────────────────────

/** On a tool: its cached cross-thread view. */
const kWorkerToolView = Symbol("thread.integrations.toolView");
/** On a view: the tool it was built from. */
const kViewSource = Symbol("thread.integrations.viewSource");

function isViewOf<TParams extends TSchema, TDetails>(
	tool: CustomTool<TParams, TDetails>,
	value: unknown,
): value is CustomTool<TParams, TDetails> {
	return typeof value === "object" && value !== null && Reflect.get(value, kViewSource) === tool;
}

/**
 * Main side: the cross-thread form of a custom tool — its data fields plus `execute`/`onSession`
 * running on this thread, with the synchronous approval hooks marked {@link rpcSync}. Render and
 * describe hooks are dropped: only the main-thread UI renders tool calls. Cached on the tool, so
 * repeated sends export the same functions. `parameters` must be structured-clone data (JSON
 * schema); TypeBox symbol metadata does not cross.
 */
export function toWorkerCustomTool<TParams extends TSchema, TDetails>(
	tool: CustomTool<TParams, TDetails>,
): CustomTool<TParams, TDetails> {
	const cached: unknown = Reflect.get(tool, kWorkerToolView);
	if (isViewOf(tool, cached)) return cached;
	const view: CustomTool<TParams, TDetails> = {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		execute: (toolCallId, params, onUpdate, ctx, signal) => tool.execute(toolCallId, params, onUpdate, ctx, signal),
	};
	if (tool.strict !== undefined) view.strict = tool.strict;
	if (tool.hidden !== undefined) view.hidden = tool.hidden;
	if (tool.loadMode !== undefined) view.loadMode = tool.loadMode;
	if (tool.deferrable !== undefined) view.deferrable = tool.deferrable;
	if (tool.readsSkillUris !== undefined) view.readsSkillUris = tool.readsSkillUris;
	if (tool.mcpServerName !== undefined) view.mcpServerName = tool.mcpServerName;
	if (tool.mcpToolName !== undefined) view.mcpToolName = tool.mcpToolName;
	if (tool.mcpReadOnlyHint !== undefined) view.mcpReadOnlyHint = tool.mcpReadOnlyHint;
	if (tool.legacyName !== undefined) view.legacyName = tool.legacyName;
	if (tool.approval !== undefined) view.approval = tool.approval;
	const onSession = tool.onSession;
	if (onSession) view.onSession = (event, ctx) => onSession.call(tool, event, ctx);
	const cacheTargets = tool.approvalCacheTargets;
	if (cacheTargets) view.approvalCacheTargets = rpcSync((args: unknown) => cacheTargets.call(tool, args));
	const approvalDetails = tool.formatApprovalDetails;
	if (approvalDetails) view.formatApprovalDetails = rpcSync((args: unknown) => approvalDetails.call(tool, args));
	// Non-enumerable and symbol-keyed: neither the link's walker nor structured clone sends it.
	Object.defineProperty(view, kViewSource, { value: tool });
	// A frozen tool rejects the cache; its views are then rebuilt per send.
	Reflect.set(tool, kWorkerToolView, view);
	return view;
}

// ─────────────────────────────────────────────────────────────────────────────
// Executor options
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Main side: convert the integration fields of `options` that cannot cross as-is into forms that
 * behave identically in a worker. Call once on the options a main-thread caller hands to a
 * worker-hosted `runSubprocess`; returns a shallow copy (other fields are untouched).
 *
 * - `extensionRoots`: called synchronously by the child → `rpcSync`.
 * - `customTools`: {@link toWorkerCustomTool} views.
 * - `parentTelemetry`: `toWorkerTelemetryConfig` (captures the active span as the child's parent, so
 *   call this inside the parent's `execute_tool task` context).
 *
 * Everything else in this module's scope crosses automatically through codecs and exported
 * classes (`mcpManager`, `localProtocolOptions`, `preloadedPreparedExtensions`, tool contexts);
 * `perCallModelGrants` crosses intact (its `settings` becomes the worker's live mirror).
 */
export function bridgeIntegrationOptions(options: ExecutorOptions): ExecutorOptions {
	const bridged: ExecutorOptions = { ...options };
	const extensionRoots = options.extensionRoots;
	if (extensionRoots) bridged.extensionRoots = rpcSync(() => extensionRoots());
	if (options.customTools) bridged.customTools = options.customTools.map(tool => toWorkerCustomTool(tool));
	if (options.parentTelemetry) bridged.parentTelemetry = toWorkerTelemetryConfig(options.parentTelemetry);
	return bridged;
}

// ─────────────────────────────────────────────────────────────────────────────
// Local protocol options
// ─────────────────────────────────────────────────────────────────────────────

type WireLocalProtocolOptions =
	| { readonly mode: "live"; readonly artifactsDir?: () => string | null; readonly sessionId?: () => string | null }
	| { readonly mode: "snapshot"; readonly artifactsDir: string | null; readonly sessionId: string | null };

function isLocalProtocolOptions(value: unknown): value is LocalProtocolOptions {
	if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
	let getters = 0;
	for (const key in value) {
		if (key !== "getArtifactsDir" && key !== "getSessionId") return false;
		const getter: unknown = Reflect.get(value, key);
		if (getter === undefined) continue;
		if (typeof getter !== "function") return false;
		getters++;
	}
	return getters > 0;
}

function encodeLocalProtocolOptions(options: LocalProtocolOptions): WireLocalProtocolOptions {
	const { getArtifactsDir, getSessionId } = options;
	if (isMainThread()) {
		return {
			mode: "live",
			artifactsDir: getArtifactsDir && rpcSync(() => getArtifactsDir()),
			sessionId: getSessionId && rpcSync(() => getSessionId()),
		};
	}
	// Main never blocks on a worker, so it gets the values current at send time.
	return { mode: "snapshot", artifactsDir: getArtifactsDir?.() ?? null, sessionId: getSessionId?.() ?? null };
}

function optionalGetter(value: unknown): (() => string | null) | undefined {
	if (typeof value !== "function") return undefined;
	return () => {
		const result: unknown = value();
		return typeof result === "string" ? result : null;
	};
}

function decodeLocalProtocolOptions(data: unknown): LocalProtocolOptions {
	if (typeof data !== "object" || data === null) throw new Error("local-protocol-options: malformed wire value");
	const artifactsDir: unknown = Reflect.get(data, "artifactsDir");
	const sessionId: unknown = Reflect.get(data, "sessionId");
	if (Reflect.get(data, "mode") === "live") {
		return { getArtifactsDir: optionalGetter(artifactsDir), getSessionId: optionalGetter(sessionId) };
	}
	const dir = typeof artifactsDir === "string" ? artifactsDir : null;
	const id = typeof sessionId === "string" ? sessionId : null;
	return { getArtifactsDir: () => dir, getSessionId: () => id };
}

const localProtocolOptionsCodec: RpcCodec<LocalProtocolOptions> = {
	kind: LOCAL_PROTOCOL_OPTIONS_KIND,
	is: isLocalProtocolOptions,
	encode: encodeLocalProtocolOptions,
	decode: decodeLocalProtocolOptions,
};

// ─────────────────────────────────────────────────────────────────────────────
// AskDialogHost
// ─────────────────────────────────────────────────────────────────────────────

interface WireImageWithSource {
	readonly image: ImageContent;
	readonly source?: ImageAttachmentSource;
}

interface WireFormDialogResult {
	readonly data: ExtensionFormDialogResult["data"];
	readonly timedOut?: boolean;
	readonly notes?: Array<Omit<OptionNote, "images"> & { images?: WireImageWithSource[] }>;
	readonly images?: Array<[string, WireImageWithSource[]]>;
}

type WireAskDialogHostOptions = Omit<AskDialogHostOptions, "onAbandon"> & {
	readonly onAbandon?: (partial: WireFormDialogResult) => void;
};

interface WireAskDialogHost {
	presentForm(html: string, opts?: WireAskDialogHostOptions): Promise<WireFormDialogResult | undefined>;
	notifyAsk(): void;
	isAvailable(): boolean;
}

function isWireAskDialogHost(value: unknown): value is WireAskDialogHost {
	if (typeof value !== "object" || value === null) return false;
	return (
		typeof Reflect.get(value, "presentForm") === "function" &&
		typeof Reflect.get(value, "notifyAsk") === "function" &&
		typeof Reflect.get(value, "isAvailable") === "function"
	);
}

function encodeImageWithSource(image: ImageContent): WireImageWithSource {
	const source = imageAttachmentSource(image);
	return source ? { image, source } : { image };
}

function encodeFormResult(result: ExtensionFormDialogResult): WireFormDialogResult {
	const notes = result.notes?.map(note => ({
		...note,
		images: note.images?.map(encodeImageWithSource),
	}));
	const images =
		result.images instanceof Map
			? Array.from(result.images.entries(), ([name, list]): [string, WireImageWithSource[]] => [
					name,
					list.map(encodeImageWithSource),
				])
			: undefined;
	return {
		data: result.data,
		...(result.timedOut !== undefined ? { timedOut: result.timedOut } : undefined),
		...(notes ? { notes } : undefined),
		...(images ? { images } : undefined),
	};
}

function decodeFormResult(wire: WireFormDialogResult): ExtensionFormDialogResult {
	const notes = wire.notes?.map(note => ({
		...note,
		images: note.images?.map(entry =>
			entry.source ? tagImageAttachmentSource(entry.image, entry.source.path, entry.source.kind) : entry.image,
		),
	}));
	const images = Array.isArray(wire.images)
		? new Map<string, ImageContent[]>(
				wire.images.map(([name, list]) => [
					name,
					list.map(entry =>
						entry.source
							? tagImageAttachmentSource(entry.image, entry.source.path, entry.source.kind)
							: entry.image,
					),
				]),
			)
		: undefined;
	return {
		data: wire.data,
		...(wire.timedOut !== undefined ? { timedOut: wire.timedOut } : undefined),
		...(notes ? { notes } : undefined),
		...(images ? { images } : undefined),
	};
}

function encodeAskDialogHost(host: AskDialogHost): WireAskDialogHost {
	return {
		presentForm: async (html: string, opts?: WireAskDialogHostOptions) => {
			const onAbandon = opts?.onAbandon;
			const wrappedOpts: AskDialogHostOptions | undefined = onAbandon
				? {
						...opts,
						onAbandon: given => {
							try {
								void Promise.resolve(onAbandon(encodeFormResult(given))).catch(err => {
									logger.debug("ask-dialog-host: onAbandon failed", { err });
								});
							} catch (err) {
								logger.debug("ask-dialog-host: onAbandon failed", { err });
							}
						},
					}
				: opts
					? { ...opts, onAbandon: undefined }
					: undefined;
			const result = await host.presentForm(html, wrappedOpts);
			return result ? encodeFormResult(result) : undefined;
		},
		notifyAsk: () => host.notifyAsk(),
		isAvailable: rpcSync(() => host.isAvailable()),
	};
}

function decodeAskDialogHost(data: unknown): AskDialogHost {
	if (!isWireAskDialogHost(data)) {
		throw new Error("ask-dialog-host: malformed wire value");
	}
	return brandAskDialogHost({
		presentForm: async (html: string, opts?: AskDialogHostOptions) => {
			const onAbandon = opts?.onAbandon;
			const wrappedOpts: WireAskDialogHostOptions | undefined = onAbandon
				? {
						...opts,
						onAbandon: given => onAbandon(decodeFormResult(given)),
					}
				: opts
					? { ...opts, onAbandon: undefined }
					: undefined;
			const wire = await data.presentForm(html, wrappedOpts);
			return wire ? decodeFormResult(wire) : undefined;
		},
		notifyAsk: () => {
			void Promise.resolve(data.notifyAsk()).catch(() => {});
		},
		isAvailable: () => {
			try {
				return data.isAvailable() === true;
			} catch (err) {
				if (err instanceof RpcClosedError) return false;
				throw err;
			}
		},
	});
}

const askDialogHostCodec: RpcCodec<AskDialogHost> = {
	kind: ASK_DIALOG_HOST_KIND,
	is: isAskDialogHost,
	encode: encodeAskDialogHost,
	decode: decodeAskDialogHost,
};

// ─────────────────────────────────────────────────────────────────────────────
// Prepared extensions
// ─────────────────────────────────────────────────────────────────────────────

interface WirePreparedExtension {
	readonly path: string;
	readonly resolvedPath: string;
	readonly error: string | null;
	readonly loadable: boolean;
}

/** This thread's import of each extension module, by resolved path. */
const extensionImports = new Map<string, Promise<PreparedExtension>>();

function isPreparedExtension(value: unknown): value is PreparedExtension {
	if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return false;
	const factory: unknown = Reflect.get(value, "factory");
	const error: unknown = Reflect.get(value, "error");
	return (
		typeof Reflect.get(value, "path") === "string" &&
		typeof Reflect.get(value, "resolvedPath") === "string" &&
		(factory === null || typeof factory === "function") &&
		(error === null || typeof error === "string")
	);
}

/** A factory that imports `resolvedPath` in the calling thread on first use and runs its export. */
function threadLocalFactory(resolvedPath: string): ExtensionFactory {
	return async api => {
		let pending = extensionImports.get(resolvedPath);
		if (!pending) {
			pending = importExtensionModule(resolvedPath, resolvedPath);
			extensionImports.set(resolvedPath, pending);
		}
		const prepared = await pending;
		if (!prepared.factory) throw new Error(prepared.error ?? `Extension ${resolvedPath} exports no factory`);
		await prepared.factory(api);
	};
}

function isWirePreparedExtension(value: unknown): value is WirePreparedExtension {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "path") === "string" &&
		typeof Reflect.get(value, "resolvedPath") === "string" &&
		typeof Reflect.get(value, "loadable") === "boolean"
	);
}

/** Inline prepared extensions this thread already reported as missing from worker-thread subagents. */
const reportedInlineExtensions = new WeakSet<PreparedExtension>();

/**
 * An inline factory is a closure of the session that created it: no other thread can rebuild it, so
 * only in-process child sessions rebind it. Warn once per extension, by source id and function name,
 * instead of silently binding the receiver without its hooks.
 */
function reportInlineTransfer(prepared: PreparedExtension): void {
	if (reportedInlineExtensions.has(prepared)) return;
	reportedInlineExtensions.add(prepared);
	logger.warn("Inline extension unavailable in worker-thread subagents; use an extension file to inherit it", {
		extension: prepared.path,
		factory: prepared.factory?.name || undefined,
	});
}

const preparedExtensionCodec: RpcCodec<PreparedExtension> = {
	kind: PREPARED_EXTENSION_KIND,
	is: isPreparedExtension,
	encode: prepared => {
		// Only a module path can be re-imported by the receiver; an `<inline-N>` source id never can.
		const loadable = prepared.factory !== null && isFilesystemSourcePath(prepared.resolvedPath);
		if (prepared.factory !== null && !loadable) reportInlineTransfer(prepared);
		return { path: prepared.path, resolvedPath: prepared.resolvedPath, error: prepared.error, loadable };
	},
	decode: data => {
		if (!isWirePreparedExtension(data)) throw new Error("prepared-extension: malformed wire value");
		return {
			path: data.path,
			resolvedPath: data.resolvedPath,
			error: data.error,
			factory: data.loadable ? threadLocalFactory(data.resolvedPath) : null,
		};
	},
};

// ─────────────────────────────────────────────────────────────────────────────
// MCP manager (main side)
// ─────────────────────────────────────────────────────────────────────────────

/** An MCP tool view a worker opened on main and has not closed. */
interface WorkerToolScope {
	readonly manager: MCPManager;
	/** Registry id of the agent whose session the view serves, once that session opened on main. */
	owner?: string;
}

/** Main-side subscriptions and MCP tool views one worker holds, ended when it exits. */
class PeerIntegrationState {
	readonly subscriptions = new Set<() => void>();
	readonly #toolScopes = new Map<MCPToolScope, WorkerToolScope>();

	/** Open `scope` for the worker; only a view this open opened is the worker's to close when it exits. */
	openToolScope(manager: MCPManager, scope: MCPToolScope, seed: MCPToolScope | null | undefined): boolean {
		const opened = manager.openToolScope(scope, seed);
		if (opened) this.#toolScopes.set(scope, { manager });
		return opened;
	}

	closeToolScope(manager: MCPManager, scope: MCPToolScope): MCPToolGrant[] {
		const grants = manager.closeToolScope(scope);
		if (this.#toolScopes.get(scope)?.manager === manager) this.#toolScopes.delete(scope);
		return grants;
	}

	/** `agentId` owns the open view `scope`, if the worker opened one. */
	ownToolScope(scope: MCPToolScope, agentId: string): void {
		const open = this.#toolScopes.get(scope);
		if (open) open.owner = agentId;
	}

	/**
	 * The worker exited: end its subscriptions, and close each view it left open (its subagent's dispose never
	 * reached main), keeping the grants on the owner's record as that dispose would have.
	 */
	release(): void {
		// Each unsubscribe deletes its own (already visited) entry, which Set iteration tolerates.
		for (const unsubscribe of this.subscriptions) unsubscribe();
		for (const [scope, { manager, owner }] of this.#toolScopes) {
			const grants = manager.closeToolScope(scope);
			if (owner !== undefined) AgentRegistry.global().setHistory(owner, { mcpToolGrants: grants });
		}
		this.#toolScopes.clear();
	}
}

const kPeerIntegrations = Symbol("thread.integrations.peer");

function peerState(link: MainThreadLink): PeerIntegrationState {
	const existing: unknown = Reflect.get(link, kPeerIntegrations);
	if (existing instanceof PeerIntegrationState) return existing;
	const state = new PeerIntegrationState();
	Reflect.set(link, kPeerIntegrations, state);
	return state;
}

/**
 * Main side: the worker on `link` opened the session of agent `agentId`, whose MCP tool view is `scope`. If that
 * worker opened the view, its exit keeps the view's grants on the agent's record.
 */
export function ownWorkerToolScope(link: MainThreadLink, scope: MCPToolScope, agentId: string): void {
	const state: unknown = Reflect.get(link, kPeerIntegrations);
	if (state instanceof PeerIntegrationState) state.ownToolScope(scope, agentId);
}

/** Swallow a rejection from a worker callback (its link may be closing). */
function settleQuietly(result: unknown): void {
	if (result instanceof Promise) {
		result.catch((error: unknown) => logger.debug("Worker MCP listener failed", { error: String(error) }));
	}
}

/** `scope`'s tools as worker views, omitted when `knownVersion` is still current. */
function toolsReply(manager: MCPManager, knownVersion: number, scope: MCPToolScope | undefined): McpToolsReply {
	const version = manager.toolViewsRevision;
	if (version === knownVersion) return { version };
	return { version, tools: manager.getTools(scope).map(tool => toWorkerCustomTool(tool)) };
}

function serveMcpManager(state: PeerIntegrationState): RpcServe<MCPManager, McpManagerProtocol> {
	return {
		tools: toolsReply,
		openToolScope: (manager, scope, seed) => state.openToolScope(manager, scope, seed),
		closeToolScope: (manager, scope) => state.closeToolScope(manager, scope),
		grantToolScope: (manager, scope, tools) => manager.grantToolScope(scope, tools),
		trackToolCall: (manager, scope, toolCallId) =>
			trackWorkerSubscription(state.subscriptions, manager.trackToolCall(scope, toolCallId)),
		onToolsChanged: (manager, listener) =>
			trackWorkerSubscription(
				state.subscriptions,
				manager.addToolsChangedListener(() => settleQuietly(listener())),
			),
		onNotification: (manager, listener) =>
			trackWorkerSubscription(
				state.subscriptions,
				manager.addNotificationListener((serverName, method, params) =>
					settleQuietly(listener(serverName, method, params)),
				),
			),
		connectedServers: manager => manager.getConnectedServers(),
		serverResources: (manager, name) => manager.getServerResources(name),
		ensureServerResources: (manager, name) => manager.ensureServerResources(name),
		waitForPendingConnections: manager => manager.waitForPendingConnections(),
		readServerResource: (manager, name, uri, options) => manager.readServerResource(name, uri, options),
		serverInstructions: manager => manager.getServerInstructions(),
		reconcileBrowserFilter: (manager, enabled) => manager.reconcileBrowserFilter(enabled),
		mountServer: (manager, name, config, options) => manager.mountServer(name, config, options),
		unmountServer: (manager, name) => manager.unmountServer(name),
		restartServer: (manager, name) => manager.restartServer(name),
		listServers: manager => manager.listServers(),
		describeServer: (manager, name) => manager.describeServer(name),
	};
}

function mainGlobals(): IntegrationsThreadGlobals {
	return {
		mcp: {
			instance: rpcSync(() => MCPManager.instance()),
			load: () => MCPManager.load(),
			available: rpcSync(() => MCPManager.available()),
		},
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker side
// ─────────────────────────────────────────────────────────────────────────────

function remoteManagerOrUndefined(value: unknown): MCPManagerApi | undefined {
	if (value === undefined || value === null) return undefined;
	if (value instanceof RemoteMCPManager) return value;
	throw new Error("integrations: main returned a non-MCP manager value");
}

function isIntegrationsGlobals(value: unknown): value is { mcp: Record<string, unknown> } {
	if (typeof value !== "object" || value === null) return false;
	const mcp: unknown = Reflect.get(value, "mcp");
	return (
		typeof mcp === "object" &&
		mcp !== null &&
		typeof Reflect.get(mcp, "instance") === "function" &&
		typeof Reflect.get(mcp, "load") === "function" &&
		typeof Reflect.get(mcp, "available") === "function"
	);
}

/** Install main's MCP globals as this worker's `MCPManager` accessors. */
function installMcpGlobal(mcp: Record<string, unknown>): void {
	const { instance, load, available } = mcp;
	if (typeof instance !== "function" || typeof load !== "function" || typeof available !== "function") return;
	MCPManager.installGlobal({
		instance: () => remoteManagerOrUndefined(instance()),
		load: async () => remoteManagerOrUndefined(await load()),
		available: () => available() === true,
	});
}

function registerCodecs(link: MainThreadLink | WorkerThreadLink): void {
	link.codec(toolContextCodec);
	link.codec(localProtocolOptionsCodec);
	link.codec(preparedExtensionCodec);
	link.codec(askDialogHostCodec);
}

/** MCP, tool-context, local-protocol and prepared-extension bridging for subagent workers. */
export const integrationsThreadService: ThreadService = {
	name: "integrations",

	installMain(peer: WorkerPeer): void {
		registerCodecs(peer.link);
		peer.link.exportClass<MCPManager, McpManagerProtocol>(
			MCP_MANAGER_KIND,
			(value): value is MCPManager => value instanceof MCPManager,
			serveMcpManager(peerState(peer.link)),
		);
	},

	globals(): IntegrationsThreadGlobals {
		return mainGlobals();
	},

	onWorkerExit(peer: WorkerPeer): void {
		peerState(peer.link).release();
	},

	installWorker(link: WorkerThreadLink): void {
		registerCodecs(link);
		link.importClass<RemoteMCPManager, McpManagerProtocol>(MCP_MANAGER_KIND, remote => new RemoteMCPManager(remote));
	},

	boot(globals: unknown): void {
		if (!isIntegrationsGlobals(globals)) throw new Error("integrations service: malformed boot globals");
		installMcpGlobal(globals.mcp);
	},
};
