/**
 * Extension loader - loads TypeScript extension modules using native Bun import.
 */
import type * as fs1 from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as zod from "@oh-my-pi/omptype/zod";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	ImageContent,
	Model,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	TextContent,
	TSchema,
} from "@oh-my-pi/pi-ai";
import { type KeyId } from "../../config/keybindings/key-id";
import { isEnoent, logger, pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { FileType, glob, validateRegoPolicy } from "@oh-my-pi/pi-natives";
import { isProviderEnabled } from "../../capability";
import { type ExtensionModule, extensionModuleCapability } from "../../capability/extension-module";
import { type Hook, hookCapability } from "../../capability/hook";
import { isServiceTierFamily, isServiceTierForFamily } from "../../config/service-tier";
import { loadCapability } from "../../discovery";
import { legacyProviderAllowed } from "../../discovery/agent-plugin-format";
import { getExtensionNameFromPath } from "../../discovery/helpers";
import type { ExecOptions } from "../../exec/exec";
import { execCommand } from "../../exec/exec";
import { getCodingAgentApi } from "../host-api";
import type { SendUserMessageOptions } from "../../session/agent-session";
import { approvalCacheKeyForPath, permissionService } from "../../permissions";
import type { CustomMessagePayload } from "../../session/messages";
import type { FileDeleteFallbackHandler, FileWriteFallbackHandler } from "../../tools/file-write-fallback";
import { isFilesystemSourcePath } from "../../tools/path-utils";
import { NATIVE_TODO_BACKEND } from "../../tools/settings";
import { InternalUrlRouter } from "../../internal-urls/router";
import { EventBus } from "../../utils/event-bus";
import * as TypeBox from "../legacy-typebox";
import { resolveExtensionDirectory } from "./directory-resolution";
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from "../plugins/legacy-pi-compat";
import { getEnabledPlugins, getOperatorPlugins, resolvePluginExtensionPaths } from "../plugins/loader";

import { resolvePath, withHostGuard } from "../utils";
import { type ComposerShape, isBuiltinComposerShape } from "../../ui/styles/composer/shapes";
import { sanitizeDisplayLine } from "../inventory/display-text";
import { notifyTranscriptPresentersChanged } from "../../session/transcript/transcript-presentation";
import type {
	AssistantTextRenderer,
	AssistantThinkingRenderer,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRuntime as IExtensionRuntime,
	InlinePolicyDeclaration,
	LoadExtensionsResult,
	MessageRenderer,
	PreparedExtension,
	ProviderConfig,
	RegisteredCommand,
	ShortcutConflict,
	SourceInfo,
	TodoBackendDefinition,
	ToolDefinition,
	ToolInfo,
	TranscriptPresenter,
} from "./types";

installLegacyPiSpecifierShim();

type HandlerFn = (...args: unknown[]) => Promise<unknown>;
type LoadedExtensionModule = ExtensionFactory | { default?: ExtensionFactory };

/** RFC 3986 scheme syntax, lowercased, two characters at least so `c` cannot capture `C:/` paths. */
const LINK_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+$/;
/** `todo.backend` ids: safe to print and to type in a config file. */
const TODO_BACKEND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Standard schemes an extension may not claim: web, file and mail links. omp's internal URLs are refused too. */
const STANDARD_LINK_SCHEMES: Readonly<Record<string, true>> = {
	about: true,
	blob: true,
	data: true,
	file: true,
	ftp: true,
	http: true,
	https: true,
	javascript: true,
	mailto: true,
	ssh: true,
	ws: true,
	wss: true,
};

function getExtensionFactory(module: LoadedExtensionModule): ExtensionFactory | null {
	const candidate = typeof module === "function" ? module : module.default;
	return typeof candidate === "function" ? candidate : null;
}

/**
 * Upstream-shaped provenance for an extension-registered tool. Consumers that
 * read `sourceInfo` off `getAllRegisteredTools()` (e.g. pi-fabric) receive an
 * absolute on-disk path: the tool's own `sourcePath` when it is filesystem-
 * absolute, otherwise the extension's resolved entry (`fallbackPath`). A tool
 * with no absolute origin at all falls back to the synthetic `<extension:name>`.
 */
export function extensionToolSourceInfo(
	definition: Pick<ToolDefinition, "name" | "sourcePath">,
	fallbackPath: string,
): SourceInfo {
	const sourcePath = definition.sourcePath;
	const path =
		sourcePath && isFilesystemSourcePath(sourcePath)
			? sourcePath
			: isFilesystemSourcePath(fallbackPath)
				? fallbackPath
				: `<extension:${definition.name}>`;
	return { path, source: "extension", scope: "temporary", origin: "top-level" };
}

export class ExtensionRuntimeNotInitializedError extends Error {
	constructor() {
		super("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	}
}

/**
 * Extension runtime with throwing stubs for action methods.
 * These are replaced with real implementations during initialization.
 */
export class ExtensionRuntime implements IExtensionRuntime {
	flagValues = new Map<string, boolean | string>();
	pendingProviderRegistrations: Array<{ name: string; config: ProviderConfig; sourceId: string }> = [];

	registerProvider(name: string, config: ProviderConfig, sourceId: string): void {
		this.pendingProviderRegistrations.push({ name, config, sourceId });
	}

	unregisterProvider(name: string): void {
		const remaining = this.pendingProviderRegistrations.filter(registration => registration.name !== name);
		this.pendingProviderRegistrations.splice(0, this.pendingProviderRegistrations.length, ...remaining);
	}

	getShortcutConflict(): ShortcutConflict | undefined {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendMessage(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendUserMessage(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	appendEntry(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setLabel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getActiveTools(): string[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getAllTools(): ToolInfo[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setActiveTools(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getCommands(): never {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setModel(): Promise<boolean> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getThinkingLevel(): ThinkingLevel {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setThinkingLevel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getServiceTiers(): ServiceTierByFamily {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setServiceTier(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getSessionName(): string | undefined {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setSessionName(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}
}

/**
 * ExtensionAPI implementation for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
class ConcreteExtensionAPI implements ExtensionAPI, IExtensionRuntime {
	readonly logger = logger;
	readonly typebox = TypeBox;
	readonly arktype = type;
	readonly zod = zod;
	readonly flagValues = new Map<string, boolean | string>();
	readonly pendingProviderRegistrations: Array<{
		name: string;
		config: ProviderConfig;
		sourceId: string;
	}> = [];

	get pi() {
		return getCodingAgentApi();
	}

	constructor(
		private readonly extension: Extension,
		private readonly runtime: IExtensionRuntime,
		private readonly cwd: string,
		public readonly events: EventBus,
	) {
		// Extensions destructure `pi.on` or forward API methods as callbacks, so every
		// prototype method must keep its receiver when detached. Walk the prototype
		// rather than listing methods: a new method is bound without touching this.
		const prototype = ConcreteExtensionAPI.prototype;
		for (const name of Object.getOwnPropertyNames(prototype)) {
			if (name === "constructor") continue;
			const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
			if (typeof descriptor?.value !== "function") continue;
			Object.defineProperty(this, name, { value: descriptor.value.bind(this), writable: true, configurable: true });
		}
	}

	on<F extends HandlerFn>(event: string, handler: F): void {
		const list = this.extension.handlers.get(event) ?? [];
		list.push(handler);
		this.extension.handlers.set(event, list);
	}

	registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void {
		const registered = {
			definition: tool,
			extensionPath: this.extension.path,
			sourceInfo: extensionToolSourceInfo(tool, this.extension.resolvedPath),
		};
		this.extension.tools.set(tool.name, registered);
		for (const listener of this.extension.toolRegistrationListeners ?? []) listener(tool.name);
	}

	registerFileWriteFallback(handler: FileWriteFallbackHandler): void {
		this.extension.fileWriteFallbackHandlers.push(handler);
	}

	registerFileDeleteFallback(handler: FileDeleteFallbackHandler): void {
		this.extension.fileDeleteFallbackHandlers.push(handler);
	}
	registerPolicy(spec: { id: string; source: string }): void {
		// Prefer explicit discovery provenance when available. Without provenance, fail closed to
		// `project` unless BOTH logical and canonical paths are positively proven inside `agentDir`
		// and outside `cwd` (so an unknown path outside the workspace never escalates to operator).
		let scope: "user" | "project";
		if (this.extension.scope) {
			scope = this.extension.scope;
		} else {
			const logicalCwd = path.resolve(this.cwd);
			const canonCwd = approvalCacheKeyForPath(logicalCwd);
			const logicalAgentDir = path.resolve(permissionService.resolveAgentDir(undefined));
			const canonAgentDir = approvalCacheKeyForPath(logicalAgentDir);
			const logicalExt = path.resolve(logicalCwd, this.extension.path);
			const canonExt = approvalCacheKeyForPath(path.resolve(this.extension.resolvedPath));
			const insideAgentDir =
				pathIsWithinLexical(logicalAgentDir, logicalExt) && pathIsWithinLexical(canonAgentDir, canonExt);
			const insideCwd = pathIsWithinLexical(logicalCwd, logicalExt) || pathIsWithinLexical(canonCwd, canonExt);
			scope = insideAgentDir && !insideCwd ? "user" : "project";
		}
		validateRegoPolicy(spec.id, spec.source);
		const declaration: InlinePolicyDeclaration = { id: spec.id, source: spec.source, scope };
		this.extension.inlinePolicies ??= [];
		this.extension.inlinePolicies.push(declaration);
		// Each bound ExtensionRunner publishes its own registration into the process-global PermissionService.
		for (const listener of this.extension.inlinePolicyListeners ?? []) listener(declaration);
	}

	registerCommand(
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: RegisteredCommand["getArgumentCompletions"];
			handler: RegisteredCommand["handler"];
		},
	): void {
		this.extension.commands.set(name, { name, ...options, extensionPath: this.extension.path });
	}

	setLabel(label: string): void {
		this.extension.label = label;
	}

	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void {
		this.extension.shortcuts.set(shortcut, { shortcut, extensionPath: this.extension.path, ...options });
	}

	getShortcutConflict(shortcut: KeyId): ShortcutConflict | undefined {
		return this.runtime.getShortcutConflict(shortcut, this.extension.path);
	}

	registerFlag(
		name: string,
		options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
	): void {
		this.extension.flags.set(name, { name, extensionPath: this.extension.path, ...options });
		if (options.default !== undefined) {
			this.runtime.flagValues.set(name, options.default);
		}
	}

	registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
		this.extension.messageRenderers.set(customType, renderer as MessageRenderer);
	}

	registerAssistantThinkingRenderer(renderer: AssistantThinkingRenderer): void {
		this.extension.assistantThinkingRenderers.push(renderer);
	}

	registerAssistantTextRenderer(renderer: AssistantTextRenderer): void {
		if (typeof renderer !== "function") {
			throw new TypeError(
				`registerAssistantTextRenderer expects a function, got ${typeof renderer} (extension ${this.extension.path})`,
			);
		}
		this.extension.assistantTextRenderers.push(renderer);
	}

	registerTranscriptPresenter(presenter: TranscriptPresenter): () => void {
		if (typeof presenter !== "function") {
			throw new TypeError(
				`registerTranscriptPresenter expects a function, got ${typeof presenter} (extension ${this.extension.path})`,
			);
		}
		const presenters = this.extension.transcriptPresenters;
		presenters.push(presenter);
		notifyTranscriptPresentersChanged();
		let registered = true;
		return () => {
			if (!registered) return;
			registered = false;
			const index = presenters.indexOf(presenter);
			if (index >= 0) presenters.splice(index, 1);
			notifyTranscriptPresentersChanged();
		};
	}

	registerLinkScheme(scheme: string): void {
		const normalized = scheme.toLowerCase();
		if (!LINK_SCHEME_PATTERN.test(normalized)) {
			throw new Error(
				`registerLinkScheme: "${scheme}" is not a URL scheme of two or more characters (letters, digits, "+", "-", ".")`,
			);
		}
		// `=== true`: inherited keys such as `constructor` are not reserved.
		if (STANDARD_LINK_SCHEMES[normalized] === true || InternalUrlRouter.instance().isBuiltin(normalized)) {
			throw new Error(`registerLinkScheme: "${scheme}" is reserved for standard or omp-internal links`);
		}
		if (!this.extension.linkSchemes.includes(normalized)) this.extension.linkSchemes.push(normalized);
	}

	registerComposerShape(shape: ComposerShape & { readonly label: string }): void {
		const id = shape.id;
		if (typeof id !== "string" || id.length === 0 || id !== id.trim()) {
			throw new TypeError("Composer shape id must be a non-empty trimmed string");
		}
		if (typeof shape.label !== "string" || shape.label.trim().length === 0) {
			throw new TypeError(`Composer shape "${id}" must have a label`);
		}
		if (typeof shape.row !== "function" || typeof shape.sideWidth !== "function") {
			throw new TypeError(
				`Composer shape "${id}" must implement row() and sideWidth() (see the ComposerShape contract in docs/extensions.md)`,
			);
		}
		if (isBuiltinComposerShape(id)) {
			throw new Error(`Cannot replace built-in composer shape "${id}"`);
		}
		this.extension.composerShapes.set(id, shape);
	}

	registerTodoBackend(definition: TodoBackendDefinition): void {
		const id = definition.id;
		if (typeof id !== "string" || !TODO_BACKEND_ID_PATTERN.test(id)) {
			throw new TypeError(
				'Todo backend id must be letters, digits, ".", "_" or "-", starting with a letter or digit',
			);
		}
		if (id === NATIVE_TODO_BACKEND) {
			throw new Error(`Todo backend id "${id}" is reserved for omp's own todo list`);
		}
		for (const field of ["label", "description"] as const) {
			const text = definition[field];
			// Blank once sanitized: a label of escape codes alone would draw as an empty row.
			if (text !== undefined && (typeof text !== "string" || sanitizeDisplayLine(text).length === 0)) {
				throw new TypeError(
					`Todo backend "${id}" ${field} must be text that is not blank once control sequences are removed`,
				);
			}
		}
		if (typeof definition.replace !== "function") {
			throw new TypeError(`Todo backend "${id}" must have a replace function`);
		}
		if (definition.apply !== undefined && typeof definition.apply !== "function") {
			throw new TypeError(`Todo backend "${id}" apply must be a function`);
		}
		(this.extension.todoBackends ??= new Map()).set(id, definition);
	}

	getFlag(name: string): boolean | string | undefined {
		if (!this.extension.flags.has(name)) return undefined;
		return this.runtime.flagValues.get(name);
	}

	sendMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
	): void {
		this.runtime.sendMessage(message, options);
	}

	sendUserMessage(content: string | (TextContent | ImageContent)[], options?: SendUserMessageOptions): Promise<void> {
		return this.runtime.sendUserMessage(content, options);
	}

	appendEntry(customType: string, data?: unknown): void {
		this.runtime.appendEntry(customType, data);
	}

	exec(command: string, args: string[], options?: ExecOptions) {
		return execCommand(command, args, options?.cwd ?? this.cwd, options);
	}

	getActiveTools(): string[] {
		return this.runtime.getActiveTools();
	}

	getAllTools(): ToolInfo[] {
		return this.runtime.getAllTools();
	}

	setActiveTools(toolNames: string[]): Promise<void> {
		return this.runtime.setActiveTools(toolNames);
	}

	getCommands() {
		return this.runtime.getCommands();
	}

	setModel(model: Model): Promise<boolean> {
		return this.runtime.setModel(model);
	}

	getThinkingLevel(): ThinkingLevel | undefined {
		return this.runtime.getThinkingLevel();
	}

	setThinkingLevel(level: ThinkingLevel, persist?: boolean): void {
		this.runtime.setThinkingLevel(level, persist);
	}

	getServiceTiers(): Readonly<ServiceTierByFamily> {
		return { ...this.runtime.getServiceTiers() };
	}

	setServiceTier(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		if (!isServiceTierFamily(family) || (tier !== undefined && !isServiceTierForFamily(family, tier))) {
			throw new TypeError(`Invalid service tier "${String(tier)}" for family "${String(family)}"`);
		}
		this.runtime.setServiceTier(family, tier);
	}

	getSessionName(): string | undefined {
		return this.runtime.getSessionName();
	}

	setSessionName(name: string): Promise<void> {
		return this.runtime.setSessionName(name);
	}

	registerProvider(name: string, config: ProviderConfig): void {
		this.extension.registersProviders = true;
		this.runtime.registerProvider(name, config, this.extension.path);
	}

	unregisterProvider(name: string): void {
		this.runtime.unregisterProvider(name, this.extension.path);
	}
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string, scope?: "user" | "project"): Extension {
	return {
		path: extensionPath,
		resolvedPath,
		...(scope ? { scope } : {}),
		handlers: new Map(),
		tools: new Map(),
		toolRegistrationListeners: new Set(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

/**
 * Runs an extension factory with provider registration rollback on failure.
 * Restores the complete registration queue when the factory throws because an
 * extension may unregister entries queued by an earlier extension.
 */
async function runExtensionFactory(
	factory: ExtensionFactory,
	api: ExtensionAPI,
	runtime: IExtensionRuntime,
	extension?: Extension,
): Promise<void> {
	const providerRegistrationCheckpoint = [...runtime.pendingProviderRegistrations];
	const policyCountCheckpoint = extension?.inlinePolicies?.length ?? 0;

	try {
		await factory(api);
	} catch (error) {
		runtime.pendingProviderRegistrations.splice(
			0,
			runtime.pendingProviderRegistrations.length,
			...providerRegistrationCheckpoint,
		);
		if (extension?.inlinePolicies && extension.inlinePolicies.length > policyCountCheckpoint) {
			extension.inlinePolicies.splice(policyCountCheckpoint);
		}
		throw error;
	}
}

/** Import one extension module and resolve its factory without binding it to a session. */
export async function importExtensionModule(
	extensionPath: string,
	cwd: string,
	scope?: "user" | "project",
): Promise<PreparedExtension> {
	const resolvedPath = resolvePath(extensionPath, cwd);
	try {
		const module = (await withHostGuard(() => loadLegacyPiModule(resolvedPath))) as LoadedExtensionModule;
		const factory = getExtensionFactory(module);

		if (typeof factory !== "function") {
			return {
				path: extensionPath,
				factory: null,
				resolvedPath,
				...(scope ? { scope } : {}),
				error: `Extension does not export a valid factory function: ${extensionPath}`,
			};
		}

		return { path: extensionPath, factory, resolvedPath, ...(scope ? { scope } : {}), error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			path: extensionPath,
			factory: null,
			resolvedPath,
			...(scope ? { scope } : {}),
			error: `Failed to load extension: ${message}`,
		};
	}
}

async function bindExtension(
	extensionPath: string,
	imported: PreparedExtension,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
): Promise<{ extension: Extension | null; error: string | null }> {
	const factory = imported.factory;
	if (imported.error !== null || factory === null) {
		return { extension: null, error: imported.error };
	}
	try {
		const extension = createExtension(extensionPath, imported.resolvedPath, imported.scope);
		const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus);
		await withHostGuard(() => runExtensionFactory(factory, api, runtime, extension));

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
	name = "<inline>",
	scope?: "user" | "project",
): Promise<Extension> {
	const extension = createExtension(name, name);
	if (scope) extension.scope = scope;
	const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus);
	await runExtensionFactory(factory, api, runtime, extension);
	return extension;
}

/**
 * Load extensions from paths.
 *
 * Module import (the dominant cold-start cost — file I/O plus module
 * evaluation) runs concurrently across extensions; factory binding then runs
 * sequentially in the original path order, so registration semantics
 * (last-wins collisions, shared runtime flag defaults) stay deterministic.
 */
export async function loadExtensions(
	paths: Array<string | DiscoveredExtensionEntry>,
	cwd: string,
	eventBus?: EventBus,
	runtime?: IExtensionRuntime,
): Promise<LoadExtensionsResult> {
	const preparedExtensions = await Promise.all(
		paths.map(entry =>
			typeof entry === "string"
				? importExtensionModule(entry, cwd)
				: importExtensionModule(entry.path, cwd, entry.scope),
		),
	);
	return bindPreparedExtensions(preparedExtensions, cwd, eventBus, runtime);
}

/**
 * Bind previously imported extension factories. A fresh session runtime is
 * created unless `runtime` is given: deferred startup extensions bind into the
 * live session's runtime so they share its flag values and wired actions.
 */
export async function bindPreparedExtensions(
	preparedExtensions: readonly PreparedExtension[],
	cwd: string,
	eventBus?: EventBus,
	runtime: IExtensionRuntime = new ExtensionRuntime(),
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const resolvedEventBus = eventBus ?? new EventBus();

	for (const prepared of preparedExtensions) {
		const { extension, error } = await bindExtension(prepared.path, prepared, cwd, resolvedEventBus, runtime);

		if (error) {
			errors.push({ path: prepared.path, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	return {
		extensions,
		errors,
		runtime,
		preparedExtensions: [...preparedExtensions],
	};
}

/** Whether a file name is a JS/TS module the loader imports; hook factories and directory scans use it. */
export function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

const CONFIGURED_EXTENSION_DIRECTORY_OPTIONS = {
	indexNames: ["index.ts", "index.js"],
	isScanFile: isExtensionFile,
	throwUnexpectedStatErrors: true,
	onReadError: (filePath: string, error: unknown) => {
		logger.warn("Failed to resolve extension directory", { path: filePath, error: String(error) });
	},
};

/** Capability provider that surfaces package `hooks/` (`discovery/omp-plugins.ts`). */
const OMP_PLUGINS_PROVIDER_ID = "omp-plugins";

/** Hook factory in a package's `hooks/pre|post/`, with its `disabledExtensions` id as the `omp-plugins` provider spells it. */
interface PackageHook {
	path: string;
	id: string;
}

async function discoverHooksInPackageRoot(root: string): Promise<PackageHook[]> {
	const hooks: PackageHook[] = [];
	// Same eligibility as the `omp-plugins` hook provider: fatally invalid Agent Plugins roots load nothing.
	if (!(await legacyProviderAllowed(root, "other"))) return hooks;
	for (const hookType of ["pre", "post"]) {
		const hookDir = path.join(root, "hooks", hookType);
		// Reuse the same native glob filter (`hidden: false`, `gitignore: true`, non-recursive files)
		// as `omp-plugins.loadHooks()` via `loadFilesFromDir()`.
		let matches: Array<{ path: string }>;
		try {
			const result = await glob({
				pattern: "*",
				path: hookDir,
				gitignore: true,
				hidden: false,
				fileType: FileType.File,
				recursive: false,
			});
			matches = result.matches;
		} catch {
			continue;
		}
		for (const match of matches) {
			const name = path.basename(match.path);
			if (!isExtensionFile(name)) continue;
			const tool = name.slice(0, name.lastIndexOf("."));
			hooks.push({ path: path.join(hookDir, match.path), id: `hook:${hookType}:${tool}:${name}` });
		}
	}
	return hooks;
}

/**
 * Extension module entry from an installed plugin manifest or a configured
 * `extensions` path — the lanes {@link discoverExtensionPaths} appends after
 * native capability discovery. `/extensions` lists the toggleable ones beside
 * native modules so the dashboard shows what the loader actually loads.
 */
export interface PackageExtensionModule {
	/** Entry file; a missing configured path keeps its resolved spelling so the loader reports it. */
	path: string;
	/** Plugin install scope, or the provenance of the configured paths. */
	level: "user" | "project";
	/**
	 * Whether `disabledExtensions` (`extension-module:<name>`) gates the entry.
	 * False for configured file paths, which load regardless of that list.
	 */
	toggleable: boolean;
}

/**
 * List installed-plugin entries (when `plugins` is set) followed by configured
 * path entries, in load order. Configured directories expand through their
 * manifest, index, or one-level scan.
 *
 * @throws When a configured path exists but cannot be stat'ed (anything but ENOENT).
 */
export async function listPackageExtensionModules(
	configuredPaths: readonly string[],
	cwd: string,
	options: {
		plugins: boolean;
		configuredLevel?: "user" | "project";
		/** Level reported for plugin entries instead of the plugin's install scope. */
		pluginLevel?: "project";
		home?: string;
	},
): Promise<PackageExtensionModule[]> {
	const modules: PackageExtensionModule[] = [];
	if (options.plugins) {
		for (const plugin of await getEnabledPlugins(cwd, { home: options.home })) {
			for (const entry of resolvePluginExtensionPaths(plugin)) {
				modules.push({ path: entry, level: options.pluginLevel ?? plugin.scope, toggleable: true });
			}
		}
	}

	const level = options.configuredLevel ?? "user";
	for (const configuredPath of configuredPaths) {
		const resolved = resolvePath(configuredPath, cwd);

		let stat: fs1.Stats | null = null;
		try {
			stat = await fs.stat(resolved);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		if (stat?.isDirectory()) {
			for (const entry of resolveExtensionDirectory(resolved, CONFIGURED_EXTENSION_DIRECTORY_OPTIONS).files) {
				modules.push({ path: entry, level, toggleable: true });
			}
			continue;
		}

		modules.push({ path: resolved, level, toggleable: false });
	}
	return modules;
}

/**
 * Discover absolute paths of extensions to load, without importing or
 * binding factories. Hot path on session startup — the scan walks native
 * `.omp`/`.pi` extension capabilities, JS/TS hook factories, the
 * installed-plugin tree, and any configured paths.
 *
 * The root session imports these paths once and forwards prepared factories to
 * subagents. Each child rebinds fresh Extension instances to its OWN
 * ExtensionAPI (cwd, eventBus, runtime) without re-evaluating the module graph.
 */
export interface DiscoverExtensionPathOptions {
	/** Include ambient native extensions, hooks, and installed plugins. */
	ambient?: boolean;
	/** Include ambient hook factories. Disable for read-only catalog commands. */
	includeAmbientHooks?: boolean;
	/** Provenance level for `configuredPaths` (defaults to `"user"`). */
	configuredLevel?: "user" | "project";
	/** Explicit operator CLI/API paths (always `"user"` provenance, never downgraded by `configuredLevel`). */
	explicitPaths?: readonly string[];
	/** Operator-authority configured extension paths, preserved even when project `extensions` replaces the array. */
	operatorConfiguredPaths?: readonly string[];
	/** Operator-authority disabled extension IDs; when supplied, project disables cannot hide operator extensions. */
	operatorDisabledExtensionIds?: readonly string[];
	/** Operator-authority disabled capability provider IDs; prevents project `disabledProviders` hiding operator extensions/hooks. */
	operatorDisabledProviders?: readonly string[];
	/** Home whose user plugin root supplies installed plugins (defaults to the user's). */
	home?: string;
}

export interface DiscoveredExtensionEntry {
	path: string;
	scope?: "user" | "project";
}

export async function discoverExtensionEntries(
	configuredPaths: readonly string[],
	cwd: string,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<DiscoveredExtensionEntry[]> {
	const allEntries: DiscoveredExtensionEntry[] = [];
	const seen = new Map<string, number>();
	const disabled = new Set(disabledExtensionIds ?? []);
	const operatorDisabled = new Set(options.operatorDisabledExtensionIds ?? disabledExtensionIds ?? []);
	const operatorDisabledProviders = options.operatorDisabledProviders
		? new Set(options.operatorDisabledProviders)
		: undefined;
	const capabilityDisabled = options.operatorDisabledExtensionIds
		? [...options.operatorDisabledExtensionIds]
		: disabledExtensionIds;
	const loadOptions = {
		cwd,
		...(capabilityDisabled ? { disabledExtensions: capabilityDisabled } : {}),
		...(operatorDisabledProviders ? { includeDisabledProviders: true } : {}),
	};

	const isDisabledName = (name: string, scope?: "user" | "project"): boolean =>
		(scope === "user" ? operatorDisabled : disabled).has(`extension-module:${name}`);
	const isProviderAllowed = (providerId: string | undefined, scope: "user" | "project"): boolean => {
		if (!providerId) return true;
		if (scope === "user") {
			return operatorDisabledProviders ? !operatorDisabledProviders.has(providerId) : true;
		}
		return operatorDisabledProviders ? isProviderEnabled(providerId) : true;
	};
	// Key on the real file so a symlink and its target load once, e.g. an
	// extensions/ symlink plus the same file passed with --extension. Missing
	// paths keep their lexical key so the loader still reports them.
	// Operator ("user") provenance always upgrades an earlier project symlink pointing to the same target.
	const addPath = async (extPath: string, scope?: "user" | "project"): Promise<void> => {
		const resolved = path.resolve(extPath);
		const key = await fs.realpath(resolved).catch(() => resolved);
		const existingIdx = seen.get(key);
		if (existingIdx === undefined) {
			seen.set(key, allEntries.length);
			allEntries.push({ path: extPath, ...(scope ? { scope } : {}) });
		} else if (scope === "user" && allEntries[existingIdx]!.scope !== "user") {
			allEntries[existingIdx] = { path: extPath, scope: "user" };
		}
	};

	const addPaths = async (paths: string[], scope?: "user" | "project"): Promise<void> => {
		for (const extPath of paths) {
			if (isDisabledName(getExtensionNameFromPath(extPath), scope)) continue;
			await addPath(extPath, scope);
		}
	};

	const ambient = options.ambient !== false;
	if (ambient) {
		// 1. Discover extension modules via capability API (native .omp/.pi only).
		// Keep all non-disabled user-level entries from `discovered.all` so an untrusted
		// repo extension with the same filename or `disabledProviders` can never shadow an operator extension.
		const discovered = await loadCapability<ExtensionModule>(extensionModuleCapability.id, {
			...loadOptions,
			providers: ["native"],
		});
		for (const ext of [...discovered.items, ...discovered.all.filter(e => e.level === "user")]) {
			const scope = ext.level === "user" ? "user" : "project";
			if (!isProviderAllowed(ext._source?.provider, scope)) continue;
			if (isDisabledName(getExtensionNameFromPath(ext.path), scope)) continue;
			await addPath(ext.path, scope);
		}
	}

	// Operator package roots and user-root plugins come from operator inputs alone, so a project
	// `extensions` replacement or `.omp/plugin-overrides.json` can never hide their policy factories.
	const operatorPlugins = ambient ? await getOperatorPlugins({ home: options.home }) : [];

	// 2. Discover JS/TS hook factories and bind them through the extension runner.
	if (ambient) {
		if (options.includeAmbientHooks !== false) {
			const hooks = await loadCapability<Hook>(hookCapability.id, loadOptions);
			const isDisabledHook = (hook: Hook, scope: "user" | "project"): boolean =>
				(scope === "user" ? operatorDisabled : disabled).has(`hook:${hook.type}:${hook.tool}:${hook.name}`);
			// Filter provider eligibility BEFORE deduplicating by capability key so a disabled
			// higher-priority provider (e.g. project native) cannot shadow an enabled lower-priority
			// package hook with the same ID. User-level hooks are all kept without shadowing.
			const seenProjectHookKeys = new Set<string>();
			for (const hook of hooks.all) {
				const scope = hook.level === "user" ? "user" : "project";
				if (!isProviderAllowed(hook._source?.provider, scope)) continue;
				if (isDisabledHook(hook, scope)) continue;
				if (scope === "project") {
					const key = hookCapability.key(hook);
					if (key !== undefined) {
						if (seenProjectHookKeys.has(key)) continue;
						seenProjectHookKeys.add(key);
					}
				}
				if (isExtensionFile(path.basename(hook.path))) {
					await addPath(hook.path, scope);
				}
			}
			const packageHooksAllowed = operatorDisabledProviders
				? !operatorDisabledProviders.has(OMP_PLUGINS_PROVIDER_ID)
				: isProviderEnabled(OMP_PLUGINS_PROVIDER_ID);
			if (packageHooksAllowed) {
				const operatorRoots = [
					...(options.explicitPaths ?? []).map(root => resolvePath(root, cwd)),
					...(options.operatorConfiguredPaths ?? []).map(root => resolvePath(root, cwd)),
					...operatorPlugins.map(plugin => plugin.path),
				];
				for (const root of operatorRoots) {
					for (const hook of await discoverHooksInPackageRoot(root)) {
						if (operatorDisabled.has(hook.id)) continue;
						await addPath(hook.path, "user");
					}
				}
			}
		}
	} else {
		const hookPaths = async (root: string): Promise<string[]> =>
			(await discoverHooksInPackageRoot(resolvePath(root, cwd))).map(hook => hook.path);
		for (const explicitPath of options.explicitPaths ?? []) {
			await addPaths(await hookPaths(explicitPath), "user");
		}
		for (const operatorPath of options.operatorConfiguredPaths ?? []) {
			await addPaths(await hookPaths(operatorPath), "user");
		}
		for (const configuredPath of configuredPaths) {
			await addPaths(await hookPaths(configuredPath), options.configuredLevel ?? "user");
		}
	}

	for (const plugin of operatorPlugins) {
		await addPaths(resolvePluginExtensionPaths(plugin), "user");
	}

	// 3–4. Installed-plugin entries (ambient only), explicit operator paths, operator-configured paths, then merged configured paths.
	// Project-filtered `getEnabledPlugins` honors `.omp/plugin-overrides.json`, so its entries are project-chosen
	// (`pluginLevel: "project"`); operator plugin factories were added above as `"user"` and win the dedup.
	let includePlugins = ambient;
	if (options.explicitPaths?.length) {
		for (const module of await listPackageExtensionModules(options.explicitPaths, cwd, {
			plugins: includePlugins,
			configuredLevel: "user",
			pluginLevel: "project",
			home: options.home,
		})) {
			if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path), module.level)) continue;
			await addPath(module.path, module.level);
		}
		includePlugins = false;
	}
	if (options.operatorConfiguredPaths?.length) {
		for (const module of await listPackageExtensionModules(options.operatorConfiguredPaths, cwd, {
			plugins: includePlugins,
			configuredLevel: "user",
			pluginLevel: "project",
			home: options.home,
		})) {
			if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path), module.level)) continue;
			await addPath(module.path, module.level);
		}
		includePlugins = false;
	}
	for (const module of await listPackageExtensionModules(configuredPaths, cwd, {
		plugins: includePlugins,
		configuredLevel: options.configuredLevel ?? "user",
		pluginLevel: "project",
		home: options.home,
	})) {
		if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path), module.level)) continue;
		await addPath(module.path, module.level);
	}

	return allEntries;
}

export async function discoverExtensionPaths(
	configuredPaths: readonly string[],
	cwd: string,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<string[]> {
	const entries = await discoverExtensionEntries(configuredPaths, cwd, disabledExtensionIds, options);
	return entries.map(e => e.path);
}

/**
 * Discover and load extensions from standard locations. Composed of
 * {@link discoverExtensionEntries} (FS scan with provenance) + {@link bindPreparedExtensions}
 * (per-session binding).
 */
export async function discoverAndLoadExtensions(
	configuredPaths: readonly string[],
	cwd: string,
	eventBus?: EventBus,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<LoadExtensionsResult> {
	const entries = await discoverExtensionEntries(configuredPaths, cwd, disabledExtensionIds, options);
	const preparedExtensions = await Promise.all(
		entries.map(entry => importExtensionModule(entry.path, cwd, entry.scope)),
	);
	return bindPreparedExtensions(preparedExtensions, cwd, eventBus);
}
