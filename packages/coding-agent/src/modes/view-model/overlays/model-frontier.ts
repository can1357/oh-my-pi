/**
 * The model switcher's frontier card data: the picker's model rows folded to
 * one point per model (one model reached through several providers, or in
 * several thinking/effort variants, is one point), each with a nice name, its
 * family, blended list price, intelligence and speed, and the roles each model holds.
 */
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { billingVariantPlain, frontierMarkerPlain, routingVariantPlain } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import {
	bareModelId,
	buildModelProviderPriorityRank,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity";
import type { TspChartPoint } from "@oh-my-pi/pi-wire";
import { providerDisplayName as catalogProviderDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	formatCostLeg,
	heldRolesByModel,
	type ModelBrowserItem,
	type ModelBrowserSource,
	measuredPerf,
	modelIdentityKey,
	type RoleAssignments,
	roleChipLabel,
	tieredPerf,
} from "./model-browser";

/** One model as the frontier chart shows it. */
export interface FrontierModel {
	/** Grouping key: the folded bare logical id. */
	readonly key: string;
	/** The picker item id of the preferred route: selecting the point highlights that row. */
	readonly id: string;
	readonly name: string;
	/** Family nice name (`Claude`, `GPT`, `Gemini`). */
	readonly family: string;
	/** Blended list price per M tokens (3 input : 1 output). */
	readonly price: number;
	readonly int: number;
	/** Output speed (t/s) when known. */
	readonly tps?: number;
	/** Provider display names the model is reached through, preferred first. */
	readonly providers: readonly string[];
	/** Picker item ids of every route, preferred first. */
	readonly routes: readonly string[];
}

export interface FrontierOptions {
	/** The configured provider order (`modelProviderOrder`), ahead of the built-in one. */
	readonly providerOrder?: readonly string[];
	/** Provider label a route shows; absent routes show the catalog label. */
	readonly providerName?: (id: string) => string;
	/** A route's output speed (measured or catalog); default the catalog's `tps`. */
	readonly speedOf?: (item: ModelBrowserItem) => number | undefined;
}

/** The roles a model holds through any of its charted routes, as chip labels, built-in order first. */
export interface FrontierRoles {
	/** Configured roles: the point joins {@link ROLE_GROUP}, the tooltip names them. */
	readonly assigned: readonly string[];
	/** Roles that fell back to auto-selection: named in the tooltip only. */
	readonly auto: readonly string[];
}

/**
 * The legend group of models holding a configured role. It leads the points, so it takes the
 * chart's first color (the accent), apart from every family.
 */
const ROLE_GROUP = "Assigned";

/** Family nice names by taxonomy class. */
const CLASS_NAMES: Readonly<Record<string, string>> = {
	ai21: "Jamba",
	amazon: "Nova",
	anthropic: "Claude",
	baidu: "ERNIE",
	bytedance: "Doubao",
	cohere: "Command",
	deepseek: "DeepSeek",
	gemini: "Gemini",
	gemma: "Gemma",
	glm: "GLM",
	"gpt-oss": "GPT-OSS",
	kimi: "Kimi",
	meta: "Llama",
	mimo: "MiMo",
	minimax: "MiniMax",
	mistral: "Mistral",
	openai: "GPT",
	qwen: "Qwen",
	stepfun: "Step",
	xai: "Grok",
};
const OTHER_FAMILY = "Other";

/** A leading alphabetic dotted namespace (`global.`, `anthropic.`, `us-gov.`), its word captured. */
const DOTTED_PREFIX = /^([a-z][a-z-]*)\./;
/** Dotted region namespaces, which never name the vendor. */
const REGIONS: Readonly<Record<string, true>> = {
	global: true,
	us: true,
	eu: true,
	apac: true,
	jp: true,
	au: true,
	ca: true,
	"us-gov": true,
};
/** Version tails that do not change the model: Bedrock's `-v1:0`, Vertex's `@default` / `@20250514`. */
const VERSION_TAIL = /(?:-v\d+:\d+|@[\w.-]+)$/;
/** Colon tags naming a route of the same model: `:0`, `:cloud`, OpenRouter's `:batch`, `:nitro`. */
const COLON_TAG = /:(?:\d+|cloud|latest|batch|exacto|nitro|floor|online|extended|beta|thinking)$/;
/** Snapshot tails: `-20251101`, `-2025-11-01`, `-0731`, `-05-20`, `-latest`, a bare `-v1` after a version number. */
const SNAPSHOT_TAIL = /(?:-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{4}|\d{2}-\d{2}|latest)|(?<=\d)-v\d+)$/;
/** Reasoning-mode tails the taxonomy left on the id: one model with its thinking on or off. */
const REASONING_TAIL = /-(?:thinking|non-reasoning|reasoning)$/;

