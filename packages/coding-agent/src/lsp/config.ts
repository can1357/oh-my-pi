import * as fs from "node:fs";
import * as path from "node:path";
import { $which, isRecord, logger, pathIsWithin, ptree, untilAborted, type WhichOptions } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { ClaudePluginRoot } from "../discovery/helpers";
import { throwIfAborted } from "../tools/tool-errors";
import {
	type ConfigFileAdapter,
	type ConfigFileSource,
	configFileSources,
	readConfigFile,
} from "../utils/config-file-sources";
import { BiomeClient } from "./clients/biome-client";
import { SwiftLintClient } from "./clients/swiftlint-client";
import DEFAULTS from "./defaults.json" with { type: "json" };
import type { ServerCapabilities, ServerConfig } from "./types";

export interface LspConfig {
	servers: Record<string, ServerConfig>;
	/** Idle timeout in milliseconds. If set, LSP clients will be shutdown after this period of inactivity. Disabled by default. */
	idleTimeoutMs?: number;
	/**
	 * Servers whose root markers are not in the session cwd itself, e.g. a monorepo
	 * root whose `package.json` or `go.mod` sits in a subdirectory. Each joins
	 * `servers` the first time a file is looked up below a directory holding one of
	 * its markers.
	 */
	nested?: {
		cwd: string;
		servers: Record<string, ServerConfig>;
		providerOwned?: ReadonlySet<string>;
		skipDefaultTypescriptSelection?: boolean;
		typescriptServerRoot?: string;
	};
	/** Servers a project marker called for whose binary does not resolve, with the command looked up. */
	unresolved?: Record<string, ServerConfig>;
}

// =============================================================================
// Default Server Configuration Loading
// =============================================================================

const PID_TOKEN = "$PID";

interface RawServerConfig extends Partial<ServerConfig> {
	extensionToLanguage?: unknown;
	initializationOptions?: unknown;
}

interface NormalizedConfig {
	servers: Record<string, RawServerConfig>;
	idleTimeoutMs?: number;
	disabled?: boolean;
}

/** Parse a config file as YAML (`.yaml`/`.yml`) or JSON. */
export function parseConfigContent(content: string, filePath: string): unknown {
	const extension = path.extname(filePath).toLowerCase();
	if (extension === ".yaml" || extension === ".yml") {
		return YAML.parse(content) as unknown;
	}
	return JSON.parse(content) as unknown;
}

function normalizeConfig(value: unknown): NormalizedConfig | null {
	if (!isRecord(value)) return null;

	const idleTimeoutMs = typeof value.idleTimeoutMs === "number" ? value.idleTimeoutMs : undefined;
	const disabled = value.disabled === true ? true : undefined;
	const rawServers = value.servers;

	const servers = (
		isRecord(rawServers)
			? rawServers
			: Object.fromEntries(Object.entries(value).filter(([key]) => key !== "idleTimeoutMs" && key !== "disabled"))
	) as Record<string, RawServerConfig>;
	return { servers, idleTimeoutMs, disabled };
}

function normalizeStringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const items = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
	return items.length > 0 ? items : null;
}
function normalizeExtensionToFileTypes(value: unknown): string[] | null {
	if (!isRecord(value)) return null;
	const extensions = Object.keys(value).filter(extension => extension.length > 0);
	return extensions.length > 0 ? extensions : null;
}

function normalizeCapabilities(value: unknown): ServerCapabilities | undefined {
	if (!isRecord(value)) return undefined;
	const capabilities: ServerCapabilities = {};
	if (typeof value.flycheck === "boolean") capabilities.flycheck = value.flycheck;
	if (typeof value.ssr === "boolean") capabilities.ssr = value.ssr;
	if (typeof value.expandMacro === "boolean") capabilities.expandMacro = value.expandMacro;
	if (typeof value.runnables === "boolean") capabilities.runnables = value.runnables;
	if (typeof value.relatedTests === "boolean") capabilities.relatedTests = value.relatedTests;
	return Object.keys(capabilities).length > 0 ? capabilities : undefined;
}

function normalizeWorkspaceReadyTimings(value: unknown): ServerConfig["workspaceReadyTimings"] | undefined {
	if (!isRecord(value)) return undefined;
	const timings: NonNullable<ServerConfig["workspaceReadyTimings"]> = {};
	if (typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs)) timings.timeoutMs = value.timeoutMs;
	if (typeof value.pollMs === "number" && Number.isFinite(value.pollMs)) timings.pollMs = value.pollMs;
	if (typeof value.settleMs === "number" && Number.isFinite(value.settleMs)) timings.settleMs = value.settleMs;
	if (typeof value.statusRequestTimeoutMs === "number" && Number.isFinite(value.statusRequestTimeoutMs)) {
		timings.statusRequestTimeoutMs = value.statusRequestTimeoutMs;
	}
	return Object.keys(timings).length > 0 ? timings : undefined;
}

