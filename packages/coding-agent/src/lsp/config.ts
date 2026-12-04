import * as fs from "node:fs";
import * as path from "node:path";
import {
	$which,
	isRecord,
	logger,
	pathIsWithin,
	pathIsWithinLexical,
	ptree,
	untilAborted,
	type WhichOptions,
} from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import type { ClaudePluginRoot } from "../discovery/helpers";
import { truncateTailBytes } from "../tools/streaming-output";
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
	 * Servers whose root markers are not in the session cwd itself. Inside the cwd (a monorepo
	 * package whose `package.json` or `go.mod` sits in a subdirectory), each joins `servers` the
	 * first time a file is looked up below a directory holding one of its markers. Files outside
	 * the cwd get the servers their nearest marker directory has markers for, resolved from PATH only:
	 * a project the agent merely touches is not trusted to supply binaries the way the session cwd is.
	 */
	nested?: NestedServers;
	/** Servers a project marker called for whose binary does not resolve, with the command looked up. */
	unresolved?: Record<string, ServerConfig>;
	/** Source policy this config was loaded under; nested servers resolve with it. */
	policy?: LspSourcePolicy;
}

/** Servers with no root marker in the session cwd; see {@link LspConfig.nested}. */
interface NestedServers {
	cwd: string;
	/** Not yet activated by a file inside `cwd`; activation moves each into {@link LspConfig.servers}. */
	servers: Record<string, ServerConfig>;
	/** Every nested server, resolved per project for files outside `cwd`. */
	candidates: Readonly<Record<string, ServerConfig>>;
	/** Servers of each marker directory outside `cwd`, built on its first lookup. */
	external: Map<string, ProjectServers>;
	/** Names the provider configured, whose command, args or fingerprint must win over defaults. */
	providerOwned?: ReadonlySet<string>;
	/** False when a user/provider TypeScript server pair must not be auto-pruned. */
	skipDefaultTypescriptSelection?: boolean;
	/** Marker directory each TypeScript definition was activated in. */
	typescriptServerRoots?: Map<string, string>;
	/** TypeScript servers each marker directory selected, so another scope's choice cannot leak in. */
	typescriptSelections?: Map<string, ReadonlySet<string>>;
}