/**
 * A row's model id with namespaces, wrapper tags, snapshot, reasoning-mode and
 * billing/routing tails gone (dots kept), and whether it was a thinking or
 * effort variant of that model.
 */
function modelStem(item: ModelBrowserItem): { stem: string; variant: boolean } {
	const model = item.model;
	const identity = model.identity;
	let variant = identity.effort !== undefined || identity.thinkingVariant === true;
	const logical = identity.logicalId ?? model.id;
	let stem = bareModelId((stripBracketedModelIdAffixes(logical) ?? logical).trim().toLowerCase());
	let vendor: string | undefined;
	for (
		let match = DOTTED_PREFIX.exec(stem);
		match && match[0].length < stem.length;
		match = DOTTED_PREFIX.exec(stem)
	) {
		vendor = match[1];
		stem = stem.slice(match[0].length);
	}
	// Bedrock's `deepseek.r1` names the model after the vendor: `deepseek-r1`, as everyone else writes it.
	if (vendor && !REGIONS[vendor] && !stem.startsWith(vendor) && !/^[a-z]{3}/.test(stem)) stem = `${vendor}-${stem}`;
	stem = stem.replace(VERSION_TAIL, "");
	// Frontier-fold markers (`:tee`, `-TEE`, `-maas`) name a route of the model the catalog already scores the row as.
	stem = frontierMarkerPlain(stem) ?? stem;
	stem = stem.replace(COLON_TAG, "").replace(/:/g, "-");
	for (;;) {
		let plain = stem.replace(SNAPSHOT_TAIL, "");
		if (plain === stem) {
			plain = stem.replace(REASONING_TAIL, "");
			if (plain !== stem) variant = true;
		}
		if (plain === stem || plain.length === 0) break;
		stem = plain;
	}
	stem = billingVariantPlain(stem) ?? stem;
	return { stem: routingVariantPlain(model.provider, stem) ?? stem, variant };
}

/** Blended list price per M (3:1 input:output); undefined when the row carries no dollar rate. */
function blendedPrice(item: ModelBrowserItem): number | undefined {
	if (!item.model.cost) return undefined;
	const cost = getEffectiveTokenCost(item.model.cost);
	if (!(cost.input >= 0 && cost.output >= 0)) return undefined;
	const blended = (3 * cost.input + cost.output) / 4;
	return blended > 0 && Number.isFinite(blended) ? blended : undefined;
}

/**
 * A trailing `(…)` naming a route or mode of the model rather than another model (`(batch)`, `(US)`,
 * `(Thinking)`, `(xhigh)`); `(Fast)` or `(Preview)` stay, as their rows are models of their own.
 */
const ROUTE_NOTE =
	/\s*\((?:thinking|reasoning|non-reasoning|batch|free|exacto|nitro|beta|no zdr|global|us|eu|apac|au|jp|india|canada|govcloud|minimal|low|medium|high|xhigh|max|persistent)\)\s*$/i;

