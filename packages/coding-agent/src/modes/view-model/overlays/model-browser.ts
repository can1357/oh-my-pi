/**
 * Model browser data: role assignments, the session's model scope, display
 * order, search ranking, and the price/mark facts every model list shows
 * (the alt+p picker, the /models hub, setup, RPC `get_model_picker`).
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { Model } from "@oh-my-pi/pi-ai";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { resolveCatalogAxis } from "@oh-my-pi/pi-catalog/compat/resolve";
import { getEffectiveTokenCost, getModelPricingStatus, modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	type ImageCostUnit,
	type ModelKind,
	type ModelPriceCharge,
	type ModelPricingStatus,
	modelKind,
} from "@oh-my-pi/pi-catalog/types";
import { joinText } from "@oh-my-pi/pi-tui/text/spans";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TspPickerColumn, TspPickerMark, TspText } from "@oh-my-pi/pi-wire";
import { configuredProviderIcon, logoIcon } from "../../../config/provider-icons";
import { AUTO_THINKING, automaticThinkingLevel, parseConfiguredThinkingLevel } from "../../../thinking/levels";
import { type FuzzyFilterResult, type FuzzyMatch, FuzzyQuery, FuzzyText, fuzzyRank } from "../../../utils/fuzzy";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { drainWork } from "../../../utils/sliced-work";

/** Canonical display ordering of built-in model roles. */
export type ModelRole =
	| "default"
	| "smol"
	| "slow"
	| "vision"
	| "plan"
	| "commit"
	| "tiny"
	| "memory"
	| "task"
	| "advisor"
	| "widget"
	| "image"
	| "web"
	| "speech"
	| "dictation"
	| "judge";

export const MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"commit",
	"tiny",
	"memory",
	"task",
	"advisor",
	"widget",
	"image",
	"web",
	"speech",
	"dictation",
	"judge",
];

export const CHAT_MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"commit",
	"tiny",
	"memory",
	"task",
	"advisor",
	"widget",
];

export const KIND_ROLE_IDS: ModelRole[] = ["image", "web", "speech", "dictation", "judge"];

/** Role lookup used for scoped model resolution. */
export interface ModelRoleLookup {
	getModelRole(role: string): string | undefined;
}

/** Measured model performance shown in browser rows. */
export interface ModelBrowserPerf {
	samples: number;
	tps: number;
	ttftMs: number | null;
}

/** Role metadata shown in model selectors. */
export interface ModelBrowserRoleInfo {
	tag?: string;
	name: string;
	/** Theme color of the role's chip. */
	color?: string;
	hidden?: boolean;
	section: "chat" | "kind";
	accepts(model: Model): boolean;
}

/** Resolved selector metadata required by model overlays. */
export interface ResolvedModelRoleValue {
	model: Model | undefined;
	thinkingLevel?: ConfiguredThinkingLevel;
	explicitThinkingLevel: boolean;
	warning?: string;
}

/** Host-provided preferences and model-role resolution for model lists. */
export interface ModelBrowserSource extends ModelRoleLookup {
	/**
	 * Changes whenever any preference this source reads or resolves against changes,
	 * except the storage-backed `mruOrder` and `modelPerf`. Keys derived-scope caches.
	 */
	readonly revision: number;
	/**
	 * The preference store behind this source (its {@link revision} counts that
	 * store's changes): sources sharing it resolve roles alike, so derived-scope
	 * caches outlive one source. Absent: the source itself.
	 */
	readonly preferences?: object;
	readonly defaultThinkingLevel: string;
	readonly modelProviderOrder: readonly string[];
	readonly knownRoleIds: readonly string[];
	readonly mruOrder: readonly string[];
	readonly modelPerf: ReadonlyMap<string, ModelBrowserPerf>;
	/** Service tier the host would send for `model`: rows with a measured `selector@tier` aggregate show that tier. */
	serviceTierFor?(model: Model): string | undefined;
	getRoleInfo(role: string): ModelBrowserRoleInfo;
	defaultRoleChain(role: string): string[];
	resolveRoleValue(value: string | undefined, models: Model[], roleLookup?: ModelRoleLookup): ResolvedModelRoleValue;
	/** Auto-compaction point for `model`; absent hosts show no compaction fact. */
	compactionPointFor?(model: Model): ModelCompactionPoint | undefined;
}

/** One selectable row. `selector` is a canonical model key or a host-specific virtual key (`@smol`). */
export interface ModelBrowserItem {
	provider: string;
	id: string;
	model: Model;
	selector: string;
	/** Theme color of the row label (quick-role rows take their ctrl+p segment's). */
	labelColor?: string;
}

/** Where auto-compaction triggers for one model, as the model hub's preview shows it (edited from the Roles view). */
export interface ModelCompactionPoint {
	/** Context tokens that trigger auto-compaction; undefined when auto-compaction is off or the window is unknown. */
	tokens: number | undefined;
	/** Why it triggers there, in a few words: `fixed`, `85% of 400K base`, `80% of window`. */
	basis?: string;
	/** What sets it: the matching `compaction.modelThresholds` key, `global`, or `default`. */
	source: string;
	/** The model's own exact entry as editable text (`90k`, `80%`); absent when it has none. */
	draft?: string;
}

/** Read-only catalog surface consumed by model browsers. */
export interface ModelBrowserRegistry {
	/** Identity of the full catalog snapshot; without one, compare its rows. Availability can change independently. */
	readonly catalogRevision?: object;
	getError(): unknown;
	getAvailable(kind?: ModelKind | "all"): Model[];
	getAll(kind?: ModelKind | "all"): Model[];
}

/** Resolved role assignment as displayed by the browser and the hub. */
export interface RoleAssignment {
	model: Model;
	thinkingLevel: ConfiguredThinkingLevel;
	/** True when the role has no configured value and fell back to auto-selection. */
	autoSelected: boolean;
}

/** Map of role id to its resolved assignment (absent roles are unresolved). */
export type RoleAssignments = Record<string, RoleAssignment | undefined>;

interface RoleProviderStats {
	count: number;
	firstRole: number;
}

