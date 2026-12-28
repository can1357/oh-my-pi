/**
 * Custom tool loader - loads TypeScript tool modules through the same loader
 * as extensions, so `@oh-my-pi/*` imports resolve to the host's bundled copy
 * (in the compiled binary there is no other copy to resolve).
 *
 * Dependencies are also injected through CustomToolAPI so tools loaded from
 * user directories need no workspace module resolution.
 */
import { type } from "@oh-my-pi/omptype";
import * as zod from "@oh-my-pi/omptype/zod";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { toolCapability } from "../../capability/tool";
import type { EffectiveExtensionRoots } from "../../capability/types";
import { type CustomTool, loadCapability } from "../../discovery";
import type { ExecOptions } from "../../exec/exec";
import { execCommand } from "../../exec/exec";
import type { HookUIContext } from "../../extensibility/hooks/types";
import { getAllPluginToolPaths } from "../../extensibility/plugins/loader";
import { pluginPathIdentity } from "../plugins/marketplace/cache";
import { loadLegacyPiModule, shareLegacyPiModule } from "../plugins/legacy-pi-compat";
import { getCodingAgentApi } from "../host-api";
import * as typebox from "../legacy-typebox";
import { createNoOpUIContext, resolvePath, withHostGuard } from "../utils";
import type { CustomToolAPI, CustomToolFactory, LoadedCustomTool, ToolLoadError } from "./types";

interface LoadToolResult {
	tools: LoadedCustomTool[];
	errors: ToolLoadError[];
}

function isLoadableCustomTool(value: unknown): value is LoadedCustomTool["tool"] {
	return (
		typeof value === "object" &&
		value !== null &&
		"name" in value &&
		typeof value.name === "string" &&
		value.name.length > 0 &&
		"description" in value &&
		typeof value.description === "string" &&
		"parameters" in value &&
		"execute" in value &&
		typeof value.execute === "function"
	);
}

function invalidToolError(path: string, index: number, source: ToolLoadError["source"]): ToolLoadError {
	return {
		path,
		error: `Tool factory returned invalid tool at index ${index}: expected object with string name, string description, parameters, and execute function`,
		source,
	};
}

/**
 * The factory a tool module exports. A CommonJS module's namespace `default` is
 * its whole `module.exports`, so transpiled output (`exports.default = factory`
 * with `__esModule`) carries the factory one level down.
 */
function customToolFactoryOf(module: { default?: unknown }): CustomToolFactory | undefined {
	const candidate = module.default ?? module;
	if (typeof candidate === "function") return candidate as CustomToolFactory;
	if (typeof candidate === "object" && candidate !== null && "default" in candidate) {
		const nested = candidate.default;
		if (typeof nested === "function") return nested as CustomToolFactory;
	}
	return undefined;
}

/**
 * Load a single tool module through the host-package loader. A tool module and its helpers are
 * evaluated once per process and shared, as with a native import; each session still calls the
 * factory with its own API. `reload` evaluates them again and shares the result; a version that does
 * not load is reported and the one shared before stays in use.
 */
async function loadTool(
	toolPath: string,
	cwd: string,
	sharedApi: CustomToolAPI,
	source: { provider: string; providerName: string; level: "user" | "project" } | undefined,
	reload: boolean,
): Promise<LoadToolResult> {
	const resolvedPath = resolvePath(toolPath, cwd);

	// Skip declarative tool files (.md, .json) - these are metadata only, not executable modules
	if (resolvedPath.endsWith(".md") || resolvedPath.endsWith(".json")) {
		return {
			tools: [],
			errors: [
				{
					path: toolPath,
					error: "Declarative tool files (.md, .json) cannot be loaded as executable modules",
					source,
				},
			],
		};
	}

	if (reload) {
		const reloaded = await instantiateTool(toolPath, resolvedPath, sharedApi, source, true);
		if (reloaded.errors.length === 0) return reloaded;
		const kept = await instantiateTool(toolPath, resolvedPath, sharedApi, source, false);
		return { tools: kept.tools, errors: reloaded.errors };
	}
	return instantiateTool(toolPath, resolvedPath, sharedApi, source, false);
}