/** A catalog name without a `Vendor: ` lead, wrapper tags or a trailing route note; undefined when only the id is left. */
function cleanName(item: ModelBrowserItem): string | undefined {
	let name = item.model.name?.trim() ?? "";
	name = name.replace(/^[^:]{1,40}:\s+/, "");
	name = stripBracketedModelIdAffixes(name) ?? name;
	name = name.replace(ROUTE_NOTE, "").trim();
	// An id standing in for a name (`claude-opus-4-5`, `openai/gpt-5.5`) is no name.
	if (!name || /^[a-z0-9._:/-]+$/.test(name)) return undefined;
	return name;
}

/** `gpt-5.5-pro` → `GPT-5.5 Pro`, `claude-opus-4-5` → `Claude Opus 4.5`. */
function prettyId(stem: string): string {
	const words: string[] = [];
	for (const token of stem.split(/[-_\s]+/).filter(Boolean)) {
		const last = words.length - 1;
		if (/^\d+$/.test(token) && last >= 0 && /^\d+(?:\.\d+)*$/.test(words[last]!)) {
			words[last] += `.${token}`;
			continue;
		}
		if (/^(?:gpt|glm|oss|ai)$/.test(token) || /^\d+[bkm]$/.test(token)) words.push(token.toUpperCase());
		else words.push(token.charAt(0).toUpperCase() + token.slice(1));
	}
	// `GPT 5.5` reads `GPT-5.5`, as the vendor writes it.
	if (words[0] === "GPT" && words.length > 1 && /^\d/.test(words[1]!)) words.splice(0, 2, `GPT-${words[1]}`);
	return words.join(" ");
}

/** The most common of `values`, ties to the first `better`. */
function mostCommon<T>(
	values: readonly T[],
	keyOf: (value: T) => string,
	better: (a: T, b: T) => boolean,
): T | undefined {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(keyOf(value), (counts.get(keyOf(value)) ?? 0) + 1);
	let best: T | undefined;
	let bestCount = 0;
	for (const value of values) {
		const count = counts.get(keyOf(value))!;
		if (best === undefined || count > bestCount || (count === bestCount && better(value, best))) {
			best = value;
			bestCount = count;
		}
	}
	return best;
}

/** One row of a model, with what orders it among the model's routes. */
interface Route {
	readonly item: ModelBrowserItem;
	readonly variant: boolean;
	readonly order: number;
}

/** The first value `valueOf` finds along `routes`, in their order. */
function firstOf(
	routes: readonly Route[],
	valueOf: (item: ModelBrowserItem) => number | undefined,
): number | undefined {
	for (const { item } of routes) {
		const value = valueOf(item);
		if (value !== undefined) return value;
	}
	return undefined;
}

/** One point's routes, built up while grouping. */
interface Group {
	readonly key: string;
	readonly stem: string;
	readonly routes: Route[];
}

/**
 * One point per model among `items` (the rows the provider rail scopes to)
 * that has both an intelligence score and a priced route, in first-row order.
 * Routes fold by their bare logical id (namespaces, dotted vendor/region
 * prefixes, version, snapshot, reasoning-mode, route and billing tails
 * stripped, `.`/`:` folded), so effort and thinking variants join their model
 * while `gpt-5.5-pro` stays apart from `gpt-5.5`. The preferred route follows
 * the provider priority, then a plain (non-variant) row, then row order; the
 * name is the first catalog name among the routes in that order, and Int and
 * t/s the first each route in that order has, so a point reads as the row
 * selecting it highlights.
 */
