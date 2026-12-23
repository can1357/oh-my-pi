import type { CredentialsApi, KeysApi, Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import type { FastServiceTier } from "../../../config/service-tier";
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
	/** The session's live per-family service tiers (`/fast`, `/ultrafast`) that `F` steps; absent hosts take no `F`. */
	readonly serviceTiers?: ServiceTierByFamily;
	/** The fast tier a request to `model` realizes now (the statusline's mark); absent hosts show no fast marks. */
	fastTierFor?(model: Model): FastServiceTier | undefined;
	/** `role`'s effective `modelRoleFast` preference, the one a switch to it applies; undefined when no layer sets one. */
	getModelRoleFast?(role: string): boolean | undefined;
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
	/**
	 * Set (or clear, `undefined`) the live session fast tier of `model`'s family: `F` on a model row.
	 * `model` is the row's model, which may not be the active one; enabling re-arms the tier for it.
	 */
	onServiceTierChange?: (model: Model, tier: FastServiceTier | undefined) => void;
	/**
	 * Persist `role`'s `modelRoleFast` preference (`undefined` clears it): `F` on a role row. `scope` is the
	 * `modelRoleStorage` layer; a project entry that shadows the global one takes the edit instead, and a
	 * session on a model preset (`session`) keeps it to itself.
	 */
	onRoleFastChange?: (role: string, fast: boolean | undefined, scope: ModelHubSource["modelRoleStorage"]) => void;
	/** Persist a `retry.fallbackChains` entry — keyed by a role, `provider/model-id`, or `provider/*`; an empty chain clears the key. */
	onFallbackChainChange?: (role: string, chain: string[]) => void;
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