/** User affinity used to order search matches within one relevance tier. */
export interface SearchAffinity {
	/** `provider/id` (lowercased) → rank; configured-role models first, then MRU. */
	models: Map<string, number>;
	/** provider (lowercased) → rank; explicit order, then role providers, then MRU providers. */
	providers: Map<string, number>;
}

/**
 * Build model and provider affinity from explicit configuration, configured
 * role assignments, and recent model use. Auto-selected roles are catalog
 * policy, not evidence of user preference.
 */
export function buildSearchAffinity(
	providerOrder: ReadonlyArray<string>,
	roles: RoleAssignments,
	mruOrder: ReadonlyArray<string>,
): SearchAffinity {
	const models: string[] = [];
	const seenModels = new Set<string>();
	const addModel = (selector: string) => {
		const key = selector.toLowerCase();
		if (seenModels.has(key)) return;
		seenModels.add(key);
		models.push(key);
	};

	const providers: string[] = [];
	const seenProviders = new Set<string>();
	const addProvider = (provider: string) => {
		const key = provider.trim().toLowerCase();
		if (!key || seenProviders.has(key)) return;
		seenProviders.add(key);
		providers.push(key);
	};

	for (const provider of providerOrder) addProvider(provider);

	const roleStats = new Map<string, RoleProviderStats>();
	const seenRoles = new Set<string>();
	let roleIndex = 0;
	const recordRole = (role: string) => {
		if (seenRoles.has(role)) return;
		seenRoles.add(role);
		const assignment = roles[role];
		if (assignment && !assignment.autoSelected) {
			addModel(`${assignment.model.provider}/${assignment.model.id}`);
			const provider = assignment.model.provider.toLowerCase();
			const current = roleStats.get(provider);
			if (current) {
				current.count++;
			} else {
				roleStats.set(provider, { count: 1, firstRole: roleIndex });
			}
		}
		roleIndex++;
	};
	for (const role of MODEL_ROLE_IDS) recordRole(role);
	for (const role in roles) recordRole(role);
	for (const selector of mruOrder) addModel(selector);

	const preferredByRole = [...roleStats.entries()].sort(
		([, a], [, b]) => b.count - a.count || a.firstRole - b.firstRole,
	);
	for (const [provider] of preferredByRole) addProvider(provider);

	for (const selector of mruOrder) {
		const slash = selector.indexOf("/");
		if (slash > 0) addProvider(selector.slice(0, slash));
	}

	return {
		models: new Map(models.map((selector, index) => [selector, index])),
		providers: new Map(providers.map((provider, index) => [provider, index])),
	};
}

// ─── Role assignments ───────────────────────────────────────────────────────

// A new catalog/availability snapshot or role predicate gets a new filtered pool.
// Reusing the pool also reuses the model resolver's indexes on that array.
const kEligiblePools = Symbol("model-browser.eligiblePools");
type RolePool = ReadonlyArray<Model> & { [kEligiblePools]?: Map<ModelBrowserRoleInfo["accepts"], Model[]> };

function eligible(pool: RolePool, accepts: ModelBrowserRoleInfo["accepts"]): Model[] {
	if (!pool[kEligiblePools] && !Object.isExtensible(pool)) return pool.filter(accepts);
	const byAccepts = (pool[kEligiblePools] ??= new Map());
	let models = byAccepts.get(accepts);
	if (!models) byAccepts.set(accepts, (models = pool.filter(accepts)));
	return models;
}

/**
 * Resolve every known role to its display assignment: configured role values
 * resolve against `allModels`; unconfigured roles fall back to auto-selection
 * over `autoCandidates` (skipped when empty).
 */
export function resolveRoleAssignments(
	settings: ModelBrowserSource,
	allModels: ReadonlyArray<Model>,
	autoCandidates: ReadonlyArray<Model>,
): RoleAssignments {
	return drainWork(roleAssignmentsWork(settings, allModels, autoCandidates));
}

/** {@link resolveRoleAssignments}, pausing after each role it resolves. */
function* roleAssignmentsWork(
	settings: ModelBrowserSource,
	allModels: ReadonlyArray<Model>,
	autoCandidates: ReadonlyArray<Model>,
): Generator<void, RoleAssignments, undefined> {
	const levelOf = (
		role: string,
		resolved: { model?: Model; explicitThinkingLevel: boolean; thinkingLevel?: ConfiguredThinkingLevel },
	): ConfiguredThinkingLevel => {
		if (resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined) return resolved.thinkingLevel;
		if (role === "default") {
			const level = parseConfiguredThinkingLevel(settings.defaultThinkingLevel);
			return automaticThinkingLevel(resolved.model, level) ?? ThinkingLevel.Inherit;
		}
		return ThinkingLevel.Inherit;
	};

	const roles: RoleAssignments = {};
	const configured = new Set<string>();
	for (const role of settings.knownRoleIds) {
		const value = settings.getModelRole(role);
		if (!value) continue;
		configured.add(role);
		const resolved = settings.resolveRoleValue(value, eligible(allModels, settings.getRoleInfo(role).accepts));
		if (resolved.model)
			roles[role] = { model: resolved.model, thinkingLevel: levelOf(role, resolved), autoSelected: false };
		yield;
	}
	if (autoCandidates.length > 0) {
		for (const role of settings.knownRoleIds) {
			if (configured.has(role)) continue;
			const resolved = settings.resolveRoleValue(
				`pi/${role}`,
				eligible(autoCandidates, settings.getRoleInfo(role).accepts),
			);
			if (resolved.model)
				roles[role] = { model: resolved.model, thinkingLevel: levelOf(role, resolved), autoSelected: true };
			yield;
		}
	}
	return roles;
}

/**
 * Role-resolution pool for a `--models` scope: the scoped models plus every
 * available non-chat runner (the scope only filters chat models).
 */
export function scopedRolePool(scoped: ReadonlyArray<Model>, registry: ModelBrowserRegistry): Model[] {
	const pool = [...scoped];
	for (const model of registry.getAvailable("all")) {
		if (modelKind(model) === "chat" || scoped.some(entry => modelsAreEqual(entry, model))) continue;
		pool.push(model);
	}
	return pool;
}