export function frontierModels(items: readonly ModelBrowserItem[], options: FrontierOptions = {}): FrontierModel[] {
	const providerName = options.providerName;
	const groups = new Map<string, Group>();
	items.forEach((item, order) => {
		const { stem, variant } = modelStem(item);
		const key = stem.replace(/[.\s]/g, "-");
		let group = groups.get(key);
		if (!group) {
			group = { key, stem, routes: [] };
			groups.set(key, group);
		}
		group.routes.push({ item, variant, order });
	});

	const rank = buildModelProviderPriorityRank(options.providerOrder);
	const providerRank = (item: ModelBrowserItem) =>
		rank.get(item.provider.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
	const speedOf = options.speedOf ?? ((item: ModelBrowserItem) => item.model.tps ?? undefined);

	const models: FrontierModel[] = [];
	for (const group of groups.values()) {
		const routes = group.routes
			.slice()
			.sort(
				(a, b) =>
					providerRank(a.item) - providerRank(b.item) ||
					Number(a.variant) - Number(b.variant) ||
					a.order - b.order,
			);
		const int = firstOf(routes, item => (Number.isFinite(item.model.int) ? item.model.int! : undefined));
		if (int === undefined) continue;
		const prices = group.routes.flatMap(({ item }) => blendedPrice(item) ?? []);
		// The list price: what most routes charge (resellers mirror it), else the lowest.
		const price = mostCommon(
			prices,
			value => value.toFixed(6),
			(a, b) => a < b,
		);
		if (price === undefined) continue;
		const preferred = routes[0]!.item;
		const tps = firstOf(routes, item => {
			const value = speedOf(item);
			return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
		});
		// The most preferred route's name, a plain route's first: resellers misname (`GPT-5.6 Luna` for its Pro).
		let name: string | undefined;
		for (const pass of [false, true]) {
			for (const route of routes) if (route.variant === pass) name ??= cleanName(route.item);
		}
		const cls = preferred.model.identity.class;
		models.push({
			key: group.key,
			id: preferred.selector,
			name: name ?? prettyId(group.stem),
			family: CLASS_NAMES[cls] ?? OTHER_FAMILY,
			price,
			int,
			...(tps !== undefined ? { tps } : {}),
			// Same-named providers stay distinct routes: dedupe on the id, label each survivor.
			providers: [...new Set(routes.map(({ item }) => item.provider))].map(id =>
				providerName ? providerName(id) : catalogProviderDisplayName(id),
			),
			routes: routes.map(({ item }) => item.selector),
		});
	}
	return models;
}

/** Providers a tooltip names before counting the rest. */
const TITLE_PROVIDERS = 4;

/** Colors Tern's chart gives groups before repeating one (`--chart-c`, `--chart-2` … `--chart-10`). */
const GROUP_COLORS = 10;

/**
 * The families that keep a group of their own, each to its rank: most models first (name on a
 * tie), as many as the `colors` left, one kept for Other when anything falls there.
 */
function familyRanks(models: readonly FrontierModel[], colors: number): Map<string, number> {
	const counts = new Map<string, number>();
	for (const model of models) counts.set(model.family, (counts.get(model.family) ?? 0) + 1);
	const other = counts.delete(OTHER_FAMILY);
	const ranked = [...counts].sort(([a, m], [b, n]) => n - m || a.localeCompare(b));
	const own = other || ranked.length > colors ? colors - 1 : ranked.length;
	return new Map(ranked.slice(0, own).map(([family], rank) => [family, rank]));
}

/**
 * The scatter chart's points: x price, y Int, size t/s. Models holding a configured role form
 * {@link ROLE_GROUP} first; the rest group by family in rank order, as Tern colors groups by
 * first appearance: the largest families take the next colors and families past the palette
 * join Other, so no two groups share a color. The tooltip names the roles.
 */
export function frontierPoints(
	models: readonly FrontierModel[],
	roles: ReadonlyMap<string, FrontierRoles> = new Map(),
): TspChartPoint[] {
	const assigned = (model: FrontierModel): boolean => (roles.get(model.id)?.assigned.length ?? 0) > 0;
	const unassigned = models.filter(model => !assigned(model));
	const ranks = familyRanks(unassigned, unassigned.length < models.length ? GROUP_COLORS - 1 : GROUP_COLORS);
	const rank = (model: FrontierModel): number => (assigned(model) ? -1 : (ranks.get(model.family) ?? ranks.size));
	return models
		.toSorted((a, b) => rank(a) - rank(b))
		.map(model => {
			const held = roles.get(model.id);
			const title = [
				model.name,
				`Int ${Math.round(model.int)}`,
				// `85 t/s`; one decimal below 10.
				...(model.tps !== undefined
					? [`${model.tps >= 10 ? Math.round(model.tps) : model.tps.toFixed(1)} t/s`]
					: []),
				`$${formatCostLeg(model.price)}/M`,
				`via ${model.providers.slice(0, TITLE_PROVIDERS).join(", ")}${model.providers.length > TITLE_PROVIDERS ? ` +${model.providers.length - TITLE_PROVIDERS}` : ""}`,
				...(held && held.assigned.length > 0 ? [`role ${held.assigned.join(", ")}`] : []),
				...(held && held.auto.length > 0 ? [`auto ${held.auto.join(", ")}`] : []),
			].join(" · ");
			return {
				id: model.id,
				x: model.price,
				y: model.int,
				...(model.tps !== undefined ? { size: model.tps } : {}),
				label: model.name,
				group: assigned(model) ? ROLE_GROUP : ranks.has(model.family) ? model.family : OTHER_FAMILY,
				title,
			};
		});
}

/** A frontier chart's points and the lookups between them and picker rows. */
export interface FrontierChart {
	readonly points: TspChartPoint[];
	/** Each picker row id (every route) → its point's id. */
	readonly pointIds: ReadonlyMap<string, string>;
	/** Each point's id → its model's routes, preferred first: where a click on the point lands. */
	readonly routes: ReadonlyMap<string, readonly string[]>;
}

/**
 * The frontier chart over `items`, each point tagged with the `roles` its routes hold; speed
 * prefers the measured t/s, else the catalog's.
 */
export function frontierChart(
	items: readonly ModelBrowserItem[],
	source: Pick<
		ModelBrowserSource,
		"modelPerf" | "modelProviderOrder" | "serviceTierFor" | "getRoleInfo" | "providerDisplayName"
	>,
	roles: RoleAssignments = {},
): FrontierChart {
	const perf = source.modelPerf;
	const tiers = tieredPerf(perf);
	const models = frontierModels(items, {
		providerOrder: source.modelProviderOrder,
		providerName: source.providerDisplayName,
		speedOf: item =>
			measuredPerf(perf, item, source.serviceTierFor?.(item.model), tiers)?.perf.tps ?? item.model.tps ?? undefined,
	});
	return {
		points: frontierPoints(models, frontierRoles(models, items, roles, source)),
		pointIds: frontierPointIds(models),
		routes: new Map(models.map(model => [model.id, model.routes])),
	};
}

/** Each model's held roles over all its routes, keyed by point id; models holding none are absent. */
function frontierRoles(
	models: readonly FrontierModel[],
	items: readonly ModelBrowserItem[],
	roles: RoleAssignments,
	source: Pick<ModelBrowserSource, "getRoleInfo">,
): Map<string, FrontierRoles> {
	const out = new Map<string, FrontierRoles>();
	const byModel = heldRolesByModel(roles, source);
	if (byModel.size === 0) return out;
	const bySelector = new Map(items.map(item => [item.selector, item]));
	for (const model of models) {
		const assigned = new Set<string>();
		const auto = new Set<string>();
		for (const route of model.routes) {
			const item = bySelector.get(route);
			if (!item) continue;
			for (const { role, assignment } of byModel.get(modelIdentityKey(item.model)) ?? [])
				(assignment.autoSelected ? auto : assigned).add(roleChipLabel(role, source));
		}
		if (assigned.size > 0 || auto.size > 0) out.set(model.id, { assigned: [...assigned], auto: [...auto] });
	}
	return out;
}

/** Each picker row id (every route) → the id of its model's point, for the chart's `selected`. */
export function frontierPointIds(models: readonly FrontierModel[]): Map<string, string> {
	const ids = new Map<string, string>();
	for (const model of models) for (const route of model.routes) ids.set(route, model.id);
	return ids;
}
