/**
 * MCP Server Manager.
 *
 * Discovers, connects to, and manages MCP servers.
 * Handles tool loading and lifecycle.
 */
import type { TSchema } from "@oh-my-pi/pi-ai";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { EffectiveExtensionRoots, SourceMeta } from "../capability/types";
import { invalidateCommandConfig, isCommandConfigValue, resolveConfigValue } from "../config/resolve-config-value";
import type { Settings } from "../config/settings";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { AuthStorage } from "../session/auth-storage";
import {
	buildServerSpec,
	connectToServer,
	disconnectServer,
	discoverServer,
	getPrompt,
	type HostedMCPConnection,
	listPrompts,
	listResources,
	listResourceTemplates,
	listTools,
	MCP_DEFAULT_IDLE_MS,
	MCPConnectionTimeoutError,
	projectRoots,
	readResource,
	serverSupportsPrompts,
	serverSupportsResources,
	subscribeToResources,
	unsubscribeFromResources,
} from "./client";
import {
	applyExaApiKeyEnv,
	isBrowserMCPServer,
	type LoadMCPConfigsOptions,
	type LoadMCPConfigsResult,
	loadAllMCPConfigs,
	validateServerConfig,
} from "./config";
import { validateServerName } from "./config-writer";
import { type McpHostAccess, type McpUpstreamStatus, mcpIdentity } from "./host/contract";
import type { HostLinkReattach } from "./link";
import { setGeneratedHeader } from "./host/header-policy";
import { MCPOAuthLoginRequiredError } from "./errors";
import {
	isMcpOAuthLoginRefreshRejected,
	lookupMcpOAuthCredential,
	type MCPOAuthCredentialLookup,
	mcpOAuthRefreshBlocker,
	refreshStoredManagedMcpOAuthCredential,
} from "./oauth-credentials";
import type { MCPStoredOAuthCredential } from "./oauth-flow";
import type { McpConnectionStatusEvent } from "./startup-events";
import { resolveMCPStartupTimeoutMs } from "./timeout";

import type { MCPToolDetails } from "../tools/details/mcp";
import type { WaitForUser } from "../extensibility/custom-tools/types";
import { type MCPReconnect, type MCPReconnectOptions, MCPTool, type MCPToolCallObserver } from "./tool-bridge";
import type { MCPDroppedServer, MCPTransformContext } from "./transforms";
import type {
	MCPAuthChallenge,
	MCPGetPromptResult,
	MCPPrompt,
	MCPInputRequestOptions,
	MCPResource,
	MCPResourceReadResult,
	MCPResourceTemplate,
	MCPServerConfig,
	MCPServerConnection,
	MCPToolDefinition,
} from "./types";
import { MCPNotificationMethods } from "./types";

export type McpCatalogChangeEvent = { serverName: string; kind: "resources" | "prompts" };
export type MCPConfigLoader = (cwd: string, options?: LoadMCPConfigsOptions) => Promise<LoadMCPConfigsResult>;

type ToolLoadResult = {
	connection: HostedMCPConnection;
	serverTools: MCPToolDefinition[];
};

/**
 * The `!command` values {@link MCPManager} executes when it resolves `config`:
 * remote `headers` or stdio `env`, minus the entries a literal policy keeps verbatim.
 */
function commandValues(config: MCPServerConfig): string[] {
	const values: string[] = [];
	if (config.type === "http" || config.type === "sse") {
		if (!config.headers || config.headerPolicy === "origin-locked") return values;
		for (const key in config.headers) {
			const value = config.headers[key];
			if (isCommandConfigValue(value)) values.push(value);
		}
		return values;
	}
	if (!config.env || config.envPolicy === "literal") return values;
	const literalKeys = new Set(config.envLiteralKeys);
	for (const key in config.env) {
		const value = config.env[key];
		if (!literalKeys.has(key) && isCommandConfigValue(value)) values.push(value);
	}
	return values;
}

/**
 * Drop the process-cached results of `config`'s `!command` values so the next
 * resolution runs them again — a command that mints a short-lived token
 * (e.g. an OAuth2 `client_credentials` grant) must not resend an expired one.
 */
function invalidateCommandValues(config: MCPServerConfig): void {
	for (const value of commandValues(config)) invalidateCommandConfig(value);
}

/** Abort of one server's connect, tied to the manager's own. */
interface ServerScope {
	controller: AbortController;
	signal: AbortSignal;
}

type TrackedPromise<T> = {
	promise: Promise<T>;
	status: "pending" | "fulfilled" | "rejected";
	value?: T;
	reason?: unknown;
};

/**
 * One session's view over a shared {@link MCPManager}, keyed by the session's
 * id; see {@link MCPManagerApi.getTools}. Opened with
 * {@link MCPManagerApi.openToolScope} and closed with
 * {@link MCPManagerApi.closeToolScope}; the owning session's view needs neither.
 */
export type MCPToolScope = string;

/**
 * One tool a view sees that not every view sees: a tool its server added while
 * a call to it ran (see {@link MCPManagerApi.getTools}), tied to the scoped
 * entry it was granted on and to the manager that issued it. Plain data, so a
 * parked session's registry record can keep its view's grants until its revive.
 */
export interface MCPToolGrant {
	server: string;
	tool: string;
	/**
	 * Id of the tool's scoped entry when the grant was made. A revive grants the
	 * tool back only while that entry is mounted: a tool of the same name its
	 * server dropped and added again since is another entry, with another id.
	 */
	entry: number;
	/**
	 * Id of the manager that issued the grant. Each manager numbers its entries
	 * from zero, so another manager's {@link MCPToolGrant.entry} may name an entry
	 * of its own: a manager takes back only the grants it issued, and ignores the rest.
	 */
	issuer: string;
}

/** One tool a server added while a call to it ran: its id and the views that see it. */
interface ScopedToolEntry {
	/** Taken from the manager-wide counter that only goes up, so no other entry of the manager has it. */
	readonly id: number;
	readonly scopes: Set<MCPToolScope>;
}

/** Scope of the session that owns the manager. */
const OWNER_TOOL_SCOPE: MCPToolScope = "owner";

function createMcpStartupFailure(serverName: string, error: string, source?: SourceMeta): McpConnectionStatusEvent {
	return source
		? { type: "failed", serverName, error, sourcePath: source.path }
		: { type: "failed", serverName, error };
}

/**
 * Bounded buffer for notifications received before any listener attaches.
 * Mirrors {@link IrcBus}'s `MAILBOX_CAP` — drop-oldest on overflow. Drained
 * into the first {@link MCPManager.addNotificationListener} subscriber, then
 * cleared; subsequent frames deliver directly to attached listeners.
 */
const NOTIFICATION_BUFFER_CAP = 100;

function trackPromise<T>(promise: Promise<T>): TrackedPromise<T> {
	const tracked: TrackedPromise<T> = { promise, status: "pending" };
	promise.then(
		value => {
			tracked.status = "fulfilled";
			tracked.value = value;
		},
		reason => {
			tracked.status = "rejected";
			tracked.reason = reason;
		},
	);
	return tracked;
}

/**
 * Stable, total ordering on MCP tools by name.
 *
 * Anthropic prompt caching keys on byte-identical tool definitions: any reorder
 * of the tools array invalidates the tools cache breakpoint and forces a full
 * prefix rebuild on the next request. MCP servers connect/reconnect at arbitrary
 * times, so the natural "insertion order" of `#tools` is non-deterministic.
 * Sorting after every mutation makes the array bytes independent of connection
 * sequence.
 */
export function sortMCPToolsByName<T extends { name: string }>(tools: T[]): T[] {
	tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return tools;
}

export function resolveSubscriptionPostAction(
	notificationsEnabled: boolean,
	currentEpoch: number,
	subscriptionEpoch: number,
): "rollback" | "ignore" | "apply" {
	if (!notificationsEnabled) return "rollback";
	if (currentEpoch !== subscriptionEpoch) return "ignore";
	return "apply";
}
/** Result of loading MCP tools */
export interface MCPLoadResult {
	/** Loaded tools as CustomTool instances */
	tools: CustomTool<TSchema, MCPToolDetails>[];
	/** Connection errors by server name */
	errors: Map<string, string>;
	/** Connected server names */
	connectedServers: string[];
	/** Extracted Exa API keys from filtered MCP servers */
	exaApiKeys: string[];
}

/** Readiness of configured MCP servers after the initial tool handshake. */
export interface MCPStartupStatus {
	/** Servers whose tools have been registered and whose startup callbacks completed. */
	connected: string[];
	/** Servers still loading tools or reconnecting at the deadline. */
	pending: string[];
	/** Servers whose connection or tool handshake failed. */
	failed: Array<{ name: string; error: string }>;
}

/** Options for discovering and connecting to MCP servers */
export interface MCPDiscoverOptions {
	/** Whether to load project-level config (default: true) */
	enableProjectConfig?: boolean;
	/** Whether to filter out Exa MCP servers (default: true) */
	filterExa?: boolean;
	/** Whether to filter out browser MCP servers when the built-in browser capability is enabled (default: false) */
	filterBrowser?: boolean;
	/** Session-local extension roots for post-startup rediscovery (explicit + mode + configured). */
	extensionRoots?: EffectiveExtensionRoots;
	/** What the session offers natively, for built-in transforms; omitted: none applies. */
	builtinTransforms?: MCPTransformContext;
	/** The session's server allow-list (`mcp.allowedServers`, `--only-mcp`); omitted or empty: none applies. */
	allowedServers?: readonly string[];
	/** The session's settings, to tell whether its native Exa search covers an Exa MCP server; see `LoadMCPConfigsOptions`. */
	settings?: Settings;
	/** Called when MCP server connection state changes. */
	onStatus?: (event: McpConnectionStatusEvent) => void;
	/** Non-blocking discovery window in milliseconds; environment override wins. */
	startupTimeoutMs?: number;
	/**
	 * The session's startup connect: until a configured server's first tools are mounted (a timed-out
	 * connect's automatic retry included), {@link MCPManager.isStartupMount} names its tools.
	 */
	startup?: boolean;
}

/** Handles an MCP `WWW-Authenticate` challenge and returns refreshed config. */
/** Signs in to a server; the sign-in it shows runs as `waitForUser`, the wait of the sessions whose calls need it. */
export type MCPAuthHandler = (
	serverName: string,
	challenge: MCPAuthChallenge,
	waitForUser: WaitForUser,
) => Promise<MCPServerConfig | undefined>;

/** The sessions whose calls share one reconnect: each waits for the user while its sign-in is shown. */
class SignInWait {
	readonly #sessions: { wait: WaitForUser; signal: AbortSignal | undefined }[] = [];
	readonly #host: WaitForUser;
	/** Set only while the sign-in shows: the reconnect goes on after it, and a call that joins then waits for no user. */
	#shown: Promise<void> | undefined;

	/** `host` runs around the wait of each session. */
	constructor(host: WaitForUser = wait => wait()) {
		this.#host = host;
	}

	/** Add the session of a call that needs the reconnect, also while the sign-in shows; `signal` interrupts the call. */
	add(wait: WaitForUser | undefined, signal: AbortSignal | undefined): void {
		if (!wait) return;
		if (this.#shown) this.#wait(wait, this.#shown);
		else this.#sessions.push({ wait, signal });
	}

	readonly run: WaitForUser = dialog => {
		const shown = dialog();
		this.#shown = shown;
		const over = () => {
			this.#shown = undefined;
		};
		void shown.then(over, over);
		for (const { wait, signal } of this.#sessions.splice(0)) {
			// Nobody waits for a sign-in whose call was interrupted before it showed.
			if (!signal?.aborted) this.#wait(wait, shown);
		}
		return shown;
	};

	#wait(session: WaitForUser, shown: Promise<void>): void {
		// A session on a worker thread can be gone before the user is done.
		this.#host(() => session(() => shown)).catch((error: unknown) =>
			logger.debug("A session's wait for an MCP sign-in failed", { error: String(error) }),
		);
	}
}

/** Whether a handshake rejection is the teardown abort of `signal`, not a failure that preceded it. */
function isAbortedHandshake(signal: AbortSignal, error: unknown): boolean {
	return signal.aborted && error instanceof Error && error.name === "AbortError";
}

/**
 * Surface of an {@link MCPManager} that sessions reusing a manager (subagents, `mcp://` and
 * `skill://` handlers) use. Subagent worker threads receive a remote implementation whose calls
 * run on the main thread's manager, so connections and server processes stay single-owner.
 */