/** Wrap raw models into browser items. */
export function buildBrowserItems(models: ReadonlyArray<Model>): ModelBrowserItem[] {
	return models.map(model => ({
		provider: model.provider,
		id: model.id,
		model,
		selector: `${model.provider}/${model.id}`,
	}));
}

/** A role's chip text: its tag, else its name, lowercased. */
export function roleChipLabel(role: string, settings: Pick<ModelBrowserSource, "getRoleInfo">): string {
	const info = settings.getRoleInfo(role);
	return (info.tag ?? info.name ?? role).toLowerCase();
}

/** A role a model holds. */
export interface HeldRole {
	role: string;
	assignment: RoleAssignment;
}

/** Visible roles `model` holds, built-in order first. */
export function heldRoles(
	model: Model,
	roles: RoleAssignments,
	settings: Pick<ModelBrowserSource, "getRoleInfo">,
): HeldRole[] {
	const held: HeldRole[] = [];
	eachAssignedRole(roles, (role, assignment) => {
		if (!modelsAreEqual(assignment.model, model)) return;
		if (settings.getRoleInfo(role).hidden) return;
		held.push({ role, assignment });
	});
	return held;
}

/** {@link heldRoles} of every model at once, keyed by {@link modelIdentityKey}; models holding none are absent. */
export function heldRolesByModel(
	roles: RoleAssignments,
	settings: Pick<ModelBrowserSource, "getRoleInfo">,
): Map<string, HeldRole[]> {
	const byModel = new Map<string, HeldRole[]>();
	eachAssignedRole(roles, (role, assignment) => {
		if (settings.getRoleInfo(role).hidden) return;
		const key = modelIdentityKey(assignment.model);
		const held = byModel.get(key);
		if (held) held.push({ role, assignment });
		else byModel.set(key, [{ role, assignment }]);
	});
	return byModel;
}

/** A model's identity as {@link modelsAreEqual} compares it, as one map key. */
export function modelIdentityKey(model: Pick<Model, "provider" | "id">): string {
	return `${model.provider}\0${model.id}`;
}

/** Each assigned role once, built-in order first. */
function eachAssignedRole(roles: RoleAssignments, visit: (role: string, assignment: RoleAssignment) => void): void {
	const seen = new Set<string>();
	const push = (role: string): void => {
		if (seen.has(role)) return;
		seen.add(role);
		const assignment = roles[role];
		if (assignment) visit(role, assignment);
	};
	for (const role of MODEL_ROLE_IDS) push(role);
	for (const role in roles) push(role);
}

function isRecentOrRole(item: ModelBrowserItem, roles: RoleAssignments, mruOrder: ReadonlyArray<string>): boolean {
	if (mruOrder.includes(item.selector)) return true;
	for (const role in roles) {
		const assignment = roles[role];
		if (assignment && modelsAreEqual(assignment.model, item.model)) return true;
	}
	return false;
}

/**
 * Rows of the Recent block heading `items`: the leading run of recently used
 * or role-held models; 0 when that run is empty or spans every item.
 */
export function recentBlockLength(
	items: readonly ModelBrowserItem[],
	roles: RoleAssignments,
	mruOrder: ReadonlyArray<string>,
): number {
	const end = items.findIndex(item => !isRecentOrRole(item, roles, mruOrder));
	return end > 0 ? end : 0;
}

// ─── Display order ──────────────────────────────────────────────────────────

/** The first version number of a model id (`gemini-2.5-pro` → 2.5, `claude-sonnet-4-6` → 4.6, `gpt-4o` → 4). */
function versionNumber(id: string): number {
	const dotted = id.match(/(?:^|[-_])(\d+\.\d+)/);
	if (dotted) return Number.parseFloat(dotted[1]!);
	const dashed = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
	if (dashed) return Number.parseFloat(`${dashed[1]}.${dashed[2]}`);
	const single = id.match(/(?:^|[-_])(\d+)/);
	return single ? Number.parseFloat(single[1]!) : 0;
}

/**
 * Roles whose model the session itself runs (startup, ctrl+p cycling, plan mode).
 * Only these pin a row above recent use; background roles (tiny, memory, commit,
 * vision, …) sort by recency like any other model.
 */
const SESSION_ROLE_IDS: readonly ModelRole[] = ["default", "smol", "slow", "plan"];

/** The first session role each assigned model holds (lower = earlier), keyed by {@link modelIdentityKey}. */
function roleRanks(roles: RoleAssignments): Map<string, number> {
	const ranks = new Map<string, number>();
	for (let i = SESSION_ROLE_IDS.length - 1; i >= 0; i--) {
		const assigned = roles[SESSION_ROLE_IDS[i]!];
		if (assigned) ranks.set(modelIdentityKey(assigned.model), i);
	}
	return ranks;
}

/** Options for {@link sortModelItems}. */
export interface SortModelItemsOptions {
	roles?: RoleAssignments;
	mruOrder?: ReadonlyArray<string>;
	/** A query is narrowing the list: roles do not promote a weak match above a strong one. */
	skipRoleRank?: boolean;
}

/** Order models for display: session-role models first, then most recently used, then per provider by priority, version and recency. */
export function sortModelItems(items: ModelBrowserItem[], options: SortModelItemsOptions = {}): void {
	const compare = modelItemComparator(items, options);
	items.sort(compare);
}

const DATED_ID = /-(\d{8})$/;
const LATEST_ID = /-latest$/;

/** One item's {@link modelItemComparator} keys, computed once per sort. */
interface OrderKeys {
	roleRank: number;
	mru: number;
	/** Position of the provider in `localeCompare` order (equal-comparing providers share one). */
	provider: number;
	priority: number;
	version: number;
	latest: boolean;
	/** `YYYYMMDD` of a dated id, else empty. */
	date: string;
}