async function instantiateTool(
	toolPath: string,
	resolvedPath: string,
	sharedApi: CustomToolAPI,
	source: { provider: string; providerName: string; level: "user" | "project" } | undefined,
	reload: boolean,
): Promise<LoadToolResult> {
	try {
		const module = (await logger.time("module", () =>
			withHostGuard(() => loadLegacyPiModule(resolvedPath, { reload })),
		)) as {
			default?: unknown;
		};
		const factory = customToolFactoryOf(module);

		if (typeof factory !== "function") {
			return { tools: [], errors: [{ path: toolPath, error: "Tool must export a default function", source }] };
		}

		const toolResult: unknown = await logger.time("factory", () => withHostGuard(async () => factory(sharedApi)));
		const toolsArray = Array.isArray(toolResult) ? toolResult : [toolResult];

		const loadedTools: LoadedCustomTool[] = [];
		const errors: ToolLoadError[] = [];
		for (const [index, tool] of toolsArray.entries()) {
			if (!isLoadableCustomTool(tool)) {
				errors.push(invalidToolError(toolPath, index, source));
				continue;
			}

			loadedTools.push({
				path: toolPath,
				resolvedPath,
				tool,
				source,
			});
		}

		if (reload && errors.length === 0) await shareLegacyPiModule(resolvedPath, module);
		return { tools: loadedTools, errors };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { tools: [], errors: [{ path: toolPath, error: `Failed to load tool: ${message}`, source }] };
	}
}

/** Tool path with optional source metadata, suitable for forwarding from a
 * parent session to a subagent so the subagent can re-bind tools to its own
 * `CustomToolAPI` without redoing the filesystem scan. */
export interface ToolPathWithSource {
	path: string;
	source?: { provider: string; providerName: string; level: "user" | "project" };
}

/**
 * Loads custom tools from paths with conflict detection and error handling.
 *
 * Manages a shared API instance passed to all tool factories, providing access to
 * execution context, UI, logger, and injected dependencies. The UI context can be
 * updated after loading via setUIContext().
 */
export class CustomToolLoader {
	tools: LoadedCustomTool[] = [];
	errors: ToolLoadError[] = [];
	#sharedApi: CustomToolAPI;
	#seenNames: Set<string>;

	constructor(
		cwd: string,
		builtInToolNames: string[],
		pushPendingAction?: (action: {
			label: string;
			sourceToolName: string;
			apply(reason: string): Promise<AgentToolResult<unknown>>;
			reject?(reason: string): Promise<AgentToolResult<unknown> | undefined>;
		}) => void,
	) {
		this.#sharedApi = {
			cwd,
			exec: (command: string, args: string[], options?: ExecOptions) =>
				execCommand(command, args, options?.cwd ?? cwd, options),
			ui: createNoOpUIContext(),
			hasUI: false,
			logger,
			typebox,
			arktype: type,
			zod,
			get pi() {
				return getCodingAgentApi();
			},
			pushPendingAction: action => {
				if (!pushPendingAction) {
					throw new Error("Pending action store unavailable for custom tools in this runtime.");
				}
				pushPendingAction({
					label: action.label,
					sourceToolName: action.sourceToolName ?? "custom_tool",
					apply: action.apply,
					reject: action.reject,
				});
			},
		};
		this.#seenNames = new Set<string>(builtInToolNames);
	}

	async load(pathsWithSources: ToolPathWithSource[], reload: boolean): Promise<void> {
		for (const { path: toolPath, source } of pathsWithSources) {
			const { tools: loadedTools, errors } = await logger.time(
				`customTool:${logger.timingPath(toolPath, this.#sharedApi.cwd)}`,
				loadTool,
				toolPath,
				this.#sharedApi.cwd,
				this.#sharedApi,
				source,
				reload,
			);
			this.errors.push(...errors);

			for (const loadedTool of loadedTools) {
				// Check for name conflicts
				if (this.#seenNames.has(loadedTool.tool.name)) {
					this.errors.push({
						path: toolPath,
						error: `Tool name "${loadedTool.tool.name}" conflicts with existing tool`,
						source,
					});
					continue;
				}

				this.#seenNames.add(loadedTool.tool.name);
				this.tools.push(loadedTool);
			}
		}
	}

	setUIContext(uiContext: HookUIContext, hasUI: boolean): void {
		this.#sharedApi.ui = uiContext;
		this.#sharedApi.hasUI = hasUI;
	}
}

/**
 * Load all tools from configuration.
 * @param pathsWithSources - Array of tool paths with optional source metadata
 * @param cwd - Current working directory for resolving relative paths
 * @param builtInToolNames - Names of built-in tools to check for conflicts
 * @param reload - Evaluate the modules again, for this and later loads in the process
 */
export async function loadCustomTools(
	pathsWithSources: ToolPathWithSource[],
	cwd: string,
	builtInToolNames: string[],
	pushPendingAction?: (action: {
		label: string;
		sourceToolName: string;
		apply(reason: string): Promise<AgentToolResult<unknown>>;
		reject?(reason: string): Promise<AgentToolResult<unknown> | undefined>;
	}) => void,
	reload = false,
) {
	const loader = new CustomToolLoader(cwd, builtInToolNames, pushPendingAction);
	await loader.load(pathsWithSources, reload);
	return {
		tools: loader.tools,
		errors: loader.errors,
		setUIContext: (uiContext: HookUIContext, hasUI: boolean) => {
			loader.setUIContext(uiContext, hasUI);
		},
	};
}

