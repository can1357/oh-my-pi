/** Handles /mcp subcommands for managing MCP servers. */
import { signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { errorMessage, getMCPConfigPath, getProjectDir } from "@oh-my-pi/pi-utils";
import { sanitizeMcpStatusText } from "../../mcp/startup-events";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { actionKey, formatKeyHint } from "../../ui/keys/hints";
import type { SourceMeta } from "../../capability/types";
import {
	analyzeAuthError,
	discoverOAuthEndpoints,
	fetchResourceMetadataScopes,
	loadAllMCPConfigs,
	MCPManager,
	OAuthIssuerMismatchError,
	reconnectMCPServers,
	resolveMcpServerForToggle,
	resolveMCPTransformContext,
} from "../../mcp";
import {
	findMcpServerForAuth,
	MCPOAuthCancelledError,
	persistMcpOAuthResult,
	probeMcpConnection,
	raceAbortSignal,
	reauthorizeMcpServer,
	runMcpOAuthFlow,
	stripMcpOAuthAuth,
	withTimeout,
	type McpOAuthFlowPresentation,
	type McpOAuthFlowRunOptions,
	type OAuthFlowResult,
} from "../../mcp/oauth-reauth";
import { connectToServer, disconnectServer, listTools } from "../../mcp/client";
import type { McpUpstreamStatus } from "../../mcp/host/contract";
import {
	addMCPServer,
	canSkipMcpServerToggle,
	readDisabledServers,
	readEnabledServers,
	readMCPConfigFile,
	removeMCPServer,
	setMcpServerEnabled,
	updateMCPServer,
	validateServerName,
} from "../../mcp/config-writer";
import {
	mcpOAuthCredentialIdsForServerUrl,
	removeManagedMcpOAuthCredential,
	removeManagedMcpOAuthCredentials,
} from "../../mcp/oauth-credentials";
import type {
	MCPAuthChallenge,
	MCPConfigFile,
	MCPHttpServerConfig,
	MCPServerConfig,
	MCPServerConnection,
	MCPSseServerConfig,
} from "../../mcp/types";
import { shortenPath } from "../../utils/render-utils";
import { copyToClipboard } from "../../utils/clipboard";
import { openPath } from "../../utils/open";
import { MCPAddWizard } from "../../ui/overlays/panels/mcp-add-wizard";
import { MCPAddWizardModel } from "../../ui/overlays/panels/mcp-add-wizard-model";
import { findNode } from "../../ui/node-tree";
import { reportTextView } from "./command-views";
import { parseNamedScopeArgs } from "../../slash-commands/helpers/parse";
import { parseCommandArgs } from "../../utils/command-args";
import type { InteractiveModeContext } from "../types";
import { groupBySource, readScopeFlag, type ScopeValue, showCommandMessage } from "./command-controller-shared";
import { mcpConnectingBlock, mcpNoteBlock, mcpOAuthBlock, mcpTestHintBlock } from "./mcp-blocks";
import { cfgMcpAllowedServers, cfgMcpEnableProjectConfig } from "../../mcp/settings";

const MCP_MANUAL_INPUT_PROVIDER_ID = "mcp";
const MCP_TEST_ESCAPE_GRACE_MS = 5_000;
/** Reason recorded on the OAuth flow's AbortController when the user hits Esc. */
const MCP_OAUTH_USER_CANCEL_REASON = "MCP OAuth flow cancelled by user";

type ConnectionState = "connected" | "connecting" | "disconnected";
type RemoteServerConfig = MCPHttpServerConfig | MCPSseServerConfig;

type MCPAddParsed = { scope: ScopeValue; initialName?: string; quickConfig?: MCPServerConfig; hasAuthToken?: boolean };

/** Host-side options every MCP OAuth flow shares (presentation, single-flight owner, Esc signal). */
type OAuthHostOptions = McpOAuthFlowPresentation &
	Pick<McpOAuthFlowRunOptions, "authStorage" | "flowOwner" | "pendingInput" | "onClaimed"> & { signal: AbortSignal };

/** One browser flow request; `abortSignal` is an extra cancellation source (wizards absorb Esc themselves). */
type OAuthFlowRequest = Omit<McpOAuthFlowRunOptions, keyof OAuthHostOptions> & { abortSignal?: AbortSignal };

type ErrorTips = ReadonlyArray<readonly [needles: string[], tip: string]>;

const TEST_ERROR_TIPS: ErrorTips = [
	[["ENOENT", "not found"], "Tip: Check that the command or URL is correct."],
	[["EACCES"], "Tip: Check file/command permissions."],
	[["ECONNREFUSED"], "Tip: Check that the server is running and the URL/port is correct."],
	[["timeout"], "Tip: The server may be slow or unresponsive. Try increasing the timeout."],
	[["401", "403"], "Tip: Check your authentication credentials."],
];

const LIST_STATUS: Record<ConnectionState, string> = {
	connected: " ● connected",
	connecting: " ◌ connecting",
	disconnected: " ○ not connected",
};

const fg = (color: string, text: string): string => currentTheme().fg(color, text);
const sym = (key: string): string => currentTheme().symbols.symbol(key);
const dimSuffix = (text: string | undefined): string => (text ? ` ${fg("dim", text)}` : "");

function appendReportSection(lines: string[], header: string, rows: string[]): void {
	lines.push(header);
	for (const row of rows) lines.push(row);
	lines.push("");
}

/** Connection state label colored success / muted / `disconnectedTone`. */
function stateLabel(state: ConnectionState, labels: Record<ConnectionState, string>, disconnectedTone = "warning") {
	return fg(state === "connected" ? "success" : state === "connecting" ? "muted" : disconnectedTone, labels[state]);
}

/** `\n\nTip: ...` for the first tip whose needle occurs in `message`, else "". */
function errorTip(message: string, tips: ErrorTips): string {
	const tip = tips.find(([needles]) => needles.some(needle => message.includes(needle)))?.[1];
	return tip ? `\n\n${tip}` : "";
}

/** Host-side state of a server for the `/mcp` list: upstream state, pid, and how many sessions share it. */
function describeServerRuntime(runtime: McpUpstreamStatus | undefined): string {
	if (!runtime) return "";
	const parts = [
		runtime.state === "running" && runtime.pid !== undefined ? `running, pid ${runtime.pid}` : runtime.state,
	];
	if (runtime.links > 1) parts.push(`shared by ${runtime.links} sessions`);
	return parts.join(", ");
}

/**
 * Sorted union of every known MCP server name: user and project config plus runtime-discovered servers.
 * `includeDisabledOnly` covers names only in `userConfig.disabledServers` (and built-in drops);
 * `includeDisabledConfigured` covers config entries with `enabled: false`. `preloaded` skips the config re-read.
 */
export async function collectMcpServerNames(
	ctx: InteractiveModeContext,
	preloaded?: { userConfig: MCPConfigFile; projectConfig: MCPConfigFile },
	includeDisabledOnly = true,
	includeDisabledConfigured = true,
): Promise<string[]> {
	let userConfig: MCPConfigFile;
	let projectConfig: MCPConfigFile;
	if (preloaded) {
		({ userConfig, projectConfig } = preloaded);
	} else {
		const cwd = getProjectDir();
		[userConfig, projectConfig] = await Promise.all([
			readMCPConfigFile(getMCPConfigPath("user", cwd)),
			readMCPConfigFile(getMCPConfigPath("project", cwd)),
		]);
	}

	const names = new Set<string>(includeDisabledOnly ? (userConfig.disabledServers ?? []) : []);
	for (const config of [userConfig, projectConfig]) {
		const servers = config.mcpServers ?? {};
		for (const name in servers) {
			const server = servers[name];
			if (server && (includeDisabledConfigured || server.enabled !== false)) names.add(name);
		}
	}
	if (ctx.mcpManager) {
		for (const name of ctx.mcpManager.getAllServerNames()) names.add(name);
		// Dropped by a built-in transform: not running, so only what accepts a disabled server can act on them.
		if (includeDisabledOnly) {
			for (const name of ctx.mcpManager.getBuiltinDrops().keys()) names.add(name);
		}
	}
	return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export class MCPCommandController {
	readonly #ctx: InteractiveModeContext;

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
	}

	/** Handle /mcp command and route to subcommands. */
	async handle(text: string): Promise<void> {
		const parts = parseCommandArgs(text.trim());
		const subcommand = parts[1]?.toLowerCase();
		const serverName = parts.slice(2).join(" ") || undefined;
		if (!subcommand || subcommand === "help") return this.#showHelp();

		const named: Record<string, (name: string) => Promise<unknown>> = {
			test: name => this.#handleTest(name),
			reauth: name => this.#handleReauth(name),
			unauth: name => this.#reportFailure("Failed to clear auth", this.#handleUnauth(name)),
			enable: name => this.#reportFailure("Failed to enable server", this.#handleSetEnabled(name, true)),
			disable: name => this.#reportFailure("Failed to disable server", this.#handleSetEnabled(name, false)),
			reconnect: name => this.#reportFailure(`Failed to reconnect to "${name}"`, this.#handleReconnect(name)),
		};
		// Own-property checks: the subcommand is user input and must not hit Object.prototype members.
		if (Object.hasOwn(named, subcommand)) {
			if (serverName) await named[subcommand](serverName);
			else this.#ctx.showError(`Server name required. Usage: /mcp ${subcommand} <name>`);
			return;
		}

		const plain: Record<string, () => unknown> = {
			add: () => this.#handleAdd(text),
			list: () => this.#reportFailure("Failed to list servers", this.#handleList()),
			remove: () => this.#reportFailure("Failed to remove server", this.#handleRemove(text)),
			rm: () => this.#reportFailure("Failed to remove server", this.#handleRemove(text)),
			resources: () => this.#handleResources(),
			prompts: () => this.#handlePrompts(),
			notifications: () => this.#handleNotifications(),
			reload: () => this.#reportFailure("Failed to reload MCP", this.#handleReload()),
		};
		if (Object.hasOwn(plain, subcommand)) await plain[subcommand]();
		else this.#ctx.showError(`Unknown subcommand: ${subcommand}. Type /mcp help for usage.`);
	}

	async #reportFailure(failure: string, work: Promise<void>): Promise<void> {
		try {
			await work;
		} catch (error) {
			this.#ctx.showError(`${failure}: ${errorMessage(error)}`);
		}
	}

	#showHelp(): void {
		const helpText = [
			"Manage Model Context Protocol (MCP) servers for external tool integrations.",
			"",
			fg("accent", "Commands:"),
			"  /mcp add              Add a new MCP server (interactive wizard)",
			"  /mcp add <name> [--scope project|user] [--url <url> --transport http|sse] [--token <token>] [-- <command...>]",
			"  /mcp list             List all configured MCP servers",
			"  /mcp remove <name> [--scope project|user]    Remove an MCP server (default: project)",
			"  /mcp test <name>      Test connection to an MCP server",
			"  /mcp reauth <name>    Reauthorize OAuth for an MCP server",
			"  /mcp unauth <name>    Remove OAuth auth from an MCP server",
			"  /mcp enable <name>    Enable an MCP server",
			"  /mcp disable <name>   Disable an MCP server",
			"  /mcp reconnect <name> Reconnect to a specific MCP server",
			"  /mcp reload           Force reload and rediscover MCP runtime tools",
			"  /mcp resources        List available resources from connected servers",
			"  /mcp prompts          List available prompts from connected servers",
			"  /mcp notifications    Show notification capabilities and subscription state",
			"  /mcp help             Show this help message",
			"",
		].join("\n");
		this.#showReport("MCP Server Management", helpText);
	}

	#parseAddCommand(text: string): MCPAddParsed | string {
		const tokens = parseCommandArgs(text.match(/^\/mcp\s+add\b\s*(.*)$/i)?.[1]?.trim() ?? "");
		let scope: ScopeValue = "project";
		let url: string | undefined;
		let transport: "http" | "sse" = "http";
		let authToken: string | undefined;
		let command: string[] = [];

		const first = tokens[0];
		const name = first !== undefined && !first.startsWith("-") ? first : undefined;
		for (let i = name === undefined ? 0 : 1; i < tokens.length; i += 2) {
			const flag = tokens[i];
			const value = tokens[i + 1];
			if (flag === "--") {
				command = tokens.slice(i + 1);
				break;
			}
			switch (flag) {
				case "--scope": {
					const r = readScopeFlag(value);
					if (!r.ok) return r.error;
					scope = r.scope;
					break;
				}
				case "--url":
					if (!value) return "Missing value for --url.";
					url = value;
					break;
				case "--transport":
					if (value !== "http" && value !== "sse") return "Invalid --transport value. Use http or sse.";
					transport = value;
					break;
				case "--token":
					if (!value) return "Missing value for --token.";
					authToken = value;
					break;
				default:
					return `Unknown option: ${flag}`;
			}
		}

		if (!url && command.length === 0) return { scope, initialName: name };
		if (!name) return "Server name required for quick add. Usage: /mcp add <name> ...";
		if (url && command.length > 0) return "Use either --url or -- <command...>, not both.";
		if (authToken && !url) return "--token requires --url (HTTP/SSE transport).";
		if (!url) {
			const [cmd, ...args] = command;
			return {
				scope,
				initialName: name,
				quickConfig: { type: "stdio", command: cmd, args: args.length > 0 ? args : undefined },
			};
		}
		return {
			scope,
			initialName: name,
			quickConfig: {
				type: transport,
				url: /^https?:\/\//i.test(url) ? url : `https://${url}`,
				headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
			},
			hasAuthToken: Boolean(authToken),
		};
	}

	/** /mcp add: quick-add from args, otherwise the interactive wizard. */
	async #handleAdd(text: string): Promise<void> {
		const parsed = this.#parseAddCommand(text);
		if (typeof parsed === "string") {
			this.#ctx.showError(parsed);
			return;
		}
		const { initialName, quickConfig, scope } = parsed;
		if (quickConfig && initialName) {
			// URL quick-add performs auth detection and OAuth like the wizard; command quick-add skips it.
			const config =
				quickConfig.type === "http" || quickConfig.type === "sse"
					? await this.#authorizeQuickAdd(initialName, quickConfig, parsed.hasAuthToken)
					: quickConfig;
			if (config) await this.#handleWizardComplete(initialName, config, scope);
			return;
		}

		const model = new MCPAddWizardModel(
			{ validateServerName, analyzeAuthError, discoverOAuthEndpoints, fetchResourceMetadataScopes },
			{
				onComplete: (name, config, scope) => {
					wizard.close();
					void this.#handleWizardComplete(name, config, scope);
				},
				onCancel: () => {
					wizard.close();
					this.#handleWizardCancel();
				},
				onOAuth: (authUrl, tokenUrl, clientId, clientSecret, scopes, options) =>
					this.#handleOAuthFlow({ authUrl, tokenUrl, clientId, clientSecret, scopes, ...options }),
				onTestConnection: config => this.#handleTestConnection(config),
			},
			{ theme: currentTheme },
			{ initialName },
		);
		// The wizard takes the composer's place until it completes or is cancelled.
		this.#ctx.closeLinkBrowser();
		const wizard = this.#ctx.showEditorAreaDialog(() => MCPAddWizard({ model }), {
			focus: root => findNode(root, node => node.kind === "picker" || node.kind === "list") ?? root,
		});
	}

	/** Probe a quick-added remote server and run OAuth when it demands auth; undefined when the add must stop. */
	async #authorizeQuickAdd(
		name: string,
		config: RemoteServerConfig,
		hasAuthToken: boolean | undefined,
	): Promise<MCPServerConfig | undefined> {
		try {
			await this.#handleTestConnection(config);
			return config;
		} catch (error) {
			if (hasAuthToken) {
				this.#ctx.showError(`Authentication failed for "${name}": ${errorMessage(error)}`);
				return;
			}
			const authResult = analyzeAuthError(error as Error, config.url);
			if (!authResult.requiresAuth) return config;

			let oauth = authResult.authType === "oauth" ? (authResult.oauth ?? null) : null;
			if (!oauth && config.url) {
				try {
					oauth = await discoverOAuthEndpoints(
						config.url,
						authResult.authServerUrl,
						authResult.resourceMetadataUrl,
						{
							protectedScopes: authResult.scopes,
						},
					);
				} catch (discoveryError) {
					// Name a misconfigured advertised server; other failures fall through below.
					if (discoveryError instanceof OAuthIssuerMismatchError) {
						this.#ctx.showError(`Authentication required for "${name}": ${discoveryError.message}`);
						return;
					}
				}
			}
			if (oauth && !oauth.scopes && authResult.resourceMetadataUrl) {
				// JSON-error-body path skips `discoverOAuthEndpoints`; fetch the advertised scopes.
				const scopes = await fetchResourceMetadataScopes(authResult.resourceMetadataUrl);
				if (scopes) oauth = { ...oauth, scopes };
			}
			if (!oauth) {
				this.#ctx.showError(
					`Authentication required for "${name}", but OAuth endpoints could not be discovered. ` +
						`Use /mcp add ${name} (wizard) or configure auth manually.`,
				);
				return;
			}

			try {
				const resource = oauth.resource ?? config.url;
				const stripSameOriginResource = !oauth.resource;
				const result = await this.#handleOAuthFlow({
					authUrl: oauth.authorizationUrl,
					tokenUrl: oauth.tokenUrl,
					clientId: oauth.clientId ?? config.oauth?.clientId ?? "",
					clientSecret: config.oauth?.clientSecret ?? "",
					scopes: config.oauth?.scope?.trim() || oauth.scopes || "",
					callbackPort: config.oauth?.callbackPort,
					callbackPath: config.oauth?.callbackPath,
					redirectUri: config.oauth?.redirectUri,
					prompt: config.oauth?.prompt,
					registrationUrl: oauth.registrationUrl,
					issuerUrl: oauth.issuerUrl,
					serverUrl: config.url,
					resource,
					stripSameOriginResource,
				});
				return persistMcpOAuthResult(config, result, {
					tokenUrl: oauth.tokenUrl,
					resource,
					stripSameOriginResource,
					clientId: oauth.clientId,
					userClientSecret: config.oauth?.clientSecret,
				});
			} catch (oauthError) {
				if (oauthError instanceof MCPOAuthCancelledError) {
					this.#ctx.showStatus(`Add cancelled for "${name}"`);
				} else {
					this.#ctx.showError(`OAuth flow failed for "${name}": ${errorMessage(oauthError)}`);
				}
			}
		}
	}

	/** OAuth browser flow for the add wizard and quick add (shared engine `runMcpOAuthFlow`). */
	#handleOAuthFlow({ abortSignal, ...request }: OAuthFlowRequest): Promise<OAuthFlowResult> {
		return this.#runOAuth(host =>
			runMcpOAuthFlow({
				...request,
				...host,
				signal: abortSignal ? AbortSignal.any([host.signal, abortSignal]) : host.signal,
			}),
		);
	}

	/**
	 * Run an MCP OAuth flow with the TUI presentation, the session single-flight owner, and the composer Esc hook.
	 *
	 * Esc is claimed when the flow's single-flight claim resolves (`onClaimed`), not when it starts: a flow
	 * superseded while queued holds nothing. Claims stack newest first, so overlapping flows unwind in any order
	 * and the key returns to its default once the last settles. A wizard holding the keys absorbs Esc itself.
	 */
	async #runOAuth<T>(run: (host: OAuthHostOptions) => Promise<T>): Promise<T> {
		const ctx = this.#ctx;
		const manualInput = ctx.oauthManualInput;
		const escape = new AbortController();
		let releaseEscape: (() => void) | undefined;
		let manualInputClaim: { promise: Promise<string>; clear: (reason?: string) => void } | undefined;
		let manualInputReleased = false;
		// Idempotent: the engine releases the manual claim in its `finally` (before the single-flight release, so a
		// superseding flow observes no pending manual input), and this method's `finally` calls it again.
		const releaseManualInput = (): void => {
			if (manualInputReleased) return;
			manualInputReleased = true;
			manualInputClaim?.clear("Manual MCP OAuth input cleared");
		};
		try {
			return await run({
				authStorage: ctx.session.modelRegistry.authStorage,
				signal: escape.signal,
				// Session-scoped owner: MCP flows supersede (and are superseded by) the add wizard and provider logins.
				flowOwner: manualInput,
				pendingInput: () =>
					manualInput.hasPending() ? (manualInput.pendingProviderId ?? "another provider") : undefined,
				onClaimed: () => {
					releaseEscape ??= ctx.interceptInput(event => {
						if (event.type !== "key" || ctx.shell.focused() !== ctx.composer.field) return false;
						if (!ctx.keybindings.matches(event.key, "app.interrupt")) return false;
						escape.abort(MCP_OAUTH_USER_CANCEL_REASON);
						return true;
					});
				},
				onAuth: info => {
					// `openPath` is best-effort and never throws, so the copy-URL fallback always shows.
					openPath(info.url);
					// Stage the full URL via OSC 52: it reaches the user's local clipboard even over SSH.
					void copyToClipboard(info.url).catch(() => {});
					const interruptKey = actionKey("app.interrupt", ctx.keybindings);
					ctx.present(() => mcpOAuthBlock({ url: info.url, launchUrl: info.launchUrl, interruptKey }));
				},
				onProgress: message => {
					ctx.present(() => mcpNoteBlock("muted", message));
				},
				onFlowComplete: () => {
					ctx.present(() => mcpNoteBlock("success", "✓ Authorization completed in browser."));
				},
				onManualCodeInput: signal => {
					if (manualInputClaim) return manualInputClaim.promise;
					const pendingInput = manualInput.tryClaimInput(MCP_MANUAL_INPUT_PROVIDER_ID);
					if (!pendingInput) {
						const pendingProvider = manualInput.pendingProviderId ?? "another provider";
						throw new Error(
							`OAuth login already in progress for ${pendingProvider}. Complete or cancel it before starting MCP OAuth.`,
						);
					}
					const onAbort = () => pendingInput.clear("Manual MCP OAuth input cancelled");
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					const claim = {
						clear: pendingInput.clear,
						promise: pendingInput.promise.finally(() => {
							signal?.removeEventListener("abort", onAbort);
							if (manualInputClaim === claim) manualInputClaim = undefined;
						}),
					};
					manualInputClaim = claim;
					return claim.promise;
				},
				releaseManualInput,
			});
		} finally {
			releaseEscape?.();
			releaseManualInput();
		}
	}

	/** Test connection to an MCP server; throws when it fails (used for auth detection). */
	async #handleTestConnection(config: MCPServerConfig): Promise<void> {
		await probeMcpConnection(config, {
			authStorage: this.#ctx.session.modelRegistry.authStorage,
			mcpManager: this.#ctx.mcpManager,
		});
	}

	#findServer(name: string) {
		return findMcpServerForAuth(name, getProjectDir(), this.#ctx.mcpManager, {
			enableProjectConfig: cfgMcpEnableProjectConfig.get(this.#ctx.settings),
		});
	}

	async #waitForServerConnectionWithAnimation(
		name: string,
		suppressDisconnectedWarning = false,
	): Promise<ConnectionState> {
		const manager = this.#ctx.mcpManager;
		if (!manager) return "disconnected";

		const safeName = sanitizeMcpStatusText(name, TRUNCATE_LENGTHS.SHORT);
		const status = signal<string | undefined>(undefined);
		const block = this.#ctx.present(() => mcpConnectingBlock(safeName, status), { live: true });
		try {
			try {
				await withTimeout(manager.waitForConnection(name), 10_000, "Connection still pending");
			} catch {
				// Timeouts and errors fall through to the status check.
			}
			const state = manager.getConnectionStatus(name);
			if (state === "connected") {
				// Connection may complete after initial reload; rebind runtime MCP tools now.
				try {
					await this.#ctx.session.refreshMCPTools(manager.getTools());
					status.set(fg("success", `${sym("status.enabled")} Connected to "${safeName}"`));
				} catch (error) {
					const safeError = sanitizeMcpStatusText(errorMessage(error), TRUNCATE_LENGTHS.CONTENT);
					status.set(
						fg(
							"error",
							`${sym("status.error")} Connected to "${safeName}", but failed to refresh tools: ${safeError}`,
						),
					);
					throw error;
				}
			} else if (state === "connecting") {
				status.set(fg("muted", `◌ "${safeName}" is still connecting...`));
			} else if (suppressDisconnectedWarning) {
				status.set(fg("muted", `◌ Connection check complete for "${safeName}"`));
			} else {
				status.set(fg("warning", `${sym("status.warning")} Could not connect to "${safeName}" yet`));
			}
			return state;
		} catch (error) {
			if (status.peek() === undefined) {
				const safeError = sanitizeMcpStatusText(errorMessage(error), TRUNCATE_LENGTHS.CONTENT);
				status.set(fg("error", `${sym("status.error")} Failed to connect to "${safeName}": ${safeError}`));
			}
			throw error;
		} finally {
			this.#ctx.shell.transcript.settle(block);
		}
	}

	async #syncManagerConnection(name: string, config: MCPServerConfig): Promise<void> {
		const manager = this.#ctx.mcpManager;
		if (!manager || manager.getConnectionStatus(name) !== "disconnected") return;
		await manager.connectServers({ [name]: config }, {});
		if (manager.getConnectionStatus(name) === "connected") {
			await this.#ctx.session.refreshMCPTools(manager.getTools());
		}
	}

	async #handleWizardComplete(name: string, config: MCPServerConfig, scope: ScopeValue): Promise<void> {
		try {
			await addMCPServer(getMCPConfigPath(scope, getProjectDir()), name, config);
			await this.reloadServers();
			const enabled = config.enabled !== false;
			let state: ConnectionState = enabled
				? await this.#waitForServerConnectionWithAnimation(name, true)
				: "disconnected";

			// Manager still disconnected but a direct test works: report connected to avoid a false negative.
			if (state === "disconnected" && enabled) {
				try {
					await this.#handleTestConnection(config);
					state = "connected";
					await this.#syncManagerConnection(name, config);
				} catch {
					// Keep the current status.
				}
			}

			// Refresh enables a new server's tools; explicitly selecting it also enables tools registered earlier.
			const manager = this.#ctx.mcpManager;
			if (state === "connected" && manager) {
				const session = this.#ctx.session;
				const toActivate = manager
					.getTools()
					.filter(t => t.mcpServerName === name && session.getToolByName(t.name))
					.map(t => t.name);
				if (toActivate.length > 0) {
					await session.setActiveToolsByName([...new Set([...session.getEnabledToolNames(), ...toActivate])]);
				}
			}

			const runTest = (suffix: string) => fg("muted", `  Run ${fg("accent", `/mcp test ${name}`)} ${suffix}`);
			const statusLines: Record<ConnectionState, string[]> = {
				connected: [fg("success", `${sym("status.enabled")} Successfully connected to server`)],
				connecting: [fg("muted", "◌ Server is connecting in background..."), runTest("in a few seconds.")],
				disconnected: [
					fg("warning", `${sym("status.warning")} Server added but not yet connected`),
					runTest("to test the connection."),
				],
			};
			this.#showLines([
				"",
				fg("success", `+ Added server "${name}" to ${scope} config`),
				"",
				...statusLines[state],
				"",
				fg("muted", `Run ${fg("accent", "/mcp list")} to see all configured servers.`),
				"",
			]);
		} catch (error) {
			const message = errorMessage(error);
			const tip = errorTip(message, [
				[["EACCES", "permission denied"], "Tip: Check file permissions for the config directory."],
				[["ENOSPC"], "Tip: Insufficient disk space."],
				[["already exists"], `Tip: Use ${fg("accent", "/mcp list")} to see existing servers.`],
			]);
			this.#ctx.showError(`Failed to add server: ${message}${tip}`);
		}
	}

	#handleWizardCancel(): void {
		const interruptKey = actionKey("app.interrupt", this.#ctx.keybindings);
		this.#showLines([
			"",
			fg("muted", "Server creation cancelled."),
			"",
			fg("dim", `Tip: Press ${formatKeyHint("ctrl+c")} or ${interruptKey} anytime to cancel`),
			"",
		]);
	}

	/** /mcp list: configured, discovered, mounted, disabled, and built-in-replaced servers. */
	async #handleList(): Promise<void> {
		const cwd = getProjectDir();
		const userPath = getMCPConfigPath("user", cwd);
		const projectPath = getMCPConfigPath("project", cwd);
		const [userConfig, projectConfig] = await Promise.all([
			readMCPConfigFile(userPath),
			readMCPConfigFile(projectPath),
		]);
		const configured = [
			{ label: "User level", path: userPath, servers: userConfig.mcpServers ?? {} },
			{ label: "Project level", path: projectPath, servers: projectConfig.mcpServers ?? {} },
		];
		const configServerNames = new Set(configured.flatMap(c => Object.keys(c.servers)));
		const disabledServerNames = new Set(userConfig.disabledServers ?? []);

		const manager = this.#ctx.mcpManager;
		// Servers `o2ctl mcp mount` connected for this process
		const mountedServers = manager?.listServers().filter(server => server.origin === "mounted") ?? [];
		const mountedNames = new Set(mountedServers.map(server => server.name));
		// Runtime-discovered servers not in config files
		const discoveredServers: { name: string; source: SourceMeta }[] = [];
		if (manager) {
			for (const name of await collectMcpServerNames(this.#ctx, { userConfig, projectConfig })) {
				if (configServerNames.has(name) || disabledServerNames.has(name) || mountedNames.has(name)) continue;
				const source = manager.getSource(name);
				if (source) discoveredServers.push({ name, source });
			}
		}

		const builtinDrops = manager?.getBuiltinDrops();
		if (
			configServerNames.size === 0 &&
			discoveredServers.length === 0 &&
			mountedServers.length === 0 &&
			disabledServerNames.size === 0 &&
			!builtinDrops?.size
		) {
			this.#showReport(
				"MCP Servers",
				[fg("muted", "No MCP servers configured."), "", `Use ${fg("accent", "/mcp add")} to add a server.`].join(
					"\n",
				),
			);
			return;
		}

		const lines: string[] = [];
		const section = (title: string, detail: string, rows: string[]): void => {
			if (rows.length > 0) appendReportSection(lines, fg("accent", title) + fg("muted", detail), rows);
		};
		const runtimeOf = (name: string): string => {
			const text = describeServerRuntime(manager?.getServerRuntime(name));
			return text ? fg("dim", ` (${text})`) : "";
		};
		const statusOf = (name: string): string =>
			stateLabel(manager?.getConnectionStatus(name) ?? "disconnected", LIST_STATUS, "muted") + runtimeOf(name);

		for (const { label, path, servers } of configured) {
			const rows = Object.entries(servers).map(([name, config]) => {
				const status = config.enabled === false ? fg("warning", " ◌ inactive") : statusOf(name);
				return `  ${fg("accent", name)}${status} ${fg("dim", `[${config.type ?? "stdio"}]`)}`;
			});
			section(label, ` (${shortenPath(path)}):`, rows);
		}
		// From .claude/.mcp.json, .codex/config.toml, opencode.json, etc.
		for (const { providerName, shortPath, items } of groupBySource(discoveredServers, e => e.source)) {
			section(
				providerName,
				` (${shortPath}):`,
				items.map(({ name }) => `  ${fg("accent", name)}${statusOf(name)}`),
			);
		}
		section(
			"Mounted",
			" (o2ctl mcp mount, not saved):",
			mountedServers.map(
				server => `  ${fg("accent", server.name)}${statusOf(server.name)} ${fg("dim", `[${server.transport}]`)}`,
			),
		);
		// Third-party servers disabled via /mcp disable
		const disabledRows = [...disabledServerNames]
			.filter(name => !configServerNames.has(name))
			.map(name => `  ${fg("accent", name)}${fg("warning", " ◌ disabled")}`);
		section("Disabled", " (discovered servers):", disabledRows);
		// Servers discovery left unconnected, with the way back
		const replacedRows: string[] = [];
		const platformRows: string[] = [];
		for (const [name, drop] of builtinDrops ?? []) {
			const detail = fg("dim", `${drop.reason} (${shortenPath(drop.source.path)})`);
			if (drop.kind === "platform")
				platformRows.push(`  ${fg("accent", name)}${fg("warning", " ◌ skipped:")} ${detail}`);
			else replacedRows.push(`  ${fg("accent", name)}${fg("warning", " ◌ replaced:")} ${detail}`);
		}
		section("Replaced by built-ins", " (/mcp enable <name> connects one anyway):", replacedRows);
		section("Other platforms", " (/mcp enable <name> connects one anyway):", platformRows);
		this.#showReport("Configured MCP Servers", lines.join("\n"));
	}

	async #handleRemove(text: string): Promise<void> {
		const { name, scope, error } = parseNamedScopeArgs(
			parseCommandArgs(text.match(/^\/mcp\s+(?:remove|rm)\b\s*(.*)$/i)?.[1]?.trim() ?? ""),
		);
		if (error) {
			this.#ctx.showError(error);
			return;
		}
		if (!name) {
			this.#ctx.showError("Server name required. Usage: /mcp remove <name> [--scope project|user]");
			return;
		}

		const filePath = getMCPConfigPath(scope, getProjectDir());
		if (!(await readMCPConfigFile(filePath)).mcpServers?.[name]) {
			this.#ctx.showError(`Server "${name}" not found in ${scope} config.`);
			return;
		}
		if (this.#ctx.mcpManager?.getConnection(name)) await this.#ctx.mcpManager.disconnectServer(name);
		await removeMCPServer(filePath, name);
		await this.reloadServers();
		this.#note("success", `- Removed server "${name}" from ${scope} config`);
	}

	/** /mcp test: live connection test, cancellable with Esc while the hint is shown. */
	async #handleTest(name: string): Promise<void> {
		const escapeHandlers = this.#ctx.mcpTestEscapeHandlers;
		const abortController = new AbortController();
		let settled = false;
		const handleEscape = (): void => {
			if (settled) this.#ctx.showStatus(`MCP test for "${name}" already finished`);
			else abortController.abort();
		};
		// Claim Esc before the first await: a slow config read must not let Esc fall through to the agent-turn abort.
		escapeHandlers.add(handleEscape);

		let connection: MCPServerConnection | undefined;
		// The grace window only applies once the "(esc to cancel)" hint is on screen; a pre-hint failure releases
		// Esc immediately so it is not swallowed for a prompt the user never saw.
		let hintShown = false;
		const hint = signal("");
		let settleNote = `Tested connection to "${name}".`;
		// Drop the Esc affordance once consumed, but claim no outcome: whether the abort stops the test is only
		// known once the signal-observing awaits settle.
		abortController.signal.addEventListener("abort", () => {
			if (!settled && hintShown) hint.set(fg("muted", `Testing connection to "${name}"...`));
		});
		try {
			// Race the lookup against Esc so a stuck config read surfaces cancellation immediately.
			const found = await raceAbortSignal(
				this.#findServer(name),
				abortController.signal,
				() => new DOMException("Aborted", "AbortError"),
			);
			if (!found) {
				this.#ctx.showError(
					`Server "${name}" not found.\n\nTip: Run ${fg("accent", "/mcp list")} to see available servers.`,
				);
				return;
			}
			const { config } = found;
			if (config.enabled === false) {
				this.#ctx.showError(`Server "${name}" is disabled. Run /mcp enable ${name} first.`);
				return;
			}
			// Esc consumed during the lookup, before any hint existed.
			if (abortController.signal.aborted) {
				this.#ctx.showStatus(`Cancelled MCP test for "${name}"`);
				return;
			}

			const interruptKey = actionKey("app.interrupt", this.#ctx.keybindings);
			hint.set(fg("muted", `Testing connection to "${name}"... (${interruptKey} to cancel)`));
			this.#ctx.presentCommandOutput(() => mcpTestHintBlock(hint));
			hintShown = true;

			let manager = this.#ctx.mcpManager;
			if (!manager) {
				manager = new MCPManager(getProjectDir());
				manager.setAuthStorage(this.#ctx.session.modelRegistry.authStorage);
			}
			const resolvedConfig = await manager.prepareConfig(config);
			// Live: a test answered from the host's store would pass for a server that is down.
			connection = await connectToServer(name, resolvedConfig, { signal: abortController.signal, live: true });
			const tools = await listTools(connection, { signal: abortController.signal });

			const lines = [
				"",
				fg("success", `${sym("status.enabled")} Successfully connected to "${name}"`),
				"",
				`  Server: ${connection.serverInfo.name} v${connection.serverInfo.version}`,
				`  Tools: ${tools.length}`,
			];
			if (tools.length > 0 && tools.length <= 10) {
				lines.push("", "  Available tools:", ...tools.map(tool => `    • ${tool.name}`));
			}
			lines.push("");
			await this.#syncManagerConnection(name, config);
			this.#showLines(lines);
		} catch (error) {
			if (abortController.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
				settleNote = `Cancelled connection test for "${name}".`;
				this.#ctx.showStatus(`Cancelled MCP test for "${name}"`);
				return;
			}
			const message = errorMessage(error);
			settleNote = `Connection test for "${name}" failed.`;
			this.#ctx.showError(`Failed to connect to "${name}": ${message}${errorTip(message, TEST_ERROR_TIPS)}`);
		} finally {
			settled = true;
			if (hintShown) {
				// No longer cancellable: stop advertising Esc so a later press is not mistaken for test cancellation.
				hint.set(fg("muted", settleNote));
				if (escapeHandlers.has(handleEscape)) {
					setTimeout(() => escapeHandlers.delete(handleEscape), MCP_TEST_ESCAPE_GRACE_MS).unref();
				}
			} else {
				escapeHandlers.delete(handleEscape);
			}
			// Best-effort: don't block UI on cleanup.
			if (connection) void disconnectServer(connection);
		}
	}

	async #handleSetEnabled(name: string | undefined, enabled: boolean): Promise<void> {
		if (!name) {
			this.ctx.showError(`Server name required. Usage: /mcp ${enabled ? "enable" : "disable"} <name>`);
			return;
		}

		try {
			const enableProjectConfig = cfgMcpEnableProjectConfig.get(this.ctx.settings);
			const resolved = await resolveMcpServerForToggle(name, {
				cwd: getProjectDir(),
				enableProjectConfig,
				mcpManager: this.ctx.mcpManager,
				extensionRoots: this.ctx.session.effectiveExtensionRoots,
				builtinTransforms: resolveMCPTransformContext(this.ctx.settings, {
					evalActive: this.ctx.session.getActiveToolNames().includes("eval"),
				}),
			});
			if (resolved.acpOwned) {
				this.ctx.showError(
					`Server "${name}" is supplied by the ACP client (editor) for this session; enable or disable it in your editor's MCP settings instead.`,
				);
				return;
			}
			if (!resolved.known) {
				this.ctx.showError(`Server "${name}" not found.`);
				return;
			}

			const skipPersist = canSkipMcpServerToggle({
				targetEnabled: enabled,
				hasConfig: resolved.hasConfig,
				hasWritableSource: resolved.writableSource !== undefined,
				enabledFlag: resolved.enabledFlag,
				denied: resolved.denied,
				forced: resolved.forced,
				builtinDropped: resolved.builtinDropped,
			});
			if (skipPersist && (enabled || !this.#hasRuntimeServerState(name))) {
				this.#showMessage(
					["", theme.fg("muted", `Server "${name}" is already ${enabled ? "enabled" : "disabled"}.`), ""].join(
						"\n",
					),
				);
	async #handleSetEnabled(name: string, enabled: boolean): Promise<void> {
		const showAlready = () => this.#note("muted", `Server "${name}" is already ${enabled ? "enabled" : "disabled"}.`);
		// A server a built-in transform dropped counts as disabled: enabling it records an explicit enable,
		// which outranks the transform.
		const dropped = this.#ctx.mcpManager?.getBuiltinDrops().get(name);
		const found = await this.#findServer(name);
		let scopeSuffix = "";
		// The entry's own `enabled: true` does not outrank its `platforms`; only the user allowlist does.
		if (found && !(enabled && dropped?.kind === "platform")) {
			// An earlier `/mcp enable` past `platforms` left an allowlist entry that outranks `enabled: false`;
			// drop it first so the disable sticks, including for a config already stuck in that state.
			let forced = false;
			if (!enabled) {
				const userConfigPath = getMCPConfigPath("user", getProjectDir());
				forced = (await readEnabledServers(userConfigPath)).includes(name);
				if (forced) await setServerForceEnabled(userConfigPath, name, false);
			}
			if ((found.config.enabled ?? true) === enabled && !(enabled && dropped) && !forced) return showAlready();
			await updateMCPServer(found.filePath, name, { ...found.config, enabled });
			scopeSuffix = ` (${found.scope} config)`;
		} else {
			// A discovered server from a third-party config toggles via the user config's disabled list.
			const userConfigPath = getMCPConfigPath("user", getProjectDir());
			const disabledServers = new Set(await readDisabledServers(userConfigPath));
			const isDiscovered = this.#ctx.mcpManager?.getSource(name) ?? dropped?.source;
			const isCurrentlyDisabled = disabledServers.has(name) || dropped !== undefined;
			if (!isDiscovered && !isCurrentlyDisabled) {
				this.#ctx.showError(`Server "${name}" not found.`);
				return;
			}
			if (isCurrentlyDisabled === !enabled) return showAlready();
			await setServerDisabled(userConfigPath, name, !enabled);
			if (dropped) await setServerForceEnabled(userConfigPath, name, true);
		}

			if (!skipPersist) {
				await setMcpServerEnabled({
					userPath: resolved.userPath,
					projectPath: resolved.projectPath,
					enableProjectConfig,
					sourcePath: resolved.writableSource?.filePath ?? null,
					name,
					enabled,
				});
			}

			if (enabled) {
				await this.#connectEnabledMCPServer(name);
			} else {
				await this.ctx.mcpManager?.disconnectServer(name);
				await this.ctx.session.refreshMCPTools(this.ctx.mcpManager?.getTools() ?? []);
			}

			let status = "";
			if (enabled) {
				const state = await this.#waitForServerConnectionWithAnimation(name);
				status =
					state === "connected"
						? theme.fg("success", "Connected")
						: state === "connecting"
							? theme.fg("muted", "Connecting")
							: theme.fg("warning", "Not connected yet");
			}

			const scopeSuffix = resolved.writableSource ? ` (${resolved.writableSource.scope} config)` : "";
			const lines = [
				"",
				enabled
					? theme.fg("success", `${theme.status.enabled} Enabled "${name}"${scopeSuffix}`)
					: theme.fg("muted", `${theme.status.disabled} Disabled "${name}"${scopeSuffix}`),
			];
			if (status) {
				lines.push("");
				lines.push(`  Status: ${status}`);
			}
			lines.push("");
			this.#showMessage(lines.join("\n"));
		} catch (error) {
			this.ctx.showError(
				`Failed to ${enabled ? "enable" : "disable"} server: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	#hasRuntimeServerState(name: string): boolean {
		const manager = this.ctx.mcpManager;
		if (!manager) return false;
		return (
			manager.getConnection(name) !== undefined ||
			manager.getServerConfig(name) !== undefined ||
			manager.getSource(name) !== undefined ||
			manager.getConnectedServers().includes(name) ||
			manager.getAllServerNames().includes(name) ||
			manager.getTools().some(tool => tool.mcpServerName === name)
		);
	}

	async #handleUnauth(name: string | undefined): Promise<void> {
		if (!name) {
			this.ctx.showError("Server name required. Usage: /mcp unauth <name>");
		if (enabled) {
			await this.#connectEnabledMCPServer(name);
			const state = await this.#waitForServerConnectionWithAnimation(name);
			const status = stateLabel(state, {
				connected: "Connected",
				connecting: "Connecting",
				disconnected: "Not connected yet",
			});
			this.#showLines([
				"",
				fg("success", `${sym("status.enabled")} Enabled "${name}"${scopeSuffix}`),
				"",
				`  Status: ${status}`,
				"",
			]);
		} else {
			await this.#ctx.mcpManager?.disconnectServer(name);
			await this.#ctx.session.refreshMCPTools(this.#ctx.mcpManager?.getTools() ?? []);
			this.#note("muted", `${sym("status.disabled")} Disabled "${name}"${scopeSuffix}`);
		}
	}

	async #handleUnauth(name: string): Promise<void> {
		const found = await this.#findServer(name);
		if (!found) {
			this.#ctx.showError(`Server "${name}" not found.`);
			return;
		}
		const { config } = found;
		const auth = config.auth;
		const authStorage = this.#ctx.session.modelRegistry.authStorage;
		if (auth?.type === "oauth") await removeManagedMcpOAuthCredential(authStorage, auth.credentialId);
		// Also drop this profile's url-keyed binding so the server is signed out even without an auth block.
		// Runtime discovery expands `${...}` URL values before MCPManager looks up the deterministic credential
		// row, so unauth must clear that same key.
		const removedUrlKeyedCredential =
			(config.type === "http" || config.type === "sse") && config.url
				? await removeManagedMcpOAuthCredentials(authStorage, mcpOAuthCredentialIdsForServerUrl(config.url))
				: false;

		if (found.discovered && auth?.type !== "oauth") {
			if (!removedUrlKeyedCredential) {
				this.#note("muted", `No stored OAuth auth to remove for "${name}".`);
				return;
			}
		} else {
			await updateMCPServer(found.filePath, name, stripMcpOAuthAuth(config));
		}
		await this.reloadServers();
		this.#note("success", `- Cleared auth for "${name}" (${found.scope} config)`);
	}

	/** Reauthorize a server after a tool-level OAuth challenge. */
	async handleMCPAuthChallenge(name: string, challenge: MCPAuthChallenge): Promise<MCPServerConfig | undefined> {
		return this.#handleReauth(name, { silent: true, reload: false, authChallenge: challenge });
	}

	async #handleReauth(
		name: string,
		options: { silent?: boolean; reload?: boolean; authChallenge?: MCPAuthChallenge } = {},
	): Promise<MCPServerConfig | undefined> {
		try {
			const found = await this.#findServer(name);
			if (!found) {
				if (!options.silent) this.#ctx.showError(`Server "${name}" not found.`);
				return;
			}
			if (found.config.enabled === false) {
				if (!options.silent) this.#ctx.showError(`Server "${name}" is disabled. Run /mcp enable ${name} first.`);
				return;
			}

			const outcome = await this.#runOAuth(host =>
				reauthorizeMcpServer(name, found, {
					...host,
					authChallenge: options.authChallenge,
					mcpManager: this.#ctx.mcpManager,
					silent: options.silent,
					onReauthorizing: () => this.#note("muted", `Reauthorizing "${name}"...`),
				}),
			);

			if (options.reload !== false) {
				await this.reloadServers();
				const state = await this.#waitForServerConnectionWithAnimation(name);
				const status = stateLabel(state, {
					connected: "connected",
					connecting: "connecting",
					disconnected: "not connected",
				});
				this.#showLines([
					"",
					fg("success", `✓ Reauthorized "${name}" (${found.scope} config)`),
					"",
					`  Status: ${status}`,
					"",
				]);
			}
			return outcome.config;
		} catch (error) {
			if (options.silent) return;
			if (error instanceof MCPOAuthCancelledError) {
				this.#ctx.showStatus(`Reauthorization cancelled for "${name}"`);
			} else {
				this.#ctx.showError(`Failed to reauthorize server: ${errorMessage(error)}`);
			}
		}
	}

	async #handleReload(): Promise<void> {
		this.#note("muted", "Reloading MCP servers and runtime tools...");
		await this.reloadServers();
		const manager = this.#ctx.mcpManager;
		const connectingCount =
			manager?.getAllServerNames().filter(name => manager.getConnectionStatus(name) === "connecting").length ?? 0;
		this.#showLines([
			"",
			fg("success", `${sym("icon.loop")} MCP reload complete`),
			`  Connected servers: ${manager?.getConnectedServers().length ?? 0}`,
			`  Connecting servers: ${connectingCount}`,
			"",
		]);
	}

	async #handleReconnect(name: string): Promise<void> {
		const manager = this.#ctx.mcpManager;
		if (!manager) {
			this.#ctx.showError("MCP manager not available.");
			return;
		}
		this.#note("muted", `Reconnecting to "${name}"...`);
		if (!(await manager.reconnectServer(name, { manual: true }))) {
			this.#ctx.showError(`Failed to reconnect to "${name}". Check server status and logs.`);
			return;
		}
		// Re-registers tools and preserves the user's prior MCP tool selection (activating all discovered
		// tools would broaden it).
		await this.#ctx.session.refreshMCPTools(manager.getTools());
		const toolCount = manager.getTools().filter(t => t.mcpServerName === name).length;
		this.#showLines([
			"\n",
			fg("success", `${sym("status.enabled")} Reconnected to "${name}"`),
			`  Tools: ${toolCount}`,
			"\n",
		]);
	}

	async #connectEnabledMCPServer(name: string): Promise<void> {
		const manager = this.#ctx.mcpManager;
		if (!manager) return;
		const { configs, sources } = await loadAllMCPConfigs(getProjectDir(), {
			enableProjectConfig: cfgMcpEnableProjectConfig.get(this.ctx.settings),
			extensionRoots: this.ctx.session.effectiveExtensionRoots,
			extensionRoots: this.#ctx.session.effectiveExtensionRoots,
			allowedServers: cfgMcpAllowedServers.get(this.#ctx.settings),
		});
		const config = configs[name];
		if (!config) {
			await this.#ctx.session.refreshMCPTools(manager.getTools());
			return;
		}
		const source = sources[name];
		const result = await manager.connectServers({ [name]: config }, source ? { [name]: source } : {});
		await this.#ctx.session.refreshMCPTools(manager.getTools());
		this.#showMCPConnectionErrors(result.errors);
	}

	#showMCPConnectionErrors(errors: Map<string, string>): void {
		if (errors.size === 0) return;
		this.#showLines([
			"",
			fg("warning", "Some servers failed to connect:"),
			"",
			...[...errors].map(([serverName, error]) => `  ${serverName}: ${error}`),
			"",
		]);
	}

	/**
	 * Reconnect every configured MCP server and rebind the session's MCP tools (also used by `/reload-plugins`).
	 * Discovery options come from settings so reload honors startup's opt-outs, notably `mcp.enableProjectConfig`.
	 */
	async reloadServers(): Promise<void> {
		if (!this.#ctx.mcpManager) return;
		const session = this.#ctx.session;
		const result = await reconnectMCPServers(this.#ctx.mcpManager, session, {
			enableProjectConfig: cfgMcpEnableProjectConfig.get(this.#ctx.settings),
			filterExa: true,
			filterBrowser: session.getEvalPreludes().some(definition => definition.name === "browser"),
			builtinTransforms: resolveMCPTransformContext(this.#ctx.settings, {
				evalActive: session.getActiveToolNames().includes("eval"),
			}),
			extensionRoots: session.effectiveExtensionRoots,
			allowedServers: cfgMcpAllowedServers.get(this.#ctx.settings),
		});
		this.#showMCPConnectionErrors(result.errors);
	}

	#reportManager(): MCPManager | undefined {
		if (!this.#ctx.mcpManager) this.#ctx.showError("No MCP manager available.");
		return this.#ctx.mcpManager;
	}

	/** Report one section per connected server `render` returns rows for, or `empty` when none does. */
	#showServerReport(
		title: string,
		manager: MCPManager,
		lines: string[],
		empty: string,
		render: (name: string) => string[] | undefined,
	): void {
		let hasAny = false;
		for (const name of manager.getConnectedServers()) {
			const rows = render(name);
			if (!rows) continue;
			hasAny = true;
			appendReportSection(lines, `${fg("accent", name)}:`, rows);
		}
		if (!hasAny) lines.push(fg("muted", empty));
		this.#showReport(title, lines.join("\n"));
	}

	#handleResources(): void {
		const manager = this.#reportManager();
		if (!manager) return;
		this.#showServerReport("MCP Resources", manager, [], "No resources available on connected servers.", name => {
			const data = manager.getServerResources(name);
			if (!data || (data.resources.length === 0 && data.templates.length === 0)) return;
			const rows = data.resources.map(
				r => `  ${fg("success", r.uri)}${dimSuffix(r.mimeType && `[${r.mimeType}]`)}${dimSuffix(r.description)}`,
			);
			if (data.templates.length > 0) {
				rows.push(`  ${fg("muted", "Templates:")}`);
				for (const t of data.templates) rows.push(`    ${fg("accent", t.uriTemplate)}${dimSuffix(t.description)}`);
			}
			return rows;
		});
	}

	#handlePrompts(): void {
		const manager = this.#reportManager();
		if (!manager) return;
		this.#showServerReport("MCP Prompts", manager, [], "No prompts available on connected servers.", name => {
			const prompts = manager.getServerPrompts(name);
			if (!prompts?.length) return;
			return prompts.flatMap(p => [
				`  ${fg("success", `/${name}:${p.name}`)}${dimSuffix(p.description)}`,
				...(p.arguments ?? []).map(arg => {
					const required = arg.required ? fg("warning", " *") : "";
					return `    ${arg.name}=${required}${fg("dim", arg.description ? ` - ${arg.description}` : "")}`;
				}),
			]);
		});
	}

	#handleNotifications(): void {
		const manager = this.#reportManager();
		if (!manager) return;
		const { enabled, subscriptions } = manager.getNotificationState();
		const statusIcon = enabled ? fg("success", "enabled") : fg("warning", "disabled");
		const header = [`  Status: ${statusIcon}  ${fg("dim", "(mcp.notifications setting)")}`, ""];
		this.#showServerReport("MCP Notifications", manager, header, "No servers support notifications.", name => {
			const caps = manager.getConnection(name)?.capabilities;
			if (!caps) return;
			const subscribe = caps.resources?.subscribe === true;
			const listChanged: [string, boolean | undefined][] = [
				["tools/list_changed", caps.tools?.listChanged],
				["resources/list_changed", caps.resources?.listChanged],
				["prompts/list_changed", caps.prompts?.listChanged],
			];
			const check = fg("success", "✓");
			const rows = listChanged.filter(([, on]) => on === true).map(([event]) => `  ${check} ${event}`);
			if (rows.length === 0 && !subscribe) return;

			if (subscribe) {
				const uris = subscriptions.get(name);
				const count = uris?.size ?? 0;
				const subStatus = !enabled
					? fg("dim", "inactive (notifications disabled)")
					: count > 0
						? fg("success", `subscribed (${count} URI${count !== 1 ? "s" : ""})`)
						: fg("muted", "no active subscriptions");
				rows.push(`  ${check} resources/subscribe  ${subStatus}`);
				if (enabled && uris) for (const uri of uris) rows.push(`    ${check} ${fg("dim", uri)}`);
			} else if (caps.resources !== undefined) {
				rows.push(`  ${fg("dim", "✗")} resources/subscribe  ${fg("dim", "not supported")}`);
			}
			return rows;
		});
	}

	#note(color: string, text: string): void {
		this.#showLines(["", fg(color, text), ""]);
	}

	#showLines(lines: string[]): void {
		showCommandMessage(this.#ctx, lines.join("\n"));
	}

	/** A read-only listing shown outside the transcript (see `InteractiveModeContext.showCommandReport`). */
	#showReport(title: string, text: string): void {
		this.#ctx.showCommandReport({ title, body: () => reportTextView(text.trim()) });
	}
}