/** The display-order comparator over `items` (only those): keys are computed once per item, not per comparison. */
function modelItemComparator(
	items: readonly ModelBrowserItem[],
	options: SortModelItemsOptions,
): (a: ModelBrowserItem, b: ModelBrowserItem) => number {
	const { roles = {}, mruOrder = [], skipRoleRank = false } = options;
	const mru = new Map(mruOrder.map((key, i) => [key, i]));
	const ranks = skipRoleRank ? undefined : roleRanks(roles);
	const providers = [...new Set(items.map(item => item.provider))].sort((a, b) => a.localeCompare(b));
	const providerRank = new Map<string, number>();
	let rank = 0;
	for (let i = 0; i < providers.length; i++) {
		if (i > 0 && providers[i - 1]!.localeCompare(providers[i]!) !== 0) rank++;
		providerRank.set(providers[i]!, rank);
	}
	const keys = new Map<ModelBrowserItem, OrderKeys>();
	for (const item of items) {
		keys.set(item, {
			roleRank: ranks?.get(modelIdentityKey(item.model)) ?? SESSION_ROLE_IDS.length,
			mru: mru.get(item.selector) ?? Number.MAX_SAFE_INTEGER,
			provider: providerRank.get(item.provider)!,
			priority: item.model.priority ?? Number.MAX_SAFE_INTEGER,
			version: versionNumber(item.id),
			latest: LATEST_ID.test(item.id),
			date: item.id.match(DATED_ID)?.[1] ?? "",
		});
	}
	return (a, b) => {
		const ka = keys.get(a)!;
		const kb = keys.get(b)!;
		if (!skipRoleRank) {
			const byRole = ka.roleRank - kb.roleRank;
			if (byRole !== 0) return byRole;
		}
		const byMru = ka.mru - kb.mru;
		if (byMru !== 0) return byMru;
		const byProvider = ka.provider - kb.provider;
		if (byProvider !== 0) return byProvider;
		const byPriority = ka.priority - kb.priority;
		if (byPriority !== 0) return byPriority;
		const byVersion = kb.version - ka.version;
		if (byVersion !== 0) return byVersion;
		const aRecency = ka.latest || ka.date !== "";
		const bRecency = kb.latest || kb.date !== "";
		if (aRecency !== bRecency) return aRecency ? -1 : 1;
		if (!aRecency) return a.id.localeCompare(b.id);
		if (ka.latest !== kb.latest) return ka.latest ? -1 : 1;
		if (ka.date && kb.date) return kb.date.localeCompare(ka.date);
		return a.id.localeCompare(b.id);
	};
}

// ─── The session's model scope ──────────────────────────────────────────────

/** The model hub and session picker share the same assignments, item objects, and display order. */
export interface SessionModelScope {
	/** Chat models (or the explicit `--models` list), for session picks and composer mentions. */
	items: ModelBrowserItem[];
	/** All available kinds, including runners for the hub's kind-specific roles. */
	availableItems: ModelBrowserItem[];
	/** The full or scoped catalog, including models the hub shows under locked providers. */
	catalogModels: readonly Model[];
	roles: RoleAssignments;
	mruOrder: ReadonlyArray<string>;
	error: string | undefined;
}

/** Catalog inputs a {@link SessionModelScope} is derived from. */
interface SessionModelScopeInputs {
	/** The `--models` scope listed as rows; undefined lists the chat models of {@link roleModels}. */
	scoped: ReadonlyArray<Model> | undefined;
	/** Catalog configured role values resolve against. */
	allModels: ReadonlyArray<Model>;
	/** Available models of every kind unconfigured roles auto-select from. */
	roleModels: ReadonlyArray<Model>;
	error: string | undefined;
}

function readScopeInputs(registry: ModelBrowserRegistry, scopedModels: ReadonlyArray<Model>): SessionModelScopeInputs {
	if (scopedModels.length > 0) {
		try {
			const pool = scopedRolePool(scopedModels, registry);
			return { scoped: scopedModels, allModels: pool, roleModels: pool, error: undefined };
		} catch (cause) {
			return { scoped: scopedModels, allModels: scopedModels, roleModels: scopedModels, error: errorMessage(cause) };
		}
	}
	const loadError = registry.getError();
	let error = loadError ? String(loadError) : undefined;
	// The whole catalog first: composing it once lets the available models filter it
	// rather than compose their own providers' slice of it first.
	const allModels = registry.getAll("all");
	let roleModels: ReadonlyArray<Model>;
	try {
		roleModels = registry.getAvailable("all");
	} catch (cause) {
		error = errorMessage(cause);
		roleModels = [];
	}
	return { scoped: undefined, allModels, roleModels, error };
}

function* scopeFromInputs(
	settings: ModelBrowserSource,
	inputs: SessionModelScopeKey,
): Generator<void, SessionModelScope, undefined> {
	const { allModels, roleModels, scoped, mruOrder, error } = inputs;
	const roles = yield* roleAssignmentsWork(settings, allModels, roleModels);
	const availableItems = buildBrowserItems(roleModels);
	yield;
	sortModelItems(availableItems, { roles, mruOrder });
	let items = availableItems;
	if (!scoped) {
		items = availableItems.filter(item => modelKind(item.model) === "chat");
	} else if (scoped.length !== availableItems.length) {
		// scopedRolePool appended non-chat runners; only explicit entries are session picks.
		const listed = new Set(scoped);
		items = availableItems.filter(item => listed.has(item.model));
	}
	return { items, availableItems, catalogModels: allModels, roles, mruOrder, error };
}

/** Whether two lists hold the same elements (by identity), in order. */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
	return true;
}

/** Everything a {@link SessionModelScope} is derived from, as read at one moment. */
interface SessionModelScopeKey extends SessionModelScopeInputs {
	preferences: object;
	revision: number;
	catalogRevision: object | undefined;
	mruOrder: ReadonlyArray<string>;
}

/** The last scope built from one registry, with snapshots of its inputs. */
interface CachedSessionModelScope {
	key: SessionModelScopeKey;
	scope: SessionModelScope;
}

const kSessionModelScope = Symbol("model-browser.sessionModelScope");

/** A registry tagged with the last scope built from it. */
interface ScopeTagged {
	[kSessionModelScope]?: CachedSessionModelScope;
}

/** The registry's last scope when it was built from `key`'s inputs. */
function cachedSessionModelScope(
	cached: CachedSessionModelScope | undefined,
	key: SessionModelScopeKey,
): SessionModelScope | undefined {
	if (!cached) return undefined;
	const last = cached.key;
	return last.preferences === key.preferences &&
		last.revision === key.revision &&
		last.catalogRevision === key.catalogRevision &&
		last.error === key.error &&
		(last.scoped === undefined) === (key.scoped === undefined) &&
		(!key.scoped || sameItems(last.scoped!, key.scoped)) &&
		(key.scoped || key.catalogRevision || sameItems(last.allModels, key.allModels)) &&
		sameItems(last.roleModels, key.roleModels) &&
		sameItems(last.mruOrder, key.mruOrder)
		? cached.scope
		: undefined;
}