/** The nested servers a project outside the session cwd has a root marker for, split by whether the binary resolves. */
interface ProjectServers {
	servers: Record<string, ServerConfig>;
	unresolved: Record<string, ServerConfig>;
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
 * Checks project-local bin directories first (bare names only), then falls back to $PATH.
 *
 * @param command - The command name (e.g., "typescript-language-server")
 * @param cwd - Working directory to search from
 * @returns Absolute path to the executable, or null if not found
 */
export function resolveCommand(command: string, cwd: string, options?: ResolveCommandOptions): string | null {
	// A path-like command names one file; joining it onto a project bin dir would turn
	// `/usr/bin/x` into `<root>/node_modules/.bin/usr/bin/x`. Resolve it from `cwd`,
	// which is what a provider emitting relative paths means.
	if (command.includes("/") || command.includes("\\")) {
		return $which(path.resolve(cwd, command), { cache: options?.cache });
	}
	for (const root of options?.localRoots ?? [cwd]) {
		const resolved = resolveCommandFromLocalRoot(command, root);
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

function fileTypeKey(fileType: string): string {
	const normalized = fileType.toLowerCase();
	return normalized.startsWith(".") ? normalized.slice(1) : normalized;
}

/** Whether `provider` claims every extension `target` claims. */
function serverCoversServer(provider: ServerConfig, target: ServerConfig): boolean {
	const covered = new Set(provider.fileTypes.map(fileTypeKey));
	return target.fileTypes.every(fileType => covered.has(fileTypeKey(fileType)));
}

/** The untouched built-in wrapper, which a provider-owned native server supersedes. */
function isDefaultLegacyTypescriptServer(server: ServerConfig | undefined): boolean {
	return server !== undefined && !server.fingerprint && isDefaultLegacyTypescriptCommand(server);
}

/** Whether the server still runs OMP's default wrapper command, whatever its provider fingerprint. */
function isDefaultLegacyTypescriptCommand(server: ServerConfig | undefined): boolean {
	const defaults = DEFAULTS["typescript-language-server"];
	return (
		server !== undefined &&
		server.command === defaults.command &&
		(server.args ?? []).join("\0") === defaults.args.join("\0")
	);
}

/**
 * Point the wrapper at the package behind `tsc` when the workspace TypeScript lacks
 * `lib/tsserver.js`. typescript-language-server loads `node_modules/typescript`; alias
 * layouts split the two (`typescript` → `@typescript/typescript6`, an API-only package
 * without tsserver.js, while `.bin/tsc` links `@typescript/old`), and the server then
 * exits at initialize. `fallbackPath` applies only when the workspace TypeScript is
 * unusable, so regular layouts keep the default resolution.
 */
function withTsserverFallback(server: ServerConfig, tscPath: string): ServerConfig | undefined {
	const packageDir = typescriptPackageDir(tscPath);
	if (packageDir === null) return;
	const tsserver = server.initOptions?.tsserver;
	const tsserverOptions = isRecord(tsserver) ? tsserver : {};
	if (tsserverOptions.fallbackPath !== undefined) return;
	return {
		...server,
		initOptions: {
			...server.initOptions,
			tsserver: { ...tsserverOptions, fallbackPath: path.join(packageDir, "lib", "tsserver.js") },
		},
	};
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

	const providerLegacy = providerOwned?.has("typescript-language-server") === true;
	const providerNative = providerOwned?.has("typescript-native") === true;
	if (providerLegacy && providerNative) return;
	if (providerLegacy) {
		const legacy = servers["typescript-language-server"];
		if (legacy) {
			const nativeSpeaksLsp = typescriptSpeaksLsp(native.resolvedCommand, cwd);
			// A provider wrapper that misses extensions keeps the native server for them only
			// when that server can serve LSP; TS 6 has no `--lsp` and nothing else covers them.
			if (serverCoversServer(legacy, native) || !nativeSpeaksLsp) {
				delete servers["typescript-native"];
			}
			// A fingerprint-only provider still runs the default wrapper; keep the alias fallback.
			if (isDefaultLegacyTypescriptCommand(legacy) && !nativeSpeaksLsp) {
				const fallback = withTsserverFallback(legacy, native.resolvedCommand);
				if (fallback) servers["typescript-language-server"] = fallback;
			}
			return;
		}
		// No provider server in this project scope: fall back to the built-in choice below.
	}
	if (providerNative) {
		// Keep the built-in legacy wrapper for extensions the provider-native server does not claim.
		const legacy = servers["typescript-language-server"];
		if (legacy && isDefaultLegacyTypescriptServer(legacy) && serverCoversServer(native, legacy)) {
			delete servers["typescript-language-server"];
		}
		return;
	}

	if (typescriptSpeaksLsp(native.resolvedCommand, cwd)) {
		const legacy = servers["typescript-language-server"];
		// Keep a wrapper that covers extensions the native server cannot serve.
		if (!legacy || serverCoversServer(native, legacy)) delete servers["typescript-language-server"];
		return;
	}
	delete servers["typescript-native"];
	const server = servers["typescript-language-server"];
	if (server) {
		const fallback = withTsserverFallback(server, native.resolvedCommand);
		if (fallback) servers["typescript-language-server"] = fallback;
	}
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

async function readProviderStdout(
	proc: ptree.ChildProcess,
	onOverflow: () => void,
	signal?: AbortSignal,
	stopSignal?: AbortSignal,
): Promise<string> {
	const body = await proc.stdoutBounded(MAX_PROVIDER_STDOUT_BYTES, { signal, stopSignal });
	if (!body) return "";
	if (body.truncated) {
		onOverflow();
		return "";
	}
	return new TextDecoder().decode(body.bytes);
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
		const drain = new AbortController();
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
			drainTimer = setTimeout(() => drain.abort(), PROVIDER_PIPE_DRAIN_MS);
			return exitCode;
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		let killReason: ptree.Exception | undefined;
		try {
			const stdout = readProviderStdout(proc, onOverflow, signal, drain.signal).catch(error => {
				if (signal?.aborted) return "";
				throw error;
			});
			const result = await Promise.race([Promise.all([exited, stdout]), stopped.promise]);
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
					stderr: truncateTailBytes(proc.peekStderr(), MAX_PROVIDER_STDERR_BYTES).text.trim(),
				});
				return null;
			}
			return parseProviderConfig(output.trim(), command, cwd);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (running || killReason !== undefined || signal?.aborted) {
				running = false;
				proc.kill(killReason ?? new ptree.AbortError(signal?.reason, proc.peekStderr()));
			}
			clearTimeout(drainTimer);
			drain.abort();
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
 * Config files are merged from lowest to highest priority; later files override earlier settings,
 * then the result is filtered by project markers and binaries.
 * `policy.projectConfig: false` drops sources 1-2 (and project-scoped plugins);
 * `policy.localBinaries: false` resolves server binaries from PATH only.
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
/** Which project-controlled sources LSP config loading may use (`lsp.projectConfig`, `lsp.localBinaries`). */
export interface LspSourcePolicy {
	/** Load server definitions from project files and project-scoped plugins. */
	projectConfig: boolean;
	/** Resolve server binaries from project-local bin directories before PATH. */
	localBinaries: boolean;
}

/** The policy the `lsp.projectConfig` / `lsp.localBinaries` defaults yield. Callers with a session pass its operator policy. */
export const DEFAULT_LSP_SOURCE_POLICY: Readonly<LspSourcePolicy> = { projectConfig: true, localBinaries: true };

/** User-level sources only: what the idle checker falls back to when no session loaded a config for a cwd. */
const USER_ONLY_SOURCE_POLICY: Readonly<LspSourcePolicy> = { projectConfig: false, localBinaries: false };

/** Lookup roots for project-local binaries: none when the policy forbids them. */
function localRootsFor(policy: LspSourcePolicy, roots: readonly string[]): ResolveCommandOptions {
	return { localRoots: policy.localBinaries ? roots : [] };
}

export function loadConfig(cwd: string, policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY): LspConfig {
	return buildLspConfig(cwd, policy);
}

export async function loadConfigAsync(
	cwd: string,
	signal?: AbortSignal,
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
): Promise<LspConfig> {
	const providerConfig = await readProviderLspConfigAsync(cwd, signal);
	throwIfAborted(signal);
	return buildLspConfig(cwd, policy, providerConfig ? { read: () => providerConfig } : undefined);
}

function buildLspConfig(
	cwd: string,
	policy: LspSourcePolicy,
	providerSource?: ConfigFileSource<NormalizedConfig>,
): LspConfig {
	let mergedServers = coerceServerConfigs(DEFAULTS);
	const providerOwned = new Set<string>();

	const configSources = configFileSources("lsp", cwd, adaptConfig, {
		providerSource,
		pluginRootSource: marketplaceConfigSource,
		project: policy.projectConfig,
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
	// Only an explicit different `tsc` command opts out of the built-in choice; a
	// fingerprint (provider or file) still runs the default binary and needs selection.
	const selectDefaultTypescript = native?.command === DEFAULTS["typescript-native"].command;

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
		const resolved = resolveCommand(config.command, cwd, localRootsFor(policy, [cwd]));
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
		nested: {
			cwd,
			servers: nested,
			candidates: { ...nested },
			external: new Map(),
			providerOwned,
			skipDefaultTypescriptSelection: !selectDefaultTypescript,
		},
		unresolved,
		policy,
	};
}

/** Whether `filePath` is `cwd` or below it, compared lexically. */
function isInside(filePath: string, cwd: string): boolean {
	return pathIsWithinLexical(path.resolve(cwd), path.resolve(filePath));
}

/**
 * The nearest directory from `filePath` upward that holds one of `markers`, or
 * null when none does. Files inside `cwd` stop below it (it lacks the markers,
 * or the server would not be nested); files outside it search to the filesystem root.
 */
function nestedRootMarkerDir(filePath: string, cwd: string, markers: string[]): string | null {
	let dir = path.dirname(path.resolve(filePath));
	const stop = isInside(dir, cwd) ? path.resolve(cwd) : null;
	while (dir !== stop) {
		if (hasRootMarkers(dir, markers)) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
	return null;
}

/** The nearest marker directory of the default TypeScript pair above `filePath`. */
function typescriptScopeDir(nested: NestedServers, filePath: string): string | null {
	const markers = new Set<string>();
	for (const name of ["typescript-language-server", "typescript-native"] as const) {
		for (const marker of nested.candidates[name]?.rootMarkers ?? []) markers.add(marker);
	}
	return markers.size === 0 ? null : nestedRootMarkerDir(filePath, nested.cwd, [...markers]);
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
	const resolvedCommand = resolveCommand(
		server.command,
		cwd,
		localRootsFor(config.policy ?? DEFAULT_LSP_SOURCE_POLICY, [markerDir, cwd]),
	);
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
	if (knownDirs) {
		for (const markerDir of knownDirs) {
			// Retire a scope whose directory or markers disappeared instead of
			// keeping its client alive on a bare PATH resolution.
			if (!fs.existsSync(markerDir)) {
				knownDirs.delete(markerDir);
				continue;
			}
			const activated: Record<string, ServerConfig> = {};
			for (const [name, server] of Object.entries(nested.candidates)) {
				if (server.createClient || shadowedByRootProvider(name, server)) continue;
				if (!hasRootMarkers(markerDir, server.rootMarkers)) continue;
				const resolvedCommand = resolveCommand(
					server.command,
					nested.cwd,
					localRootsFor(config.policy ?? DEFAULT_LSP_SOURCE_POLICY, [markerDir, nested.cwd]),
				);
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
 * Enable the nested servers that claim `filePath`, a file inside the session cwd, and have a
 * root marker between it and the cwd, resolving their binary from that project first.
 * Returns the provider TypeScript servers whose marker scope excludes this file.
 */
function activateNestedServers(config: LspConfig, filePath: string): ReadonlySet<string> {
	const nested = config.nested;
	const outOfScope = new Set<string>();
	if (!nested) return outOfScope;
	if (!isInside(filePath, nested.cwd)) {
		// External files resolve provider servers from their own project, never from the
		// cached copy a workspace subproject activated.
		for (const name of ["typescript-language-server", "typescript-native"] as const) {
			if (nested.providerOwned?.has(name) && nested.servers[name]) outOfScope.add(name);
		}
		return outOfScope;
	}
	const activated: Record<string, ServerConfig> = {};
	let projectDir: string | undefined;
	// Each provider TypeScript definition keeps its own marker scope; the other one must
	// still serve files outside it.
	for (const name of ["typescript-language-server", "typescript-native"] as const) {
		if (nested.providerOwned?.has(name) !== true) continue;
		const scoped = nested.servers[name];
		// Root markers place it in `config.servers`, or an earlier lookup activated it.
		if (!scoped) continue;
		if (!serverHandlesFile(scoped, filePath)) {
			outOfScope.add(name);
			continue;
		}
		const markerDir = nestedRootMarkerDir(filePath, nested.cwd, scoped.rootMarkers);
		if (!markerDir) {
			outOfScope.add(name);
			continue;
		}
		// A provider server can resolve differently in each marked subproject.
		if (markerDir === nested.typescriptServerRoots?.get(name)) continue;
		const server = resolveNestedServer(config, name, scoped, nested.cwd, markerDir);
		if (!server) {
			outOfScope.add(name);
			continue;
		}
		activated[name] = server;
		(nested.typescriptServerRoots ??= new Map()).set(name, markerDir);
		projectDir = markerDir;
	}

	const resolvedInScope: string[] = [];
	for (const [name, serverConfig] of Object.entries(nested.servers)) {
		// Provider TypeScript servers joined `config.servers` above when they claim this file.
		if (nested.providerOwned?.has(name) && (name === "typescript-language-server" || name === "typescript-native"))
			continue;
		if (!serverHandlesFile(serverConfig, filePath)) continue;
		const markerDir = nestedRootMarkerDir(filePath, nested.cwd, serverConfig.rootMarkers);
		if (!markerDir) continue;
		const server = resolveNestedServer(config, name, serverConfig, nested.cwd, markerDir);
		if (!server) {
			// Recorded in `config.unresolved`; do not look it up again for every file.
			delete nested.servers[name];
			continue;
		}
		activated[name] = server;
		resolvedInScope.push(name);
		projectDir ??= markerDir;
	}
	const tsScope = nested.skipDefaultTypescriptSelection ? null : typescriptScopeDir(nested, filePath);
	const tsRoute = (["typescript-language-server", "typescript-native"] as const).some(
		name =>
			(nested.candidates[name] !== undefined && serverHandlesFile(nested.candidates[name], filePath)) ||
			(config.servers[name] !== undefined && serverHandlesFile(config.servers[name], filePath)) ||
			(activated[name] !== undefined && serverHandlesFile(activated[name], filePath)),
	);
	if (tsScope !== null && tsRoute && !nested.typescriptSelections?.has(tsScope)) {
		// Both candidates decide which TypeScript server serves a marker scope. Servers
		// activated there earlier or at the workspace root still take part; a sibling
		// scope's selection never does. This also covers a scope whose names all
		// activated elsewhere, so no pending candidate remains for it here.
		const selection: Record<string, ServerConfig> = { ...activated };
		for (const name of ["typescript-language-server", "typescript-native"] as const) {
			if (selection[name]) continue;
			const candidate = nested.candidates[name];
			const markerDir =
				candidate && !nested.providerOwned?.has(name)
					? nestedRootMarkerDir(filePath, nested.cwd, candidate.rootMarkers)
					: null;
			// A containing package's marker scope still supplies the server for a deeper scope.
			if (candidate && markerDir !== null && isInside(tsScope, markerDir)) {
				const resolvedCommand = resolveCommand(
					candidate.command,
					nested.cwd,
					localRootsFor(config.policy ?? DEFAULT_LSP_SOURCE_POLICY, [markerDir, nested.cwd]),
				);
				if (resolvedCommand) {
					selection[name] = { ...candidate, resolvedCommand };
					continue;
				}
			}
			const root = nested.typescriptServerRoots?.get(name);
			const active = config.servers[name];
			if (active && (root === undefined || isInside(tsScope, root))) selection[name] = active;
		}
		selectTypescriptServer(selection, tsScope, nested.providerOwned);
		for (const name of Object.keys(activated)) {
			if (selection[name] === undefined) delete activated[name];
			else activated[name] = selection[name];
		}
		const chosen = new Set<string>();
		for (const name of ["typescript-language-server", "typescript-native"] as const) {
			if (selection[name] && !nested.providerOwned?.has(name)) chosen.add(name);
		}
		// A probe can win for a scope whose candidates never activated there; install it
		// so the scope filter does not leave the scope without its selected server.
		for (const name of chosen) {
			const server = selection[name];
			if (!server || config.servers[name] || activated[name]) continue;
			config.servers[name] = server;
			(nested.typescriptServerRoots ??= new Map()).set(name, tsScope);
			delete nested.servers[name];
		}
		if (chosen.size > 0) (nested.typescriptSelections ??= new Map()).set(tsScope, chosen);
	} else if (tsScope !== null) {
		// Reuse the cached choice; a pruned candidate that resolved again stays pending
		// instead of activating until a lookup in a scope that still needs it.
		const chosen = nested.typescriptSelections?.get(tsScope);
		for (const name of ["typescript-language-server", "typescript-native"] as const) {
			if (!nested.providerOwned?.has(name) && !chosen?.has(name)) delete activated[name];
		}
	}
	if (projectDir !== undefined) {
		// A server this scope pruned (a provider-native server covers it here) stays pending
		// for the sibling scopes it still serves.
		for (const name of resolvedInScope) {
			if (activated[name] === undefined) continue;
			if (name === "typescript-language-server" || name === "typescript-native") {
				(nested.typescriptServerRoots ??= new Map()).set(name, projectDir);
			}
			delete nested.servers[name];
		}
		Object.assign(config.servers, activated);
	}
	return outOfScope;
}

/** The servers of the project at `markerDir`, outside the session cwd, resolved from PATH on first use. */
function projectServers(nested: NestedServers, markerDir: string): ProjectServers {
	let project = nested.external.get(markerDir);
	if (project) return project;
	project = { servers: {}, unresolved: {} };
	for (const name in nested.candidates) {
		const serverConfig = nested.candidates[name];
		if (!hasRootMarkers(markerDir, serverConfig.rootMarkers)) continue;
		// No local roots: `.venv/bin` or `node_modules/.bin` of an arbitrary directory never runs.
		// A relative provider command still means the session cwd, never the external project.
		const resolved = resolveCommand(serverConfig.command, nested.cwd, { localRoots: [] });
		if (resolved) project.servers[name] = { ...serverConfig, resolvedCommand: resolved };
		else project.unresolved[name] = serverConfig;
	}
	if (!nested.skipDefaultTypescriptSelection) {
		selectTypescriptServer(project.servers, markerDir, nested.providerOwned);
	}
	nested.external.set(markerDir, project);
	return project;
}

/**
 * For a file outside the session cwd, each nested server that claims it with the project its
 * nearest root marker names (null when no directory above the file holds one). Empty for files inside the cwd.
 */
function externalProjects(config: LspConfig, filePath: string): Array<[string, ServerConfig, ProjectServers | null]> {
	const nested = config.nested;
	if (!nested || isInside(filePath, nested.cwd)) return [];
	const projects: Array<[string, ServerConfig, ProjectServers | null]> = [];
	for (const name in nested.candidates) {
		const serverConfig = nested.candidates[name];
		if (!serverHandlesFile(serverConfig, filePath)) continue;
		const markerDir = nestedRootMarkerDir(filePath, nested.cwd, serverConfig.rootMarkers);
		projects.push([name, serverConfig, markerDir === null ? null : projectServers(nested, markerDir)]);
	}
	return projects;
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

function policyKey(policy: LspSourcePolicy): string {
	return `${policy.projectConfig ? 1 : 0}${policy.localBinaries ? 1 : 0}`;
}

function cacheKey(cwd: string, policy: LspSourcePolicy): string {
	return `${cwd}\0${policyKey(policy)}`;
}

/**
 * Config per cwd, then per source policy, to avoid repeated file I/O. Sessions with different
 * operator policies share a cwd without seeing each other's configs; `delete(cwd)` drops every policy's.
 */
export const configCache = new Map<string, Map<string, LspConfig>>();

const configGenerations = new Map<string, number>();
const inFlightConfigs = new Map<string, InFlightConfigLoad>();

interface InFlightConfigLoad {
	cwd: string;
	controller: AbortController;
	promise: Promise<LspConfig>;
	superseded: boolean;
	shutdown: boolean;
}

export function invalidateConfigCache(cwd: string): void {
	configCache.delete(cwd);
	configGenerations.set(cwd, (configGenerations.get(cwd) ?? 0) + 1);
	for (const [key, load] of inFlightConfigs) {
		if (load.cwd !== cwd) continue;
		inFlightConfigs.delete(key);
		load.superseded = true;
		load.controller.abort();
	}
}

/** Abort every in-flight config discovery (e.g. during process shutdown). */
export function abortInFlightConfigLoads(): void {
	for (const [key, load] of inFlightConfigs) {
		inFlightConfigs.delete(key);
		configGenerations.set(load.cwd, (configGenerations.get(load.cwd) ?? 0) + 1);
		load.shutdown = true;
		load.superseded = true;
		load.controller.abort();
	}
}

/** The already loaded config for `cwd` under `policy`, without reading files or running the provider. */
export function getCachedConfig(
	cwd: string,
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
): LspConfig | undefined {
	return configCache.get(cwd)?.get(policyKey(policy));
}

/** The cached config for `cwd` under `policy` (the calling session's `cfgOperatorLspSources`). */
export function getConfig(cwd: string, policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY): LspConfig {
	let byPolicy = configCache.get(cwd);
	const key = policyKey(policy);
	let config = byPolicy?.get(key);
	if (!config) {
		config = loadConfig(cwd, policy);
		// A local read must not cache a provider-less result for async discovery.
		if (!hasLspConfigProvider()) {
			if (!byPolicy) {
				byPolicy = new Map();
				configCache.set(cwd, byPolicy);
			}
			byPolicy.set(key, config);
		}
	}
	return config;
}

export async function getConfigAsync(
	cwd: string,
	signal?: AbortSignal,
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
): Promise<LspConfig> {
	const key = cacheKey(cwd, policy);
	for (;;) {
		throwIfAborted(signal);
		const cached = configCache.get(cwd)?.get(policyKey(policy));
		if (cached) return cached;

		const generation = configGenerations.get(cwd) ?? 0;
		let load = inFlightConfigs.get(key);
		if (!load) {
			const controller = new AbortController();
			const entry: InFlightConfigLoad = {
				cwd,
				controller,
				superseded: false,
				shutdown: false,
				promise: loadConfigAsync(cwd, controller.signal, policy)
					.then(config => {
						if ((configGenerations.get(cwd) ?? 0) === generation && !controller.signal.aborted) {
							let byPolicy = configCache.get(cwd);
							if (!byPolicy) {
								byPolicy = new Map();
								configCache.set(cwd, byPolicy);
							}
							byPolicy.set(policyKey(policy), config);
						}
						return config;
					})
					.finally(() => {
						if (inFlightConfigs.get(key) === entry) inFlightConfigs.delete(key);
					}),
			};
			// Discovery outlives individual caller deadlines so later calls reuse the cached result.
			void entry.promise.catch(() => {});
			inFlightConfigs.set(key, entry);
			load = entry;
		}

		try {
			const config = await untilAborted(signal, load.promise);
			throwIfAborted(signal);
			// A shutdown must reject its waiters; a reload supersession may retry against fresh config.
			if (load.shutdown) throwIfAborted(load.controller.signal);
			if (!load.superseded && (configGenerations.get(cwd) ?? 0) === generation) return config;
		} catch (error) {
			throwIfAborted(signal);
			if (load.shutdown) throw error;
			if (!load.superseded) throw error;
		}
	}
}

/**
 * Idle timeout for clients rooted at `cwd`. Clients are shared across sessions, so this takes the
 * shortest positive timeout any session's loaded config set; with none loaded, user-level config decides.
 */
export function getIdleTimeoutMs(cwd: string): number | undefined {
	const byPolicy = configCache.get(cwd);
	if (!byPolicy || byPolicy.size === 0) return getConfig(cwd, USER_ONLY_SOURCE_POLICY).idleTimeoutMs;
	let shortest: number | undefined;
	let fallback: number | undefined;
	for (const config of byPolicy.values()) {
		const timeoutMs = config.idleTimeoutMs;
		if (timeoutMs !== undefined && timeoutMs > 0) {
			if (shortest === undefined || timeoutMs < shortest) shortest = timeoutMs;
		} else {
			fallback ??= timeoutMs;
		}
	}
	return shortest ?? fallback;
}

// =============================================================================
// Server Selection
// =============================================================================

/**
 * Find all servers that can handle a file based on extension.
 * Returns servers sorted with primary (non-linter) servers first.
 */
export function getServersForFile(config: LspConfig, filePath: string): Array<[string, ServerConfig]> {
	const nested = config.nested;
	const ownsLegacy = nested?.providerOwned?.has("typescript-language-server") === true;
	const ownsNative = nested?.providerOwned?.has("typescript-native") === true;
	const outOfScopeTs = activateNestedServers(config, filePath);
	const matches = new Map<string, ServerConfig>();
	for (const [name, serverConfig] of Object.entries(config.servers)) {
		// A provider TS server stays inside its marker scope; the other one covers the rest.
		if (outOfScopeTs.has(name)) continue;
		if (serverHandlesFile(serverConfig, filePath)) matches.set(name, serverConfig);
	}
	// A file outside the cwd is served by its own project's servers, never another project's.
	for (const [name, , project] of externalProjects(config, filePath)) {
		if (!project) continue;
		const server = project.servers[name];
		if (server) matches.set(name, server);
		// The external project's own TypeScript choice replaces the workspace's cached one.
		else if (name === "typescript-language-server" || name === "typescript-native") matches.delete(name);
	}

	// A nested TypeScript choice stays in the project that made it: another project's
	// selection must not leak in and start the wrong wrapper (or native) there.
	if (nested && isInside(filePath, nested.cwd)) {
		const scope = typescriptScopeDir(nested, filePath);
		const chosen = scope === null ? undefined : nested.typescriptSelections?.get(scope);
		if (chosen) {
			for (const name of ["typescript-language-server", "typescript-native"] as const) {
				if (!nested.providerOwned?.has(name) && !chosen.has(name)) matches.delete(name);
			}
		}
	}

	// A provider TypeScript server wins on files it claims; a partially covering one
	// leaves the other TypeScript server available for the remaining extensions.
	if (nested && !nested.skipDefaultTypescriptSelection && ownsLegacy !== ownsNative) {
		const providerName = ownsLegacy ? "typescript-language-server" : "typescript-native";
		const providerTs = matches.get(providerName);
		if (providerTs && serverHandlesFile(providerTs, filePath)) {
			matches.delete(ownsLegacy ? "typescript-native" : "typescript-language-server");
		}
	}
	// A file-sourced narrowed native server keeps the wrapper for extensions it drops;
	// on files it claims, the native server still wins. A native server cached from
	// another nested scope must not displace the wrapper for a workspace file.
	if (nested && !nested.skipDefaultTypescriptSelection && !ownsLegacy && !ownsNative) {
		const nativeTs = matches.get("typescript-native");
		const nativeRoot = nested.typescriptServerRoots?.get("typescript-native");
		const inside = isInside(filePath, nested.cwd);
		if (
			nativeTs &&
			serverHandlesFile(nativeTs, filePath) &&
			(!inside || nativeRoot === undefined || isInside(filePath, nativeRoot))
		) {
			matches.delete("typescript-language-server");
		}
	}

	// Sort: primary servers (non-linters) first, then linters
	return [...matches].sort((a, b) => {
		const aIsLinter = a[1].isLinter ? 1 : 0;
		const bIsLinter = b[1].isLinter ? 1 : 0;
		return aIsLinter - bIsLinter;
	});
}

/**
 * Why no server handles `filePath`: each server that claims its file type and
 * what it lacks (a binary on PATH, or a root marker above the file).
 */
export function describeMissingServers(config: LspConfig, filePath: string): string {
	const ext = path.extname(filePath) || path.basename(filePath);
	const reasons: string[] = [];
	for (const [name, serverConfig] of Object.entries(config.unresolved ?? {})) {
		if (serverHandlesFile(serverConfig, filePath)) {
			reasons.push(`${name}: \`${serverConfig.command}\` not found on PATH`);
		}
	}
	const missingMarker = (name: string, serverConfig: ServerConfig) =>
		`${name}: no ${serverConfig.rootMarkers.join(", ")} in the file's directory or its parents`;
	const nested = config.nested;
	if (nested && isInside(filePath, nested.cwd)) {
		for (const name in nested.servers) {
			const serverConfig = nested.servers[name];
			if (serverHandlesFile(serverConfig, filePath)) reasons.push(missingMarker(name, serverConfig));
		}
	}
	for (const [name, serverConfig, project] of externalProjects(config, filePath)) {
		if (!project) reasons.push(missingMarker(name, serverConfig));
		else if (project.unresolved[name]) reasons.push(`${name}: \`${serverConfig.command}\` not found on PATH`);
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