export interface MCPManagerApi {
	/**
	 * Tools `scope` sees (omitted: the owning session). A tool a server adds
	 * while a call to it runs reaches a session only once that session's own
	 * call to the server completes, so one session loading tools never rewrites
	 * another's tool list, prompt, or provider cache prefix. Tools present at
	 * connect, and tools a server adds while no call to it runs, every session sees.
	 */
	getTools(scope?: MCPToolScope): CustomTool<TSchema, MCPToolDetails>[];
	/**
	 * Open the view of the session `scope` names. A view opened for the first
	 * time starts from `seed`'s (default: the owner's; `null`: none), so a child
	 * sees what its spawner saw; reopening a view still open keeps what it was granted.
	 * Returns whether this call opened the view: only its opener closes it, so a
	 * second holder of the scope (a launch refused for the id whose session that
	 * is) never closes the view of the session using it.
	 */
	openToolScope(scope: MCPToolScope, seed?: MCPToolScope | null): boolean;
	/**
	 * Close the view `scope` names, when its session is disposed, and return its
	 * grants: the tools it saw that not every view sees, usually none. Its revive
	 * opens the view with no seed and {@link grantToolScope}s them back, so the
	 * revived session renders the tools its earlier requests were cached against.
	 * A call of the closed view still running grants it nothing, nor the view a
	 * revive opens again under the same id: a call grants only the open it started in.
	 */
	closeToolScope(scope: MCPToolScope): MCPToolGrant[];
	/**
	 * Let the open view `scope` see `tools`, grants {@link closeToolScope} returned
	 * for it. A grant another manager issued (see {@link MCPToolGrant.issuer}) is
	 * skipped, as is a tool gone since, no longer scoped (every view sees it), or
	 * dropped and added again since (another entry, see {@link MCPToolGrant.entry}).
	 * Announces no change: the revived session mints its tools afterwards.
	 */
	grantToolScope(scope: MCPToolScope, tools: readonly MCPToolGrant[]): void;
	/**
	 * Attribute one tool call, by tool-call id, to `scope` until the returned
	 * callback runs. Calls not attributed belong to the owning session.
	 */
	trackToolCall(scope: MCPToolScope, toolCallId: string): () => void;
	/** Subscribe to tool-set changes; returns an unsubscribe fn. */
	addToolsChangedListener(listener: () => void): () => void;
	/** Subscribe to every server notification frame; returns an unsubscribe fn. */
	addNotificationListener(listener: (serverName: string, method: string, params: unknown) => void): () => void;
	/** Names of currently connected servers. */
	getConnectedServers(): string[];
	/** Cached resources/templates of one server. */
	getServerResources(name: string): { resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined;
	/** Wait until one server's resource catalog is loaded. */
	ensureServerResources(name: string): Promise<void>;
	/** Wait for in-flight connection attempts. */
	waitForPendingConnections(): Promise<void>;
	/** Read one resource from a server. */
	readServerResource(
		name: string,
		uri: string,
		options?: MCPInputRequestOptions,
	): Promise<MCPResourceReadResult | undefined>;
	/** Server-provided instructions by server name. */
	getServerInstructions(): Map<string, string>;
	/** Apply the browser-MCP filter after the built-in browser capability toggled. */
	reconcileBrowserFilter(enabled: boolean): Promise<void>;
	/** Connect `config` as server `name` for this process; `undefined` activates a configured but inactive server. Resolves once its tools are published and the owning session refreshed. */
	mountServer(name: string, config: MCPServerConfig | undefined, options?: MCPMountOptions): Promise<MCPServerSummary>;
	/** Disconnect and forget a mounted server; rejects for configured or unknown names. */
	unmountServer(name: string): Promise<void>;
	/** Manual reconnect (`/mcp reconnect` semantics: restart upstream, reload tools); rejects when it fails. */
	restartServer(name: string): Promise<MCPServerSummary>;
	/** Every configured, connected, and mounted server, sorted by name. */
	listServers(): MCPServerSummary[];
	/** One server's detail, undefined when unknown. */
	describeServer(name: string): MCPServerDetail | undefined;
}

/** Where a server in {@link MCPManagerApi.listServers} comes from. */
export type MCPServerOrigin = "config" | "mounted";

/** One server a manager knows: `o2ctl mcp list`, `/mcp list`. Plain data (crosses worker threads). */
export interface MCPServerSummary {
	name: string;
	origin: MCPServerOrigin;
	transport: "stdio" | "http" | "sse";
	status: "connected" | "connecting" | "disconnected";
	/** Registry names of the server's tools (`mcp__…`), sorted. */
	tools: string[];
	/** Newest connect failure, while not connected. */
	error?: string;
}

/** {@link MCPServerSummary} plus what `o2ctl mcp status` shows. */
export interface MCPServerDetail extends MCPServerSummary {
	resources: number;
	resourceTemplates: number;
	prompts: number;
	/** Upstream state the host last reported (`getServerRuntime`). */
	runtime?: McpUpstreamStatus;
	/** Server-provided instructions, when the config keeps them. */
	instructions?: string;
}

/** Options of {@link MCPManagerApi.mountServer}. */
export interface MCPMountOptions {
	/** Replace a mounted server of the same name (never a configured one). */
	replace?: boolean;
	/** Aborts the connect; nothing stays mounted or leased. */
	signal?: AbortSignal;
}

/** A server mounted at runtime: the config it connects with, in memory only. */
interface MountedServer {
	readonly config: MCPServerConfig;
}

/** Process-global MCP manager accessors a subagent worker installs in place of its own (empty) slot. */
export interface MCPManagerGlobal {
	instance(): MCPManagerApi | undefined;
	load(): Promise<MCPManagerApi | undefined>;
	available(): boolean;
}

/**
 * MCP Server Manager.
 *
 * Manages connections to MCP servers and provides tools to the agent.
 */
export class MCPManager implements MCPManagerApi {
	static #instance: MCPManager | undefined;
	static #deferred: (() => Promise<MCPManager>) | undefined;
	static #deferredLoad: Promise<MCPManager> | undefined;
	static #global: MCPManagerGlobal | undefined;

	/**
	 * Route {@link instance}/{@link load}/{@link available} to another thread's manager.
	 * Subagent worker bootstrap only: a worker never owns MCP connections.
	 */
	static installGlobal(global: MCPManagerGlobal): void {
		MCPManager.#global = global;
	}

	/** Process-global instance shared by internal URL protocol handlers and tools. */
	static instance(): MCPManagerApi | undefined {
		if (MCPManager.#global) return MCPManager.#global.instance();
		return MCPManager.#instance;
	}

	/** Install or clear the process-global instance. */
	static setInstance(value: MCPManager | undefined): void {
		MCPManager.#instance = value;
	}

	/**
	 * Install or clear a loader that creates the process-global instance on first {@link load}, so a
	 * one-shot host (`omp read`) starts MCP servers only when a request actually reaches them.
	 */
	static setDeferredInstance(load: (() => Promise<MCPManager>) | undefined): void {
		MCPManager.#deferred = load;
		MCPManager.#deferredLoad = undefined;
	}

	/** Whether {@link load} can yield an instance: one is installed or a deferred loader is set. */
	static available(): boolean {
		if (MCPManager.#global) return MCPManager.#global.available();
		return MCPManager.#instance !== undefined || MCPManager.#deferred !== undefined;
	}

	/** The process-global instance, running the deferred loader once if none is installed yet. */
	static async load(): Promise<MCPManagerApi | undefined> {
		if (MCPManager.#global) return MCPManager.#global.load();
		if (MCPManager.#instance) return MCPManager.#instance;
		if (!MCPManager.#deferred) return undefined;
		if (!MCPManager.#deferredLoad) {
			const pending = MCPManager.#deferred().then(manager => {
				// A loader cleared or replaced mid-load must not install its manager.
				if (MCPManager.#deferredLoad === pending) MCPManager.#instance = manager;
				return manager;
			});
			MCPManager.#deferredLoad = pending;
		}
		return MCPManager.#deferredLoad;
	}

	/** Reset the process-global instance and any deferred loader. Test-only. */
	static resetForTests(): void {
		MCPManager.#instance = undefined;
		MCPManager.setDeferredInstance(undefined);
	}

	/**
	 * Id of this manager: owner of its handshake-era remote units (one server session per manager, kept
	 * across re-attaches) and issuer of its tool grants.
	 */
	readonly #owner = Bun.randomUUIDv7();
	#connections = new Map<string, HostedMCPConnection>();
	/** Why each server last connected without credentials: its stored login could not authorize a request. */
	#unusableLogins = new Map<string, MCPOAuthLoginRequiredError>();
	/** Newest upstream status the host reported per server, from the first attach on. */
	#runtimes = new Map<string, McpUpstreamStatus>();
	/**
	 * Servers whose discovery and tool list succeeded on their current
	 * attachment. A server can be attached without being usable (its reload
	 * failed) and can keep stale tools without being attached; neither is ready.
	 */
	#ready = new Set<string>();
	/**
	 * Per server, the scope of its newest connect: aborting it ends that
	 * connect and whatever reload runs for the server, and callbacks of a link
	 * are honoured only while its scope is the registered one.
	 */
	#serverScopes = new Map<string, ServerScope>();
	/** Reloads started because a link re-attached on its own, by server. */
	#pendingReloads = new Map<string, Promise<void>>();
	#tools: CustomTool<TSchema, MCPToolDetails>[] = [];
	#pendingConnections = new Map<string, Promise<HostedMCPConnection>>();
	#pendingToolLoads = new Map<string, Promise<ToolLoadResult>>();
	#startupUpdates = new Map<string, Promise<void>>();
	/** Servers still in the session's startup connect, each with the token of the connect that claimed it. */
	#startupOwned = new Map<string, object>();
	/** Claimed servers' mounted tools by name, kept until the claim ends: a notice may name a tool removed since. */
	#startupTools = new Map<string, string>();
	#startupServers = new Set<string>();
	#startupFailures = new Map<string, string>();
	/** Newest connect/reconnect failure per server, cleared when it connects; explains "not connected". */
	#lastConnectErrors = new Map<string, string>();
	#sources = new Map<string, SourceMeta>();
	/** Servers the newest config load left unconnected because a built-in transform dropped them. */
	#builtinDrops = new Map<string, MCPDroppedServer>();
	#authStorage: AuthStorage | null = null;
	#authHandler?: MCPAuthHandler;
	#aroundSignInWait: WaitForUser | undefined;
	#notificationListeners = new Set<(serverName: string, method: string, params: unknown) => void>();
	#connectionStatusListeners = new Set<(event: McpConnectionStatusEvent) => void>();
	#catalogChangeListeners = new Set<(event: McpCatalogChangeEvent) => void>();
	#toolsChangedListeners = new Set<() => void>();
	/**
	 * Notifications received before any listener attached, to be drained on
	 * the first {@link addNotificationListener} call. Bounded by
	 * {@link NOTIFICATION_BUFFER_CAP}, drop-oldest on overflow.
	 */
	#pendingNotifications: Array<{ server: string; method: string; params: unknown }> = [];
	#onToolsChanged?: (tools: CustomTool<TSchema, MCPToolDetails>[]) => void | Promise<void>;
	/** In-flight owner-handler run; changes arriving while it runs coalesce into one trailing call. */
	#ownerToolsRun?: Promise<void>;
	#ownerToolsDirty = false;
	/** Per-server single-flight `tools/list` refresh with a trailing re-run flag. */
	#toolRefreshes = new Map<string, { dirty: boolean; promise: Promise<void> }>();
	#onResourcesChanged?: (serverName: string, uri: string) => void;
	#onPromptsChanged?: (serverName: string) => void;
	#notificationsEnabled = false;
	#notificationsEpoch = 0;
	#subscribedResources = new Map<string, Set<string>>();
	#pendingResourceRefresh = new Map<string, { connection: MCPServerConnection; promise: Promise<void> }>();
	#pendingReconnections = new Map<string, Promise<MCPServerConnection | null>>();
	/** Who waits for the user while a pending reconnect signs in. */
	readonly #signInWaits = new WeakMap<Promise<MCPServerConnection | null>, SignInWait>();
	/** Preserved configs for reconnection after connection loss. */
	#serverConfigs = new Map<string, MCPServerConfig>();
	/** Servers mounted at runtime ({@link mountServer}), by name; kept across {@link disconnectAll}, never written to config. */
	#mounts = new Map<string, MountedServer>();
	#discoverOptions: MCPDiscoverOptions | undefined;
	#browserFilterMutationTail: Promise<void> = Promise.resolve();
	/** Settles when the latest {@link MCPManager.discoverAndConnect} call does; reconciles wait on it. */
	#discoveryInFlight: Promise<unknown> = Promise.resolve();
	/** Monotonic epoch incremented on disconnectAll to invalidate stale reconnections. */
	#epoch = 0;
	/** Aborts the handshakes of the current epoch; replaced on disconnectAll. */
	#connectAbort = new AbortController();
	/**
	 * Views open now, each with the number of its open; each leaves at {@link closeToolScope},
	 * when its session is disposed. A call grants its view only while the open it started in
	 * lasts, so a view closed and opened again under the same id takes nothing from it.
	 */
	#toolScopes = new Map<MCPToolScope, number>();
	/** Number of the next {@link openToolScope} that opens a view: a manager-wide counter that only goes up. */
	#nextToolScopeOpen = 0;
	/**
	 * Scope of each attributed tool call still running, by tool-call id. A closed
	 * view's entries stay until their calls release them, so a late call is still
	 * that view's (and grants nothing), never the owner's.
	 */
	#toolCallScopes = new Map<string, MCPToolScope>();
	/** Tool calls running per server. */
	#inFlightToolCalls = new Map<string, number>();
	/** Servers whose pending `tools/list` refresh answers a `list_changed` received during a call. */
	#callProvokedToolRefreshes = new Set<string>();
	/**
	 * Per server, tool name → its scoped entry, for tools a server added while
	 * a call to it ran. Tools absent here are visible to every scope; an entry
	 * with no scope (a tool no view saw, or whose views all closed) is visible to none.
	 */
	#scopedTools = new Map<string, Map<string, ScopedToolEntry>>();
	/** Id of the next scoped entry a call-provoked refresh creates: a manager-wide counter that only goes up. */
	#nextScopedToolEntry = 0;
	/** Bumped whenever any session's view of the tools may have changed; starts above a worker's empty cache (0). */
	#toolViewsRevision = 1;

	constructor(
		private cwd: string,
		private loadConfigs: MCPConfigLoader = loadAllMCPConfigs,
		/** Linger of an unleased modern server unit, in milliseconds (`mcp.idleStopMinutes`). */
		private idleMs: number = MCP_DEFAULT_IDLE_MS,
		/** Where this manager's servers are hosted; the process-wide host when absent. Tests script their own. */
		private hostAccess?: McpHostAccess,
	) {}

	/**
	 * Re-point project config discovery and the advertised roots at `cwd` after
	 * the owning session moved. Every link gets the new roots at once; a stdio
	 * server keeps the working directory it was started in until it is reconnected.
	 */
	setCwd(cwd: string): void {
		this.cwd = cwd;
		for (const connection of this.#connections.values()) connection.transport.setRoots();
	}

	/**
	 * Register a listener for MCP connection lifecycle events
	 * (`connecting` / `connected` / `failed`).
	 *
	 * Returns an unsubscribe function. Listener failures are isolated — a
	 * listener that throws does not prevent other listeners from firing.
	 */
	addConnectionStatusListener(listener: (event: McpConnectionStatusEvent) => void): () => void {
		this.#connectionStatusListeners.add(listener);
		return () => {
			this.#connectionStatusListeners.delete(listener);
		};
	}

	/** A `connected` event for a server whose stored login was skipped carries why, for the user to log in again. */
	#withLoginWarning(event: McpConnectionStatusEvent): McpConnectionStatusEvent {
		if (event.type !== "connected" || event.warning) return event;
		const unusable = this.#unusableLogins.get(event.serverName);
		return unusable ? { ...event, warning: unusable.message } : event;
	}

	#emitConnectionStatus(event: McpConnectionStatusEvent): void {
		event = this.#withLoginWarning(event);
		if (event.type === "failed") this.#lastConnectErrors.set(event.serverName, event.error);
		else if (event.type === "connected") this.#lastConnectErrors.delete(event.serverName);
		if (event.type === "failed" && this.#startupServers.has(event.serverName)) {
			this.#startupFailures.set(event.serverName, event.error);
		} else if (event.type === "connected") {
			this.#startupFailures.delete(event.serverName);
		}
		for (const listener of this.#connectionStatusListeners) {
			try {
				listener(event);
			} catch (error) {
				logger.debug("MCP connection status listener threw", { error });
			}
		}
	}

	/**
	 * Register a listener for MCP catalog refreshes (`resources` / `prompts`).
	 *
	 * Connection lifecycle stays on {@link addConnectionStatusListener}. This
	 * fires after a successful catalog refresh so `/extensions` can repaint
	 * without treating catalog load as another `connected` event.
	 *
	 * Returns an unsubscribe function. Listener failures are isolated.
	 */
	addCatalogChangeListener(listener: (event: McpCatalogChangeEvent) => void): () => void {
		this.#catalogChangeListeners.add(listener);
		return () => {
			this.#catalogChangeListeners.delete(listener);
		};
	}

	#emitCatalogChange(event: McpCatalogChangeEvent): void {
		for (const listener of this.#catalogChangeListeners) {
			try {
				listener(event);
			} catch (error) {
				logger.debug("MCP catalog change listener threw", { error });
			}
		}
	}

	/**
	 * Register a listener fired whenever the manager's tool set changes: a
	 * server's tools are (re)placed, a server is disconnected, or every server
	 * is dropped (`/mcp reload`). Read the new set from {@link getTools}.
	 *
	 * Unlike the single-slot {@link setOnToolsChanged} (owned by the session
	 * that created this manager), any number of sessions sharing the manager
	 * can subscribe — subagents use it to keep their MCP tools current.
	 *
	 * Returns an unsubscribe function. Listener failures are isolated.
	 */
	addToolsChangedListener(listener: () => void): () => void {
		this.#toolsChangedListeners.add(listener);
		return () => {
			this.#toolsChangedListeners.delete(listener);
		};
	}

	/**
	 * Changes whenever any session's view of the tools may have changed: a server's
	 * tools were replaced or removed, or a session was granted tools. Lets a
	 * worker skip re-fetching views that cannot have changed.
	 */
	get toolViewsRevision(): number {
		return this.#toolViewsRevision;
	}

	#emitToolsChanged(): void {
		this.#toolViewsRevision++;
		for (const listener of this.#toolsChangedListeners) {
			try {
				listener();
			} catch (error) {
				logger.debug("MCP tools changed listener threw", { error });
			}
		}
	}

	/**
	 * Register a listener for server-initiated MCP notifications.
	 *
	 * The listener is called for every JSON-RPC notification received from any
	 * connected server, AFTER the manager's own handling of known methods
	 * (`notifications/tools/list_changed`, `notifications/resources/list_changed`,
	 * `notifications/resources/updated`, `notifications/prompts/list_changed`).
	 * For list-change methods the internal refresh promise is awaited before
	 * fanout, so listeners observe up-to-date manager and tool state. Unknown
	 * or server-custom methods are also delivered, letting consumers bridge
	 * server-initiated events into session-level behavior (e.g. an extension
	 * injecting a steer via `pi.sendMessage`).
	 *
	 * Notifications received before any listener attached are buffered
	 * (bounded FIFO, cap {@link NOTIFICATION_BUFFER_CAP}, drop-oldest) and
	 * drained into the first subscriber — matches {@link setOnPromptsChanged}'s
	 * replay-on-attach and {@link IrcBus}'s mailbox semantics.
	 *
	 * Returns an unsubscribe function; call it to remove the listener.
	 *
	 * Multiple listeners are allowed; each is invoked with independent error
	 * isolation — a listener that throws does not prevent other listeners from
	 * firing.
	 */
	addNotificationListener(listener: (serverName: string, method: string, params: unknown) => void): () => void {
		const wasEmpty = this.#notificationListeners.size === 0;
		this.#notificationListeners.add(listener);

		// Drain startup-buffered notifications into the first attaching listener.
		if (wasEmpty && this.#pendingNotifications.length > 0) {
			const pending = this.#pendingNotifications.splice(0);
			for (const frame of pending) {
				try {
					listener(frame.server, frame.method, frame.params);
				} catch (error) {
					logger.debug("MCP notification listener threw during buffered drain", {
						path: `mcp:${frame.server}`,
						method: frame.method,
						error,
					});
				}
			}
		}

		return () => {
			this.#notificationListeners.delete(listener);
		};
	}

	/**
	 * Set a callback to fire when any server's tools change.
	 *
	 * May return a Promise; if so, {@link refreshServerTools} awaits it so that
	 * downstream consumers (e.g. `mcp_notification` listeners for
	 * `notifications/tools/list_changed`) observe not just the manager's
	 * refreshed tool set but also any session-level rebind driven by the
	 * handler (`session.refreshMCPTools`). Other callsites (initial connect,
	 * disconnect, reconnect) do not await it — their downstream chains don't
	 * need to serialize on the rebind.
	 *
	 * Calls are coalesced latest-wins: while the handler is running, further
	 * tool-set changes collapse into a single trailing call that receives the
	 * current tool list.
	 */
	setOnToolsChanged(handler: (tools: CustomTool<TSchema, MCPToolDetails>[]) => void | Promise<void>): void {
		this.#onToolsChanged = handler;
	}

	/** Nothing is connected, connecting, or loading tools for `name`. */
	#isServerIdle(name: string): boolean {
		return !this.#connections.has(name) && !this.#pendingConnections.has(name) && !this.#pendingToolLoads.has(name);
	}

