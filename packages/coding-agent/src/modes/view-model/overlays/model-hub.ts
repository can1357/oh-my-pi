import type { CredentialsApi, KeysApi, Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import type { ModelBrowserRegistry, ModelBrowserSource } from "./model-browser";

/** Live preferences and selector operations the /models hub reads. */
export interface ModelHubSource extends ModelBrowserSource {
	readonly disabledProviders: readonly string[];
	readonly fallbackChains: Record<string, string[]>;
	/** Where role edits go: `session` while the session is on a model preset, else the configured storage. */
	readonly modelRoleStorage: "global" | "project" | "session";
	readonly cycleOrder: readonly string[];
	getProjectModelRole(role: string): string | undefined;
	getGlobalModelRole(role: string): string | undefined;
	getModelRoleSource(role: string): "global" | "project" | "default";
	/** Saved model presets (in switch order) and the one the current role setup matches; absent hosts have none. */
	getModelPresets?(): { names: readonly string[]; active: string | undefined };
	/** The per-call task model settings the Task models scope edits; absent hosts show no such scope. */
	readonly taskModels?: TaskModelsSource;
}

/** `task.*` settings behind the hub's Task models tab, read from the operator's layers. */
export interface TaskModelsSource {
	/** Where per-call picks are accepted, as dispatch gates them (operator layers and live settings). */
	readonly perCallModel: "off" | "eval" | "on";
	/** `task.perCallModelAllow`: exact models, `@role`s or scoped globs a per-call pick must match. */
	readonly allow: readonly string[];
	/** The live (merged, project included) `task.perCallModelAllow` that also narrows dispatch. */
	readonly liveAllow: readonly string[];
	/**
	 * Set when `--config` (`overlay`) or a runtime override supplies the list: edits save to the
	 * Global config, which that layer shadows, so the hub shows the list read-only.
	 */
	readonly allowShadowedBy: "overlay" | "runtime" | undefined;
	/** `task.maxEffortByModel` as configured: model substring → effort. */
	readonly maxEffortByModel: Readonly<Record<string, string>>;
	/**
	 * The layer above Global whose `task.maxEffortByModel[key]` overrides the Global entry the hub
	 * writes; undefined when Global's entry (or none) applies, so the cap is editable.
	 */
	capShadowedBy(key: string): "project" | "overlay" | "runtime" | undefined;
	/** `task.maxEffort`. */
	readonly maxEffort: Effort;
	/** The effort ceiling a task spawn on `model` runs under (`task.maxEffort` lowered by `task.maxEffortByModel`). */
	effortCeiling(model: Model): Effort | undefined;
	/** The chat roles whose values grant per-call picks, each with the exact selectors it grants. */
	grantingRoles(
		registry: ModelBrowserRegistry,
	): ReadonlyArray<{ readonly role: string; readonly patterns: readonly string[] }>;
}

/** Catalog capabilities the /models hub needs. */
export interface ModelHubRegistry extends ModelBrowserRegistry {
	readonly authStorage: { readonly keys: Pick<KeysApi, "source">; readonly credentials: Pick<CredentialsApi, "list"> };
	getDiscoverableProviders(): string[];
	getProviderDiscoveryState(provider: string):
		| {
				optional: boolean;
				status: "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";
				fetchedAt?: number;
				error?: string;
		  }
		| undefined;
	find(provider: string, id: string): Model | undefined;
	refreshIfStale(): Promise<boolean>;
	/** Follow discovered models as they land; returns the unsubscribe function. */
	onCatalogLanded(listener: () => void): () => void;
	refreshProvider(
		provider: string,
		strategy: "online",
		options?: { refreshCommandCredentials?: boolean },
	): Promise<void>;
}

/** A `--models` scope entry (mirrors the session's scoped model list). */
export interface ScopedModelItem {
	model: Model;
	thinkingLevel?: string;
}

export type ModelRoleSelectionScope = "global" | "project";

export interface ModelHubCallbacks {
	/** Assign a role in the active storage mode. Only project mode offers a choice of scopes. */
	onAssign: (
		model: Model,
		role: string,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		selector: string,
		scope?: ModelRoleSelectionScope,
	) => void | boolean | Promise<void | boolean>;
	/** Clear a configured role back to auto-selection. */
	onUnassign: (role: string, scope?: ModelRoleSelectionScope) => void;
	/** Persist a `retry.fallbackChains` entry — keyed by a role, `provider/model-id`, or `provider/*`; an empty chain clears the key. */
	onFallbackChainChange?: (role: string, chain: string[]) => void;
	/** Add `entry` to (`member`) or drop it from the Global `task.perCallModelAllow`. */
	onTaskModelChange?: (entry: string, member: boolean) => void;
	/** Set the Global `task.maxEffortByModel` entry `key`; `undefined` removes it. */
	onTaskEffortCeilingChange?: (key: string, effort: Effort | undefined) => void;
	/** Locked provider activation: forward to the /login flow. */
	onLoginRequest?: (providerId: string) => void;
	/** Open a provider's `manage-url`, where the user turns its access on or off at the host. */
	onManageAccess?: (url: string) => void;
	/** Pick the mark a provider shows in Tern's pickers (`providerIcons.<id>` in models.yml). */
	onPickProviderIcon?: (providerId: string) => void;
	/** Returns the rebuilt `--models` scope for the hub to list; `undefined` keeps the current one. */
	onCatalogRefreshed?: (
		providerId?: string,
	) => ReadonlyArray<ScopedModelItem> | undefined | Promise<ReadonlyArray<ScopedModelItem> | undefined>;
	/** Save the current role assignments and default thinking level as a named model preset. */
	onSavePreset?: (name: string) => void;
	/**
	 * Apply a saved model preset (ctrl+←/→ or p/⇧P in the Roles view) and report
	 * the outcome itself. A switch that writes nothing (a refused preset) still
	 * advances the hub's preset cursor, so the next press moves past it.
	 */
	onSwitchPreset?: (name: string) => void | Promise<void>;
	/** Persist a new quick-switch cycle order (the ctrl+p role cycle). */
	onCycleOrderChange?: (order: string[]) => void;
	/**
	 * Persist typed text as `model`'s own compaction limit: a token base the
	 * policy scales (`400k`), a fixed trigger (`f400k`), a percentage (`80%`), or
	 * empty to reset. Rejected input returns `{ kind: "error" }`; input that
	 * needs acknowledgement (one that opens the extended window) returns
	 * `{ kind: "confirm" }` until called again with the same text and
	 * `confirmed`. Either keeps the field open.
	 */
	onCompactionPointChange?: (
		model: Model,
		input: string,
		confirmed: boolean,
	) => CompactionPointChangeResult | undefined;
	/**
	 * One short line on where `model` would compact with the typed limit
	 * (`compacts at 340K · 85% of 400K base`), shown beside the field while
	 * typing; undefined for input that does not parse or fit.
	 */
	previewCompactionPoint?: (model: Model, input: string) => string | undefined;
	onCancel: () => void;
}

/** Why {@link ModelHubCallbacks.onCompactionPointChange} kept the field open. */
export type CompactionPointChangeResult = { kind: "error"; message: string } | { kind: "confirm"; message: string };

export interface ModelHubOptions {
	/** Preselect this provider's sidebar entry (e.g. when reopening after /login). */
	initialProviderId?: string;
	/** `provider/id` of the session's model, marked current in the native picker. */
	currentSelector?: () => string | undefined;
}