function normalizeServerConfig(
	name: string,
	config: RawServerConfig,
	options?: { silent?: boolean },
): ServerConfig | null {
	const command = typeof config.command === "string" && config.command.length > 0 ? config.command : null;
	const fileTypes =
		normalizeStringArray(config.fileTypes) ?? normalizeExtensionToFileTypes(config.extensionToLanguage);
	const rootMarkers = normalizeStringArray(config.rootMarkers) ?? (config.extensionToLanguage ? ["."] : null);
	const languageId =
		typeof config.languageId === "string" && config.languageId.length > 0 ? config.languageId : undefined;
	const fingerprint =
		typeof config.fingerprint === "string" && config.fingerprint.length > 0 ? config.fingerprint : undefined;

	if (!command || !fileTypes || !rootMarkers) {
		if (!options?.silent) logger.warn("Ignoring invalid LSP server config (missing required fields).", { name });
		return null;
	}

	const args = Array.isArray(config.args)
		? config.args.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	const initOptions = isRecord(config.initOptions)
		? config.initOptions
		: isRecord(config.initializationOptions)
			? config.initializationOptions
			: undefined;
	const settings = isRecord(config.settings) ? config.settings : undefined;
	const disabled = typeof config.disabled === "boolean" ? config.disabled : undefined;
	const warmupTimeoutMs =
		typeof config.warmupTimeoutMs === "number" && Number.isFinite(config.warmupTimeoutMs)
			? config.warmupTimeoutMs
			: undefined;
	const workspaceReadyTimings = normalizeWorkspaceReadyTimings(config.workspaceReadyTimings);
	const capabilities = normalizeCapabilities(config.capabilities);
	const isLinter = typeof config.isLinter === "boolean" ? config.isLinter : undefined;
	const watchFiles = typeof config.watchFiles === "boolean" ? config.watchFiles : undefined;

	return {
		command,
		...(args !== undefined ? { args } : {}),
		fileTypes,
		...(languageId !== undefined ? { languageId } : {}),
		rootMarkers,
		...(initOptions !== undefined ? { initOptions } : {}),
		...(settings !== undefined ? { settings } : {}),
		...(fingerprint !== undefined ? { fingerprint } : {}),
		...(disabled !== undefined ? { disabled } : {}),
		...(warmupTimeoutMs !== undefined ? { warmupTimeoutMs } : {}),
		...(workspaceReadyTimings !== undefined ? { workspaceReadyTimings } : {}),
		...(capabilities !== undefined ? { capabilities } : {}),
		...(isLinter !== undefined ? { isLinter } : {}),
		...(watchFiles !== undefined ? { watchFiles } : {}),
	};
}

const adaptConfig: ConfigFileAdapter<NormalizedConfig> = (content, filePath) =>
	normalizeConfig(parseConfigContent(content, filePath));

function coerceServerConfigs(servers: Record<string, RawServerConfig>): Record<string, ServerConfig> {
	const result: Record<string, ServerConfig> = {};
	for (const [name, config] of Object.entries(servers)) {
		const normalized = normalizeServerConfig(name, config);
		if (normalized) {
			result[name] = normalized;
		}
	}
	return result;
}

function mergeServers(
	base: Record<string, ServerConfig>,
	overrides: Record<string, RawServerConfig>,
	providerOwned: Set<string>,
	isProvider: boolean,
): void {
	for (const [name, config] of Object.entries(overrides)) {
		if (!isRecord(config)) {
			logger.warn("Ignoring invalid LSP server config (expected an object).", { name });
			continue;
		}
		const previous = base[name];
		const normalized = previous
			? normalizeServerConfig(name, { ...previous, ...config })
			: normalizeServerConfig(name, config, { silent: config.disabled === true });
		if (!normalized) {
			if (previous) logger.warn("Ignoring invalid LSP overrides (keeping previous config).", { name });
			continue;
		}
		base[name] = normalized;
		if (isProvider) {
			const hasFingerprint = typeof config.fingerprint === "string" && config.fingerprint.length > 0;
			if (
				(typeof config.command === "string" && config.command.length > 0) ||
				hasFingerprint ||
				Array.isArray(config.args)
			) {
				providerOwned.add(name);
			}
		} else if (config.command !== undefined) {
			providerOwned.delete(name);
		}
	}
}

function applyRuntimeDefaults(
	servers: Record<string, ServerConfig>,
	providerOwned: ReadonlySet<string>,
): Record<string, ServerConfig> {
	const updated: Record<string, ServerConfig> = { ...servers };

	if (updated.biome && !providerOwned.has("biome")) {
		updated.biome = { ...updated.biome, createClient: BiomeClient.create };
	}

	if (updated.swiftlint && !providerOwned.has("swiftlint")) {
		updated.swiftlint = { ...updated.swiftlint, createClient: SwiftLintClient.create };
	}

	if (updated.omnisharp?.args) {
		const args = updated.omnisharp.args.map(arg => (arg === PID_TOKEN ? String(process.pid) : arg));
		updated.omnisharp = { ...updated.omnisharp, args };
	}

	return updated;
}

// =============================================================================
// Configuration Loading
// =============================================================================

/**
 * Check if any root marker file exists in the directory
 */
