/**
 * Shared plumbing for the benchmark-style CLI commands.
 *
 * Owns the three pieces every benchmark command needs before it can talk to a
 * provider: the auth/settings/model-registry runtime, selector → model
 * resolution (including the credential fallback that keeps a bare fuzzy id from
 * landing on an unauthenticated provider), and the injectable `streamSimple`
 * signature tests substitute for a synthetic stream. The injectable process
 * output hooks live here too.
 */
import type { ResolvedThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import { getProjectDir, logger } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import type { ApiKeyResolverModel } from "../config/api-key-resolver";
import { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveCliModel,
	resolveModelScope,
} from "../config/model-resolver";
import { formatModelSelectorValue } from "../config/model-selector";
import { cfgEnabledModels } from "../config/model-settings";
import { Settings } from "../config/settings";
import type { LiveBoardOutput } from "../modes/view-model/chrome/live-board";
import type { AuthStorage } from "../session/auth-storage";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { concreteThinkingLevel, resolveThinkingLevelForModel } from "../thinking/levels";

/** Process output hooks a benchmark command writes through; tests override them to capture output. */
export interface BenchOutputDeps {
	writeStdout?: (text: string) => void;
	writeStderr?: (text: string) => void;
	setExitCode?: (code: number) => void;
}

/** `deps`' output hooks, defaulting to the real stdout, stderr and `process.exitCode`. */
export function resolveBenchOutput(deps: BenchOutputDeps): Required<BenchOutputDeps> {
	return {
		writeStdout: deps.writeStdout ?? ((text: string) => process.stdout.write(text)),
		writeStderr: deps.writeStderr ?? ((text: string) => process.stderr.write(text)),
		setExitCode:
			deps.setExitCode ??
			((code: number) => {
				process.exitCode = code;
			}),
	};
}

/** Build stdout/stderr {@link LiveBoardOutput} adapters bound to `deps`, disabling TTY chrome in `--json` mode. */
export function createBenchBoardOutputs(
	deps: BenchOutputDeps & { stdoutIsTTY?: boolean },
	json: boolean,
): {
	stdout: LiveBoardOutput;
	stderr: LiveBoardOutput;
	writeStdout: (text: string) => void;
	writeStderr: (text: string) => void;
	setExitCode: (code: number) => void;
} {
	const { writeStdout, writeStderr, setExitCode } = resolveBenchOutput(deps);
	const interactive = deps.stdoutIsTTY ?? process.stdout.isTTY === true;
	const stdout: LiveBoardOutput = {
		isTTY: interactive && !json,
		get columns() {
			return process.stdout.columns;
		},
		get rows() {
			return process.stdout.rows;
		},
		write(text: string): boolean {
			writeStdout(text);
			return true;
		},
	};
	const stderr: LiveBoardOutput = {
		write(text: string): boolean {
			writeStderr(text);
			return true;
		},
	};
	return { stdout, stderr, writeStdout, writeStderr, setExitCode };
}

/** Compact USD cost formatter shared by benchmark boards and scoreboards. */
export function formatBenchCost(cost: number): string {
	return `$${cost >= 0.095 ? cost.toFixed(2) : cost.toFixed(3)}`;
}

/** Read a positive-integer benchmark flag or its default. */
export function normalizePositiveInteger(name: string, value: number | undefined, fallback: number): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`Expected --${name} to be a positive integer, got ${value}`);
	}
	return value;
}

/** Clamp a requested output budget to the model's limit, when known. */
export function benchMaxTokens(model: Model<Api>, maxTokens: number): number {
	return model.maxTokens !== null && Number.isFinite(model.maxTokens) && model.maxTokens > 0
		? Math.min(maxTokens, model.maxTokens)
		: maxTokens;
}

/** Run indexed benchmark work with bounded concurrency, returning results in input order. */
export async function runWithConcurrency<T>(
	count: number,
	concurrency: number,
	run: (index: number) => Promise<T>,
): Promise<T[]> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const results = new Array<T>(count);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < count) {
			const index = next++;
			results[index] = await run(index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(count, concurrency) }, worker));
	return results;
}

/** Outcome of {@link drainBenchStream}: the final message and when its first token arrived, or the error text. */
export type DrainedBenchStream =
	| { ok: true; message: AssistantMessage; firstTokenAt: number | undefined }
	| { ok: false; error: string };

/**
 * Drains a benchmark stream, optionally timing the first matching event. Stream and final-message errors fail the run.
 */
