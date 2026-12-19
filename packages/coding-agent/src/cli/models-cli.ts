/**
 * `omp models` — list (`ls`, default), search (`find <substring>`), and `refresh` available models.
 * `ls`/`find` use the cache when fresh (`online-if-uncached`); only `refresh` forces the network
 * (`online`), the supported replacement for deleting `~/.omp/models.db` when the 24h cache lags.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	getEffectiveTokenCost,
	getModelPricingStatus,
	getUpstreamPin,
	routedModelsAreEqual,
} from "@oh-my-pi/pi-catalog/models";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { formatNumber, getProjectDir, isRecord } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import type { ConfigError } from "../config/config-file";
import { ModelRegistry } from "../config/model-registry";
import { filterAvailableModelsByEnabledPatterns } from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import { SKIPPED_MODELS_CONFIG_ENTRIES_STAGE } from "../config/models-config";
import { setCommandConfigValuesEnabled } from "../config/resolve-config-value";
import { Settings } from "../config/settings";
import { discoverAndLoadExtensions, ExtensionRunner, emitSessionShutdownEvent } from "../extensibility/extensions";
import { cfgDisabledExtensions, cfgExtensions } from "../extensibility/settings";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import { SessionManager } from "../session/session-manager";
import { EventBus } from "../utils/event-bus";

export type ModelsAction = "ls" | "find" | "refresh";

export interface ModelsCommandArgs {
	action: ModelsAction;
	/** Search substring for `find`, or optional filter for `ls`. */
	pattern?: string;
	flags: {
		json?: boolean;
		/** Catalog kind to list; defaults to chat models. */
		kind?: ModelKind | "all";
		/** CLI `-e <path>` extension paths to load before listing (issue #905). */
		extensions?: string[];
		/** Skip extension discovery; only load explicit `extensions`. */
		noExtensions?: boolean;
		/** Extra `config.yml` overlays to apply for this invocation. */
		config?: string[];
	};
}

/** Action keywords; any other first token (e.g. `openai-codex`) filters the `ls` view, so `omp models <provider>` works. */
const KNOWN_ACTIONS: Record<string, ModelsAction> = { ls: "ls", list: "ls", find: "find", refresh: "refresh" };

/** Resolve the two positional args into an action + filter (provider names fall through to `ls`). */
export function resolveModelsArgs(
	first: string | undefined,
	second: string | undefined,
): { action: ModelsAction; pattern: string | undefined } {
	const known = first === undefined ? undefined : KNOWN_ACTIONS[first];
	return known ? { action: known, pattern: second } : { action: "ls", pattern: first };
}

function writeLine(line = ""): void {
	process.stdout.write(`${line}\n`);
}

function formatLimit(n: number | null): string {
	return n === null ? "-" : formatNumber(n);
}

function byProviderThenId(left: Model<Api>, right: Model<Api>): number {
	return left.provider.localeCompare(right.provider) || left.id.localeCompare(right.id);
}

/** One `--json` row; `compat` holds sparse overrides in force with `extraBody` values redacted, null when none. */
function toModelJson(model: Model<Api>, enabled = true) {
	// Scalar legs report the card in force now, not the one current when the row was built.
	const { input, output, cacheRead, cacheWrite } = getEffectiveTokenCost(model.cost);
	const upstream = getUpstreamPin(model);
	return {
		provider: model.provider,
		kind: modelKind(model),
		id: model.id,
		selector: upstream
			? `${model.provider}/${model.id}@${upstream}`
			: `${model.provider}/${model.id}`,
		enabled,
		name: model.name,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		thinking: model.thinking ? getSupportedEfforts(model) : null,
		input: model.input,
		cost: { ...model.cost, input, output, cacheRead, cacheWrite },
		pricingStatus: getModelPricingStatus(model),
		compat: compatOverridesJson(model.compatConfig),
	};
}

/** `extraBody` may carry credentials, so only its keys are reported. */
function compatOverridesJson(config: object | undefined): Record<string, unknown> | null {
	if (!config || !Object.keys(config).length) return null;
	const out = redactCompatBody(config);
	if (isRecord(out.whenThinking)) out.whenThinking = redactCompatBody(out.whenThinking);
	return out;
}