/**
 * The hub's and session picker's models in display order, with roles and MRU.
 * The last scope per registry is reused
 * (shared by every caller: treat it as read-only) until the source's
 * preferences or revision, the MRU order, the scoped models, or the
 * registry's models or load error change.
 */
export function buildSessionModelScope(
	settings: ModelBrowserSource,
	registry: ModelBrowserRegistry,
	scopedModels: ReadonlyArray<Model>,
): SessionModelScope {
	return drainWork(sessionModelScopeWork(settings, registry, scopedModels));
}

/**
 * {@link buildSessionModelScope} as pausable work (between role resolutions
 * and before the sort), for building it ahead of the first picker. The inputs
 * are read when it starts; a scope another caller built meanwhile from the
 * same inputs wins over this one, so readers keep one scope's rows.
 */
export function* sessionModelScopeWork(
	settings: ModelBrowserSource,
	registry: ModelBrowserRegistry,
	scopedModels: ReadonlyArray<Model>,
): Generator<void, SessionModelScope, undefined> {
	const key: SessionModelScopeKey = {
		// Reading the models can materialize the snapshot: read its revision afterwards.
		...readScopeInputs(registry, scopedModels),
		catalogRevision: registry.catalogRevision,
		preferences: settings.preferences ?? settings,
		revision: settings.revision,
		mruOrder: settings.mruOrder,
	};
	const tagged = registry as ModelBrowserRegistry & ScopeTagged;
	const previous = tagged[kSessionModelScope];
	const cached = cachedSessionModelScope(previous, key);
	if (cached) return cached;

	// The prewarm yields between roles. Keep the data we read, even for hosts
	// returning mutable arrays; a versioned full catalog is already a snapshot.
	const roleModels = [...key.roleModels];
	const snapshot = {
		...key,
		scoped: key.scoped && [...key.scoped],
		roleModels,
		allModels: key.scoped ? roleModels : key.catalogRevision ? key.allModels : [...key.allModels],
		mruOrder: [...key.mruOrder],
	};
	const scope = yield* scopeFromInputs(settings, snapshot);
	if (previous !== tagged[kSessionModelScope]) {
		// A foreground reader won; never evict its newer scope with older prewarm work.
		return cachedSessionModelScope(tagged[kSessionModelScope], snapshot) ?? scope;
	}
	tagged[kSessionModelScope] = { key: snapshot, scope };
	return scope;
}

// ─── Search ─────────────────────────────────────────────────────────────────

/** Lowercased without punctuation: exact and contiguous matches form stable relevance tiers. */
export function compactModelSearchText(value: string): string {
	return value.toLowerCase().replace(/[^\p{Letter}\p{Mark}\p{Number}]+/gu, "");
}

/** A `provider/model` search: the text before the first `/` prefixes a provider id, the rest searches its model ids. */
export interface ProviderScopedQuery {
	/** Typed provider prefix (trimmed, as typed). */
	provider: string;
	/** {@link provider} compacted, compared against compact provider ids. */
	providerKey: string;
	/** Model query after the slash; blank lists every model of the matched providers. */
	model: string;
}

/** Split a `provider/model` query; undefined when the text before the first `/` is blank or spans words. */
export function parseProviderScopedQuery(query: string): ProviderScopedQuery | undefined {
	const trimmed = query.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = trimmed.slice(0, slash);
	const providerKey = compactModelSearchText(provider);
	if (/\s/.test(provider) || !providerKey) return undefined;
	return { provider, providerKey, model: trimmed.slice(slash + 1) };
}

/** Provider rank under a scoped query: exact provider, provider prefix, outside the scope. */
const SCOPE_EXACT = 0;
const SCOPE_PREFIX = 1;
const SCOPE_NONE = 2;

/** How `compactProvider` relates to the compact typed provider prefix. */
function providerScope(compactPrefix: string, compactProvider: string): number {
	if (compactProvider === compactPrefix) return SCOPE_EXACT;
	return compactProvider.startsWith(compactPrefix) ? SCOPE_PREFIX : SCOPE_NONE;
}

/** Whether `provider` falls under a scoped query's provider prefix. */
export function inProviderScope(scoped: ProviderScopedQuery, provider: string): boolean {
	return providerScope(scoped.providerKey, compactModelSearchText(provider)) !== SCOPE_NONE;
}

/** Exact id/selector → contiguous literal → fuzzy-only. */
function searchTier(query: string, id: string, selector: string): number {
	if (!query) return 2;
	if (query === id || query === selector) return 0;
	if (id.includes(query) || selector.includes(query)) return 1;
	return 2;
}

/** Search by selector, model or provider display name, or the `free` price label. */
export function modelSearchText(item: ModelBrowserItem): string {
	const selector = `${item.provider}/${modelLabelSearchText(item)}`;
	const name = providerDisplayName(item.provider);
	return name !== item.provider ? `${name} ${selector}` : selector;
}

/** What the model part of a `provider/model` query searches, without the provider. */
function modelLabelSearchText({ id, model, provider }: ModelBrowserItem): string {
	const label = provider !== "" && model.name !== id ? `${id} ${model.name}` : id;
	return isFreeModel(model) ? `${label} free` : label;
}

interface ModelSearchEntry {
	text: FuzzyText;
	/** Only time-dependent pricing needs its haystack checked again. */
	dynamicText?: string;
	query?: FuzzyQuery;
	match?: FuzzyMatch;
}

/** Whole-text membership shared by the visible pane and the hub's catalog-wide counts. */
export class ModelSearchIndex {
	readonly #entries = new WeakMap<ModelBrowserItem, ModelSearchEntry>();
	#raw?: string;
	#query?: FuzzyQuery;

	prepare(raw: string): FuzzyQuery {
		if (raw !== this.#raw || !this.#query) {
			this.#raw = raw;
			this.#query = new FuzzyQuery(raw);
		}
		return this.#query;
	}