export async function drainBenchStream(
	stream: AssistantMessageEventStream,
	now: () => number,
	isFirstToken?: (event: AssistantMessageEvent) => boolean,
): Promise<DrainedBenchStream> {
	let firstTokenAt: number | undefined;
	let message: AssistantMessage | undefined;
	for await (const event of stream) {
		if (firstTokenAt === undefined && isFirstToken?.(event)) {
			firstTokenAt = now();
		}
		if (event.type === "error") {
			return { ok: false, error: event.error.errorMessage ?? "request failed" };
		}
		if (event.type === "done") {
			message = event.message;
		}
	}
	message ??= await stream.result();
	if (message.stopReason === "error" || message.errorMessage) {
		return { ok: false, error: message.errorMessage ?? "request failed" };
	}
	return { ok: true, message, firstTokenAt };
}

/** Injection point for the provider call; tests pass a synthetic event stream. */
export type StreamSimpleFn = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

/** Model catalog + credential surface a benchmark command depends on. */
export interface BenchModelRegistry {
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	getApiKey(model: Model<Api>, sessionId?: string): Promise<string | undefined>;
	resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	hasConfiguredAuth?(model: Model<Api>): boolean;
	/**
	 * Discovery-backed providers the catalog may still need to fetch
	 * (models.yml discovery, ollama, llama.cpp, lm-studio). Absent on
	 * hand-rolled test registries, which opt out of the fallback pass.
	 */
	getDiscoverableProviders?(): string[];
	/** Cache-aware discovery pass; absent when the registry cannot fetch. */
	refresh?(): Promise<void>;
}

/** Live registry plus the settings and teardown hook backing it. */
export interface BenchRuntime {
	modelRegistry: BenchModelRegistry;
	oauth?: AuthStorage["oauth"];
	settings?: Settings;
	close?: () => void;
}

/** One resolved benchmark subject: the selector the user typed and what it became. */
export interface BenchTarget {
	selector: string;
	model: Model<Api>;
	thinking: ResolvedThinkingLevel | undefined;
}

/** Open the auth vault, settings (plus `configFiles` overlays), and model registry for a benchmark run. */
export async function createDefaultBenchRuntime(configFiles?: string[]) {
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd, configFiles });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		const modelRegistry = new ModelRegistry(authStorage);
		await modelRegistry.hydrateCredentialScopedModelCaches();
		await loadCliExtensionProviders(modelRegistry, settings, cwd);
		return {
			modelRegistry,
			oauth: authStorage.oauth,
			settings,
			close: () => authStorage.close(),
		};
	} catch (error) {
		authStorage.close();
		throw error;
	}
}