function redactCompatBody(config: object): Record<string, unknown> {
	const out: Record<string, unknown> = { ...config };
	if (isRecord(out.extraBody)) {
		out.extraBody = Object.fromEntries(Object.keys(out.extraBody).map(key => [key, "[redacted]"]));
	}
	return out;
}

const MODEL_COLUMNS: readonly { header: string; right?: boolean }[] = [
	{ header: "model" },
	{ header: "context", right: true },
	{ header: "max-out", right: true },
	{ header: "thinking" },
	{ header: "images" },
	{ header: "audio" },
];

/** Box-drawing table of plain-text (ANSI-free) cells; bold header and dim borders are no-ops off a TTY. */
function boxTable(rows: string[][]): string[] {
	const widths = MODEL_COLUMNS.map((column, index) =>
		Math.max(Bun.stringWidth(column.header), ...rows.map(row => Bun.stringWidth(row[index]!))),
	);
	const bar = chalk.dim("│");
	const rule = (left: string, middle: string, right: string) =>
		chalk.dim(`${left}${widths.map(width => "─".repeat(width + 2)).join(middle)}${right}`);
	const renderRow = (cells: string[], bold: boolean): string => {
		const padded = MODEL_COLUMNS.map((column, index) => {
			const cell = cells[index]!;
			const fill = " ".repeat(Math.max(0, widths[index]! - Bun.stringWidth(cell)));
			const aligned = column.right ? fill + cell : cell + fill;
			return bold ? chalk.bold(aligned) : aligned;
		});
		return `${bar} ${padded.join(` ${bar} `)} ${bar}`;
	};
	return [
		rule("┌", "┬", "┐"),
		renderRow(
			MODEL_COLUMNS.map(column => column.header),
			true,
		),
		rule("├", "┼", "┤"),
		...rows.map(row => renderRow(row, false)),
		rule("└", "┴", "┘"),
	];
}

/** The two registry reads the listing performs; structural so rendering needs no full {@link ModelRegistry}. */
export interface ModelsListingSource {
	/** Return models available for the selected catalog kind, or every kind for `all`. */
	getAvailable(kind?: ModelKind | "all"): Model<Api>[];
	getError(): ConfigError | undefined;
}

/** Extra render inputs beyond the registry reads. */
export interface RenderProviderModelsOptions {
	/** Enabled-model patterns; when non-empty, JSON rows are annotated with whether each model passes the allow-list. */
	enabledModelPatterns?: readonly string[];
	/** Settings the patterns resolve against (role aliases, match preferences). */
	settings?: Settings;
}