	warm(item: ModelBrowserItem): ModelSearchEntry {
		const entry = this.#entries.get(item);
		if (entry && entry.dynamicText === undefined) return entry;
		const raw = modelSearchText(item);
		if (entry?.dynamicText === raw) return entry;
		const fresh: ModelSearchEntry = { text: new FuzzyText(raw) };
		if (item.model.cost?.timeBased) fresh.dynamicText = raw;
		this.#entries.set(item, fresh);
		return fresh;
	}

	match(item: ModelBrowserItem, query: FuzzyQuery): FuzzyMatch {
		const entry = this.warm(item);
		if (entry.query !== query || !entry.match) {
			entry.match = query.match(entry.text);
			entry.query = query;
		}
		return entry.match;
	}

	rank(items: readonly ModelBrowserItem[], raw: string): FuzzyFilterResult<ModelBrowserItem>[] {
		const query = this.prepare(raw);
		const results: FuzzyFilterResult<ModelBrowserItem>[] = [];
		for (const item of items) {
			const match = this.match(item, query);
			if (match.matches) results.push({ item, score: match.score });
		}
		return results.sort((a, b) => a.score - b.score);
	}
}

/** Inputs to {@link ModelItemRanker}. */
export interface ModelRankOptions {
	roles: RoleAssignments;
	mruOrder: ReadonlyArray<string>;
	affinity: SearchAffinity;
}

/** Query-independent sort keys of one candidate. */
interface RankKeys {
	compactId: string;
	compactSelector: string;
	compactProvider: string;
	modelAffinity: number;
	providerAffinity: number;
	/** Position class in the MRU/version order; comparator-equal items share it. */
	orderGroup: number;
}

/** One candidate's sort keys for a single {@link ModelItemRanker.rank} call. */
interface RankRow {
	item: ModelBrowserItem;
	keys: RankKeys;
	scope: number;
	tier: number;
	/** Fuzzy score; lower is better. */
	score: number;
}

/**
 * Ranks one candidate list by query: the MRU/version order and affinity ranks
 * are computed once, so per-keystroke callers pay only the fuzzy scan.
 */
export class ModelItemRanker {
	readonly items: ReadonlyArray<ModelBrowserItem>;
	readonly options: ModelRankOptions;
	readonly #keys = new Map<ModelBrowserItem, RankKeys>();
	readonly #modelTexts = new Map<ModelBrowserItem, FuzzyText>();

	constructor(items: ReadonlyArray<ModelBrowserItem>, options: ModelRankOptions) {
		this.items = items;
		this.options = options;
		const compare = modelItemComparator(items, {
			roles: options.roles,
			mruOrder: options.mruOrder,
			skipRoleRank: true,
		});
		const ordered = [...items].sort(compare);
		let group = 0;
		for (let i = 0; i < ordered.length; i++) {
			const item = ordered[i]!;
			if (i > 0 && compare(ordered[i - 1]!, item) !== 0) group++;
			this.#keys.set(item, {
				compactId: compactModelSearchText(item.id),
				compactSelector: compactModelSearchText(item.selector),
				compactProvider: compactModelSearchText(item.provider),
				modelAffinity: options.affinity.models.get(item.selector.toLowerCase()) ?? Number.MAX_SAFE_INTEGER,
				providerAffinity: options.affinity.providers.get(item.provider.toLowerCase()) ?? Number.MAX_SAFE_INTEGER,
				orderGroup: group,
			});
		}
	}

	/**
	 * Rank by text relevance, user affinity, and MRU/version order. A
	 * `provider/model` query lists the prefixed providers' models first,
	 * matched on the model part; whole-text matches follow.
	 */
	rank(query: string, index?: ModelSearchIndex): ModelBrowserItem[] {
		if (!query.trim()) return [...this.items];
		const rows = new Map<ModelBrowserItem, RankRow>();
		const scoped = parseProviderScopedQuery(query);
		if (scoped) this.#rankScoped(scoped, rows);
		const queryKey = compactModelSearchText(query);
		for (const { item, score } of index?.rank(this.items, query) ?? fuzzyRank(this.items, query, modelSearchText)) {
			if (rows.has(item)) continue;
			const keys = this.#keys.get(item)!;
			rows.set(item, {
				item,
				keys,
				scope: SCOPE_NONE,
				tier: searchTier(queryKey, keys.compactId, keys.compactSelector),
				score,
			});
		}
		return [...rows.values()]
			.sort(
				(a, b) =>
					a.scope - b.scope ||
					a.tier - b.tier ||
					a.keys.modelAffinity - b.keys.modelAffinity ||
					a.keys.providerAffinity - b.keys.providerAffinity ||
					Math.round(a.score / 10) - Math.round(b.score / 10) ||
					a.keys.orderGroup - b.keys.orderGroup ||
					a.score - b.score,
			)
			.map(row => row.item);
	}

	#rankScoped(scoped: ProviderScopedQuery, rows: Map<ModelBrowserItem, RankRow>): void {
		const modelKey = compactModelSearchText(scoped.model);
		const modelQuery = modelKey ? new FuzzyQuery(scoped.model) : undefined;
		for (const item of this.items) {
			const keys = this.#keys.get(item)!;
			const scope = providerScope(scoped.providerKey, keys.compactProvider);
			if (scope === SCOPE_NONE) continue;
			let score = 0;
			if (modelQuery) {
				let text = this.#modelTexts.get(item);
				if (!text) {
					text = new FuzzyText(modelLabelSearchText(item));
					this.#modelTexts.set(item, text);
				}
				const match = text.match(modelQuery);
				if (!match.matches) continue;
				score = match.score;
			}
			rows.set(item, { item, keys, scope, tier: searchTier(modelKey, keys.compactId, keys.compactId), score });
		}
	}
}

/** Rank candidates by text relevance, user affinity, and MRU/version order. */
export function rankModelItems(
	query: string,
	items: ReadonlyArray<ModelBrowserItem>,
	options: ModelRankOptions,
): ModelBrowserItem[] {
	return new ModelItemRanker(items, options).rank(query);
}

// ─── Facts ──────────────────────────────────────────────────────────────────

