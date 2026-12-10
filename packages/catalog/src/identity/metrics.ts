/**
 * Catalog metric lookup (intelligence / speed scores) across provider id
 * dialects. The shared catalog scores a model once under its vendor id
 * (`claude-fable-5-1`); hosts re-spell it (`anthropic/claude-fable-5.1`,
 * `global.anthropic.claude-fable-5-1`, `claude-fable-5-1-high`, `k3`), so an
 * index keyed by exact id leaves most of the picker blank.
 *
 * Rows are indexed per classified identity: a provider-scoped override can
 * make one id name two models, and neither may score the other.
 *
 * Resolution order, first hit wins:
 * 1. exact lowercased id, under the row's own identity first, else one that
 *    does not contradict it; fields that hit lacks come from the taxonomy
 *    logical id when one is set;
 * 2. candidate ids derived from the wire id (namespace and dotted vendor/region
 *    prefixes, bracket affixes, date/`vN:0` suffixes, declared markers, the
 *    taxonomy logical id) compared on a dot/colon-folded bare name, accepted
 *    only when the classified identities agree.
 * Fields still missing after that (`int`, `tps`) are filled from the dated
 * snapshot the id aliases: a bare `deepseek-v4.1-flash` inherits the score of
 * `deepseek-v4.1-flash-1017` when that is the only dated snapshot of the bare
 * name and the classified identities agree. Two snapshots of one bare name
 * leave it ambiguous, so neither feeds the bare id.
 *
 * Identity alone (class/family/revision) is deliberately not a key: it
 * conflates `gpt-5.5` with `gpt-5.5-pro` and every Llama with the one that
 * happens to be scored.
 */
import type { ModelIdentity } from "../compat/types";
import type { Api, Model } from "../types";
import { bareModelId } from "./id";
import { getReferenceCandidateIds } from "./reference";

/** Catalog-delivered intelligence score and output speed for one model. */
export interface CatalogMetrics {
	int?: number;
	tps?: number;
}

interface ScoredEntry extends CatalogMetrics {
	identity: ModelIdentity;
}

interface ExactEntry {
	metrics: CatalogMetrics;
	identity: ModelIdentity;
}

/** Trailing tokens Bedrock-style ids append without changing the model: `-v1:0`, `-v2`, `:0`, `-20251001`, `-2026-04-23`. */
const STRIPPABLE_SUFFIX_PATTERN = /(?:-v\d+(?::\d+)?|:\d+|-\d{2,})$/;
/** Dated snapshot suffixes on a canonical key: `-1017`, `-20250805`, `-2025-08-05`. */
const SNAPSHOT_SUFFIX_PATTERN = /-(?:\d{4}|\d{8}|\d{4}-\d{2}-\d{2})$/;
/** Leading alphabetic dotted namespaces: `global.anthropic.`, `us-gov.`, `openai.`. */
const DOTTED_PREFIX_PATTERN = /^[a-z][a-z-]*\./;

function canonicalKey(id: string): string {
	return bareModelId(id).toLowerCase().replace(/[.:]/g, "-");
}

/** Whether two classified identities may describe the same scored model. Unset ranks on either side are not evidence. */
function identitiesAgree(left: ModelIdentity, right: ModelIdentity): boolean {
	if (left.class !== right.class || left.class === "unknown") return false;
	if (left.family !== undefined && right.family !== undefined && left.family !== right.family) return false;
	if (left.revision !== undefined && right.revision !== undefined && left.revision !== right.revision) return false;
	if (left.effort !== undefined && right.effort !== undefined && left.effort !== right.effort) return false;
	return (left.thinkingVariant ?? false) === (right.thinkingVariant ?? false);
}

/** Whether two rows sharing an id were classified alike; a provider-scoped override can make one id name two models. */
function sameIdentity(left: ModelIdentity, right: ModelIdentity): boolean {
	return (
		left.class === right.class &&
		left.family === right.family &&
		left.revision === right.revision &&
		left.effort === right.effort &&
		(left.thinkingVariant ?? false) === (right.thinkingVariant ?? false)
	);
}