export function hasRootMarkers(cwd: string, markers: string[]): boolean {
	let entries: string[] | null = null;
	for (const marker of markers) {
		// Handle glob-like patterns (e.g., "*.cabal"). Root markers live at the
		// project root, so a one-level readdir is sufficient — and avoids
		// Bun.Glob descending into node_modules for patterns like "**/*.cabal".
		if (marker.includes("*")) {
			if (entries === null) {
				try {
					entries = fs.readdirSync(cwd);
				} catch {
					entries = [];
					logger.warn("Failed to list directory for glob root marker.", { marker, cwd });
				}
			}
			const glob = new Bun.Glob(marker);
			for (const entry of entries) {
				if (glob.match(entry)) {
					return true;
				}
			}
			continue;
		}
		const filePath = path.join(cwd, marker);
		if (fs.existsSync(filePath)) {
			return true;
		}
	}
	return false;
}

/**
 * Check whether any ancestor directory of a file is an LSP project root.
 */
export function hasRootMarkerAncestor(filePath: string, markers: string[]): boolean {
	if (markers.length === 0) return false;

	let dir = path.dirname(path.resolve(filePath));
	while (true) {
		if (hasRootMarkers(dir, markers)) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

// =============================================================================
// Local Binary Resolution
// =============================================================================

/**
 * Local bin directories to check before $PATH, ordered by priority.
 * Each entry maps a root marker to the bin directory to check.
 */
const PYTHON_ROOT_MARKERS = [
	"pyproject.toml",
	"ty.toml",
	"requirements.txt",
	"setup.py",
	"setup.cfg",
	"Pipfile",
	"pyrightconfig.json",
	"ruff.toml",
	".ruff.toml",
];

const LOCAL_BIN_PATHS: Array<{ markers: string[]; binDir: string }> = [
	// Node.js - check node_modules/.bin/
	{ markers: ["package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"], binDir: "node_modules/.bin" },
	// Python - check virtual environment bin directories
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".venv/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".venv/Scripts" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: "venv/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: "venv/Scripts" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".env/bin" },
	{ markers: PYTHON_ROOT_MARKERS, binDir: ".env/Scripts" },
	// Ruby - check vendor bundle and binstubs
	{ markers: ["Gemfile", "Gemfile.lock"], binDir: "vendor/bundle/bin" },
	{ markers: ["Gemfile", "Gemfile.lock"], binDir: "bin" },
	// Go - check project-local bin
	{ markers: ["go.mod", "go.sum", "go.work"], binDir: "bin" },
];

const WINDOWS_LOCAL_EXECUTABLE_EXTENSIONS = [".exe", ".cmd", ".bat"] as const;

function resolveLocalCommand(basePath: string): string | null {
	if (fs.existsSync(basePath)) return basePath;
	if (process.platform !== "win32") return null;

	// Package managers write Windows launchers with executable suffixes in node_modules/.bin.
	for (const extension of WINDOWS_LOCAL_EXECUTABLE_EXTENSIONS) {
		const candidate = `${basePath}${extension}`;
		if (fs.existsSync(candidate)) return candidate;
	}

	return null;
}

function resolveCommandFromLocalRoot(command: string, cwd: string): string | null {
	for (const { markers, binDir } of LOCAL_BIN_PATHS) {
		if (!hasRootMarkers(cwd, markers)) continue;
		const resolved = resolveLocalCommand(path.join(cwd, binDir, command));
		if (resolved) return resolved;
	}
	return null;
}

/** Controls project-local and PATH executable lookup. */
export interface ResolveCommandOptions extends Pick<WhichOptions, "cache" | "PATH"> {
	/** Ordered project roots checked before PATH; defaults to the command cwd. */
	localRoots?: readonly string[];
}

/**
 * Resolve a command to an executable path.
 * Checks project-local bin directories first for bare names, then falls back to $PATH.
 *
 * @param command - The command name (e.g., "typescript-language-server")
 * @param cwd - Working directory to search from
 * @returns Absolute path to the executable, or null if not found
 */
export function resolveCommand(command: string, cwd: string, options?: ResolveCommandOptions): string | null {
	if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
		return $which(path.resolve(cwd, command), { cache: options?.cache });
	}
	if (options?.localRoots) {
		for (const root of options.localRoots) {
			const resolved = resolveCommandFromLocalRoot(command, root);
			if (resolved) return resolved;
		}
	} else {
		const resolved = resolveCommandFromLocalRoot(command, cwd);
		if (resolved) return resolved;
	}

	if (!options) return $which(command);
	return $which(command, { cache: options.cache, PATH: options.PATH });
}

// =============================================================================
// TypeScript Server Selection
// =============================================================================

/**
 * Directory of the package that owns a resolved `tsc`/`tsgo` launcher, or null
 * when the layout is not a recognizable npm install.
 */
function typescriptPackageDir(tscPath: string): string | null {
	let realPath = tscPath;
	try {
		realPath = fs.realpathSync(tscPath);
	} catch {}
	const binDir = path.dirname(tscPath);
	const candidates = [
		// <pkg>/bin/tsc: symlinked node_modules/.bin and global installs
		...(path.basename(path.dirname(realPath)) === "bin" ? [path.dirname(path.dirname(realPath))] : []),
		// node_modules/.bin/tsc.cmd on Windows
		path.join(binDir, "..", "typescript"),
		// npm global prefix on Windows
		path.join(binDir, "node_modules", "typescript"),
	];
	for (const dir of candidates) {
		if (fs.existsSync(path.join(dir, "package.json"))) return dir;
	}
	return null;
}