/** Render `omp models ls`/`find` as one box table per provider, for chat models by default or the requested kind. */
export function renderProviderModels(
	source: ModelsListingSource,
	action: ModelsAction,
	pattern: string | undefined,
	json: boolean,
	kind: ModelKind | "all" = "chat",
	options?: RenderProviderModelsOptions,
): void {
	const { enabledModelPatterns, settings } = options ?? {};
	const available = source.getAvailable(kind);
	const needle = pattern?.toLowerCase();
	// `ls <provider>` prefers an exact provider match; otherwise (and always for `find`) match by substring.
	const exact = needle && action !== "find" ? available.filter(m => m.provider.toLowerCase() === needle) : [];
	const filtered = !needle
		? available
		: exact.length > 0
			? exact
			: available.filter(
					model =>
						`${model.provider}/${model.id}`.toLowerCase().includes(needle) ||
						model.name.toLowerCase().includes(needle) ||
						providerDisplayName(model.provider).toLowerCase().includes(needle),
				);
	const sorted = filtered.toSorted(byProviderThenId);
	const configError = source.getError();
	const configWarning =
		configError?.other?.stage === SKIPPED_MODELS_CONFIG_ENTRIES_STAGE
			? "Warning: models.yml validation failed — the entries named below were skipped"
			: "Warning: models.yml validation failed — custom providers disabled";

	if (json) {
		if (configError) process.stderr.write(`${configWarning}\n${configError.message}\n`);
		// Annotate, never filter: the full catalog stays listed, as before, but rows the
		// enabledModels allow-list excludes are flagged so consumers need not guess.
		// Membership resolves against the chat pool the session uses, whatever kind is
		// displayed, and resolved entries absent from the catalog (upstream pins,
		// Bedrock profiles) are emitted enabled beside their unpinned catalog row.
		const enabledModels = enabledModelPatterns?.length
			? filterAvailableModelsByEnabledPatterns(
					kind === "chat" ? available : source.getAvailable("chat"),
					enabledModelPatterns,
					settings,
				)
			: undefined;
		const enabled = enabledModels ? new Set(enabledModels) : undefined;
		const extras = enabledModels
			? enabledModels.filter(
					model =>
						(kind === "all" || modelKind(model) === kind) &&
						(needle === undefined ||
							(exact.length > 0
								? model.provider.toLowerCase() === needle
								: `${model.provider}/${model.id}`.toLowerCase().includes(needle) ||
									model.name.toLowerCase().includes(needle) ||
									providerDisplayName(model.provider).toLowerCase().includes(needle))) &&
						!available.some(row => routedModelsAreEqual(row, model)),
				)
			: [];
		const rows = extras.length ? [...sorted, ...extras].toSorted(byProviderThenId) : sorted;
		writeLine(
			JSON.stringify({ models: rows.map(model => toModelJson(model, !enabled || enabled.has(model))) }),
		);
		return;
	}
	if (configError) {
		writeLine(chalk.yellow(configWarning));
		for (const line of configError.message.split("\n")) writeLine(`  ${line}`);
		writeLine();
	}
	if (available.length === 0) {
		writeLine("No models available. Set API keys in environment variables.");
		return;
	}
	if (filtered.length === 0) {
		writeLine(`No models matching "${pattern}"`);
		return;
	}

	let firstProvider = true;
	for (const [provider, models] of Map.groupBy(sorted, model => model.provider)) {
		if (!firstProvider) writeLine();
		firstProvider = false;
		writeLine(`${chalk.bold.cyan(providerDisplayName(provider))} ${chalk.dim(`(${models.length})`)}`);
		const rows = models.map(model => [
			model.id,
			formatLimit(model.contextWindow),
			formatLimit(model.maxTokens),
			model.thinking ? getSupportedEfforts(model).join(",") : model.reasoning ? "yes" : "-",
			// Wire truth, not the declared `input`: the transport drops image parts for
			// models the catalog marks text-only (`compat.stripImageInput`, #9697).
			sendsImageInputOnWire(model) ? "yes" : "no",
			model.input.includes("audio") ? "yes" : "no",
		]);
		for (const line of boxTable(rows)) writeLine(line);
	}
}

/**
 * Options for {@link runModelsListing}: render the catalog from a caller-supplied registry after loading
 * extensions (CLI `-e` paths and `settings.extensions`) and discovering their providers (issue #905).
 * The caller is responsible for refreshing built-in providers.
 */
export interface RunModelsListingOptions {
	modelRegistry: ModelRegistry;
	cwd: string;
	action?: ModelsAction;
	pattern?: string;
	json?: boolean;
	/** Catalog kind to list; defaults to chat models. */
	kind?: ModelKind | "all";
	/** CLI-supplied extension paths (e.g. from `-e <path>`). */
	additionalExtensionPaths?: string[];
	/** Extension paths configured under `extensions:` in user settings. */
	settingsExtensions?: string[];
	/** Disabled extension ids from settings (`disabledExtensions`). */
	disabledExtensionIds?: string[];
	/** When true, exclude ambient factories and resolve only `additionalExtensionPaths`. */
	disableExtensionDiscovery?: boolean;
	/** Enabled-model patterns from settings; annotates the enabled flag on JSON rows. */
	enabledModelPatterns?: readonly string[];
	settings?: Settings;
}