/** Highest-priority provider variant: native/OAuth transports outrank mirrors. */
function pickHighestPriorityProvider(models: Model<Api>[], providerOrder?: readonly string[]): Model<Api> | undefined {
	if (models.length <= 1) return models[0];
	const priority = buildModelProviderPriorityRank(providerOrder);
	return [...models].sort((a, b) => {
		const aRank = priority.get(a.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		const bRank = priority.get(b.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
		return aRank - bRank;
	})[0];
}

/**
 * Benchmarks resolve selectors against the entire catalog (credentials are
 * ignored), so an ambiguous id shared by several providers can land on one the
 * user never authenticated. For non-pinned selectors, redirect to an equivalent
 * model under a provider with configured auth. An explicit `provider/id`
 * selector is honored verbatim — even unauthenticated — so forced benchmarking
 * keeps working.
 */
function resolveAuthenticatedAlternative(
	selector: string,
	model: Model<Api>,
	modelRegistry: BenchModelRegistry,
	providerOrder?: readonly string[],
): Model<Api> | undefined {
	if (!modelRegistry.hasConfiguredAuth) return undefined;
	// A pinned `provider/...` selector is authoritative; never redirect off it.
	if (selector.trim().toLowerCase().startsWith(`${model.provider.toLowerCase()}/`)) return undefined;
	if (modelRegistry.hasConfiguredAuth(model)) return undefined;

	const seen = new Set<string>();
	const authenticated: Model<Api>[] = [];
	const consider = (candidate: Model<Api>): void => {
		const key = `${candidate.provider}/${candidate.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		if (modelRegistry.hasConfiguredAuth?.(candidate)) authenticated.push(candidate);
	};
	// Same-id fallback for equivalent entries under providers with configured auth.
	for (const candidate of modelRegistry.getAll()) {
		if (candidate.id === model.id) consider(candidate);
	}
	return pickHighestPriorityProvider(authenticated, providerOrder);
}

/**
 * Resolve every selector to a concrete model + thinking level, warning on
 * stderr when a selector was redirected to an authenticated provider. When any
 * selector misses the hydrated catalog, awaits one cache-aware discovery pass
 * and re-resolves every selector from the refreshed catalog before failing:
 * discovery-backed providers (models.yml discovery, ollama, llama.cpp,
 * lm-studio) ship no static models, and cached rows whose `Authorization`
 * header cannot be re-derived from config (#5780) drop every model of that
 * provider until a live probe runs. A refresh replaces the rows of every
 * touched discovery provider, so only a full re-resolve keeps all targets on
 * the same snapshot. Same lazy fallback the session boot path applies (issues
 * #6114, #6162) — the common path, where every selector resolves, never pays
 * for a fetch.
 *
 * @throws when any selector cannot be resolved; the message lists all failures.
 */
export async function resolveBenchTargets(
	selectors: string[],
	modelRegistry: BenchModelRegistry,
	settings: Settings | undefined,
	writeStderr: (text: string) => void,
): Promise<BenchTarget[]> {
	const preferences = getModelMatchPreferences(settings);
	// Resolution runs up to two passes (initial + post-refresh), and refresh
	// can change how an already-resolved selector redirects, so only the
	// final pass's warnings are real: each pass rebuilds the buffer, and it
	// is flushed once, so a warning that no longer applies is never printed.
	const warnings = new Map<string, string>();
	const warn = (selector: string, kind: string, text: string): void => {
		warnings.set(`${selector}\u0000${kind}`, text);
	};
	const resolvePass = (): Array<BenchTarget | string> => {
		warnings.clear();
		return selectors.map(selector => resolveOne(selector));
	};
	const resolveOne = (selector: string): BenchTarget | string => {
		// Benchmarks intentionally resolve against the full catalog first, then
		// apply the exact-id credential fallback below. Using the CLI resolver's
		// authenticated default here would silently redirect non-equivalent bare
		// ids and suppress the warning for equivalent cross-provider models.
		const result = resolveCliModel({
			cliModel: selector,
			modelRegistry,
			availableModels: modelRegistry.getAll(),
			settings,
			preferences,
		});
		if (result.error) return `${selector}: ${result.error}`;
		if (!result.model) return `${selector}: model not found`;
		if (result.warning) warn(selector, "resolver", result.warning);
		let model = result.model;
		const authSelector = result.configuredPatterns?.[result.configuredPatternIndex ?? 0] ?? selector;
		const authenticated = resolveAuthenticatedAlternative(
			authSelector,
			model,
			modelRegistry,
			preferences.providerOrder,
		);
		if (authenticated) {
			warn(
				selector,
				"redirect",
				`no credentials for "${model.provider}"; benchmarking ${formatModelString(authenticated)} instead. Pin "${formatModelString(model)}" to force it.`,
			);
			model = authenticated;
		}
		return {
			selector,
			model,
			thinking: resolveThinkingLevelForModel(model, concreteThinkingLevel(result.thinkingLevel)),
		};
	};
	let outcomes = resolvePass();
	if (
		outcomes.some(outcome => typeof outcome === "string") &&
		modelRegistry.refresh &&
		(modelRegistry.getDiscoverableProviders?.().length ?? 0) > 0
	) {
		await logger.time("resolveBenchTargetsDiscoveryFallback", () => modelRegistry.refresh!());
		// Refresh replaces the catalog rows of every touched discovery provider,
		// so re-resolve every selector — not just the misses — to keep all
		// targets on the same snapshot.
		outcomes = resolvePass();
	}
	for (const text of warnings.values()) writeStderr(`${chalk.yellow(`Warning: ${text}`)}\n`);
	const errors = outcomes.filter((outcome): outcome is string => typeof outcome === "string");
	if (errors.length > 0) {
		throw new Error(`Could not resolve ${errors.length === 1 ? "model" : "models"}:\n${errors.join("\n")}`);
	}
	return outcomes as BenchTarget[];
}

/**
 * Resolve the configured `enabledModels` scope to benchmark targets through the
 * same {@link resolveModelScope} startup and Ctrl+P cycling use, so each
 * entry's `:level` suffix carries over like a typed selector's. A scope that
 * collapses gets one cache-aware discovery pass, as at startup.
 *
 * @throws when `enabledModels` is unset or matches no available model; never
 * widens to the whole catalog.
 */
export async function resolveEnabledBenchTargets(
	modelRegistry: BenchModelRegistry,
	settings: Settings,
): Promise<BenchTarget[]> {
	const patterns = cfgEnabledModels.get(settings);
	if (patterns.length === 0) {
		throw new Error("--enabled needs an `enabledModels` scope, and none is configured");
	}
	const preferences = getModelMatchPreferences(settings);
	let scope = await resolveModelScope(patterns, modelRegistry, preferences, settings);
	if (scope.length === 0 && modelRegistry.refresh && (modelRegistry.getDiscoverableProviders?.().length ?? 0) > 0) {
		await modelRegistry.refresh();
		scope = await resolveModelScope(patterns, modelRegistry, preferences, settings);
	}
	if (scope.length === 0) {
		throw new Error(
			`No available model matches enabledModels (${patterns.join(", ")}); models without credentials are skipped`,
		);
	}
	return scope.map(({ model, thinkingLevel }) => {
		const thinking = resolveThinkingLevelForModel(model, thinkingLevel);
		return { selector: formatModelSelectorValue(formatModelStringWithRouting(model), thinking), model, thinking };
	});
}
