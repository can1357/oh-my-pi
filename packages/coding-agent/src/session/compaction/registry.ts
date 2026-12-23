/**
 * Unified registry of all compaction methods, their warm-prefix requirements,
 * manual `/compact` subcommand metadata, and scheduling resolution helpers.
 */

import {
	type CompactionSettings as EngineCompactionSettings,
	shouldUseProviderNativeCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import {
	canCacheMidTurnSideTurn,
	canCacheTurnEndHandoff,
	canCacheTurnEndSideTurn,
} from "@oh-my-pi/pi-catalog/compat/side-turn-cache";
import type { CompactionSettings } from "../context-settings";
import { COMPACTION_LABELS, isCompactionMethod } from "./labels";
import type {
	AutoCompactionReason,
	CompactMode,
	CompactionAvailabilityContext,
	CompactionMethod,
	CompactionMethodDef,
	ParsedCompactArgs,
} from "./types";

/** Canonical definitions for every supported compaction method. */
export const COMPACTION_METHOD_DEFS: readonly CompactionMethodDef[] = [
	{
		value: "remote",
		label: COMPACTION_LABELS.remote.pending,
		description:
			"Use provider-native server compaction (OpenAI Responses compact, Anthropic compaction beta, including on Bedrock) when the active route supports it",
		modeDescription:
			"Summarize via OpenAI-compatible or Anthropic server compaction, then fall back to a local summary",
		requiresWarmPrefix: true,
		runsOnActiveModel: true,
		autoAction: "remote",
		engineStrategy: "context-full",
		manualOverrides: { methodOrder: ["remote", "soft"] },
	},
	{
		value: "snapcompact",
		label: COMPACTION_LABELS.snapcompact.pending,
		description: "Archive history onto dense bitmap images the active vision model reads back; no LLM call",
		modeDescription: "Archive history onto dense bitmap images the model reads back (no LLM call)",
		requiresWarmPrefix: false,
		runsOnActiveModel: false,
		autoAction: "snapcompact",
		engineStrategy: "snapcompact",
		rejectsFocus: true,
		manualOverrides: { methodOrder: ["snapcompact"] },
	},
	{
		value: "handoff",
		label: COMPACTION_LABELS.handoff.pending,
		description: "Generate a handoff document and continue from it as the compaction summary",
		modeDescription: "Generate a handoff summary in the background and compact in place",
		requiresWarmPrefix: true,
		runsOnActiveModel: true,
		autoAction: "handoff",
		engineStrategy: "handoff",
		background: true,
		manualOverrides: { methodOrder: ["handoff"] },
	},
	{
		value: "spotlight",
		label: COMPACTION_LABELS.spotlight.pending,
		description:
			"Rank conversation context against the followup query with Spotlight and progressively trim to budget",
		modeDescription: "Rank context against a followup query with Spotlight and progressively trim to budget",
		requiresWarmPrefix: false,
		runsOnActiveModel: false,
		autoAction: "spotlight",
		engineStrategy: "spotlight",
		manualOverrides: { methodOrder: ["spotlight"] },
		condition: "spotlightEnabled",
	},
	{
		value: "shake",
		label: COMPACTION_LABELS.shake.pending,
		description: "Progressively compact and elide recoverable heavy content in place without an LLM call",
		modeDescription:
			"Progressively compact and elide heavy tool results, arguments, and blocks in place (no LLM call)",
		requiresWarmPrefix: false,
		runsOnActiveModel: false,
		autoAction: "shake",
		engineStrategy: "shake",
		rejectsFocus: true,
		manualOverrides: { methodOrder: ["shake"] },
	},
	{
		value: "smolscan",
		label: COMPACTION_LABELS.smolscan.pending,
		description: "Have the @smol model scan the turn index, mark key turns verbatim, and deliver a grounded digest",
		modeDescription: "Use @smol to extract and mark key turns verbatim tailored to a followup query",
		requiresWarmPrefix: false,
		runsOnActiveModel: false,
		autoAction: "smolscan",
		engineStrategy: "smolscan",
		manualOverrides: { methodOrder: ["smolscan"] },
	},
	{
		value: "soft",
		label: COMPACTION_LABELS.soft.pending,
		description: "Summarize in place with a compaction model without using server compaction",
		modeDescription: "Summarize locally with the active model (skip server compaction)",
		requiresWarmPrefix: true,
		runsOnActiveModel: false,
		autoAction: "context-full",
		engineStrategy: "context-full",
		manualOverrides: { methodOrder: ["soft"] },
	},
] as const;

const METHOD_DEF_BY_ID: Record<CompactionMethod, CompactionMethodDef> = Object.fromEntries(
	COMPACTION_METHOD_DEFS.map(def => [def.value, def]),
) as Record<CompactionMethod, CompactionMethodDef>;

/** Choices presented by the ordered compaction-method settings (`methodOrder` and `idleMethodOrder`). */
export const COMPACTION_METHOD_CHOICES = COMPACTION_METHOD_DEFS.map(({ value, label, description, condition }) => ({
	value,
	label,
	description,
	condition,
}));

/**
 * Default threshold/overflow fallback order: the methods that read the warm prompt cache in the
 * background first (server-native, then handoff), then local/fast methods, portable summary last.
 */
export const DEFAULT_COMPACTION_METHOD_ORDER: CompactionMethod[] = [
	"remote",
	"handoff",
	"snapcompact",
	"spotlight",
	"shake",
	"smolscan",
	"soft",
];

/** Default idle-compaction order: prefix-free methods run on cold resumption rather than on an idle timer. */
export const DEFAULT_IDLE_COMPACTION_METHOD_ORDER: CompactionMethod[] = ["spotlight", "shake"];

/** Look up the canonical {@link CompactionMethodDef} for `method`. */
export function getCompactionMethodDef(method: CompactionMethod): CompactionMethodDef {
	return METHOD_DEF_BY_ID[method];
}

/** Whether `method` is served by the active model itself, and so cannot run once that model has failed. */
export function runsOnActiveModel(method: CompactionMethod): boolean {
	return METHOD_DEF_BY_ID[method].runsOnActiveModel;
}

/** Whether `method` requires the active model's warm prompt-cache prefix (and therefore runs on the idle timer instead of cold resumption). */
export function requiresWarmPrefix(method: CompactionMethod): boolean {
	return METHOD_DEF_BY_ID[method].requiresWarmPrefix;
}

/**
 * Filter malformed entries and preserve first occurrence order from a configured
 * compaction-method preference list.
 */
export function resolveCompactionMethodOrder(value: unknown): CompactionMethod[] {
	if (!Array.isArray(value)) return [];
	const methods: CompactionMethod[] = [];
	for (const method of value) {
		if (isCompactionMethod(method) && !methods.includes(method)) methods.push(method);
	}
	return methods;
}

/**
 * Convert the selected method into the agent-core engine's compact flags.
 * The engine remains usable by SDK consumers that do not expose the coding
 * agent's ordered preference lists.
 */
export function resolveMethodSettings(
	settings: CompactionSettings,
	method: CompactionMethod,
): EngineCompactionSettings {
	return {
		...settings,
		strategy: METHOD_DEF_BY_ID[method].engineStrategy,
		remoteEnabled: method === "remote",
	};
}

/** Whether server compaction has either a configured endpoint or an active native route. */
export function canUseRemoteCompaction(model: Model | null | undefined, settings: EngineCompactionSettings): boolean {
	return (
		(typeof settings.remoteEndpoint === "string" && settings.remoteEndpoint.length > 0) ||
		(model !== null && model !== undefined && shouldUseProviderNativeCompaction(model, settings))
	);
}

/**
 * Whether `candidate` can run for `reason` on `model` under `settings` (ignoring
 * transient runtime availability like credentials or network reachability).
 */
export function isCompactionMethodUsable(
	candidate: CompactionMethod,
	reason: AutoCompactionReason,
	model: Model | undefined,
	settings: CompactionSettings,
	excludeMedia = false,
	availability?: CompactionAvailabilityContext,
): boolean {
	switch (candidate) {
		case "remote":
			return canUseRemoteCompaction(model, resolveMethodSettings(settings, candidate));
		case "snapcompact":
			return !excludeMedia && model !== undefined && sendsImageInputOnWire(model);
		case "handoff":
			return reason !== "overflow" && (reason !== "idle" || model === undefined || canCacheTurnEndSideTurn(model));
		case "spotlight":
			return availability?.spotlightAvailable !== false;
		case "shake":
		case "smolscan":
		case "soft":
			return true;
	}
}

/** Prefix-aware idle-compaction plan derived from `compaction.idleMethodOrder`. */
export interface IdleCompactionPlan {
	/** Usable methods in configured `idleMethodOrder`. */
	usable: CompactionMethod[];
	/** Methods that need the warm prefix (`requiresWarmPrefix === true`) — executed on the idle timer. */
	warmPrefixMethods: CompactionMethod[];
	/** Methods that do not need the warm prefix (`requiresWarmPrefix === false`) — executed on cold resumption. */
	coldResumeMethods: CompactionMethod[];
	/**
	 * True when the highest-priority usable idle method requires the warm prefix,
	 * meaning the idle timer should arm before prompt-cache expiry. False when the
	 * preferred idle method is prefix-free (so work defers to cold resumption).
	 */
	armsIdleTimer: boolean;
}

/**
 * Partition `compaction.idleMethodOrder` into warm-prefix (idle-timer) and
 * prefix-free (cold-resumption) methods for `model`.
 */
export function resolveIdleCompactionPlan(
	model: Model | undefined,
	settings: CompactionSettings,
	availability?: CompactionAvailabilityContext,
): IdleCompactionPlan {
	const configured = resolveCompactionMethodOrder(settings.idleMethodOrder);
	const usable = configured.filter(method =>
		isCompactionMethodUsable(method, "idle", model, settings, false, availability),
	);
	const warmPrefixMethods = usable.filter(requiresWarmPrefix);
	const coldResumeMethods = usable.filter(method => !requiresWarmPrefix(method));
	const first = usable[0];
	return {
		usable,
		warmPrefixMethods,
		coldResumeMethods,
		armsIdleTimer: first !== undefined && requiresWarmPrefix(first),
	};
}

/**
 * First configured method a threshold pass would run, or undefined when it is
 * local/prefix-free (`snapcompact`/`shake`/`spotlight`/`smolscan`) — those do not
 * speculate against the active model's prefix. `failed` methods are passed over.
 */
export function resolveSpeculationMethod(
	model: Model | null | undefined,
	settings: CompactionSettings,
	{ failed, spotlightAvailable }: { failed?: ReadonlySet<CompactionMethod>; spotlightAvailable?: boolean } = {},
): "remote" | "handoff" | "soft" | undefined {
	for (const candidate of resolveCompactionMethodOrder(settings.methodOrder)) {
		if (failed?.has(candidate)) continue;
		const available = isCompactionMethodUsable(candidate, "threshold", model ?? undefined, settings, false, {
			spotlightAvailable,
		});
		if (!available) continue;
		if (candidate === "handoff" && model != null && !canCacheMidTurnSideTurn(model)) {
			// A turn-end threshold pass may still run this handoff warm; otherwise its passes run the next method.
			if (canCacheTurnEndHandoff(model)) return undefined;
			continue;
		}
		return candidate === "remote" || candidate === "handoff" || candidate === "soft" ? candidate : undefined;
	}
	return undefined;
}

/** Manual `/compact <mode>` metadata view derived directly from {@link COMPACTION_METHOD_DEFS}. */
export interface CompactModeDef {
	readonly name: CompactMode;
	readonly description: string;
	readonly overrides: CompactionMethodDef["manualOverrides"];
	readonly background?: boolean;
	readonly rejectsFocus?: boolean;
}

/** Modes exposed by the `/compact` slash command and session API. */
export const COMPACT_MODES: readonly CompactModeDef[] = COMPACTION_METHOD_DEFS.map(def => ({
	name: def.value,
	description: def.modeDescription,
	overrides: def.manualOverrides,
	...(def.background ? { background: true } : {}),
	...(def.rejectsFocus ? { rejectsFocus: true } : {}),
}));

/** Resolve a subcommand token (case-insensitive) to its `/compact` mode definition. */
export function findCompactMode(name: string): CompactModeDef | undefined {
	const key = name.trim().toLowerCase();
	return COMPACT_MODES.find(mode => mode.name === key);
}

/**
 * Split `/compact` args into a leading mode subcommand + optional focus/query text.
 *
 * When the first token is not a known mode, the entire argument string is treated
 * as focus instructions (preserving historical `/compact <focus>` behavior). A
 * recognized mode with `rejectsFocus` and trailing text returns an error.
 */
export function parseCompactArgs(args: string): ParsedCompactArgs | { error: string } {
	const trimmed = args.trim();
	if (!trimmed) return {};

	const spaceIndex = trimmed.search(/\s/);
	const firstToken = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
	const mode = findCompactMode(firstToken);
	if (!mode) {
		return { instructions: trimmed };
	}

	const focus = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();
	if (mode.rejectsFocus && focus) {
		return {
			error: `/compact ${mode.name} does not take focus instructions.`,
		};
	}
	return { mode: mode.name, instructions: focus || undefined };
}