	/** Settle `name`'s status as `disconnected` unless another connect already owns it. */
	#emitDisconnectedIfIdle(name: string): void {
		if (this.#isServerIdle(name)) this.#emitConnectionStatus({ type: "disconnected", serverName: name });
	}

	/**
	 * Invoke the owner {@link setOnToolsChanged} handler, coalescing bursts.
	 * The returned promise settles once the handler has observed a tool set at
	 * least as new as the one current at call time; it rejects only when the
	 * last (newest) handler call failed.
	 */
	#notifyOwnerToolsChanged(): Promise<void> {
		if (!this.#onToolsChanged) return Promise.resolve();
		if (this.#ownerToolsRun) {
			this.#ownerToolsDirty = true;
			return this.#ownerToolsRun;
		}
		let settled = false;
		const run = (async () => {
			try {
				// A failed call must not swallow a call queued while it ran.
				let failure: unknown;
				let failed = false;
				do {
					this.#ownerToolsDirty = false;
					try {
						await this.#onToolsChanged?.(this.getTools());
						failed = false;
					} catch (error) {
						failure = error;
						failed = true;
					}
				} while (this.#ownerToolsDirty);
				if (failed) throw failure;
			} finally {
				settled = true;
				this.#ownerToolsRun = undefined;
			}
		})();
		// The first handler call starts synchronously above; a synchronous throw
		// settles the run before this line, so only publish it while pending.
		if (!settled) this.#ownerToolsRun = run;
		return run;
	}

	/**
	 * Set a callback to fire when any server's resources change.
	 */
	setOnResourcesChanged(handler: (serverName: string, uri: string) => void): void {
		this.#onResourcesChanged = handler;
	}

	/**
	 * Set a callback to fire when any server's prompts change.
	 */
	setOnPromptsChanged(handler: (serverName: string) => void): void {
		this.#onPromptsChanged = handler;
		// Fire immediately for servers that already have prompts loaded
		for (const [name, connection] of this.#connections) {
			if (connection.prompts?.length) {
				handler(name);
			}
		}
	}

	#subscribeAndTrack(name: string, connection: MCPServerConnection, uris: string[], notificationEpoch: number): void {
		void subscribeToResources(connection, uris)
			.then(() => {
				const action = resolveSubscriptionPostAction(
					this.#notificationsEnabled,
					this.#notificationsEpoch,
					notificationEpoch,
				);
				if (action === "rollback") {
					void unsubscribeFromResources(connection, uris).catch(error => {
						logger.debug("Failed to rollback stale MCP resource subscription", {
							path: `mcp:${name}`,
							error,
						});
					});
					return;
				}
				if (action === "ignore") {
					return;
				}
				this.#subscribedResources.set(name, new Set(uris));
			})
			.catch(error => {
				logger.debug("Failed to subscribe to MCP resources", { path: `mcp:${name}`, error });
			});
	}

	setNotificationsEnabled(enabled: boolean): void {
		const wasEnabled = this.#notificationsEnabled;
		this.#notificationsEnabled = enabled;
		if (enabled === wasEnabled) return;

		this.#notificationsEpoch += 1;
		const notificationEpoch = this.#notificationsEpoch;

		if (enabled) {
			// Subscribe to all connected servers that support it
			for (const [name, connection] of this.#connections) {
				if (connection.capabilities.resources?.subscribe && connection.resources) {
					const uris = connection.resources.map(r => r.uri);
					this.#subscribeAndTrack(name, connection, uris, notificationEpoch);
				}
			}
			return;
		}

		// Unsubscribe from all servers
		for (const [name, connection] of this.#connections) {
			const uris = this.#subscribedResources.get(name);
			if (uris && uris.size > 0) {
				void unsubscribeFromResources(connection, Array.from(uris)).catch(error => {
					logger.debug("Failed to unsubscribe MCP resources", { path: `mcp:${name}`, error });
				});
			}
		}
		this.#subscribedResources.clear();
	}

	/**
	 * Set the auth storage for resolving OAuth credentials.
	 */
	setAuthStorage(authStorage: AuthStorage): void {
		this.#authStorage = authStorage;
	}

	/**
	 * Set the callback used to complete OAuth after a tool-level auth challenge. `aroundWait` runs around the wait of
	 * each session whose call needs the sign-in shown, a subagent's included; it ends early for an interrupted call.
	 */
	setAuthHandler(handler: MCPAuthHandler | undefined, aroundWait?: WaitForUser): void {
		this.#authHandler = handler;
		this.#aroundSignInWait = aroundWait;
	}

	/**
	 * Discover and connect to all MCP servers from .mcp.json files.
	 * Returns tools and any connection errors.
	 */
	discoverAndConnect(options?: MCPDiscoverOptions): Promise<MCPLoadResult> {
		const discovery = this.#discoverAndConnect(options);
		this.#discoveryInFlight = discovery.catch(() => undefined);
		return discovery;
	}

	async #discoverAndConnect(options?: MCPDiscoverOptions): Promise<MCPLoadResult> {
		this.#discoverOptions = options ? { ...options } : undefined;
		let loadedConfigs: LoadMCPConfigsResult;
		try {
			loadedConfigs = await this.#discoverConfigs({
				enableProjectConfig: options?.enableProjectConfig,
				filterExa: options?.filterExa,
				filterBrowser: options?.filterBrowser,
				extensionRoots: options?.extensionRoots,
				builtinTransforms: options?.builtinTransforms,
				allowedServers: options?.allowedServers,
				settings: options?.settings,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#startupServers.add(".mcp.json");
			options?.onStatus?.({ type: "failed", serverName: ".mcp.json", error: message });
			this.#emitConnectionStatus({ type: "failed", serverName: ".mcp.json", error: message });
			throw error;
		}
		const { configs, exaApiKeys, sources } = loadedConfigs;
		const result = await this.connectServers(
			await this.#withMounts(configs),
			sources,
			options?.onStatus,
			options?.startupTimeoutMs,
			options?.startup,
		);
		result.exaApiKeys = exaApiKeys;
		return result;
	}

	/**
	 * `configs` plus every mount not connected now, so mounts outlive `/mcp reload`. A mount whose
	 * name the config now defines is dropped: the config entry wins.
	 */
	async #withMounts(configs: Record<string, MCPServerConfig>): Promise<Record<string, MCPServerConfig>> {
		if (this.#mounts.size === 0) return configs;
		const merged = { ...configs };
		for (const [name, mount] of this.#mounts) {
			if (name in configs) {
				logger.warn("MCP config now defines a mounted server; the config entry replaces the mount", {
					path: `mcp:${name}`,
				});
				await this.#forgetMount(name);
				continue;
			}
			merged[name] = mount.config;
		}
		return merged;
	}