/**
 * Whether the `tsc` at `tscPath` speaks LSP itself. TypeScript 7 dropped the JS
 * `lib/tsserver.js` that typescript-language-server wraps and exposes
 * `tsc --lsp --stdio` instead; older releases reject the flag with TS5023.
 * Outside an npm layout (e.g. nixpkgs) ask the compiler for its version, run in
 * `cwd` so version-manager shims resolve the project's pinned TypeScript.
 */
function typescriptSpeaksLsp(tscPath: string, cwd: string): boolean {
	const packageDir = typescriptPackageDir(tscPath);
	if (packageDir !== null) return !fs.existsSync(path.join(packageDir, "lib", "tsserver.js"));
	try {
		const { stdout } = Bun.spawnSync([tscPath, "--version"], { cwd, stderr: "ignore", timeout: 3_000 });
		const major = /^Version (\d+)\./.exec(stdout.toString())?.[1];
		return major !== undefined && Number(major) >= 7;
	} catch {
		return false;
	}
}

function preferredProviderTypescriptServer(
	servers: Record<string, ServerConfig>,
	providerOwned?: ReadonlySet<string>,
): ServerConfig | undefined {
	if (!providerOwned?.has("typescript-language-server") || providerOwned.has("typescript-native")) return;
	const server = servers["typescript-language-server"];
	return server?.resolvedCommand ? server : undefined;
}

/**
 * Keep exactly one of OMP's default TypeScript servers. `typescript-language-server`
 * needs `lib/tsserver.js`, which TypeScript 7 no longer ships; `tsc --lsp` exits
 * on older TypeScript.
 */
function selectTypescriptServer(
	servers: Record<string, ServerConfig>,
	cwd: string,
	providerOwned?: ReadonlySet<string>,
): void {
	const native = servers["typescript-native"];
	if (!native?.resolvedCommand) return;
	if (preferredProviderTypescriptServer(servers, providerOwned)) {
		delete servers["typescript-native"];
		return;
	}
	if (typescriptSpeaksLsp(native.resolvedCommand, cwd)) {
		delete servers["typescript-language-server"];
		return;
	}
	delete servers["typescript-native"];
	const server = servers["typescript-language-server"];
	const packageDir = typescriptPackageDir(native.resolvedCommand);
	if (!server || packageDir === null) return;
	// The choice above inspected the package behind `tsc`, but typescript-language-server
	// loads `node_modules/typescript`. Alias layouts split the two (`typescript` →
	// `@typescript/typescript6`, an API-only package without tsserver.js, while `.bin/tsc`
	// links `@typescript/old`), and the server then exits at initialize. `fallbackPath`
	// applies only when the workspace TypeScript is unusable, so regular layouts keep it.
	const tsserver = server.initOptions?.tsserver;
	const tsserverOptions = isRecord(tsserver) ? tsserver : {};
	if (tsserverOptions.fallbackPath !== undefined) return;
	servers["typescript-language-server"] = {
		...server,
		initOptions: {
			...server.initOptions,
			tsserver: { ...tsserverOptions, fallbackPath: path.join(packageDir, "lib", "tsserver.js") },
		},
	};
}

function readMarketplaceLspConfig(root: ClaudePluginRoot): NormalizedConfig | null {
	const catalogPaths = [
		path.resolve(root.path, "..", "..", "marketplace.json"),
		path.resolve(root.path, "..", "..", ".claude-plugin", "marketplace.json"),
	];

	for (const catalogPath of catalogPaths) {
		try {
			const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as unknown;
			if (!isRecord(catalog) || !Array.isArray(catalog.plugins)) continue;

			for (const plugin of catalog.plugins) {
				if (!isRecord(plugin) || plugin.name !== root.plugin) continue;

				const lspServers = plugin.lspServers;
				if (typeof lspServers === "string") {
					const configPath = path.resolve(root.path, lspServers);
					if (!pathIsWithin(root.path, configPath)) return null;
					return readConfigFile(configPath, adaptConfig);
				}
				if (isRecord(lspServers)) {
					return normalizeConfig({ servers: lspServers });
				}
				return null;
			}
		} catch {}
	}

	return null;
}

function marketplaceConfigSource(root: ClaudePluginRoot): ConfigFileSource<NormalizedConfig> {
	return {
		read: () => readMarketplaceLspConfig(root),
	};
}

const PROVIDER_TIMEOUT_MS = 10 * 60 * 1000;
const PROVIDER_PIPE_DRAIN_MS = 1_000;
const MAX_PROVIDER_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_PROVIDER_STDERR_BYTES = 16 * 1024;

export function hasLspConfigProvider(): boolean {
	return Boolean(process.env.PI_LSP_CONFIG_COMMAND?.trim());
}

interface ProviderPipeReader {
	read(): Promise<{ done?: false; value: Uint8Array } | { done: true }>;
}