/** The pricing state the model or its catalog policy declares, rate card or not. */
function pricingDeclaration(model: Model): unknown {
	return model.pricingStatus ?? resolveCatalogAxis(model, "pricingStatus");
}

/** Non-rate pricing state; apply catalog policy to snapshots without a baked declaration. */
function declaredPricingStatus(model: Model): Exclude<ModelPricingStatus, "fixed"> | undefined {
	const declared = pricingDeclaration(model);
	if (declared !== "free" && declared !== "included" && declared !== "variable" && declared !== "unknown") {
		return undefined;
	}
	const status = model.cost && getModelPricingStatus(model);
	return status === "fixed" || (status === "variable" && model.priceCharges?.length) ? undefined : declared;
}

/** `text` struck through when the plan includes the model and its rate card is the list price (the omp pass). */
function listPrice(model: Model, text: string): TspText {
	return pricingDeclaration(model) === "included" ? [{ s: "strike", t: text }] : text;
}

const IMAGE_COST_UNITS: Record<ImageCostUnit, { short: string; long: string }> = {
	image: { short: "/img", long: " per image" },
	megapixel: { short: "/MP", long: " per megapixel" },
	request: { short: "/req", long: " per request" },
};

/** The model's per-unit image charge when it quotes one and has no token rates. */
function imagePricing(model: Model): { output?: number; input?: number; unit: ImageCostUnit } | undefined {
	const image = model.cost?.image;
	if (!image || !((image.output ?? 0) > 0 || (image.input ?? 0) > 0)) return undefined;
	const cost = getEffectiveTokenCost(model.cost);
	if (cost.input !== 0 || cost.output !== 0 || cost.cacheRead !== 0 || cost.cacheWrite !== 0) return undefined;
	return {
		...(image.output !== undefined ? { output: image.output } : {}),
		...(image.input !== undefined ? { input: image.input } : {}),
		unit: image.unit ?? "image",
	};
}

/** Image rates can be fractions of a cent; do not round them like compact token rates. */
function formatImageCostLeg(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "?";
	return n.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 8 });
}

function imagePriceLabel(pricing: { output?: number; input?: number; unit: ImageCostUnit }): string {
	const amount = pricing.output ?? pricing.input ?? 0;
	return `$${formatImageCostLeg(amount)}${IMAGE_COST_UNITS[pricing.unit].short}`;
}

function formatPriceChargeUnit(unit: string): string {
	if (unit === "image") return "img";
	if (unit === "megapixel") return "MP";
	if (unit === "request") return "req";
	return unit;
}

function formatPriceCharge(model: Model, charge: ModelPriceCharge): TspText {
	const label = charge.label ? `${charge.label}: ` : "";
	return listPrice(model, `${label}$${formatImageCostLeg(charge.amount)}/${formatPriceChargeUnit(charge.unit)}`);
}

/** What follows a price's rates: their unit, and that the plan covers them. */
function priceUnit(model: Model): string {
	const included = pricingDeclaration(model) === "included";
	const image = imagePricing(model);
	if (image && !included) return "";
	const unit = image ? IMAGE_COST_UNITS[image.unit].long : " per M";
	return included ? `${unit} (included)` : unit;
}

/** No token or image price (unless a pricing state is declared). */
export function isFreeModel(model: Model): boolean {
	if (model.priceCharges?.length) return false;
	const declared = declaredPricingStatus(model);
	return declared === undefined ? hasFreeRates(model) : declared === "free";
}

function hasFreeRates(model: Model): boolean {
	if (imagePricing(model)) return false;
	const cost = model.cost ? getEffectiveTokenCost(model.cost) : undefined;
	return !cost || (cost.input === 0 && cost.output === 0);
}

/** One per-million price leg: `3`, `0.25`, `12.5`; `?` when unknown. */
export function formatCostLeg(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "?";
	if (n > 0 && n < 0.01) return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
	const s = n >= 100 ? String(Math.round(n)) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
	return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

const PRICING_LABELS: Record<Exclude<ModelPricingStatus, "fixed">, { short: string; detail: string }> = {
	free: { short: "free", detail: "free" },
	included: { short: "included", detail: "included" },
	variable: { short: "varies", detail: "price varies" },
	unknown: { short: "unknown", detail: "pricing unknown" },
};

/** The price in `sep`-joined legs (`$3/15`, `$3·15`); `free`; a declared pricing state. */
function priceWith(model: Model, sep: string): TspText {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_LABELS[declared].short;
	const image = imagePricing(model);
	if (image) return listPrice(model, imagePriceLabel(image));
	const charges = model.priceCharges ?? [];
	if (!image && charges.length > 0) {
		if (charges.length === 1) {
			const charge = charges[0]!;
			return listPrice(model, `$${formatImageCostLeg(charge.amount)}/${formatPriceChargeUnit(charge.unit)}`);
		}
		return "varies";
	}
	if (hasFreeRates(model)) return "free";
	const cost = getEffectiveTokenCost(model.cost);
	return listPrice(model, `$${formatCostLeg(cost.input)}${sep}${formatCostLeg(cost.output)}`);
}

/** `$3/15` per-million price column. */
export function formatCostPair(model: Model): TspText {
	return priceWith(model, "/");
}

/** `$3/15 per M`, or the declared pricing state in words. */
export function formatCostDetail(model: Model): TspText {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_LABELS[declared].detail;
	const image = imagePricing(model);
	const charges = model.priceCharges ?? [];
	if (!image && charges.length > 0)
		return joinText(
			charges.map(charge => formatPriceCharge(model, charge)),
			" · ",
		);
	const detail = joinText([formatCostPair(model), priceUnit(model)], "");
	if (image && charges.length > 0) {
		return joinText([detail, ...charges.map(charge => formatPriceCharge(model, charge))], " · ");
	}
	return detail;
}

/**
 * When the price facts of `model` (its price, `free`) may next change: the
 * earliest dated rate card still ahead; infinity when none is pending. Reads
 * the clock only for rows with dated cards.
 */
export function nextPriceChange(model: Model): number {
	const rates = model.cost?.timeBased?.effectiveRates;
	if (!rates?.length) return Number.POSITIVE_INFINITY;
	const now = Date.now();
	let next = Number.POSITIVE_INFINITY;
	for (const card of rates) if (card.effectiveFrom > now && card.effectiveFrom < next) next = card.effectiveFrom;
	return next;
}

/** `$3·15` price fact of a picker row. */
export function pickerPrice(model: Model): TspText {
	return priceWith(model, "·");
}

/** Per-million token rates, or a non-rate pricing label without units. */
export function previewPrice(model: Model): TspText {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_LABELS[declared].detail;
	const image = imagePricing(model);
	const charges = model.priceCharges ?? [];
	if (!image && charges.length > 0)
		return joinText(
			charges.map(charge => formatPriceCharge(model, charge)),
			" · ",
		);
	if (image) {
		const rate = (price: number): TspText => listPrice(model, `$${formatImageCostLeg(price)}`);
		const parts: TspText[] = [];
		if (image.output !== undefined) parts.push(rate(image.output), " out");
		if (image.input !== undefined) {
			if (parts.length > 0) parts.push(" · ");
			parts.push(rate(image.input), " in");
		}
		parts.push(IMAGE_COST_UNITS[image.unit].long);
		return joinText(parts, "");
	}
	if (hasFreeRates(model)) return "free";
	const cost = getEffectiveTokenCost(model.cost);
	const rate = (perMillion: number): TspText => listPrice(model, `$${formatCostLeg(perMillion)}`);
	const parts = [rate(cost.input), " in · ", rate(cost.output), " out"];
	if (cost.cacheRead > 0) parts.push(" · ", rate(cost.cacheRead), " cache");
	parts.push(priceUnit(model));
	return joinText(parts, "");
}

/** Fact columns of a model picker; the lowest priority hides first. */
export const MODEL_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "int", head: "Int", format: "num", priority: 4 },
	{ id: "speed", head: "t/s", format: "num", priority: 3 },
	{ id: "ctx", head: "Ctx", format: "num", priority: 1 },
	{ id: "price", head: "$/M", format: "price", priority: 2 },
];