	/**
	 * Load configs, hand any key a folded Exa server carried to native search, and remember
	 * which servers built-in transforms dropped. Every manager discovery — startup, reload, and
	 * the live project-config and browser-filter reconciles — goes through here, so no caller
	 * can fold an Exa server away and lose its key.
	 */
	async #discoverConfigs(options: LoadMCPConfigsOptions): Promise<LoadMCPConfigsResult> {
		// The session's own credentials, as the OAuth lookups below use them.
		const loaded = await this.loadConfigs(this.cwd, {
			...options,
			authStorage: this.#authStorage ?? undefined,
		});
		applyExaApiKeyEnv(loaded.exaApiKeys);
		this.#builtinDrops.clear();
		const dropped = loaded.dropped ?? {};
		for (const name in dropped) {
			const drop = dropped[name];
			if (drop) this.#builtinDrops.set(name, drop);
		}
		return loaded;
	}

	/**
	 * Reconcile browser-automation MCP servers with the built-in browser prelude.
	 * Calls are serialized so rapid setting toggles cannot reconnect a server
	 * after a newer enable has filtered it again.
	 */
	reconcileBrowserFilter(enabled: boolean): Promise<void> {
		const reconcile = this.#browserFilterMutationTail.then(() => this.#applyBrowserFilter(enabled));
		this.#browserFilterMutationTail = reconcile.catch(() => undefined);
		return reconcile;
	}

	/**
	 * Apply a live `mcp.enableProjectConfig` change: disconnect project-level
	 * servers when disabled (restoring any user-level server they shadowed), or
	 * connect them when enabled. Serialized with the browser-filter reconcile; a
	 * no-op before the first discovery, which reads the flag itself.
	 */
	reconcileProjectConfig(enabled: boolean): Promise<void> {
		const reconcile = this.#browserFilterMutationTail.then(() => this.#applyProjectConfig(enabled));
		this.#browserFilterMutationTail = reconcile.catch(() => undefined);
		return reconcile;
	}

	async #applyProjectConfig(enabled: boolean): Promise<void> {
		await this.#discoveryInFlight;
		const options = this.#discoverOptions;
		if (!options || (options.enableProjectConfig ?? true) === enabled) return;
		this.#discoverOptions = { ...options, enableProjectConfig: enabled };
		const loaded = await this.#discoverConfigs({
			enableProjectConfig: enabled,
			filterExa: options.filterExa,
			filterBrowser: options.filterBrowser,
			extensionRoots: options.extensionRoots,
			builtinTransforms: options.builtinTransforms,
			allowedServers: options.allowedServers,
			settings: options.settings,
		});
		// Every server whose resolution depends on the flag: project-level ones
		// known now, plus project-level ones the enabled load resolves.
		const affected = new Set<string>();
		for (const name of this.getAllServerNames()) {
			if (this.getSource(name)?.level === "project") affected.add(name);
		}
		for (const name in loaded.sources) {
			if (loaded.sources[name]?.level === "project") affected.add(name);
		}
		for (const name of this.#mounts.keys()) affected.delete(name);
		if (affected.size === 0) return;
		await Promise.all([...affected].map(name => this.disconnectServer(name)));
		const configs: Record<string, MCPServerConfig> = {};
		const sources: Record<string, SourceMeta> = {};
		let reconnect = false;
		for (const name of affected) {
			const config = loaded.configs[name];
			if (!config) continue;
			configs[name] = config;
			reconnect = true;
			const source = loaded.sources[name];
			if (source) sources[name] = source;
		}
		if (!reconnect) return;
		await this.connectServers(configs, sources, options.onStatus, options.startupTimeoutMs);
	}

	async #applyBrowserFilter(enabled: boolean): Promise<void> {
		const options = this.#discoverOptions;
		const loaded = await this.#discoverConfigs({
			enableProjectConfig: options?.enableProjectConfig,
			filterExa: options?.filterExa,
			filterBrowser: false,
			extensionRoots: options?.extensionRoots,
			builtinTransforms: options?.builtinTransforms,
			allowedServers: options?.allowedServers,
			settings: options?.settings,
		});
		const browserConfigs: Record<string, MCPServerConfig> = {};
		const browserSources: Record<string, SourceMeta> = {};
		for (const name in loaded.configs) {
			const config = loaded.configs[name];
			if (!config || this.#mounts.has(name) || !isBrowserMCPServer(name, config)) continue;
			browserConfigs[name] = config;
			const source = loaded.sources[name];
			if (source) browserSources[name] = source;
		}

		if (!enabled) {
			await this.connectServers(browserConfigs, browserSources, options?.onStatus, options?.startupTimeoutMs);
			this.#discoverOptions = { ...options, filterBrowser: false };
			return;
		}

		const names = new Set<string>();
		for (const name in browserConfigs) names.add(name);
		for (const [name, config] of this.#serverConfigs) {
			if (!this.#mounts.has(name) && isBrowserMCPServer(name, config)) names.add(name);
		}
		await Promise.all([...names].map(name => this.disconnectServer(name)));
		this.#discoverOptions = { ...options, filterBrowser: true };
	}

	/**
	 * Connect to specific MCP servers.
	 * Connections are made in parallel for faster startup.
	 *
	 * Incremental: tools for already-owned connections stay in {@link getTools}.
	 * Each newly resolved server is merged via {@link MCPManager.#replaceServerTools}.
	 * Interactive enable (`/mcp enable`, `/extensions`) can pass a single
	 * `{ [name]: config }` without wiping the rest of the registry.
	 * `startup` claims each connect it starts for the session's startup (see {@link MCPDiscoverOptions.startup}).
	 */
	async connectServers(
		configs: Record<string, MCPServerConfig>,
		sources: Record<string, SourceMeta>,
		onStatus?: (event: McpConnectionStatusEvent) => void,
		startupTimeoutMs?: number,
		startup?: boolean,
	): Promise<MCPLoadResult> {
		const notify = (event: McpConnectionStatusEvent) => {
			event = this.#withLoginWarning(event);
			onStatus?.(event);
			this.#emitConnectionStatus(event);
		};
		type ConnectionTask = {
			name: string;
			config: MCPServerConfig;
			tracked: TrackedPromise<ToolLoadResult>;
			toolsPromise: Promise<ToolLoadResult>;
			connectSignal: AbortSignal;
		};

		const errors = new Map<string, string>();
		const connectedServers = new Set<string>();
		const reportedErrors = new Set<string>();
		let allowBackgroundLogging = false;
		const statusServerNames: string[] = [];
		const validationFailures: Array<{ name: string; message: string }> = [];

		// Prepare connection tasks
		const connectionTasks: ConnectionTask[] = [];

		for (const [name, config] of Object.entries(configs)) {
			this.#startupServers.add(name);
			// Connecting a server by name (`/mcp enable`) ends its built-in drop.
			this.#builtinDrops.delete(name);
			if (sources[name]) {
				this.#sources.set(name, sources[name]);
				const existing = this.#connections.get(name);
				if (existing) {
					existing._source = sources[name];
				}
			}

			// Skip if already connected
			if (this.#connections.has(name)) {
				connectedServers.add(name);
				continue;
			}

			if (
				this.#pendingConnections.has(name) ||
				this.#pendingToolLoads.has(name) ||
				this.#pendingReconnections.has(name)
			) {
				continue;
			}

			statusServerNames.push(name);

			// Validate config
			const validationErrors = validateServerConfig(name, config);
			if (validationErrors.length > 0) {
				const message = validationErrors.join("; ");
				errors.set(name, message);
				validationFailures.push({ name, message });
				reportedErrors.add(name);
				continue;
			}

			// Save config early so reconnection works even if the initial connect times out.
			this.#serverConfigs.set(name, config);
			const connectionEpoch = this.#epoch;
			const scope = this.#beginConnect(name);
			const connectSignal = scope.signal;

			// Resolve auth config before connecting, but do so per-server in parallel.
			const connectionPromise = (async () => {
				const resolvedConfig = await this.#resolveConnectConfig(name, config, connectSignal);
				return this.#connect(name, config, resolvedConfig, scope);
			})().then(
				async connection => {
					// Store original config (without resolved tokens) to keep
					// cache keys stable and avoid leaking rotating credentials.
					connection.config = config;
					if (sources[name]) {
						connection._source = sources[name];
					}

					if (this.#epoch !== connectionEpoch || this.#pendingConnections.get(name) !== connectionPromise) {
						this.#detachConnection(name, connection);
						void disconnectServer(connection).catch(() => {});
						throw new Error(`Server "${name}" was disconnected during initial connection`);
					}

					this.#pendingConnections.delete(name);
					this.#connections.set(name, connection);
					this.#serverConfigs.set(name, config);

					this.#wireLink(name, connection);

					return connection;
				},
				error => {
					if (this.#pendingConnections.get(name) === connectionPromise) {
						this.#pendingConnections.delete(name);
					}
					throw error;
				},
			);
			this.#pendingConnections.set(name, connectionPromise);

			const toolsPromise = connectionPromise.then(async connection => {
				try {
					const serverTools = await listTools(connection);
					return { connection, serverTools };
				} catch (error) {
					// Detach and delete synchronously, then close in the background:
					// awaiting the close here would keep
					// toolsPromise pending past the startup race, so connectServers
					// would return with no error while #pendingToolLoads stayed set
					// and future connects for this server were skipped.
					this.#detachConnection(name, connection);
					void disconnectServer(connection).catch(() => {});
					throw error;
				}
			});
			this.#pendingToolLoads.set(name, toolsPromise);

			const tracked = trackPromise(toolsPromise);
			connectionTasks.push({ name, config, tracked, toolsPromise, connectSignal });

			// Only a connect started here is the startup's: a server already connected or connecting is not.
			const owned = startup ? {} : undefined;
			if (owned) this.#startupOwned.set(name, owned);
			const release = (): void => {
				if (owned && this.#startupOwned.get(name) === owned) this.#endStartup(name);
			};
			let retrying = false;
			let published = false;
			const startupUpdate = toolsPromise
				.then(async ({ connection, serverTools }) => {
					if (this.#pendingToolLoads.get(name) !== toolsPromise) return;
					this.#pendingToolLoads.delete(name);
					this.#publishServerTools(name, connection, serverTools);
					published = true;
					// The owner session holds the tools before anyone hears `connected`.
					try {
						await this.#notifyOwnerToolsChanged();
					} catch (error) {
						logger.warn("MCP owner tools-changed notification failed", { path: `mcp:${name}`, error });
					}
					try {
						notify({ type: "connected", serverName: name });
					} catch (error) {
						logger.warn("MCP connection status listener failed", { path: `mcp:${name}`, error });
					}
					void this.#loadServerResourcesAndPrompts(name, connection);
				})
				.catch(error => {
					if (published) return;
					// disconnectAll or disconnectServer aborted this connect: torn down, not failed.
					if (isAbortedHandshake(connectSignal, error) || this.#pendingToolLoads.get(name) !== toolsPromise) {
						if (this.#pendingToolLoads.get(name) === toolsPromise) {
							this.#pendingToolLoads.delete(name);
						}
						if (this.#isServerIdle(name)) notify({ type: "disconnected", serverName: name });
						return;
					}
					this.#pendingToolLoads.delete(name);
					const message = error instanceof Error ? error.message : String(error);
					notify(createMcpStartupFailure(name, message, sources[name]));
					if (allowBackgroundLogging && !reportedErrors.has(name)) {
						logger.error("MCP tool load failed", { path: `mcp:${name}`, error: message });
					}
					if (error instanceof MCPConnectionTimeoutError) {
						notify({ type: "reconnecting", serverName: name });
						const stopForwarding = onStatus
							? this.addConnectionStatusListener(event => {
									if (
										(event.type === "connected" ||
											event.type === "failed" ||
											event.type === "disconnected") &&
										event.serverName === name
									) {
										onStatus(event);
									}
								})
							: undefined;
						const retry = this.reconnectServer(name);
						// The retry fires the owner's refresh without awaiting it: the startup ends once that drains.
						retrying = true;
						void retry
							.then(
								() => this.#ownerToolsRun?.catch(() => {}),
								() => {},
							)
							.finally(release);
						if (stopForwarding) void retry.then(stopForwarding, stopForwarding);
						else void retry;
					}
				})
				.finally(() => {
					if (this.#startupUpdates.get(name) === startupUpdate) this.#startupUpdates.delete(name);
					if (!retrying) release();
				});
			this.#startupUpdates.set(name, startupUpdate);
		}

		// Notify about servers we're connecting to, including configs that fail fast.
		if (statusServerNames.length > 0) {
			notify({ type: "connecting", serverNames: statusServerNames });
			for (const { name, message } of validationFailures) {
				notify(createMcpStartupFailure(name, message, sources[name]));
			}
		}

		if (connectionTasks.length > 0) {
			const initialLoads = Promise.allSettled(connectionTasks.map(task => task.tracked.promise));
			const windowMs = resolveMCPStartupTimeoutMs(startupTimeoutMs);
			if (windowMs === 0) await initialLoads;
			else await Promise.race([initialLoads, Bun.sleep(windowMs)]);

			// Tasks still pending are left in flight: awaiting them would gate the
			// UI on the slowest server (issue #2100). The `startupUpdate` chain
			// above registers their tools and fires `#onToolsChanged` once the
			// connect finishes, or logs the failure after `allowBackgroundLogging`
			// flips below. A server the host already knows answers from its store
			// well inside the window; an unknown one has nothing to publish yet.
			for (const task of connectionTasks) {
				const { name } = task;
				if (task.tracked.status === "fulfilled") {
					const value = task.tracked.value;
					if (!value) continue;
					const { connection, serverTools } = value;
					connectedServers.add(name);
					// The startup update publishes them too; a disconnect in between already dropped the server.
					if (this.#connections.get(name) === connection) this.#publishServerTools(name, connection, serverTools);
				} else if (task.tracked.status === "rejected") {
					// disconnectAll aborted this handshake inside the startup window: torn down, not failed.
					if (isAbortedHandshake(task.connectSignal, task.tracked.reason)) continue;
					const message =
						task.tracked.reason instanceof Error ? task.tracked.reason.message : String(task.tracked.reason);
					errors.set(name, message);
					reportedErrors.add(name);
				}
			}
		}

		allowBackgroundLogging = true;

		return {
			tools: this.getTools(),
			errors,
			connectedServers: Array.from(connectedServers),
			exaApiKeys: [], // Will be populated by discoverAndConnect
		};
	}

	/**
	 * Ownership is matched via `mcpServerName`, never a `mcp__${name}_` name
	 * prefix: tool names are lossy-sanitized, so one server's sanitized name
	 * can prefix another's (`atlassian` vs `atlassian:atlassian`) and a name
	 * with sanitized characters never prefix-matches its own tools at all.
	 */
	#replaceServerTools(name: string, tools: CustomTool<TSchema, MCPToolDetails>[]): void {
		this.#tools = this.#tools.filter(t => t.mcpServerName !== name);
		this.#tools.push(...tools);
		if (this.#startupOwned.has(name)) for (const tool of tools) this.#startupTools.set(tool.name, name);
		// Stable sort by name so reconnect order does not perturb the array.
		// See `sortMCPToolsByName` for the cache-stability rationale.
		sortMCPToolsByName(this.#tools);
		const scoped = this.#scopedTools.get(name);
		if (scoped) {
			const present = new Set(tools.map(tool => tool.mcpToolName));
			for (const toolName of scoped.keys()) {
				if (!present.has(toolName)) scoped.delete(toolName);
			}
			if (scoped.size === 0) this.#scopedTools.delete(name);
		}
		this.#emitToolsChanged();
	}

	/**
	 * Observer for `name`'s tools. A call completes only after the tool refresh
	 * it provoked lands, then its session sees every tool the server now serves,
	 * if the open of its view the call started in still lasts.
	 */
	#observeToolCall(name: string): MCPToolCallObserver {
		return toolCallId => {
			const scope = this.#toolCallScopes.get(toolCallId) ?? OWNER_TOOL_SCOPE;
			const open = this.#toolScopes.get(scope);
			this.#inFlightToolCalls.set(name, (this.#inFlightToolCalls.get(name) ?? 0) + 1);
			return async () => {
				const remaining = (this.#inFlightToolCalls.get(name) ?? 1) - 1;
				if (remaining > 0) this.#inFlightToolCalls.set(name, remaining);
				else this.#inFlightToolCalls.delete(name);
				// A `list_changed` sent during the call already started this refresh.
				await this.#toolRefreshes.get(name)?.promise.catch(() => {});
				this.#grantServerTools(name, scope, open);
			};
		};
	}

	/**
	 * Let `scope` see every tool `name` serves; notify it when that changed its view. A call
	 * grants the owner's view, or its own view while `open`, the open the call started in, lasts:
	 * a view closed since, even one opened again under the same id, gets nothing.
	 */
	#grantServerTools(name: string, scope: MCPToolScope, open: number | undefined): void {
		const scoped = this.#scopedTools.get(name);
		if (!scoped) return;
		if (scope !== OWNER_TOOL_SCOPE && (open === undefined || this.#toolScopes.get(scope) !== open)) return;
		let granted = false;
		for (const { scopes } of scoped.values()) {
			if (scopes.has(scope)) continue;
			scopes.add(scope);
			granted = true;
		}
		if (!granted) return;
		this.#toolViewsRevision++;
		if (scope === OWNER_TOOL_SCOPE) {
			this.#notifyOwnerToolsChanged().catch(error => logger.debug("MCP tools-changed handler failed", { error }));
		} else {
			this.#emitToolsChanged();
		}
	}

	openToolScope(scope: MCPToolScope, seed: MCPToolScope | null = OWNER_TOOL_SCOPE): boolean {
		if (this.#toolScopes.has(scope)) return false;
		this.#toolScopes.set(scope, this.#nextToolScopeOpen++);
		if (seed === null) return true;
		for (const scoped of this.#scopedTools.values()) {
			for (const { scopes } of scoped.values()) {
				if (scopes.has(seed)) scopes.add(scope);
			}
		}
		return true;
	}

	closeToolScope(scope: MCPToolScope): MCPToolGrant[] {
		this.#toolScopes.delete(scope);
		const grants: MCPToolGrant[] = [];
		for (const [server, scoped] of this.#scopedTools) {
			// An entry left with no scope stays: the tool is then seen by no view, where an absent one is seen by all.
			for (const [tool, { id, scopes }] of scoped) {
				if (scopes.delete(scope)) grants.push({ server, tool, entry: id, issuer: this.#owner });
			}
		}
		if (grants.length > 0) this.#toolViewsRevision++;
		return grants;
	}

	grantToolScope(scope: MCPToolScope, tools: readonly MCPToolGrant[]): void {
		// Only the owner's view or one open now takes grants.
		if (scope !== OWNER_TOOL_SCOPE && !this.#toolScopes.has(scope)) return;
		let granted = false;
		for (const { server, tool, entry, issuer } of tools) {
			// Only a grant this manager issued: another manager numbers its entries from zero too.
			if (issuer !== this.#owner) continue;
			// Only onto the entry the grant was made on: a tool of that name added again since is another's.
			const mounted = this.#scopedTools.get(server)?.get(tool);
			if (mounted?.id !== entry || mounted.scopes.has(scope)) continue;
			mounted.scopes.add(scope);
			granted = true;
		}
		if (granted) this.#toolViewsRevision++;
	}

	trackToolCall(scope: MCPToolScope, toolCallId: string): () => void {
		this.#toolCallScopes.set(toolCallId, scope);
		return () => {
			if (this.#toolCallScopes.get(toolCallId) === scope) this.#toolCallScopes.delete(toolCallId);
		};
	}

	/** Tools in `tools` that `name` does not serve yet start visible to no scope, each a new entry with a new id. */
	#scopeAddedTools(name: string, tools: readonly CustomTool<TSchema, MCPToolDetails>[]): void {
		const previous = new Set(this.#tools.filter(tool => tool.mcpServerName === name).map(tool => tool.mcpToolName));
		const scoped = this.#scopedTools.get(name) ?? new Map<string, ScopedToolEntry>();
		for (const tool of tools) {
			if (tool.mcpToolName === undefined || previous.has(tool.mcpToolName)) continue;
			scoped.set(tool.mcpToolName, { id: this.#nextScopedToolEntry++, scopes: new Set() });
		}
		if (scoped.size > 0) this.#scopedTools.set(name, scoped);
	}

	#triggerNotificationRefresh(serverName: string, kind: "tools" | "resources" | "prompts"): Promise<void> {
		const refresh = (() => {
			switch (kind) {
				case "tools":
					return this.refreshServerTools(serverName);
				case "resources":
					return this.refreshServerResources(serverName);
				case "prompts":
					return this.refreshServerPrompts(serverName);
			}
		})();
		return refresh.catch(error => {
			logger.debug("Failed MCP notification refresh", { path: `mcp:${serverName}`, kind, error });
		});
	}
	async #handleServerNotification(serverName: string, method: string, params: unknown): Promise<void> {
		logger.debug("MCP notification received", { path: `mcp:${serverName}`, method });

		// Only trigger refresh if the connection is already stored — during the
		// initial connect handshake, notifications may arrive before
		// `#connections.set()` completes, and `refreshServer*` would no-op
		// anyway. Skipping the await in that case preserves arrival order
		// across concurrently-dispatched notifications (an awaited refresh,
		// even a no-op, yields a microtask that lets later frames overtake).
		const connectionKnown = this.#connections.has(serverName);
		let refreshPromise: Promise<void> | undefined;
		switch (method) {
			case MCPNotificationMethods.TOOLS_LIST_CHANGED:
				if (connectionKnown) {
					// A change announced during a call belongs to the sessions whose calls see it through.
					if (this.#inFlightToolCalls.has(serverName)) this.#callProvokedToolRefreshes.add(serverName);
					refreshPromise = this.#triggerNotificationRefresh(serverName, "tools");
				}
				break;
			case MCPNotificationMethods.RESOURCES_LIST_CHANGED:
				if (connectionKnown) refreshPromise = this.#triggerNotificationRefresh(serverName, "resources");
				break;
			case MCPNotificationMethods.RESOURCES_UPDATED: {
				const uri =
					params && typeof params === "object" && "uri" in params && typeof params.uri === "string"
						? params.uri
						: undefined;
				const subscribed = this.#subscribedResources.get(serverName);
				if (uri && subscribed?.has(uri)) {
					this.#onResourcesChanged?.(serverName, uri);
				}
				break;
			}
			case MCPNotificationMethods.PROMPTS_LIST_CHANGED:
				if (connectionKnown) refreshPromise = this.#triggerNotificationRefresh(serverName, "prompts");
				break;
			default:
				break;
		}

		// Await internal refresh so listeners see the manager's post-refresh
		// state (satisfies the documented "AFTER the manager's own handling"
		// contract on `addNotificationListener` — otherwise an extension acting
		// on `tools/list_changed` could hit stale `getTools()`).
		if (refreshPromise) {
			await refreshPromise;
		}

		// Buffer for late-attaching subscribers when no listener exists yet.
		if (this.#notificationListeners.size === 0) {
			this.#pendingNotifications.push({ server: serverName, method, params });
			if (this.#pendingNotifications.length > NOTIFICATION_BUFFER_CAP) {
				this.#pendingNotifications.shift();
			}
			return;
		}

		for (const listener of this.#notificationListeners) {
			try {
				listener(serverName, method, params);
			} catch (error) {
				logger.debug("MCP notification listener threw", {
					path: `mcp:${serverName}`,
					method,
					error,
				});
			}
		}
	}

	getTools(scope: MCPToolScope = OWNER_TOOL_SCOPE): CustomTool<TSchema, MCPToolDetails>[] {
		if (this.#scopedTools.size === 0) return this.#tools;
		return this.#tools.filter(tool => {
			const entry = this.#scopedTools.get(tool.mcpServerName ?? "")?.get(tool.mcpToolName ?? "");
			return entry === undefined || entry.scopes.has(scope);
		});
	}

	/**
	 * Whether `toolName` belongs to a server still in the session's startup connect (see
	 * {@link MCPDiscoverOptions.startup}): its first mount is no change to announce. Matched by the
	 * server that mounted the tool, never a name prefix; a tool removed since still names its server.
	 */
	isStartupMount(toolName: string): boolean {
		const server = this.#startupTools.get(toolName);
		return server !== undefined && this.#startupOwned.has(server);
	}

	/** End `name`'s startup claim and forget its tools. */
	#endStartup(name: string): void {
		this.#startupOwned.delete(name);
		for (const [tool, server] of this.#startupTools) if (server === name) this.#startupTools.delete(tool);
	}

	/**
	 * Wait for configured servers' initial tools (including timeout-triggered reconnects).
	 * Zero disables the barrier deadline; an unresponsive server can then wait indefinitely.
	 * Tool-change callbacks are drained before returning; callers should still refresh their
	 * session with the final tool snapshot before sending a prompt.
	 */
	async waitForStartup(timeoutMs: number): Promise<MCPStartupStatus> {
		const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
		for (;;) {
			const pending = [
				...this.#startupUpdates.values(),
				...this.#pendingReconnections.values(),
				...this.#pendingReloads.values(),
			];
			if (pending.length === 0 || Date.now() >= deadline) break;

			const { promise, resolve } = Promise.withResolvers<void>();
			const remaining = deadline - Date.now();
			const timer = remaining === Infinity ? undefined : setTimeout(resolve, Math.min(remaining, 2_147_483_647));
			try {
				await Promise.race([Promise.allSettled(pending), promise]);
			} finally {
				clearTimeout(timer);
			}
		}

		const status: MCPStartupStatus = { connected: [], pending: [], failed: [] };
		for (const name of this.#startupServers) {
			if (
				this.#startupUpdates.has(name) ||
				this.#pendingToolLoads.has(name) ||
				this.#pendingConnections.has(name) ||
				this.#pendingReconnections.has(name) ||
				this.#pendingReloads.has(name)
			) {
				status.pending.push(name);
			} else if (this.#ready.has(name) && this.#connections.get(name)?.transport.connected) {
				status.connected.push(name);
			} else {
				status.failed.push({
					name,
					error: this.#startupFailures.get(name) ?? "Connection closed before tools became available",
				});
			}
		}
		return status;
	}

	/**
	 * Get a specific connection.
	 */
	getConnection(name: string): MCPServerConnection | undefined {
		return this.#connections.get(name);
	}

	/**
	 * Connection status of a server: `connected` only while its link is
	 * attached to the host and its tools were loaded on that attachment,
	 * `connecting` while a connect, a reconnect, the link's own re-attach or
	 * the reload after it is in flight. A server whose link is detached or
	 * whose reload failed is `disconnected` even though its tools stay registered.
	 */
	getConnectionStatus(name: string): "connected" | "connecting" | "disconnected" {
		const link = this.#connections.get(name)?.transport;
		if (link?.connected && this.#ready.has(name)) return "connected";
		if (
			link?.reattaching ||
			this.#pendingConnections.has(name) ||
			this.#pendingToolLoads.has(name) ||
			this.#pendingReconnections.has(name) ||
			this.#pendingReloads.has(name)
		)
			return "connecting";
		return "disconnected";
	}

	/**
	 * Get the source metadata for a server.
	 */
	getSource(name: string): SourceMeta | undefined {
		return this.#sources.get(name) ?? this.#connections.get(name)?._source;
	}

	/**
	 * Servers the newest config load left unconnected because a built-in
	 * transform dropped them or their `platforms` omit this OS, by name. `/mcp list` and the extensions dashboard
	 * report them; connecting one by name removes it.
	 */
	getBuiltinDrops(): ReadonlyMap<string, MCPDroppedServer> {
		return this.#builtinDrops;
	}

	/**
	 * Get the preserved (pre-auth) config for a known server — whether currently
	 * connected or merely discovered (a connect was attempted but may have failed,
	 * e.g. an OAuth server that has not been authorized yet). Mirrors the
	 * reconnect lookup at {@link reconnectServer} so callers like `/mcp reauth`
	 * can recover a discovered server's config without re-reading config files.
	 */
	getServerConfig(name: string): MCPServerConfig | undefined {
		return this.#connections.get(name)?.config ?? this.#serverConfigs.get(name);
	}

	/**
	 * Replace a stored server definition in place — used when its credentials
	 * were refreshed outside the manager (e.g. `/mcp reauth` wrote a fresh
	 * url-keyed credential row and the next auth resolution must pick it up).
	 *
	 * Updates both the stored definition and any live connection's `config`
	 * ({@link reconnectServer} prefers the live connection's copy over the
	 * stored map).
	 *
	 * Returns the in-flight reconnection for the server, if one was pending:
	 * it captured the old definition and aborts on its next identity check.
	 * Callers that intend to reconnect must await it first, or
	 * {@link reconnectServer} merely joins the dying attempt instead of
	 * starting a fresh one against the new definition.
	 */
	updateServerConfig(name: string, config: MCPServerConfig): Promise<MCPServerConnection | null> | undefined {
		this.#serverConfigs.set(name, config);
		const connection = this.#connections.get(name);
		if (connection) connection.config = config;
		return this.#pendingReconnections.get(name);
	}

	/**
	 * Wait for a connection to complete (or fail).
	 */
	async waitForConnection(name: string): Promise<MCPServerConnection> {
		const connection = this.#connections.get(name);
		if (connection) return connection;
		const pending = this.#pendingConnections.get(name);
		if (pending) return pending;
		// If a reconnection is in flight, wait for it to complete
		const reconnecting = this.#pendingReconnections.get(name);
		if (reconnecting) {
			const result = await reconnecting;
			if (result) return result;
		}
		throw new Error(this.#describeNotConnected(name));
	}

	/** Why `name` has no connection and what happens next, for the failing call. */
	#describeNotConnected(name: string): string {
		const parts = [`MCP server not connected: ${name}`];
		const lastError = this.#lastConnectErrors.get(name);
		if (lastError) parts.push(`last connect error: ${lastError}`);
		if (!this.#serverConfigs.has(name)) parts.push("the server is not configured in this session");
		return parts.join("; ");
	}

	/**
	 * Wait for every in-flight connect, tool load, and reconnect to settle.
	 *
	 * One-shot callers (e.g. `omp read <mcp-resource>`) discover servers and read
	 * immediately; a server whose handshake outlasts the {@link connectServers}
	 * startup race is still tracked in {@link #pendingConnections} /
	 * {@link #pendingToolLoads} and therefore invisible to
	 * {@link getConnectedServers}. Awaiting the pending work lets those callers
	 * observe the final attached/failed state instead of racing mid-handshake.
	 * Rejections are swallowed — the caller re-reads state afterwards.
	 */
	async waitForPendingConnections(): Promise<void> {
		// A settling tool load can arm a reconnect (startup-timeout retry), so
		// drain in passes until no work remains. Bounded so a reconnect storm
		// cannot spin this forever.
		for (let pass = 0; pass < 8; pass++) {
			const pending: Promise<unknown>[] = [
				...this.#pendingConnections.values(),
				...this.#pendingToolLoads.values(),
				...this.#pendingReconnections.values(),
			];
			if (pending.length === 0) return;
			await Promise.allSettled(pending);
		}
	}

	/**
	 * Resolve auth and shell-command substitutions in config before connecting.
	 * Pass `oauth: false` to skip OAuth credential injection (used by reauth's
	 * unauthenticated probe, which must observe the server's bare 401).
	 */
	async prepareConfig(config: MCPServerConfig, options?: { oauth?: boolean }): Promise<MCPServerConfig> {
		return this.#resolveAuthConfig(config, options);
	}

	/**
	 * Get all connected server names.
	 */
	getConnectedServers(): string[] {
		return Array.from(this.#connections.keys());
	}

	/**
	 * Get all known server names (connected, connecting, discovered, or mounted).
	 */
	getAllServerNames(): string[] {
		return Array.from(
			new Set([
				...this.#sources.keys(),
				...this.#connections.keys(),
				...this.#pendingConnections.keys(),
				...this.#mounts.keys(),
			]),
		);
	}

	/** Whether `name` is a server this manager knows: configured, connected, connecting, or mounted. */
	#isKnown(name: string): boolean {
		return (
			this.#mounts.has(name) ||
			this.#sources.has(name) ||
			this.#serverConfigs.has(name) ||
			this.#connections.has(name) ||
			this.#pendingConnections.has(name)
		);
	}

	listServers(): MCPServerSummary[] {
		const names = new Set([...this.getAllServerNames(), ...this.#serverConfigs.keys()]);
		return [...names]
			.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
			.map(name => this.#summarize(name));
	}

	describeServer(name: string): MCPServerDetail | undefined {
		if (!this.#isKnown(name)) return undefined;
		const connection = this.#connections.get(name);
		const detail: MCPServerDetail = {
			...this.#summarize(name),
			resources: connection?.resources?.length ?? 0,
			resourceTemplates: connection?.resourceTemplates?.length ?? 0,
			prompts: connection?.prompts?.length ?? 0,
		};
		const runtime = this.#runtimes.get(name);
		if (runtime) detail.runtime = runtime;
		if (connection && connection.config.instructions !== false && connection.instructions) {
			detail.instructions = connection.instructions;
		}
		return detail;
	}

	#summarize(name: string): MCPServerSummary {
		const config = this.getServerConfig(name) ?? this.#mounts.get(name)?.config;
		const status = this.getConnectionStatus(name);
		const summary: MCPServerSummary = {
			name,
			origin: this.#mounts.has(name) ? "mounted" : "config",
			transport: config?.type ?? "stdio",
			status,
			// `#tools` is kept sorted by name.
			tools: this.#tools.filter(tool => tool.mcpServerName === name).map(tool => tool.name),
		};
		const error = status === "connected" ? undefined : this.#lastConnectErrors.get(name);
		if (error !== undefined) summary.error = error;
		return summary;
	}

	async mountServer(
		name: string,
		config: MCPServerConfig | undefined,
		options: MCPMountOptions = {},
	): Promise<MCPServerSummary> {
		const { replace = false, signal } = options;
		const nameError = validateServerName(name);
		if (nameError) throw new Error(nameError);
		signal?.throwIfAborted();
		const activate = config === undefined;
		this.#assertMountable(name, activate, replace);
		const resolved = config ?? (await this.#loadInactiveConfig(name));
		const configErrors = validateServerConfig(name, resolved);
		if (configErrors.length > 0) throw new Error(configErrors.join("; "));
		signal?.throwIfAborted();
		// The lookup awaited: a discovery or another mount may have claimed the name since.
		this.#assertMountable(name, activate, replace);

		const mount: MountedServer = { config: resolved };
		const replacing = this.#mounts.has(name);
		this.#mounts.set(name, mount);
		let dropping: Promise<void> | undefined;
		const drop = (): Promise<void> => {
			dropping ??= this.#mounts.get(name) === mount ? this.#forgetMount(name) : Promise.resolve();
			return dropping;
		};
		const onAbort = (): void => void drop();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (replacing) await this.#teardownServer(name);
			if (this.#mounts.get(name) !== mount) throw new Error(`MCP mount "${name}" was replaced while connecting`);
			signal?.throwIfAborted();
			if (activate) this.#builtinDrops.delete(name);
			await this.#connectMount(name, mount);
			signal?.throwIfAborted();
		} catch (error) {
			await drop();
			throw signal?.aborted ? signal.reason : error;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		return this.#summarize(name);
	}

	async unmountServer(name: string): Promise<void> {
		if (!this.#mounts.has(name)) {
			throw new Error(
				this.#isKnown(name)
					? `"${name}" is a configured MCP server, not a mount`
					: `MCP server "${name}" is not mounted`,
			);
		}
		await this.#forgetMount(name);
		await this.#ownerToolsRun?.catch(() => {});
	}

	async restartServer(name: string): Promise<MCPServerSummary> {
		if (!this.#isKnown(name)) throw new Error(`Unknown MCP server "${name}"`);
		// A mount outlives `disconnectAll`, which forgets the config a reconnect reads.
		const mount = this.#mounts.get(name);
		if (mount && !this.#serverConfigs.has(name)) this.#serverConfigs.set(name, mount.config);
		const connection = await this.reconnectServer(name, { manual: true });
		if (!connection) {
			const reason = this.#lastConnectErrors.get(name);
			throw new Error(`Failed to restart MCP server "${name}"${reason ? `: ${reason}` : ""}`);
		}
		await this.#ownerToolsRun?.catch(() => {});
		return this.#summarize(name);
	}

	/** Reject a mount of `name` that would shadow a configured server or, without `replace`, another mount. */
	#assertMountable(name: string, activate: boolean, replace: boolean): void {
		if (this.#mounts.has(name)) {
			if (!replace) throw new Error(`"${name}" is already mounted; replace it to swap its config`);
			return;
		}
		if (!this.#isKnown(name)) return;
		if (activate && this.getConnectionStatus(name) !== "disconnected") {
			throw new Error(`"${name}" is already connected`);
		}
		throw new Error(`"${name}" is a configured MCP server`);
	}

	/**
	 * Config of server `name` as discovery finds it while ignoring that it is inactive (`enabled: false`,
	 * user `disabledServers`, built-in drop), with the discovery's project-config opt-out. Writes nothing.
	 */
	async #loadInactiveConfig(name: string): Promise<MCPServerConfig> {
		const options = this.#discoverOptions;
		const loaded = await this.loadConfigs(this.cwd, {
			enableProjectConfig: options?.enableProjectConfig,
			filterExa: false,
			filterBrowser: false,
			extensionRoots: options?.extensionRoots,
			builtinTransforms: options?.builtinTransforms,
			allowedServers: options?.allowedServers,
			activate: name,
		});
		const config = loaded.configs[name];
		if (!config) throw new Error(`"${name}" is not a configured MCP server; give a command or URL to mount it`);
		return config;
	}

	/**
	 * Connect `mount` as `name` now, outside the startup window and without a background retry; settles
	 * once its tools are published and the owner's tools-changed handler has seen them.
	 */
	async #connectMount(name: string, mount: MountedServer): Promise<void> {
		this.#serverConfigs.set(name, mount.config);
		this.#emitConnectionStatus({ type: "connecting", serverNames: [name] });
		const attempt = this.#connectAndWireServer(name, mount.config, undefined, this.#epoch);
		// Registered as the server's reconnect: status reads `connecting`, and waiters join it.
		const pending = attempt.catch(() => null);
		this.#pendingReconnections.set(name, pending);
		try {
			await attempt;
		} catch (error) {
			const scope = this.#serverScopes.get(name);
			if (this.#mounts.get(name) === mount && !(scope && isAbortedHandshake(scope.signal, error))) {
				const message = error instanceof Error ? error.message : String(error);
				this.#emitConnectionStatus({ type: "failed", serverName: name, error: message });
			}
			throw error;
		} finally {
			if (this.#pendingReconnections.get(name) === pending) this.#pendingReconnections.delete(name);
		}
		this.#emitConnectionStatus({ type: "connected", serverName: name });
		// The connect started the owner's refresh without awaiting it.
		await this.#ownerToolsRun?.catch(() => {});
	}

	/** Forget mount `name` and tear its server down. */
	#forgetMount(name: string): Promise<void> {
		this.#mounts.delete(name);
		this.#lastConnectErrors.delete(name);
		return this.#teardownServer(name);
	}

	/**
	 * Drop a connection from the active map and detach its lifecycle hooks.
	 *
	 * Synchronous and identity-guarded: only removes the entry when it is still
	 * the connection registered under `name`, so a stale cleanup never evicts a
	 * newer connection for the same server. Detaching `onClose` first prevents
	 * the transport's own `close()` from re-arming reconnect.
	 */
	#detachConnection(name: string, connection: MCPServerConnection): void {
		connection.transport.onClose = undefined;
		if (this.#connections.get(name) === connection) {
			this.#connections.delete(name);
			this.#ready.delete(name);
		}
	}

	/**
	 * Detach a connection and await its transport close.
	 *
	 * Use only where blocking on the close is acceptable (owned disconnects,
	 * dispose). On reject-fast paths detach synchronously and close in the
	 * background so a slow `close()` cannot delay the
	 * rejection — see the `tools/list` failure handler in `connectServers`.
	 */
	async #discardConnection(name: string, connection: MCPServerConnection): Promise<void> {
		this.#detachConnection(name, connection);
		await disconnectServer(connection);
	}

	/**
	 * Disconnect from a specific server; a mounted one is forgotten too.
	 */
	disconnectServer(name: string): Promise<void> {
		if (this.#mounts.has(name)) return this.#forgetMount(name);
		return this.#teardownServer(name);
	}

	/** Disconnect `name` and drop everything known about its connection; a mount record stays. */
	async #teardownServer(name: string): Promise<void> {
		this.#startupServers.delete(name);
		this.#startupFailures.delete(name);
		this.#startupUpdates.delete(name);
		this.#endStartup(name);
		this.#pendingConnections.delete(name);
		this.#pendingToolLoads.delete(name);
		this.#pendingReconnections.delete(name);
		this.#sources.delete(name);
		this.#serverConfigs.delete(name);
		this.#pendingResourceRefresh.delete(name);
		this.#pendingReloads.delete(name);
		this.#ready.delete(name);
		// A connect still in flight holds a unit lease; nothing else would ever give it back.
		this.#serverScopes.get(name)?.controller.abort();
		this.#serverScopes.delete(name);
		this.#runtimes.delete(name);
		this.#unusableLogins.delete(name);
		this.#callProvokedToolRefreshes.delete(name);
		this.#scopedTools.delete(name);

		const connection = this.#connections.get(name);

		const subscribedUris = this.#subscribedResources.get(name);
		if (subscribedUris && subscribedUris.size > 0 && connection) {
			void unsubscribeFromResources(connection, Array.from(subscribedUris)).catch(() => {});
		}
		this.#subscribedResources.delete(name);

		if (connection) {
			await this.#discardConnection(name, connection);
		}

		// Remove tools from this server and notify consumers
		const hadTools = this.#tools.some(t => t.mcpServerName === name);
		this.#tools = this.#tools.filter(t => t.mcpServerName !== name);
		if (hadTools) {
			this.#emitToolsChanged();
			this.#notifyOwnerToolsChanged().catch(error => logger.debug("MCP tools-changed handler failed", { error }));
		}

		// Notify prompt consumers so stale commands are cleared
		if (connection?.prompts?.length) this.#onPromptsChanged?.(name);
	}

	/**
	 * Disconnect from all servers.
	 */
	async disconnectAll(): Promise<void> {
		// Invalidate any in-flight reconnection attempts that outlive this call.
		// They captured the old epoch; after increment they'll detect staleness.
		// Abort the connects still in flight too: a stalled one would otherwise
		// keep its unit lease until its own timeout, or forever.
		this.#epoch++;
		this.#connectAbort.abort();
		this.#connectAbort = new AbortController();
		const pendingConnections = new Map(this.#pendingConnections);
		const pendingToolLoads = new Map(this.#pendingToolLoads);
		const promises = Array.from(this.#connections, ([name, connection]) => this.#discardConnection(name, connection));
		await Promise.allSettled(promises);
		for (const [name, promise] of pendingConnections) {
			if (this.#pendingConnections.get(name) === promise) this.#pendingConnections.delete(name);
		}
		for (const [name, promise] of pendingToolLoads) {
			if (this.#pendingToolLoads.get(name) === promise) this.#pendingToolLoads.delete(name);
		}
		for (const name of new Set([...pendingConnections.keys(), ...pendingToolLoads.keys()])) {
			this.#emitDisconnectedIfIdle(name);
		}
		this.#startupUpdates.clear();
		this.#startupOwned.clear();
		this.#startupTools.clear();
		this.#startupServers.clear();
		this.#startupFailures.clear();
		this.#pendingReconnections.clear();
		this.#pendingResourceRefresh.clear();
		this.#sources.clear();
		this.#builtinDrops.clear();
		// The next connect (`/mcp reload` rediscovery) runs every `!command` again.
		for (const config of this.#serverConfigs.values()) invalidateCommandValues(config);
		this.#serverConfigs.clear();
		this.#callProvokedToolRefreshes.clear();
		this.#scopedTools.clear();
		const hadTools = this.#tools.length > 0;
		this.#tools = [];
		if (hadTools) this.#emitToolsChanged();
		this.#subscribedResources.clear();
		this.#runtimes.clear();
		this.#ready.clear();
		this.#serverScopes.clear();
		this.#pendingReloads.clear();
	}

	/**
	 * Reconnect to a server after a failure, or on request.
	 *
	 * A server that never connected is connected from scratch. A connected one
	 * keeps its link: auth is re-resolved, and when that names another server
	 * identity (a refreshed token, a moved working directory) or the link lost
	 * its attachment, the link attaches to the unit of the new one. Then the
	 * server is discovered again and its catalogs reloaded. Concurrent calls
	 * for the same server share one attempt. Returns the connection, or `null`
	 * when the reconnect failed or the server was disconnected meanwhile.
	 * @param options.manual - When `true` (`/mcp reconnect`), the host also
	 *   stops the upstream and forgets its crash history, so the next request
	 *   starts a fresh one; when the host itself is elsewhere by now
	 *   (`mcp.shared` was toggled) the link moves there instead. The link-loss
	 *   and tool-call retry paths MUST NOT set it: a modern upstream is shared
	 *   with other sessions.
	 * @param options.staleSession - The server lost the protocol session it
	 *   held for this manager. A handshake-era upstream is restarted so the
	 *   retry starts a new session.
	 */
	async reconnectServer(
		name: string,
		options?: MCPReconnectOptions & { manual?: boolean },
	): Promise<MCPServerConnection | null> {
		const pending = this.#pendingReconnections.get(name);
		if (pending) {
			this.#signInWaits.get(pending)?.add(options?.waitForUser, options?.signal);
			return pending;
		}
		const signIn = new SignInWait(this.#aroundSignInWait);
		signIn.add(options?.waitForUser, options?.signal);
		const attempt = this.#doReconnect(name, options ?? {}, signIn);
		this.#signInWaits.set(attempt, signIn);
		this.#pendingReconnections.set(name, attempt);
		try {
			return await attempt;
		} finally {
			if (this.#pendingReconnections.get(name) === attempt) this.#pendingReconnections.delete(name);
		}
	}

	async #doReconnect(
		name: string,
		options: MCPReconnectOptions & { manual?: boolean },
		signIn: SignInWait,
	): Promise<MCPServerConnection | null> {
		const connection = this.#connections.get(name);
		let config = connection?.config ?? this.#serverConfigs.get(name);
		const source = this.#sources.get(name) ?? connection?._source;
		if (!config) {
			this.#emitConnectionStatus({ type: "disconnected", serverName: name });
			return null;
		}

		const reconnectEpoch = this.#epoch;
		const initialConfig = config;

		if (options.authChallenge) {
			if (!this.#authHandler) {
				logger.error("MCP auth challenge cannot be handled; no auth handler is configured", {
					path: `mcp:${name}`,
				});
				if (!connection) {
					this.#emitConnectionStatus({ type: "failed", serverName: name, error: "No auth handler is configured" });
				}
				return null;
			}
			let refreshedConfig: MCPServerConfig | null | undefined;
			let authError: unknown;
			try {
				refreshedConfig = await this.#authHandler(name, options.authChallenge, signIn.run);
			} catch (error) {
				authError = error;
			}
			// A disconnect or config change during the auth flow owns this server now.
			if (this.#epoch !== reconnectEpoch || this.#serverConfigs.get(name) !== initialConfig) {
				this.#emitDisconnectedIfIdle(name);
				return null;
			}
			if (authError !== undefined) {
				logger.error("MCP auth challenge handling failed", { path: `mcp:${name}`, error: authError });
				if (!connection) {
					const error = authError instanceof Error ? authError.message : String(authError);
					this.#emitConnectionStatus({ type: "failed", serverName: name, error });
				}
				return null;
			}
			if (!refreshedConfig) {
				if (!connection) {
					this.#emitConnectionStatus({
						type: "failed",
						serverName: name,
						error: "Authentication cancelled or failed",
					});
				}
				return null;
			}
			config = refreshedConfig;
			this.#serverConfigs.set(name, config);
			if (connection) connection.config = config;
		}

		logger.debug("MCP reconnecting", { path: `mcp:${name}` });
		// A reconnect follows a lost or rejected connection; a cached `!command`
		// token may be what the server rejected, so mint fresh values once.
		invalidateCommandValues(config);

		this.#pendingConnections.delete(name);
		this.#pendingToolLoads.delete(name);
		try {
			let live: MCPServerConnection;
			if (connection) {
				await this.#relinkServer(name, connection, config, options);
				live = connection;
			} else {
				live = await this.#connectAndWireServer(name, config, source, reconnectEpoch);
			}
			logger.debug("MCP reconnected", { path: `mcp:${name}`, tools: live.tools?.length ?? 0 });
			this.#emitConnectionStatus({ type: "connected", serverName: name });
			return live;
		} catch (error) {
			if (this.#epoch !== reconnectEpoch || this.#serverConfigs.get(name) !== config) {
				logger.debug("MCP reconnect aborted after configuration changed", {
					path: `mcp:${name}`,
					storedEpoch: reconnectEpoch,
					currentEpoch: this.#epoch,
				});
				this.#emitDisconnectedIfIdle(name);
				return null;
			}
			// Stale tools stay registered so they remain selected: a later call
			// retries the reconnect, or the user runs /mcp reconnect <name>.
			const msg = error instanceof Error ? error.message : String(error);
			logger.error("MCP reconnect failed", { path: `mcp:${name}`, error: msg });
			this.#emitConnectionStatus({ type: "failed", serverName: name, error: msg });
			return null;
		}
	}

	/** Bring a connected server's link back in line with its config and the current host, then reload what the server offers. */
	async #relinkServer(
		name: string,
		connection: HostedMCPConnection,
		config: MCPServerConfig,
		options: MCPReconnectOptions & { manual?: boolean },
	): Promise<void> {
		this.#ready.delete(name);
		const signal = this.#serverScopes.get(name)?.signal ?? this.#connectAbort.signal;
		const link = connection.transport;
		const resolvedConfig = await this.#resolveConnectConfig(name, config, signal);
		// The config may have gained or lost refreshable credentials since the link was wired (`/mcp reauth`, or a
		// login another process stored, which only the poll in the resolution above makes visible).
		link.onAuthError = this.#authRefreshHook(name, config);
		const spec = buildServerSpec(resolvedConfig, this.cwd);
		const elsewhere =
			!link.connected ||
			mcpIdentity(spec) !== mcpIdentity(link.spec) ||
			(options.manual === true && (await link.hostMoved()));
		if (elsewhere) {
			await link.retarget(spec, signal);
		} else if (options.manual || (options.staleSession && link.status?.era === "legacy")) {
			await link.restart();
		}
		await this.#reloadServer(name, connection, signal);
	}

	/**
	 * Discover the server again and replace everything memoized from it: tools
	 * now, resources and prompts in the background through the returned
	 * `catalog`, which never rejects. The server is not ready while the tools
	 * reload, and stays so when it fails.
	 */
	async #reloadServer(
		name: string,
		connection: HostedMCPConnection,
		signal?: AbortSignal,
	): Promise<{ catalog: Promise<void> }> {
		this.#ready.delete(name);
		await discoverServer(connection, { signal });
		const serverTools = await listTools(connection, { signal });
		if (this.#connections.get(name) !== connection) return { catalog: Promise.resolve() };
		this.#publishServerTools(name, connection, serverTools);
		this.#notifyOwnerToolsChanged().catch(error => logger.debug("MCP tools-changed handler failed", { error }));
		// A listing begun before the reload describes what the server offered then.
		this.#pendingResourceRefresh.delete(name);
		return { catalog: this.#loadServerResourcesAndPrompts(name, connection) };
	}

	/** Register `serverTools` as what `name` offers on its current attachment; the server is ready from here. */
	#publishServerTools(name: string, connection: MCPServerConnection, serverTools: MCPToolDefinition[]): void {
		const reconnect: MCPReconnect = options => this.reconnectServer(name, options);
		this.#replaceServerTools(
			name,
			MCPTool.fromTools(connection, serverTools, reconnect, this.#observeToolCall(name)),
		);
		this.#ready.add(name);
	}

	/**
	 * Start a connect of `name`, ending the one it may still have: the scope's
	 * signal aborts with the server's own disconnect or the manager's.
	 */
	#beginConnect(name: string): ServerScope {
		this.#serverScopes.get(name)?.controller.abort();
		const controller = new AbortController();
		const scope = { controller, signal: AbortSignal.any([this.#connectAbort.signal, controller.signal]) };
		this.#serverScopes.set(name, scope);
		return scope;
	}

	/**
	 * Resolve `config` for a connect. A stored login that can no longer authorize a request does not stop the
	 * connect: the server is tried without credentials, since it may serve anonymous requests, and the login's
	 * failure is kept for the `connected` warning. A server that refuses the credential-less connect reaches the
	 * auth-error hook, whose forced refresh reports the login as needing renewal.
	 */
	async #resolveConnectConfig(name: string, config: MCPServerConfig, signal: AbortSignal): Promise<MCPServerConfig> {
		try {
			const resolved = await this.#resolveAuthConfig(config, { signal });
			this.#unusableLogins.delete(name);
			return resolved;
		} catch (error) {
			if (!(error instanceof MCPOAuthLoginRequiredError)) throw error;
			logger.warn("MCP OAuth login unusable; connecting without credentials", { path: `mcp:${name}`, error });
			this.#unusableLogins.set(name, error);
			return this.#resolveAuthConfig(config, { signal, oauth: false });
		}
	}

	/** Connect `name` through the host as this manager: its instance, its roots, its notification handling. */
	#connect(
		name: string,
		config: MCPServerConfig,
		resolvedConfig: MCPServerConfig,
		scope: ServerScope,
	): Promise<HostedMCPConnection> {
		return connectToServer(name, resolvedConfig, {
			signal: scope.signal,
			cwd: this.cwd,
			instance: this.#owner,
			idleMs: this.idleMs,
			access: this.hostAccess,
			roots: () => projectRoots(this.cwd),
			onNotification: (method, params) => {
				this.#handleServerNotification(name, method, params);
			},
			// A connect given up on may still attach and report; only the registered one speaks for the server.
			onStatus: status => {
				if (this.#serverScopes.get(name) === scope) this.#runtimes.set(name, status);
			},
			onReattach: change => this.#linkReattached(name, change),
			// From the first attach on: the era probe is where a stale token is refused first.
			onAuthError: this.#authRefreshHook(name, config),
		});
	}

	/**
	 * The link took a new attachment (the host was replaced, a credential
	 * refresh or a reconnect retargeted it): what the server offers may differ,
	 * so reload it, unless a reconnect in flight does. The returned promise
	 * settles with that reload and the catalog load it starts, which is what
	 * the link counts as the recovery: a listing refused on refreshed
	 * credentials ends it instead of refreshing them again.
	 */
	#linkReattached(name: string, change: HostLinkReattach): Promise<void> | undefined {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		// Subscriptions named resources of the old identity; the reload derives the new ones from its catalog.
		if (change.identityChanged) this.#subscribedResources.delete(name);
		const reconnecting = this.#pendingReconnections.get(name);
		if (reconnecting) {
			return reconnecting.then(
				() => undefined,
				() => undefined,
			);
		}
		logger.debug("MCP host link re-attached", { path: `mcp:${name}` });
		const signal = this.#serverScopes.get(name)?.signal ?? this.#connectAbort.signal;
		let catalog: Promise<void> = Promise.resolve();
		const reload: Promise<void> = this.#reloadServer(name, connection, signal)
			.then(
				loaded => {
					catalog = loaded.catalog;
					if (this.#ready.has(name)) this.#emitConnectionStatus({ type: "connected", serverName: name });
				},
				error => {
					if (signal.aborted || this.#connections.get(name) !== connection) return;
					const message = error instanceof Error ? error.message : String(error);
					logger.debug("Failed to reload MCP server after re-attach", { path: `mcp:${name}`, error: message });
					this.#emitConnectionStatus({ type: "failed", serverName: name, error: message });
				},
			)
			.finally(() => {
				if (this.#pendingReloads.get(name) === reload) this.#pendingReloads.delete(name);
			});
		this.#pendingReloads.set(name, reload);
		return reload.then(() => catalog);
	}

	/** Wire a stored connection's link: one reconnect when the link cannot re-attach by itself. */
	#wireLink(name: string, connection: HostedMCPConnection): void {
		connection.transport.onClose = () => {
			this.#ready.delete(name);
			if (this.#pendingReconnections.has(name)) return;
			logger.debug("MCP host link lost, triggering reconnect", { path: `mcp:${name}` });
			this.#emitConnectionStatus({ type: "reconnecting", serverName: name });
			void this.reconnectServer(name);
		};
	}

	/** Establish a new connection to a server, wire handlers, load tools. */
	async #connectAndWireServer(
		name: string,
		config: MCPServerConfig,
		source: SourceMeta | undefined,
		reconnectEpoch: number,
	): Promise<MCPServerConnection> {
		// Opened before resolving credentials: a disconnect during that wait must abort this connect too.
		const scope = this.#beginConnect(name);
		const resolvedConfig = await this.#resolveConnectConfig(name, config, scope.signal);
		const connection = await this.#connect(name, config, resolvedConfig, scope);

		connection.config = config;
		if (source) connection._source = source;

		// Bail out if the server was disconnected or the manager was reset
		// while we were connecting (e.g. /mcp reload called disconnectAll).
		if (this.#serverConfigs.get(name) !== config || this.#epoch !== reconnectEpoch) {
			this.#detachConnection(name, connection);
			void disconnectServer(connection).catch(() => {});
			throw new Error(`Server "${name}" was disconnected during reconnection`);
		}

		this.#connections.set(name, connection);
		this.#wireLink(name, connection);
		try {
			const serverTools = await listTools(connection, { signal: scope.signal });
			this.#publishServerTools(name, connection, serverTools);
			this.#notifyOwnerToolsChanged().catch(error => logger.debug("MCP tools-changed handler failed", { error }));
			void this.#loadServerResourcesAndPrompts(name, connection);
			return connection;
		} catch (error) {
			// Detach synchronously and close in the background so a slow close
			// cannot delay the rejection.
			this.#detachConnection(name, connection);
			void disconnectServer(connection).catch(() => {});
			throw error;
		}
	}

	/**
	 * Best-effort loading of resources, resource subscriptions, and prompts.
	 * Shared between initial connection and reconnection. A resource read that reached this fresh
	 * connection first may already have loaded its catalog; that load is current, so join it instead
	 * of blanking the catalog for a second listing.
	 */
	async #loadServerResourcesAndPrompts(name: string, connection: MCPServerConnection): Promise<void> {
		if (serverSupportsResources(connection.capabilities)) {
			try {
				await this.ensureServerResources(name);
			} catch (error) {
				logger.debug("Failed to load MCP resources", { path: `mcp:${name}`, error });
			}
		}

		if (serverSupportsPrompts(connection.capabilities)) {
			try {
				await this.refreshServerPrompts(name);
			} catch (error) {
				logger.debug("Failed to load MCP prompts", { path: `mcp:${name}`, error });
			}
		}
	}

	/**
	 * Refresh tools from a specific server.
	 *
	 * Single-flight per server: a refresh requested while one is running marks
	 * it dirty and shares its promise, so a `tools/list_changed` burst costs at
	 * most one in-flight plus one trailing `tools/list`.
	 */
	refreshServerTools(name: string): Promise<void> {
		const existing = this.#toolRefreshes.get(name);
		if (existing) {
			existing.dirty = true;
			return existing.promise;
		}
		if (!this.#connections.has(name)) return Promise.resolve();
		const entry = { dirty: false, promise: Promise.resolve() };
		entry.promise = (async () => {
			try {
				// A failed pass must not swallow a refresh queued while it ran.
				let failure: unknown;
				let failed = false;
				do {
					entry.dirty = false;
					try {
						await this.#refreshServerToolsOnce(name);
						failed = false;
					} catch (error) {
						failure = error;
						failed = true;
					}
				} while (entry.dirty);
				if (failed) throw failure;
			} finally {
				if (this.#toolRefreshes.get(name) === entry) this.#toolRefreshes.delete(name);
			}
		})();
		this.#toolRefreshes.set(name, entry);
		return entry.promise;
	}

	async #refreshServerToolsOnce(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection) return;

		// Clear cached tools
		connection.tools = undefined;

		// Claimed before the request: only a list requested after a call's notice
		// can hold the tools that call made the server add. A pass already in
		// flight leaves the flag to the re-run the notice queued.
		const callProvoked = this.#callProvokedToolRefreshes.delete(name);
		let serverTools: MCPToolDefinition[];
		try {
			serverTools = await listTools(connection);
		} catch (error) {
			if (callProvoked) this.#callProvokedToolRefreshes.add(name);
			throw error;
		}
		const reconnect: MCPReconnect = options => this.reconnectServer(name, options);
		const customTools = MCPTool.fromTools(connection, serverTools, reconnect, this.#observeToolCall(name));
		if (callProvoked) this.#scopeAddedTools(name, customTools);

		// Replace tools from this server
		this.#replaceServerTools(name, customTools);
		await this.#notifyOwnerToolsChanged();
	}

	/**
	 * Refresh tools from all servers.
	 */
	async refreshAllTools(): Promise<void> {
		const promises = Array.from(this.#connections.keys()).map(name => this.refreshServerTools(name));
		await Promise.allSettled(promises);
	}

	/**
	 * Refresh resources from a specific server.
	 */
	async refreshServerResources(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsResources(connection.capabilities)) return;

		const existing = this.#pendingResourceRefresh.get(name);
		if (existing && existing.connection === connection) return existing.promise;

		const doRefresh = async (): Promise<void> => {
			// Clear cached resources
			connection.resources = undefined;
			connection.resourceTemplates = undefined;

			// Reload. Template listing failures must not discard a successful
			// resources/list — let both settle, then continue without templates.
			const [resourcesResult, templatesResult] = await Promise.allSettled([
				listResources(connection),
				listResourceTemplates(connection),
			]);
			if (templatesResult.status === "rejected") {
				logger.debug("Failed to list MCP resource templates", {
					path: `mcp:${name}`,
					error: templatesResult.reason,
				});
			}
			if (resourcesResult.status === "rejected") throw resourcesResult.reason;
			const resources = resourcesResult.value;
			if (this.#notificationsEnabled && connection.capabilities.resources?.subscribe) {
				const newUris = new Set(resources.map(r => r.uri));
				const oldUris = this.#subscribedResources.get(name);
				const notificationEpoch = this.#notificationsEpoch;

				// Unsubscribe URIs that were removed
				if (oldUris) {
					const removed = [...oldUris].filter(uri => !newUris.has(uri));
					if (removed.length > 0) {
						try {
							await unsubscribeFromResources(connection, removed);
						} catch (error) {
							logger.debug("Failed to unsubscribe stale MCP resources", { path: `mcp:${name}`, error });
						}
					}
				}

				// Subscribe to the current set and update tracking atomically
				try {
					const allUris = [...newUris];
					await subscribeToResources(connection, allUris);
					const action = resolveSubscriptionPostAction(
						this.#notificationsEnabled,
						this.#notificationsEpoch,
						notificationEpoch,
					);
					if (action === "rollback") {
						await unsubscribeFromResources(connection, allUris).catch(error => {
							logger.debug("Failed to rollback stale MCP resource subscription", { path: `mcp:${name}`, error });
						});
						return;
					}
					if (action === "ignore") {
						return;
					}
					this.#subscribedResources.set(name, newUris);
				} catch (error) {
					logger.debug("Failed to re-subscribe to MCP resources", { path: `mcp:${name}`, error });
				}
			}
		};

		const promise = doRefresh()
			.then(() => {
				this.#emitCatalogChange({ serverName: name, kind: "resources" });
			})
			.finally(() => {
				const pending = this.#pendingResourceRefresh.get(name);
				if (pending?.promise === promise) {
					this.#pendingResourceRefresh.delete(name);
				}
			});
		this.#pendingResourceRefresh.set(name, { connection, promise });
		return promise;
	}

	/**
	 * Wait until a connected server's resource catalog has been loaded.
	 * Coalesces with initial loading and notification-driven refreshes: a refresh still in flight
	 * (its `resources/list` may have landed while templates are pending) is joined. A settled
	 * catalog whose `resources/list` succeeded keeps its concrete resources when the template
	 * listing failed transiently; only the templates are listed again, never the whole catalog,
	 * and that retry is the connection's pending refresh so concurrent callers share it.
	 */
	async ensureServerResources(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsResources(connection.capabilities)) return;
		const pending = this.#pendingResourceRefresh.get(name);
		if (pending?.connection === connection) return pending.promise;
		if (connection.resources === undefined) return this.refreshServerResources(name);
		if (connection.resourceTemplates !== undefined) return;
		const promise = listResourceTemplates(connection)
			.then(
				() => undefined,
				error => {
					logger.debug("Failed to list MCP resource templates", { path: `mcp:${name}`, error });
				},
			)
			.finally(() => {
				if (this.#pendingResourceRefresh.get(name)?.promise === promise) this.#pendingResourceRefresh.delete(name);
			});
		this.#pendingResourceRefresh.set(name, { connection, promise });
		return promise;
	}

	/**
	 * Refresh prompts from a specific server.
	 */
	async refreshServerPrompts(name: string): Promise<void> {
		const connection = this.#connections.get(name);
		if (!connection || !serverSupportsPrompts(connection.capabilities)) return;

		connection.prompts = undefined;
		await listPrompts(connection);

		this.#onPromptsChanged?.(name);
		this.#emitCatalogChange({ serverName: name, kind: "prompts" });
	}

	/**
	 * Get resources and templates for a specific server.
	 */
	getServerResources(name: string): { resources: MCPResource[]; templates: MCPResourceTemplate[] } | undefined {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return {
			resources: connection.resources ?? [],
			templates: connection.resourceTemplates ?? [],
		};
	}

	/**
	 * Read a specific resource from a server.
	 */
	async readServerResource(
		name: string,
		uri: string,
		options?: MCPInputRequestOptions,
	): Promise<MCPResourceReadResult | undefined> {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return readResource(connection, uri, options);
	}

	/**
	 * Get prompts for a specific server.
	 */
	getServerPrompts(name: string): MCPPrompt[] | undefined {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return connection.prompts ?? [];
	}

	/**
	 * Get a specific prompt from a server.
	 */
	async executePrompt(
		name: string,
		promptName: string,
		args?: Record<string, string>,
		options?: MCPInputRequestOptions,
	): Promise<MCPGetPromptResult | undefined> {
		const connection = this.#connections.get(name);
		if (!connection) return undefined;
		return getPrompt(connection, promptName, args, options);
	}

	/**
	 * Get server instructions allowed by config (for prompt injection and rebuild signatures),
	 * keyed by server name in sorted order. `#connections` follows connection order, which
	 * shifts with late connects and reconnects; sorting keeps the rendered
	 * "## MCP Server Instructions" section byte-stable so the provider prompt cache survives.
	 */
	getServerInstructions(): Map<string, string> {
		const instructions: [string, string][] = [];
		for (const [name, connection] of this.#connections) {
			if (connection.config.instructions !== false && connection.instructions) {
				instructions.push([name, connection.instructions]);
			}
		}
		instructions.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
		return new Map(instructions);
	}

	/**
	 * Get notification state for display.
	 */
	getNotificationState(): { enabled: boolean; subscriptions: Map<string, ReadonlySet<string>> } {
		return {
			enabled: this.#notificationsEnabled,
			subscriptions: this.#subscribedResources as Map<string, ReadonlySet<string>>,
		};
	}

	/**
	 * The upstream of `name` as the host last reported it: state, pid, how many
	 * sessions share it, how it last exited. Undefined before the first attach.
	 */
	getServerRuntime(name: string): McpUpstreamStatus | undefined {
		return this.#runtimes.get(name);
	}

	/**
	 * How a link of `config`'s server recovers from an HTTP/SSE 401/403: a
	 * managed OAuth credential is force-refreshed and `!command` headers run
	 * again, and the link retries on the server those headers name. Undefined
	 * for servers with neither, which keep the plain auth error.
	 */
	#authRefreshHook(name: string, config: MCPServerConfig): (() => Promise<Record<string, string> | null>) | undefined {
		if (config.type !== "http" && config.type !== "sse") return undefined;
		// A skipped login keeps the hook even once its row is cleared, so a refusal reports the login as needing renewal.
		if (
			commandValues(config).length === 0 &&
			!lookupMcpOAuthCredential(this.#authStorage, config) &&
			!this.#unusableLogins.has(name)
		) {
			return undefined;
		}
		return async () => {
			invalidateCommandValues(config);
			const refreshed = await this.#resolveAuthConfig(config, { forceRefresh: true });
			this.#unusableLogins.delete(name);
			return refreshed.type === "http" || refreshed.type === "sse" ? (refreshed.headers ?? null) : null;
		};
	}

	/**
	 * Resolve OAuth credentials and shell commands in config.
	 * `oauth: false` skips credential injection (reauth's unauthenticated probe);
	 * `forceRefresh` bypasses the expiry buffer (401/403 auth-error hook).
	 * @throws {MCPOAuthLoginRequiredError} when the server's stored login can no longer authorize a request.
	 */
	async #resolveAuthConfig(
		config: MCPServerConfig,
		opts?: { forceRefresh?: boolean; oauth?: boolean; signal?: AbortSignal },
	): Promise<MCPServerConfig> {
		const signal = opts?.signal;
		let resolved: MCPServerConfig = { ...config };

		const auth = config.auth;
		const mayHoldOAuthLogin = config.type === "http" || config.type === "sse" || auth?.type === "oauth";
		if (opts?.oauth !== false && mayHoldOAuthLogin && this.#authStorage) {
			// The pool holds what this process last read; a login another process stored since shows only after a poll.
			await this.#authStorage.credentials
				.poll()
				.catch(error => logger.debug("MCP credential poll failed", { error }));
		}
		const lookup: MCPOAuthCredentialLookup | undefined =
			opts?.oauth !== false ? lookupMcpOAuthCredential(this.#authStorage, config) : undefined;
		const authStorage = this.#authStorage;
		let credential: MCPStoredOAuthCredential | undefined;
		if (lookup && authStorage) {
			const { credentialId } = lookup;
			// Stop waiting on abort; a refresh already running finishes so a rotated token is stored, not lost.
			const refreshResult = await untilAborted(signal, () =>
				refreshStoredManagedMcpOAuthCredential(authStorage, credentialId, {
					serverUrl: config.type === "http" || config.type === "sse" ? config.url : undefined,
					auth,
					forceRefresh: opts?.forceRefresh,
					keepCredentialOnRefreshFailure: true,
					onRefreshFailure: refreshError => {
						logger.warn("MCP OAuth refresh failed, using existing token", {
							credentialId,
							error: refreshError,
						});
					},
				}),
			);
			if (refreshResult.removed) {
				logger.warn("MCP OAuth refresh failed definitively; cleared credential", { credentialId });
				throw new MCPOAuthLoginRequiredError({ reason: "refresh_rejected" });
			}
			credential = refreshResult.credential;
		}
		if (credential) {
			// Only a lifetime the token endpoint named is authoritative; a guessed or unrecorded one keeps the token sent.
			const blocker =
				credential.expires <= Date.now() && credential.expiresInferred === false
					? mcpOAuthRefreshBlocker(credential, auth)
					: undefined;
			if (blocker) {
				throw new MCPOAuthLoginRequiredError({
					reason: "expired_without_refresh",
					expires: credential.expires,
					missing: blocker,
				});
			}
			if (resolved.type === "http" || resolved.type === "sse") {
				// Client-generated authorization wins over any configured header
				// with the same case-insensitive name (Agent Plugins §7.2.1).
				const headers = { ...resolved.headers };
				setGeneratedHeader(headers, "Authorization", `Bearer ${credential.access}`);
				resolved = { ...resolved, headers };
			} else {
				resolved = {
					...resolved,
					env: {
						...resolved.env,
						OAUTH_ACCESS_TOKEN: credential.access,
					},
				};
			}
		} else if (
			opts?.oauth !== false &&
			authStorage &&
			(await untilAborted(signal, () => isMcpOAuthLoginRefreshRejected(authStorage, config, signal)))
		) {
			// No usable login, but the last one was refused on refresh (by this process on an earlier attempt, or by
			// another process while this one waited on it): a new login is due, not an anonymous connect.
			throw new MCPOAuthLoginRequiredError({ reason: "refresh_rejected" });
		}

		if (resolved.type !== "http" && resolved.type !== "sse") {
			// Literal env values (Agent Plugins §§4.1/9.2) are opaque package data:
			// no env-name lookup, no `!command` execution, no dropping empty values.
			if (resolved.env && resolved.envPolicy !== "literal") {
				// Null prototype: a `__proto__` env key must become an own
				// property, not mutate the prototype chain.
				const nextEnv: Record<string, string> = Object.create(null);
				const literalKeys = new Set(resolved.envLiteralKeys);
				for (const [key, value] of Object.entries(resolved.env)) {
					// Provider-expanded keys are final package data: keep them
					// verbatim (including empties) so they are never reinterpreted
					// as a bare env name or !command.
					if (literalKeys.has(key)) {
						nextEnv[key] = value;
						continue;
					}
					// A `!command` keeps running (shared, capped at 10 s); only this connect stops waiting.
					const resolvedValue = await untilAborted(signal, () => resolveConfigValue(value));
					if (resolvedValue) nextEnv[key] = resolvedValue;
				}
				resolved = { ...resolved, env: nextEnv };
			}
		} else {
			// Origin-locked servers (Agent Plugins §9.2) carry literal header
			// values: no placeholder or environment-variable expansion.
			if (resolved.headers && resolved.headerPolicy !== "origin-locked") {
				const nextHeaders: Record<string, string> = {};
				for (const [key, value] of Object.entries(resolved.headers)) {
					const resolvedValue = await untilAborted(signal, () => resolveConfigValue(value));
					if (resolvedValue) nextHeaders[key] = resolvedValue;
				}
				resolved = { ...resolved, headers: nextHeaders };
			}
		}

		return resolved;
	}
}

/**
 * Create an MCP manager and discover servers.
 * Convenience function for quick setup.
 */
export async function createMCPManager(
	cwd: string,
	options?: MCPDiscoverOptions,
): Promise<{
	manager: MCPManager;
	result: MCPLoadResult;
}> {
	const manager = new MCPManager(cwd);
	const result = await manager.discoverAndConnect(options);
	return { manager, result };
}