/** Whether an exact-id hit may score `query`: only two classified identities that disagree rule it out. */
function exactHitAgrees(query: ModelIdentity, scored: ModelIdentity): boolean {
	return query.class === "unknown" || scored.class === "unknown" || identitiesAgree(query, scored);
}

/** The catalog metrics a model carries, or undefined when it reports none. A zero speed is "unmeasured", not a score. */
export function catalogMetricsOf(model: Model<Api>): CatalogMetrics | undefined {
	const int = model.int != null && Number.isFinite(model.int) ? model.int : undefined;
	const tps = model.tps != null && Number.isFinite(model.tps) && model.tps > 0 ? model.tps : undefined;
	if (int === undefined && tps === undefined) return undefined;
	return { ...(int !== undefined ? { int } : {}), ...(tps !== undefined ? { tps } : {}) };
}

// Wire ids form a bounded set (bundled + discovered), so no eviction is needed.
const candidateCache = new Map<string, string[]>();

/** Expand only after the least-stripped key missed; keep it first for subsequent lookups. */
function metricCandidateKeys(modelId: string, firstKey: string): string[] {
	const keys = [firstKey];
	const seen = new Set(keys);
	const queue = getReferenceCandidateIds(modelId);
	for (let index = 0; index < queue.length; index++) {
		const candidate = queue[index].toLowerCase();
		const bare = bareModelId(candidate);
		if (index > 0) {
			const key = bare.replace(/[.:]/g, "-");
			if (!seen.has(key)) {
				seen.add(key);
				keys.push(key);
			}
		}
		const withoutPrefix = bare.replace(DOTTED_PREFIX_PATTERN, "");
		if (withoutPrefix !== bare && withoutPrefix.length > 0) queue.push(withoutPrefix);
		const withoutSuffix = bare.replace(STRIPPABLE_SUFFIX_PATTERN, "");
		if (withoutSuffix !== bare && withoutSuffix.length > 0) queue.push(withoutSuffix);
	}
	candidateCache.set(modelId, keys);
	return keys;
}

/** Check expanded keys so provider prefixes, routing markers and version suffixes cannot hide a date. */
function hasDatedSnapshotId(id: string): boolean {
	const keys = candidateCache.get(id) ?? metricCandidateKeys(id, canonicalKey(id.trim()));
	return keys.some(key => SNAPSHOT_SUFFIX_PATTERN.test(key));
}

const kResolvedMetrics = Symbol("metrics.resolved");

/** A row tagged with its last {@link CatalogMetricsIndex.resolve} result. */
interface ResolvedMetricsTagged {
	[kResolvedMetrics]?: { index: CatalogMetricsIndex; version: number; metrics: CatalogMetrics | undefined };
}

/**
 * Index of catalog metrics over every scored model seen so far. Built once per
 * discovery cycle by the model registry and per provider by the model manager;
 * `add` accumulates across providers so a proxy id resolves against any host's
 * scored row.
 */
export class CatalogMetricsIndex {
	/** Lowercased id → one entry per distinct identity among the rows carrying that id. */
	#exact = new Map<string, ExactEntry[]>();
	/** Canonical key → one entry per agreeing identity among the rows under that key. */
	#canonical = new Map<string, ScoredEntry[]>();
	#scoredClasses = new Set<string>();
	/** Bare canonical key → canonical key of its sole dated snapshot; null once a second snapshot appears. */
	#snapshots = new Map<string, string | null>();
	/** Bumped by every {@link add}: a row's memoized resolution holds for one version. */
	#version = 0;

	constructor(models?: Iterable<Model<Api>>) {
		if (models) this.add(models);
	}

	get isEmpty(): boolean {
		return this.#exact.size === 0;
	}