/** {@link providerMark} texts by provider id (a few dozen providers). */
const markTexts = new Map<string, string>();

/**
 * A provider's picker mark (reactive): its models.yml `icon` when set, else the
 * terminal's logo, else its initials.
 */
export function providerMark(providerId: string): TspPickerMark {
	const mark = defaultProviderMark(providerId);
	const configured = configuredProviderIcon(providerId);
	return configured ? { ...mark, ...configured } : mark;
}

/** A provider's built-in picker mark: the terminal's logo, else its initials (`amazon-bedrock` → `AB`, `anthropic` → `An`). */
export function defaultProviderMark(providerId: string): TspPickerMark {
	let text = markTexts.get(providerId);
	if (text === undefined) {
		const words = providerId.split(/[-_\s.]+/).filter(word => word.length > 0);
		const word = words[0] ?? providerId;
		text =
			words.length >= 2
				? `${words[0]!.charAt(0)}${words[1]!.charAt(0)}`.toUpperCase()
				: `${word.charAt(0).toUpperCase()}${word.charAt(1)}`;
		markTexts.set(providerId, text);
	}
	return { text, seed: providerId, icon: logoIcon(providerId) };
}

/** The theme token of a thinking level's dot (`thinkingHigh`); none for inherit and auto. */
export function thinkingDotToken(level: ConfiguredThinkingLevel): string | undefined {
	if (level === ThinkingLevel.Inherit || level === AUTO_THINKING) return undefined;
	return `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;
}

/**
 * Measured perf of a row: the tier the host would send, else the standard
 * aggregate, else the fastest measured tier. `tier` is set whenever the
 * numbers come from a tier aggregate.
 */
export function measuredPerf(
	perf: ReadonlyMap<string, ModelBrowserPerf>,
	item: ModelBrowserItem,
	serviceTier: string | undefined,
	tiers?: TieredPerf,
): { perf: ModelBrowserPerf; tier?: string } | undefined {
	if (perf.size === 0) return undefined;
	if (serviceTier) {
		const tiered = perf.get(`${item.selector}@${serviceTier}`);
		if (tiered) return { perf: tiered, tier: serviceTier };
	}
	const standard = perf.get(item.selector);
	if (standard) return { perf: standard };
	const best = (tiers ?? tieredPerf(perf)).get(item.selector);
	return best && { perf: best.perf, tier: best.tier };
}

/** Whether `selector` has measured tier aggregates (`selector@tier`): only then does the service tier pick its perf. */
export function hasTieredPerf(perf: ReadonlyMap<string, ModelBrowserPerf>, selector: string): boolean {
	return perf.size > 0 && tieredPerf(perf).has(selector);
}

const kTierIndex = Symbol("model-browser.tierIndex");

/** A perf map tagged with its {@link tieredPerf} index and the size it was built at. */
interface TierIndexed {
	[kTierIndex]?: { size: number; best: Map<string, { perf: ModelBrowserPerf; tier: string }> };
}

/** The fastest `selector@tier` aggregate per selector of one perf map (see {@link tieredPerf}). */
export type TieredPerf = ReadonlyMap<string, { perf: ModelBrowserPerf; tier: string }>;

/**
 * The fastest `selector@tier` aggregate per selector (the first of equals), for
 * every `@` a key could split at. Pass it to {@link measuredPerf} when looking
 * up many rows of one perf map.
 */
export function tieredPerf(perf: ReadonlyMap<string, ModelBrowserPerf>): TieredPerf {
	const tagged = perf as ReadonlyMap<string, ModelBrowserPerf> & TierIndexed;
	const indexed = tagged[kTierIndex];
	if (indexed && indexed.size === perf.size) return indexed.best;
	const best = new Map<string, { perf: ModelBrowserPerf; tier: string }>();
	for (const [key, entry] of perf) {
		for (let at = key.indexOf("@"); at >= 0; at = key.indexOf("@", at + 1)) {
			const selector = key.slice(0, at);
			const current = best.get(selector);
			if (!current || entry.tps > current.perf.tps) best.set(selector, { perf: entry, tier: key.slice(at + 1) });
		}
	}
	tagged[kTierIndex] = { size: perf.size, best };
	return best;
}