export async function runModelsListing(options: RunModelsListingOptions): Promise<void> {
	const { modelRegistry, cwd, action = "ls", additionalExtensionPaths = [] } = options;
	const discover = !options.disableExtensionDiscovery;
	const extensionsResult = await discoverAndLoadExtensions(
		discover ? [...additionalExtensionPaths, ...(options.settingsExtensions ?? [])] : additionalExtensionPaths,
		cwd,
		new EventBus(),
		discover ? (options.disabledExtensionIds ?? []) : undefined,
		{ ambient: discover, includeAmbientHooks: false },
	);
	const { extensions, runtime, errors } = extensionsResult;
	const extensionRunner =
		extensions.length > 0
			? new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), modelRegistry)
			: undefined;

	try {
		for (const { path: extPath, error } of errors) {
			process.stderr.write(`Failed to load extension: ${extPath}: ${error}\n`);
		}
		// Mirror sdk.ts: drain pending provider registrations into the registry.
		const activeSources = extensions.map(extension => extension.path);
		modelRegistry.syncExtensionSources(activeSources);
		modelRegistry.clearSourceRegistrations(new Set(activeSources));
		for (const { name, config, sourceId } of runtime.pendingProviderRegistrations) {
			modelRegistry.registerProvider(name, config, sourceId);
		}
		runtime.pendingProviderRegistrations = [];
		// Discover runtime (extension) provider catalogs now that they are registered.
		await modelRegistry.refreshRuntimeProviders(action === "refresh" ? "online" : "online-if-uncached");

		for (const warning of modelRegistry.drainConfigWarnings()) {
			process.stderr.write(`${chalk.yellow(`Warning: ${warning}`)}\n`);
		}
		// A failed fetch otherwise looks identical to a provider with no models.
		for (const { provider, status, error } of modelRegistry.getDiscoveryFailures({
			runtimeOnly: action !== "refresh",
		})) {
			const detail = error?.replace(/\s+/g, " ").trim();
			process.stderr.write(
				`${chalk.yellow(`Warning: ${provider} model discovery failed (${status}): ${detail}`)}\n`,
			);
		}
		renderProviderModels(modelRegistry, action, options.pattern, options.json ?? false, options.kind ?? "chat", {
			enabledModelPatterns: options.enabledModelPatterns,
			settings: options.settings,
		});
	} finally {
		await emitSessionShutdownEvent(extensionRunner);
	}
}

/**
 * Entry point for the standalone `omp models` command: bootstraps auth storage, settings, and the
 * model registry, force/cache-refreshes built-in providers per action, then runs {@link runModelsListing}.
 */
export async function runModelsCommand({ action, pattern, flags }: ModelsCommandArgs): Promise<void> {
	if (action === "find" && !pattern?.trim()) {
		process.stderr.write("`omp models find` requires a search substring, e.g. `omp models find minimax`\n");
		process.exitCode = 1;
		return;
	}

	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd, configFiles: flags.config });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const refresh = action === "refresh";
	// Listing is metadata-only: never run `!command` API keys or headers. Only an
	// explicit `refresh` may mint command-backed credentials for live discovery.
	if (!refresh) setCommandConfigValuesEnabled(false);
	try {
		const modelRegistry = new ModelRegistry(authStorage);
		if (refresh && !flags.json && process.stderr.isTTY) {
			process.stderr.write("Refreshing models from all providers…\n");
		}
		await modelRegistry.refresh(
			refresh ? "online" : "online-if-uncached",
			refresh ? { refreshCommandCredentials: true } : undefined,
		);
		await runModelsListing({
			modelRegistry,
			cwd,
			action,
			pattern,
			json: flags.json ?? false,
			kind: flags.kind ?? "chat",
			additionalExtensionPaths: flags.extensions ?? [],
			settingsExtensions: cfgExtensions.get(settings),
			disabledExtensionIds: cfgDisabledExtensions.get(settings),
			disableExtensionDiscovery: Boolean(flags.noExtensions),
			enabledModelPatterns: cfgEnabledModels.get(settings),
			settings,
		});
	} finally {
		setCommandConfigValuesEnabled(true);
		authStorage.close();
	}
}