	/** Record the metrics of every scored model; later rows fill fields earlier rows left unset. */
	add(models: Iterable<Model<Api>>): void {
		this.#version++;
		for (const model of models) {
			const metrics = catalogMetricsOf(model);
			if (!metrics) continue;
			const exactKey = model.id.toLowerCase();
			const entries = this.#exact.get(exactKey);
			const same = entries?.find(entry => sameIdentity(entry.identity, model.identity));
			if (same) same.metrics = { ...metrics, ...same.metrics };
			else if (entries) entries.push({ metrics, identity: model.identity });
			else this.#exact.set(exactKey, [{ metrics, identity: model.identity }]);

			const canonical = canonicalKey(model.id);
			const scoredEntries = this.#canonical.get(canonical);
			if (!scoredEntries) {
				this.#canonical.set(canonical, [{ ...metrics, identity: model.identity }]);
				if (model.identity.class !== "unknown") this.#scoredClasses.add(model.identity.class);
			} else {
				// Fill only from a row that may be the same model; an id two providers classify apart keeps two entries.
				let target = scoredEntries.findIndex(entry => sameIdentity(entry.identity, model.identity));
				if (target < 0) target = scoredEntries.findIndex(entry => exactHitAgrees(model.identity, entry.identity));
				if (target >= 0) {
					const scored = scoredEntries[target];
					if (scored.int === undefined || scored.tps === undefined)
						scoredEntries[target] = { ...metrics, ...scored };
				} else {
					scoredEntries.push({ ...metrics, identity: model.identity });
					if (model.identity.class !== "unknown") this.#scoredClasses.add(model.identity.class);
				}
			}

			const bare = canonical.replace(SNAPSHOT_SUFFIX_PATTERN, "");
			if (bare !== canonical) {
				const snapshot = this.#snapshots.get(bare);
				if (snapshot === undefined) this.#snapshots.set(bare, canonical);
				else if (snapshot !== null && snapshot !== canonical) this.#snapshots.set(bare, null);
			}
		}
	}