export interface DiscoverCustomToolPathOptions {
	/**
	 * Include ambient sources: native/Claude/Codex tool dirs, marketplace and
	 * installed plugins. `false` (an explicit-only `disableExtensionDiscovery`
	 * session) keeps only the `tools/` of explicitly named extension package
	 * roots and the configured paths. Default: true.
	 */
	ambient?: boolean;
	/** Session-local extension roots for loads outside the construction-time scope. */
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * Collect the absolute tool-source paths to load, without importing or
 * binding factories. Hot path on session startup — the scan walks
 * `.omp/tools/`, `.claude/tools/`, the plugin tree, and any configured paths.
 *
 * Subagents reuse the parent's collected paths via the SDK's
 * `preloadedCustomToolPaths` option, then call `loadCustomTools` themselves
 * so each session re-binds factories with its own session-scoped
 * `CustomToolAPI` (cwd, exec, pushPendingAction, UI).
 *
 * @param configuredPaths - Explicit paths from settings.json and CLI --tool flags
 * @param cwd - Current working directory
 * @param agentDir - Native user config dir. Default: getAgentDir()
 * @param options - Ambient-source gate and session-local extension roots
 */
export async function discoverCustomToolPaths(
	configuredPaths: string[],
	cwd: string,
	agentDir?: string,
	options: DiscoverCustomToolPathOptions = {},
): Promise<ToolPathWithSource[]> {
	const ambient = options.ambient !== false;
	const allPathsWithSources: ToolPathWithSource[] = [];
	const seen = new Set<string>();

	// Helper to add paths without duplicates
	const addPath = async (
		p: string,
		source?: { provider: string; providerName: string; level: "user" | "project" },
	) => {
		const key = await pluginPathIdentity(p, { fallback: "lexical" });
		if (!seen.has(key)) {
			seen.add(key);
			allPathsWithSources.push({ path: p, source });
		}
	};

	// Capability providers also expose metadata and scripts. Filter before deduplication
	// so those entries cannot shadow executable modules with the same name.
	// Non-ambient discovery reads only the `omp-plugins` provider, which in
	// explicit-only mode lists just the explicit extension package roots.
	const discoveredTools = await loadCapability<CustomTool>(toolCapability.id, {
		cwd,
		agentDir,
		filter: tool => /\.(ts|js|mjs|cjs)$/.test(tool.path) && !tool.path.endsWith(".d.ts"),
		...(ambient ? {} : { providers: ["omp-plugins"] }),
		...(options.extensionRoots ? { extensionRoots: options.extensionRoots } : {}),
	});
	for (const tool of discoveredTools.items) {
		await addPath(tool.path, {
			provider: tool._source.provider,
			providerName: tool._source.providerName,
			level: tool.level,
		});
	}

	// 2. Plugin tools: ~/.omp/plugins/node_modules/*/
	if (ambient) {
		for (const pluginPath of await getAllPluginToolPaths(cwd)) {
			await addPath(pluginPath, { provider: "plugin", providerName: "Plugin", level: "user" });
		}
	}

	// 3. Explicitly configured paths (can override/add)
	for (const configPath of configuredPaths) {
		await addPath(resolvePath(configPath, cwd), { provider: "config", providerName: "Config", level: "project" });
	}

	return allPathsWithSources;
}

/**
 * Discover and load tools from standard locations via capability system:
 * 1. User and project tools discovered by capability providers
 * 2. Installed plugins (~/.omp/plugins/node_modules/*)
 * 3. Explicitly configured paths from settings or CLI
 *
 * Composed of {@link discoverCustomToolPaths} (FS scan) + {@link loadCustomTools}
 * (per-session binding). Subagents skip the first step and just call
 * `loadCustomTools` against the parent's collected paths.
 *
 * @param configuredPaths - Explicit paths from settings.json and CLI --tool flags
 * @param cwd - Current working directory
 * @param builtInToolNames - Names of built-in tools to check for conflicts
 * @param agentDir - Native user config dir. Default: getAgentDir()
 */
export async function discoverAndLoadCustomTools(
	configuredPaths: string[],
	cwd: string,
	builtInToolNames: string[],
	pushPendingAction?: (action: {
		label: string;
		sourceToolName: string;
		apply(reason: string): Promise<AgentToolResult<unknown>>;
		reject?(reason: string): Promise<AgentToolResult<unknown> | undefined>;
	}) => void,
	agentDir?: string,
) {
	const pathsWithSources = await discoverCustomToolPaths(configuredPaths, cwd, agentDir);
	return loadCustomTools(pathsWithSources, cwd, builtInToolNames, pushPendingAction);
}
