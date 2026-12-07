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
import { hasFsCode, isEacces, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { type ExtensionModule, extensionModuleCapability } from "../../capability/extension-module";
import { type Hook, hookCapability } from "../../capability/hook";
import { isServiceTierFamily, isServiceTierForFamily } from "../../config/service-tier";
import { loadCapability } from "../../discovery";
import { getExtensionNameFromPath } from "../../discovery/helpers";
import type { ExecOptions } from "../../exec/exec";
import { execCommand } from "../../exec/exec";
import { getCodingAgentApi } from "../host-api";
import type { SendUserMessageOptions } from "../../session/agent-session";
import type { CustomMessagePayload } from "../../session/messages";
import type { FileDeleteFallbackHandler, FileWriteFallbackHandler } from "../../tools/file-write-fallback";
import { isFilesystemSourcePath } from "../../tools/path-utils";
import { NATIVE_TODO_BACKEND } from "../../tools/settings";
import { InternalUrlRouter } from "../../internal-urls/router";
import { EventBus } from "../../utils/event-bus";
import * as TypeBox from "../legacy-typebox";
import { resolveExtensionDirectory } from "./directory-resolution";
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from "../plugins/legacy-pi-compat";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "../plugins/loader";

import { resolvePath, withHostGuard } from "../utils";
import { TaskRuntimeRegistry, type TaskRuntimeCheckpoint } from "../../task/runtime/registry";
import type { TaskRuntime } from "../../task/runtime/types";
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
	taskRuntimeRegistrations: Array<{ runtime: TaskRuntime; sourceId: string }> = [];
	/** Session-owned runtime view: other sessions' extensions are not visible here. */
	readonly taskRuntimeRegistry = new TaskRuntimeRegistry();
	/** Who owns runtime disposal: the session, or a caller that preloaded this runtime. */
	#taskRuntimeOwnership: "session" | "caller" = "session";
	/** Every session-owned runtime ever registered, including suspended/unloaded ones. */
	readonly #sessionTaskRuntimes = new Set<TaskRuntime>();
	/** Nested extension-factory transactions; aborts and disposals fire only at the outermost commit. */
	readonly #taskRuntimeTransactions: Array<{ readonly pendingDisposals: Set<TaskRuntime> }> = [];
	/** Runtimes already disposed, so teardown and unload cannot double-dispose one. */
	readonly #disposedTaskRuntimes = new Set<TaskRuntime>();

	registerProvider(name: string, config: ProviderConfig, sourceId: string): void {
		this.pendingProviderRegistrations.push({ name, config, sourceId });
	}

	unregisterProvider(name: string): void {
		const remaining = this.pendingProviderRegistrations.filter(registration => registration.name !== name);
		this.pendingProviderRegistrations.splice(0, this.pendingProviderRegistrations.length, ...remaining);
	}

	/** Mark who owns runtime disposal; set by the session host after it knows whether it preloaded the runtime. */
	setTaskRuntimeOwnership(ownership: "session" | "caller"): void {
		this.#taskRuntimeOwnership = ownership;
	}

	registerTaskRuntime(runtime: TaskRuntime, sourceId: string): void {
		this.taskRuntimeRegistry.register(runtime, sourceId, {
			deferPreviousAbort: this.#taskRuntimeTransactions.length > 0,
		});
		this.taskRuntimeRegistrations.push({ runtime, sourceId });
		if (this.#taskRuntimeOwnership === "session") this.#sessionTaskRuntimes.add(runtime);
	}

	unregisterTaskRuntime(id: string, sourceId: string): void {
		const transaction = this.#taskRuntimeTransactions.at(-1);
		this.taskRuntimeRegistry.unregister(id, sourceId, { deferAbort: transaction !== undefined });
		const removed = new Set<TaskRuntime>();
		const remaining = this.taskRuntimeRegistrations.filter(registration => {
			if (registration.runtime.id === id && registration.sourceId === sourceId) {
				removed.add(registration.runtime);
				return false;
			}
			return true;
		});
		this.taskRuntimeRegistrations.splice(0, this.taskRuntimeRegistrations.length, ...remaining);
		// Explicit unload is terminal for that runtime instance; suspension below
		// keeps it registered in {@link #sessionTaskRuntimes} for resume/teardown.
		if (this.#taskRuntimeOwnership === "session") {
			for (const runtime of removed) {
				if (remaining.some(registration => registration.runtime === runtime)) continue;
				if (transaction) transaction.pendingDisposals.add(runtime);
				else this.#disposeTaskRuntime(runtime);
			}
		}
	}

	/** Snapshot exact runtime rows for a failed factory rollback. */
	checkpointTaskRuntimes(): TaskRuntimeCheckpoint {
		return this.taskRuntimeRegistry.checkpoint();
	}

	beginTaskRuntimeTransaction(): void {
		this.#taskRuntimeTransactions.push({ pendingDisposals: new Set() });
	}

	commitTaskRuntimeTransaction(): void {
		const transaction = this.#taskRuntimeTransactions.pop();
		if (!transaction) return;
		const parent = this.#taskRuntimeTransactions.at(-1);
		if (parent) {
			for (const runtime of transaction.pendingDisposals) parent.pendingDisposals.add(runtime);
			return;
		}
		this.taskRuntimeRegistry.commitPendingLifetimeAborts();
		const current = new Set(this.taskRuntimeRegistry.list());
		for (const runtime of transaction.pendingDisposals) {
			if (!current.has(runtime)) this.#disposeTaskRuntime(runtime);
		}
	}

	rollbackTaskRuntimeTransaction(checkpoint: TaskRuntimeCheckpoint): void {
		const transaction = this.#taskRuntimeTransactions.pop();
		const outermost = this.#taskRuntimeTransactions.length === 0;
		this.taskRuntimeRegistry.restore(checkpoint);
		if (outermost) this.taskRuntimeRegistry.abortPendingLifetimeAborts();
		if (!transaction) return;
		const checkpointRuntimes = new Set(checkpoint.entries.map(entry => entry.runtime));
		const current = new Set(this.taskRuntimeRegistry.list());
		for (const runtime of transaction.pendingDisposals) {
			if (!checkpointRuntimes.has(runtime) && !current.has(runtime)) this.#disposeTaskRuntime(runtime);
		}
	}

	/**
	 * Reconcile the selectable set with the loaded extensions. Suspending a
	 * source deactivates its runtimes and aborts their live lifetimes, so a
	 * running remote task cannot keep spending after the user unloads the
	 * extension. Other sources keep their registrations and in-flight work.
	 */
	syncTaskRuntimes(activeSources: ReadonlySet<string>): void {
		this.taskRuntimeRegistry.setActiveForOwners(owner => activeSources.has(owner));
		// Reconcile only the latest registration per (runtime id, owner). A
		// successful same-id replacement leaves the superseded row in history for
		// rollback, but replaying it here would abort the replacement it lost to.
		const latest = new Map<string, { runtime: TaskRuntime; sourceId: string }>();
		for (const registration of this.taskRuntimeRegistrations) {
			latest.set(`${registration.sourceId}\0${registration.runtime.id}`, registration);
		}
		for (const { runtime, sourceId } of latest.values()) {
			if (!activeSources.has(sourceId)) continue;
			const binding = this.taskRuntimeRegistry.binding(runtime.id);
			if (binding?.owner === sourceId && binding.runtime === runtime) continue;
			this.taskRuntimeRegistry.register(runtime, sourceId);
		}
		// Suspended runtimes stay in #sessionTaskRuntimes so they can resume and
		// so session teardown still disposes them; unloaded ones are disposed above.
	}

	/** Dispose one runtime exactly once. */
	#disposeTaskRuntime(runtime: TaskRuntime): void {
		if (this.#disposedTaskRuntimes.has(runtime)) return;
		this.#disposedTaskRuntimes.add(runtime);
		try {
			const disposal = runtime.dispose?.();
			if (disposal) {
				void disposal.catch(error =>
					logger.debug("Task runtime dispose failed", {
						id: runtime.id,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
		} catch (error) {
			logger.debug("Task runtime dispose failed", {
				id: runtime.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Session teardown: drop every extension runtime and release each session-owned runtime once. */
	disposeTaskRuntimes(): void {
		// A caller that preloaded this runtime owns its lifetime; leave both the
		// selectable entries and the runtime instances for that caller.
		if (this.#taskRuntimeOwnership !== "session") return;
		this.taskRuntimeRegistry.clearExtensions();
		this.taskRuntimeRegistrations.length = 0;
		for (const runtime of this.#sessionTaskRuntimes) this.#disposeTaskRuntime(runtime);
		this.#sessionTaskRuntimes.clear();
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
	readonly taskRuntimeRegistrations: Array<{ runtime: TaskRuntime; sourceId: string }> = [];

	get taskRuntimeRegistry() {
		return this.runtime.taskRuntimeRegistry;
	}

	setTaskRuntimeOwnership(ownership: "session" | "caller"): void {
		this.runtime.setTaskRuntimeOwnership(ownership);
	}

	checkpointTaskRuntimes(): TaskRuntimeCheckpoint {
		return this.runtime.checkpointTaskRuntimes();
	}

	beginTaskRuntimeTransaction(): void {
		this.runtime.beginTaskRuntimeTransaction();
	}

	commitTaskRuntimeTransaction(): void {
		this.runtime.commitTaskRuntimeTransaction();
	}

	rollbackTaskRuntimeTransaction(checkpoint: TaskRuntimeCheckpoint): void {
		this.runtime.rollbackTaskRuntimeTransaction(checkpoint);
	}

	syncTaskRuntimes(activeSources: ReadonlySet<string>): void {
		this.runtime.syncTaskRuntimes(activeSources);
	}

	disposeTaskRuntimes(): void {
		this.runtime.disposeTaskRuntimes();
	}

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

	registerTaskRuntime(runtime: TaskRuntime): void {
		this.runtime.registerTaskRuntime(runtime, this.extension.path);
	}

	unregisterTaskRuntime(id: string): void {
		this.runtime.unregisterTaskRuntime(id, this.extension.path);
	}
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	return {
		path: extensionPath,
		resolvedPath,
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
): Promise<void> {
	const providerRegistrationCheckpoint = [...runtime.pendingProviderRegistrations];
	const taskRuntimeRegistrationsCheckpoint = [...(runtime.taskRuntimeRegistrations ?? [])];
	runtime.beginTaskRuntimeTransaction?.();
	const taskRuntimeRegistryCheckpoint = runtime.checkpointTaskRuntimes?.();

	try {
		await factory(api);
		runtime.commitTaskRuntimeTransaction?.();
	} catch (error) {
		runtime.pendingProviderRegistrations.splice(
			0,
			runtime.pendingProviderRegistrations.length,
			...providerRegistrationCheckpoint,
		);
		// A failed factory must not leave half its runtimes selectable, and a
		// replaced earlier registration must come back. Restore the exact
		// registry rows: re-registering would reactivate a suspended runtime and
		// abort the lifetime unrelated in-flight runs hold.
		const taskRuntimeRegistrations = runtime.taskRuntimeRegistrations;
		if (taskRuntimeRegistrations) {
			const checkpointRuntimes = new Set(
				taskRuntimeRegistryCheckpoint?.entries.map(entry => entry.runtime) ??
					taskRuntimeRegistrationsCheckpoint.map(entry => entry.runtime),
			);
			for (const added of taskRuntimeRegistrations.slice(taskRuntimeRegistrationsCheckpoint.length)) {
				if (checkpointRuntimes.has(added.runtime)) continue;
				runtime.unregisterTaskRuntime(added.runtime.id, added.sourceId);
			}
			if (taskRuntimeRegistryCheckpoint) {
				runtime.rollbackTaskRuntimeTransaction?.(taskRuntimeRegistryCheckpoint);
			}
			taskRuntimeRegistrations.splice(0, taskRuntimeRegistrations.length, ...taskRuntimeRegistrationsCheckpoint);
		}
		throw error;
	}
}

/** Import one extension module and resolve its factory without binding it to a session. */
export async function importExtensionModule(extensionPath: string, cwd: string): Promise<PreparedExtension> {
	const resolvedPath = resolvePath(extensionPath, cwd);
	try {
		const module = (await withHostGuard(() => loadLegacyPiModule(resolvedPath))) as LoadedExtensionModule;
		const factory = getExtensionFactory(module);

		if (typeof factory !== "function") {
			return {
				path: extensionPath,
				factory: null,
				resolvedPath,
				error: `Extension does not export a valid factory function: ${extensionPath}`,
			};
		}

		return { path: extensionPath, factory, resolvedPath, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { path: extensionPath, factory: null, resolvedPath, error: `Failed to load extension: ${message}` };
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
		const extension = createExtension(extensionPath, imported.resolvedPath);
		const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus);
		await withHostGuard(() => runExtensionFactory(factory, api, runtime));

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
): Promise<Extension> {
	const extension = createExtension(name, name);
	const api = new ConcreteExtensionAPI(extension, runtime, cwd, eventBus);
	await runExtensionFactory(factory, api, runtime);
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
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: IExtensionRuntime,
): Promise<LoadExtensionsResult> {
	const preparedExtensions = await Promise.all(paths.map(extPath => importExtensionModule(extPath, cwd)));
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

async function discoverHooksInPackageRoot(root: string): Promise<string[]> {
	const hooks: string[] = [];
	for (const hookType of ["pre", "post"]) {
		const hookDir = path.join(root, "hooks", hookType);
		let entries: fs1.Dirent[];
		try {
			entries = await fs.readdir(hookDir, { withFileTypes: true });
		} catch (err) {
			if (isEnoent(err) || isEacces(err) || hasFsCode(err, "ENOTDIR") || hasFsCode(err, "EPERM")) continue;
			throw err;
		}
		for (const entry of entries) {
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				hooks.push(path.join(hookDir, entry.name));
			}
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
	options: { plugins: boolean; configuredLevel?: "user" | "project" },
): Promise<PackageExtensionModule[]> {
	const modules: PackageExtensionModule[] = [];
	if (options.plugins) {
		for (const plugin of await getEnabledPlugins(cwd)) {
			for (const entry of resolvePluginExtensionPaths(plugin)) {
				modules.push({ path: entry, level: plugin.scope, toggleable: true });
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
}

export async function discoverExtensionPaths(
	configuredPaths: string[],
	cwd: string,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<string[]> {
	const allPaths: string[] = [];
	const seen = new Set<string>();
	const disabled = new Set(disabledExtensionIds ?? []);
	const loadOptions = disabledExtensionIds ? { cwd, disabledExtensions: disabledExtensionIds } : { cwd };

	const isDisabledName = (name: string): boolean => disabled.has(`extension-module:${name}`);

	// Key on the real file so a symlink and its target load once, e.g. an
	// extensions/ symlink plus the same file passed with --extension. Missing
	// paths keep their lexical key so the loader still reports them.
	const addPath = async (extPath: string): Promise<void> => {
		const resolved = path.resolve(extPath);
		const key = await fs.realpath(resolved).catch(() => resolved);
		if (!seen.has(key)) {
			seen.add(key);
			allPaths.push(extPath);
		}
	};

	const addPaths = async (paths: string[]): Promise<void> => {
		for (const extPath of paths) {
			if (isDisabledName(getExtensionNameFromPath(extPath))) continue;
			await addPath(extPath);
		}
	};

	const ambient = options.ambient !== false;
	if (ambient) {
		// 1. Discover extension modules via capability API (native .omp/.pi only).
		// Scope the load to the native provider — the extension-module capability
		// also has claude/codex/opencode providers, and their items were
		// discarded here anyway (see #4198). The provider filter skips the walk
		// entirely instead of running three foreign directory scans and dropping
		// the results.
		const discovered = await loadCapability<ExtensionModule>(extensionModuleCapability.id, {
			...loadOptions,
			providers: ["native"],
		});
		for (const ext of discovered.items) {
			await addPath(ext.path);
		}
	}

	// 2. Discover JS/TS hook factories and bind them through the extension
	// runner, which owns the current runtime event bus. Non-ambient discovery
	// scans only this invocation's configured package roots; it must not consult
	// settings, installed packages, or process-global CLI injection state.
	if (ambient) {
		if (options.includeAmbientHooks !== false) {
			const hooks = await loadCapability<Hook>(hookCapability.id, loadOptions);
			for (const hookPath of hooks.items
				.map(hook => hook.path)
				.filter(hookPath => isExtensionFile(path.basename(hookPath)))) {
				await addPath(hookPath);
			}
		}
	} else {
		for (const configuredPath of configuredPaths) {
			await addPaths(await discoverHooksInPackageRoot(resolvePath(configuredPath, cwd)));
		}
	}

	// 3–4. Installed-plugin entries (ambient only), then explicitly configured
	// paths. Configured file paths bypass the disabled-name filter.
	for (const module of await listPackageExtensionModules(configuredPaths, cwd, { plugins: ambient })) {
		if (module.toggleable && isDisabledName(getExtensionNameFromPath(module.path))) continue;
		await addPath(module.path);
	}

	return allPaths;
}

/**
 * Discover and load extensions from standard locations. Composed of
 * {@link discoverExtensionPaths} (FS scan) + {@link loadExtensions}
 * (per-session binding).
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	eventBus?: EventBus,
	disabledExtensionIds?: string[],
	options: DiscoverExtensionPathOptions = {},
): Promise<LoadExtensionsResult> {
	const paths = await discoverExtensionPaths(configuredPaths, cwd, disabledExtensionIds, options);
	return loadExtensions(paths, cwd, eventBus);
}