	/** Metrics for `model` by exact id, else by dialect-normalized id when the classified identities agree. */
	resolve(model: Model<Api>): CatalogMetrics | undefined {
		// Memoized on the row (rows are immutable; a recomposition meets the same rows again).
		const memo = (model as Model<Api> & ResolvedMetricsTagged)[kResolvedMetrics];
		if (memo && memo.index === this && memo.version === this.#version) return memo.metrics;
		const metrics = this.#resolve(model);
		// Non-enumerable: a row spread from this one must not carry the memo along.
		Object.defineProperty(model, kResolvedMetrics, {
			value: { index: this, version: this.#version, metrics },
			writable: true,
			configurable: true,
		});
		return metrics;
	}

	#resolve(model: Model<Api>): CatalogMetrics | undefined {
		const direct = this.#resolveDirect(model);
		if (direct?.int !== undefined && direct.tps !== undefined) return direct;
		const identity = model.identity;
		if (!this.#scoredClasses.has(identity.class)) return direct;
		// Snapshot inheritance is for undated aliases only. Stripping a requested
		// date would otherwise let a different snapshot fill the missing metrics.
		if (hasDatedSnapshotId(model.id) || (identity.logicalId && hasDatedSnapshotId(identity.logicalId))) return direct;
		const snapshot =
			this.#resolveId(model.id, identity, true) ??
			(identity.logicalId ? this.#resolveId(identity.logicalId, identity, true) : undefined);
		if (!snapshot) return direct;
		const int = direct?.int ?? snapshot.int;
		const tps = direct?.tps ?? snapshot.tps;
		return { ...(int !== undefined ? { int } : {}), ...(tps !== undefined ? { tps } : {}) };
	}

	#resolveDirect(model: Model<Api>): CatalogMetrics | undefined {
		const exact = this.#resolveExact(model);
		const identity = model.identity;
		if (exact && exact.int !== undefined && exact.tps !== undefined) return exact;
		if (!this.#scoredClasses.has(identity.class)) return exact;
		if (exact) {
			// A reviewed logical id names the model the row serves; it fills what the row's own metrics lack.
			const logical = identity.logicalId ? this.#resolveId(identity.logicalId, identity, false) : undefined;
			if (!logical) return exact;
			const int = exact.int ?? logical.int;
			const tps = exact.tps ?? logical.tps;
			return { ...(int !== undefined ? { int } : {}), ...(tps !== undefined ? { tps } : {}) };
		}
		const wire = this.#resolveId(model.id, identity, false);
		return wire ?? (identity.logicalId ? this.#resolveId(identity.logicalId, identity, false) : undefined);
	}

	/** The exact-id entry for `model`: its own identity first, else one that does not contradict it. */
	#resolveExact(model: Model<Api>): CatalogMetrics | undefined {
		const entries = this.#exact.get(model.id.toLowerCase());
		if (!entries) return undefined;
		let fallback: ExactEntry | undefined;
		for (const entry of entries) {
			if (sameIdentity(entry.identity, model.identity)) return entry.metrics;
			fallback ??= exactHitAgrees(model.identity, entry.identity) ? entry : undefined;
		}
		return fallback?.metrics;
	}

	/** Scored entry under `key` (or under the sole dated snapshot `key` aliases when `viaSnapshot`) whose identity agrees with `identity`. */
	#lookup(key: string, identity: ModelIdentity, viaSnapshot: boolean): ScoredEntry | undefined {
		const resolvedKey = viaSnapshot ? this.#snapshots.get(key) : key;
		const entries = resolvedKey ? this.#canonical.get(resolvedKey) : undefined;
		if (!entries) return undefined;
		return (
			entries.find(entry => sameIdentity(entry.identity, identity) && identitiesAgree(identity, entry.identity)) ??
			entries.find(entry => identitiesAgree(identity, entry.identity))
		);
	}

	#resolveId(id: string, identity: ModelIdentity, viaSnapshot: boolean): ScoredEntry | undefined {
		let keys = candidateCache.get(id);
		let start = 0;
		if (!keys) {
			const trimmed = id.trim();
			if (!trimmed) return undefined;
			// getReferenceCandidateIds starts with the trimmed wire id, before any expansion.
			const firstKey = canonicalKey(trimmed);
			const first = this.#lookup(firstKey, identity, viaSnapshot);
			if (first) return first;
			keys = metricCandidateKeys(id, firstKey);
			start = 1;
		}
		for (let index = start; index < keys.length; index++) {
			const scored = this.#lookup(keys[index], identity, viaSnapshot);
			if (scored) return scored;
		}
		return undefined;
	}
}

/**
 * Fill each model's `int`/`tps` from `index`. Returns the input array when no
 * model changed so callers can keep identity-based caches.
 */
export function applyCatalogMetrics<TApi extends Api>(models: Model<TApi>[], index: CatalogMetricsIndex): Model<TApi>[];
export function applyCatalogMetrics<TApi extends Api>(
	models: readonly Model<TApi>[],
	index: CatalogMetricsIndex,
): readonly Model<TApi>[];
export function applyCatalogMetrics<TApi extends Api>(
	models: readonly Model<TApi>[],
	index: CatalogMetricsIndex,
): readonly Model<TApi>[] {
	if (index.isEmpty) return models;
	let changed: Model<TApi>[] | undefined;
	for (let position = 0; position < models.length; position++) {
		const model = models[position];
		if (model.int != null && model.tps != null) continue;
		const metrics = index.resolve(model);
		if (!metrics) continue;
		const int = metrics.int ?? model.int;
		const tps = metrics.tps ?? model.tps;
		if (int === model.int && tps === model.tps) continue;
		changed ??= [...models];
		changed[position] = {
			...model,
			...(int != null ? { int } : {}),
			...(tps != null ? { tps } : {}),
		};
	}
	return changed ?? models;
}