async function readProviderStdout(reader: ProviderPipeReader, onOverflow: () => void): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	for (;;) {
		const result = await reader.read();
		if (result.done) return text + decoder.decode();
		const { value } = result;
		bytes += value.byteLength;
		if (bytes > MAX_PROVIDER_STDOUT_BYTES) {
			onOverflow();
			return "";
		}
		text += decoder.decode(value, { stream: true });
	}
}

function trimUtf8Tail(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.byteLength <= maxBytes) return text;
	let start = bytes.byteLength - maxBytes;
	// Advance past UTF-8 continuation bytes so we start on a valid code point boundary.
	while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) start++;
	return bytes.subarray(start).toString("utf8");
}

async function readProviderLspConfigAsync(cwd: string, signal?: AbortSignal): Promise<NormalizedConfig | null> {
	const command = process.env.PI_LSP_CONFIG_COMMAND?.trim();
	if (!command) return null;
	throwIfAborted(signal);

	try {
		const proc = ptree.spawn([command, cwd], {
			cwd,
			detached: process.platform !== "win32",
		});
		// Prevent unhandled rejection when proc.kill() aborts the child.
		proc.exited.catch(() => {});
		// Cancel through the reader: cancelling a locked stream directly rejects.
		const stdout = proc.stdout.getReader();
		const cancelStdout = () => {
			void stdout.cancel().catch(() => {});
		};
		const stopped = Promise.withResolvers<"abort" | "timeout" | "overflow">();
		const onAbort = () => stopped.resolve("abort");
		const onTimeout = () => stopped.resolve("timeout");
		const onOverflow = () => stopped.resolve("overflow");
		const timer = setTimeout(onTimeout, PROVIDER_TIMEOUT_MS);
		let running = true;
		let drainTimer: NodeJS.Timeout | undefined;
		const exited = proc.proc.exited.then(exitCode => {
			if (!running) return exitCode;
			running = false;
			clearTimeout(timer);
			// A detached descendant may keep the inherited pipes open after exit.
			drainTimer = setTimeout(cancelStdout, PROVIDER_PIPE_DRAIN_MS);
			return exitCode;
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		let killReason: ptree.Exception | undefined;
		try {
			const result = await Promise.race([
				Promise.all([exited, readProviderStdout(stdout, onOverflow)]),
				stopped.promise,
			]);
			throwIfAborted(signal);
			if (result === "overflow") {
				killReason = new ptree.AbortError("LSP config provider output exceeded size limit.", proc.peekStderr());
				logger.warn("LSP config provider output exceeded size limit.", { command, cwd });
				return null;
			}
			if (result === "timeout") {
				killReason = new ptree.TimeoutError(PROVIDER_TIMEOUT_MS, proc.peekStderr());
				logger.warn("LSP config provider timed out.", { command, cwd });
				return null;
			}
			if (result === "abort") {
				killReason = new ptree.AbortError(signal?.reason, proc.peekStderr());
				throwIfAborted(signal);
				return null;
			}
			const [exitCode, output] = result;
			if (exitCode !== 0 || proc.proc.signalCode != null) {
				await Promise.race([proc.exited.catch(() => null), stopped.promise, Bun.sleep(PROVIDER_PIPE_DRAIN_MS)]);
				throwIfAborted(signal);
				logger.warn("LSP config provider failed.", {
					command,
					cwd,
					exitCode,
					signalCode: proc.proc.signalCode,
					stderr: trimUtf8Tail(proc.peekStderr(), MAX_PROVIDER_STDERR_BYTES).trim(),
				});
				return null;
			}
			return parseProviderConfig(output.trim(), command, cwd);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (running || killReason !== undefined) {
				running = false;
				proc.kill(killReason ?? new ptree.AbortError(signal?.reason, proc.peekStderr()));
			}
			clearTimeout(drainTimer);
			cancelStdout();
		}
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("Could not run LSP config provider.", { command, cwd, error: String(error) });
		return null;
	}
}

function parseProviderConfig(output: string, command: string, cwd: string): NormalizedConfig | null {
	if (!output) return null;
	try {
		const config = normalizeConfig(JSON.parse(output));
		if (config) return config;
	} catch {
		// Invalid JSON is handled the same way as a non-object result.
	}
	logger.warn("LSP config provider did not return a JSON config object.", { command, cwd });
	return null;
}

/** Default idle shutdown for language servers; `idleTimeoutMs: 0` (or negative) disables it. */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Load local LSP configuration without invoking the provider.
 *
 * Priority (highest to lowest):
 * 1. Project root: `<cwd>/lsp.*` (including hidden variants)
 * 2. Project config dir: `<cwd>/.omp/lsp.*`
 * 3. User config dir: `~/.omp/agent/lsp.*` (or the active agent directory)
 * 4. `PI_LSP_CONFIG_COMMAND` (async loads only)
 * 5. Plugin roots
 * 6. User home root: `~/lsp.*`
 * 7. Built-in defaults
 *
 * Sources are merged from lowest to highest priority, then filtered by project markers and binaries.
 *
 * Config file format (JSON or YAML):
 * ```json
 * {
 *   "servers": {
 *     "typescript-language-server": {
 *       "command": "typescript-language-server",
 *       "args": ["--stdio", "--log-level", "4"],
 *       "disabled": false
 *     },
 *     "my-custom-server": {
 *       "command": "/path/to/server",
 *       "args": ["--stdio"],
 *       "fileTypes": [".xyz"],
 *       "languageId": "xyz",
 *       "rootMarkers": [".xyz-project"]
 *     }
 *   }
 * }
 * ```
 */
export function loadConfig(cwd: string): LspConfig {
	return buildLspConfig(cwd);
}

export async function loadConfigAsync(cwd: string, signal?: AbortSignal): Promise<LspConfig> {
	const providerConfig = await readProviderLspConfigAsync(cwd, signal);
	throwIfAborted(signal);
	return buildLspConfig(cwd, providerConfig ? { read: () => providerConfig } : undefined);
}

function buildLspConfig(cwd: string, providerSource?: ConfigFileSource<NormalizedConfig>): LspConfig {
	let mergedServers = coerceServerConfigs(DEFAULTS);
	const providerOwned = new Set<string>();

	const configSources = configFileSources("lsp", cwd, adaptConfig, {
		providerSource,
		pluginRootSource: marketplaceConfigSource,
	}).reverse();

	let idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS;
	for (const source of configSources) {
		const parsed = source.read();
		if (!parsed) continue;
		if (parsed.disabled) {
			mergedServers = {};
			providerOwned.clear();
		}
		mergeServers(mergedServers, parsed.servers, providerOwned, source === providerSource);
		if (parsed.idleTimeoutMs !== undefined) {
			idleTimeoutMs = parsed.idleTimeoutMs;
		}
	}

	const native = mergedServers["typescript-native"];
	const selectDefaultTypescript =
		native?.command === DEFAULTS["typescript-native"].command &&
		!native.fingerprint &&
		!providerOwned.has("typescript-native");

	// Filter to servers whose project markers exist and whose binary resolves (local or $PATH)
	const servers: Record<string, ServerConfig> = {};
	const nested: Record<string, ServerConfig> = {};
	const unresolved: Record<string, ServerConfig> = {};
	const candidates = applyRuntimeDefaults(mergedServers, providerOwned);
	for (const name in candidates) {
		const config = candidates[name];
		if (config.disabled) continue;
		if (!hasRootMarkers(cwd, config.rootMarkers)) {
			if (config.rootMarkers.length > 0) nested[name] = config;
			continue;
		}
		const resolved = resolveCommand(config.command, cwd);
		if (!resolved) {
			unresolved[name] = config;
			continue;
		}
		servers[name] = { ...config, resolvedCommand: resolved };
	}
	if (selectDefaultTypescript) selectTypescriptServer(servers, cwd, providerOwned);

	return {
		servers,
		idleTimeoutMs,
		nested: { cwd, servers: nested, providerOwned, skipDefaultTypescriptSelection: !selectDefaultTypescript },
		unresolved,
	};
}

/**
 * The nearest directory from `filePath` up to (not including) `cwd` that holds
 * one of `markers`, or null when the file is outside `cwd` or none does.
 */
function nestedRootMarkerDir(filePath: string, cwd: string, markers: string[]): string | null {
	const root = path.resolve(cwd);
	let dir = path.dirname(path.resolve(filePath));
	while (dir !== root && dir.startsWith(root + path.sep)) {
		if (hasRootMarkers(dir, markers)) return dir;
		dir = path.dirname(dir);
	}
	return null;
}

const knownNestedMarkerDirs = new Map<string, Set<string>>();

function recordNestedMarkerDir(cwd: string, markerDir: string): void {
	const key = path.resolve(cwd);
	let dirs = knownNestedMarkerDirs.get(key);
	if (!dirs) {
		dirs = new Set();
		knownNestedMarkerDirs.set(key, dirs);
	}
	dirs.add(markerDir);
}

function resolveNestedServer(
	config: LspConfig,
	name: string,
	server: ServerConfig,
	cwd: string,
	markerDir: string,
): ServerConfig | undefined {
	recordNestedMarkerDir(cwd, markerDir);
	const resolvedCommand = resolveCommand(server.command, cwd, { localRoots: [markerDir, cwd] });
	if (resolvedCommand) return { ...server, resolvedCommand };
	(config.unresolved ??= {})[name] = server;
}

/**
 * Resolve valid nested server candidates for `reload *` without mutating `config`.
 * Preserves unchanged nested server identities across `shutdownStaleClients()` so
 * workspace reload never tombstones still-valid nested servers.
 */
export function getReloadNestedServers(config: LspConfig): Array<[string, ServerConfig]> {
	const nested = config.nested;
	if (!nested) return [];
	const rootKey = path.resolve(nested.cwd);
	const knownDirs = knownNestedMarkerDirs.get(rootKey);
	const rootProviderTs = !nested.skipDefaultTypescriptSelection
		? preferredProviderTypescriptServer(config.servers, nested.providerOwned)
		: undefined;
	const shadowedByRootProvider = (name: string, server: ServerConfig): boolean =>
		name === "typescript-native" &&
		rootProviderTs !== undefined &&
		!nested.providerOwned?.has(name) &&
		server.fileTypes.every(fileType => serverHandlesFile(rootProviderTs, fileType));

	const results: Array<[string, ServerConfig]> = [];
	for (const [name, server] of Object.entries(nested.servers)) {
		if (server.createClient || shadowedByRootProvider(name, server)) continue;
		const resolvedCommand = resolveCommand(server.command, nested.cwd);
		if (resolvedCommand) results.push([name, { ...server, resolvedCommand }]);
	}

	if (knownDirs) {
		for (const markerDir of knownDirs) {
			if (!fs.existsSync(markerDir)) {
				knownDirs.delete(markerDir);
				continue;
			}
			const activated: Record<string, ServerConfig> = {};
			for (const [name, server] of Object.entries(nested.servers)) {
				if (server.createClient || shadowedByRootProvider(name, server)) continue;
				if (!hasRootMarkers(markerDir, server.rootMarkers)) continue;
				const resolvedCommand = resolveCommand(server.command, nested.cwd, {
					localRoots: [markerDir, nested.cwd],
				});
				if (resolvedCommand) activated[name] = { ...server, resolvedCommand };
			}
			if (Object.keys(activated).length === 0) continue;
			if (!nested.skipDefaultTypescriptSelection) {
				selectTypescriptServer(activated, markerDir, nested.providerOwned);
			}
			for (const entry of Object.entries(activated)) {
				results.push(entry);
			}
		}
		if (knownDirs.size === 0) knownNestedMarkerDirs.delete(rootKey);
	}
	return results;
}

/**
 * Enable the nested servers that claim `filePath` and have a root marker between
 * it and the session cwd, resolving their binary from that project first.
 * Returns whether the active TypeScript language server can serve this scope.
 */
function activateNestedServers(config: LspConfig, filePath: string): boolean {
	const nested = config.nested;
	if (!nested) return true;
	const activated: Record<string, ServerConfig> = {};
	let projectDir: string | undefined;
	const typescriptName = "typescript-language-server";
	const scopedTypescript = nested.providerOwned?.has(typescriptName) ? nested.servers[typescriptName] : undefined;
	let inTypescriptRoot = !scopedTypescript;
	if (scopedTypescript && serverHandlesFile(scopedTypescript, filePath)) {
		const markerDir = nestedRootMarkerDir(filePath, nested.cwd, scopedTypescript.rootMarkers);
		if (markerDir) {
			// A provider server can resolve differently in each marked subproject.
			if (markerDir === nested.typescriptServerRoot) {
				inTypescriptRoot = true;
			} else {
				const server = resolveNestedServer(config, typescriptName, scopedTypescript, nested.cwd, markerDir);
				if (server) {
					activated[typescriptName] = server;
					nested.typescriptServerRoot = markerDir;
					inTypescriptRoot = true;
					projectDir = markerDir;
				}
			}
		}
	}

	const activeProviderTs = inTypescriptRoot
		? (scopedTypescript ?? preferredProviderTypescriptServer(config.servers, nested.providerOwned))
		: undefined;

	for (const [name, serverConfig] of Object.entries(nested.servers)) {
		if (name === typescriptName && scopedTypescript) continue;
		// Leave the default native server pending when a provider TypeScript server handles this file.
		if (
			name === "typescript-native" &&
			activeProviderTs &&
			serverHandlesFile(activeProviderTs, filePath) &&
			!nested.skipDefaultTypescriptSelection &&
			!nested.providerOwned?.has(name)
		) {
			continue;
		}
		if (!serverHandlesFile(serverConfig, filePath)) continue;
		const markerDir = nestedRootMarkerDir(filePath, nested.cwd, serverConfig.rootMarkers);
		if (!markerDir) continue;
		delete nested.servers[name];
		const server = resolveNestedServer(config, name, serverConfig, nested.cwd, markerDir);
		if (!server) continue;
		activated[name] = server;
		projectDir ??= markerDir;
	}
	if (projectDir !== undefined) {
		if (!nested.skipDefaultTypescriptSelection) selectTypescriptServer(activated, projectDir, nested.providerOwned);
		Object.assign(config.servers, activated);
	}
	return inTypescriptRoot;
}

function serverHandlesFile(serverConfig: ServerConfig, filePath: string): boolean {
	const ext = path.extname(filePath).toLowerCase();
	const extNoDot = ext.startsWith(".") ? ext.slice(1) : ext;
	const fileName = path.basename(filePath).toLowerCase();
	return serverConfig.fileTypes.some(fileType => {
		// Accept both `.ts` and `ts` forms in user config / fixtures so a
		// missing dot in `fileTypes` doesn't silently exclude the server
		// from extension-based routing (e.g. rename_file's relevance filter).
		const normalized = fileType.toLowerCase();
		const normalizedNoDot = normalized.startsWith(".") ? normalized.slice(1) : normalized;
		return (
			normalized === ext || normalized === fileName || normalizedNoDot === extNoDot || normalizedNoDot === fileName
		);
	});
}

// Cache config per cwd to avoid repeated file I/O
export const configCache = new Map<string, LspConfig>();
const configEpochs = new Map<string, number>();
const inFlightConfigs = new Map<string, InFlightConfigLoad>();

interface InFlightConfigLoad {
	controller: AbortController;
	promise: Promise<LspConfig>;
	superseded: boolean;
}

export function invalidateConfigCache(cwd: string): void {
	configCache.delete(cwd);
	configEpochs.set(cwd, (configEpochs.get(cwd) ?? 0) + 1);
	const load = inFlightConfigs.get(cwd);
	if (load) {
		inFlightConfigs.delete(cwd);
		load.superseded = true;
		load.controller.abort();
	}
}

/** Abort every in-flight config discovery (e.g. during process shutdown). */
export function abortInFlightConfigLoads(): void {
	for (const [cwd, load] of inFlightConfigs) {
		inFlightConfigs.delete(cwd);
		configEpochs.set(cwd, (configEpochs.get(cwd) ?? 0) + 1);
		load.superseded = true;
		load.controller.abort();
	}
}

export function getConfig(cwd: string): LspConfig {
	let config = configCache.get(cwd);
	if (!config) {
		config = loadConfig(cwd);
		// A local read must not cache a provider-less result for async discovery.
		if (!hasLspConfigProvider()) configCache.set(cwd, config);
	}
	return config;
}

export async function getConfigAsync(cwd: string, signal?: AbortSignal): Promise<LspConfig> {
	for (;;) {
		throwIfAborted(signal);
		const cached = configCache.get(cwd);
		if (cached) return cached;

		const epoch = configEpochs.get(cwd) ?? 0;
		let load = inFlightConfigs.get(cwd);
		if (!load) {
			const controller = new AbortController();
			const entry: InFlightConfigLoad = {
				controller,
				superseded: false,
				promise: loadConfigAsync(cwd, controller.signal)
					.then(config => {
						if ((configEpochs.get(cwd) ?? 0) === epoch && !controller.signal.aborted) {
							configCache.set(cwd, config);
						}
						return config;
					})
					.finally(() => {
						if (inFlightConfigs.get(cwd) === entry) inFlightConfigs.delete(cwd);
					}),
			};
			// Discovery outlives individual caller deadlines so later calls reuse the cached result.
			void entry.promise.catch(() => {});
			inFlightConfigs.set(cwd, entry);
			load = entry;
		}

		try {
			const config = await untilAborted(signal, load.promise);
			throwIfAborted(signal);
			if (!load.superseded && (configEpochs.get(cwd) ?? 0) === epoch) return config;
		} catch (error) {
			throwIfAborted(signal);
			if (!load.superseded) throw error;
		}
	}
}

// =============================================================================
// Server Selection
// =============================================================================

/**
 * Find all servers that can handle a file based on extension.
 * Returns servers sorted with primary (non-linter) servers first.
 */
export function getServersForFile(config: LspConfig, filePath: string): Array<[string, ServerConfig]> {
	const inTypescriptRoot = activateNestedServers(config, filePath);
	const matches: Array<[string, ServerConfig]> = [];
	const nested = config.nested;
	const providerTs =
		inTypescriptRoot && !nested?.skipDefaultTypescriptSelection
			? preferredProviderTypescriptServer(config.servers, nested?.providerOwned)
			: undefined;

	for (const [name, serverConfig] of Object.entries(config.servers)) {
		if (name === "typescript-language-server" && !inTypescriptRoot) continue;
		if (name === "typescript-native" && providerTs && serverHandlesFile(providerTs, filePath)) continue;
		if (serverHandlesFile(serverConfig, filePath)) {
			matches.push([name, serverConfig]);
		}
	}

	// Sort: primary servers (non-linters) first, then linters
	return matches.sort((a, b) => {
		const aIsLinter = a[1].isLinter ? 1 : 0;
		const bIsLinter = b[1].isLinter ? 1 : 0;
		return aIsLinter - bIsLinter;
	});
}

/**
 * Why no server handles `filePath`: each server that claims its file type and
 * what it lacks (a binary on PATH, or a root marker between the file and the
 * session cwd).
 */
export function describeMissingServers(config: LspConfig, filePath: string): string {
	const ext = path.extname(filePath) || path.basename(filePath);
	const reasons: string[] = [];
	for (const [name, serverConfig] of Object.entries(config.unresolved ?? {})) {
		if (serverHandlesFile(serverConfig, filePath)) {
			reasons.push(`${name}: \`${serverConfig.command}\` not found on PATH`);
		}
	}
	for (const [name, serverConfig] of Object.entries(config.nested?.servers ?? {})) {
		if (serverHandlesFile(serverConfig, filePath)) {
			reasons.push(`${name}: no ${serverConfig.rootMarkers.join(", ")} in the file's directory or its parents`);
		}
	}
	if (reasons.length === 0) return `No language server handles ${ext} files`;
	return `No language server for ${ext}:\n${reasons.map(reason => `  ${reason}`).join("\n")}`;
}

/**
 * Find the primary server for a file (prefers type-checkers over linters).
 * Used for operations like definition, hover, references that need type intelligence.
 */
export function getServerForFile(config: LspConfig, filePath: string): [string, ServerConfig] | null {
	const servers = getServersForFile(config, filePath);
	return servers.length > 0 ? servers[0] : null;
}

/**
 * Check if a server has a specific capability
 */
export function hasCapability(
	config: ServerConfig,
	capability: keyof NonNullable<ServerConfig["capabilities"]>,
): boolean {
	return config.capabilities?.[capability] === true;
}
