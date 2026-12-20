/**
 * Serving-engine detection for custom providers that declare no endpoint
 * `type`: cheap GETs (no inference) matched against the `detect` fingerprints
 * under each `endpoint-type` in `rules/providers/<id>.kdl`, plus the cached
 * outcome per provider endpoint.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { type EndpointTypeCacheKey, readCachedEndpointType, writeCachedEndpointType } from "../model-cache";
import rules from "./rules.json";
import type { EndpointDetectRule } from "./types";

/** One HTTP response to a planned GET; header names lowercased. */
export interface EndpointObservation {
	status: number;
	headers: Readonly<Record<string, string>>;
	body: string;
}

/** Responses to one {@link EndpointProbePlan}; an absent response is a transport failure. */
export interface EndpointObservations {
	/** Response to {@link EndpointProbePlan.models}. */
	models?: EndpointObservation;
	/** Responses to {@link EndpointProbePlan.root}, keyed by root-relative path. */
	root: Readonly<Record<string, EndpointObservation | undefined>>;
}

/** One root-relative GET. */
export interface EndpointRootProbe {
	/** Path as written in the `detect` rules (`/live`); keys {@link EndpointObservations.root}. */
	path: string;
	url: string;
}

/** The GETs that feed {@link detectEndpointType}. */
export interface EndpointProbePlan {
	/** `{base}/models`, the OpenAI-compatible listing. */
	models: string;
	/** Every path a `detect` rule reads, under {@link endpointRootUrl}, sorted by path. */
	root: readonly EndpointRootProbe[];
}

/** A detected endpoint type and the `detect` rule that matched, in KDL property form. */
export interface EndpointTypeMatch {
	type: string;
	evidence: string;
}

/** A cached probe outcome; `type` absent when nothing (or more than one type) matched. Epoch ms. */
export interface EndpointTypeDetection {
	checkedAt: number;
	type?: string;
	evidence?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Engines rarely change behind one URL; a week bounds a swapped server's stale rules. */
const DETECTED_MAX_AGE_MS = 7 * DAY_MS;
/** An unrecognized server may be one a newer rule set (or a restarted engine) identifies. */
const UNDETECTED_MAX_AGE_MS = DAY_MS;

/** Rule fields in KDL property order, for evidence strings. */
const RULE_PROPS: readonly (readonly [keyof EndpointDetectRule, string])[] = [
	["ownedBy", "owned-by"],
	["entryKeys", "entry-keys"],
	["entryHas", "entry-has"],
	["server", "server"],
	["headerPrefix", "header-prefix"],
	["get", "get"],
	["jsonKey", "json-key"],
	["jsonEquals", "json-equals"],
	["textPrefix", "text-prefix"],
];

let rootPaths: readonly string[] | undefined;

function detectionRootPaths(): readonly string[] {
	if (rootPaths) return rootPaths;
	const paths = new Set<string>();
	for (const type in rules.endpointTypeDetection) {
		for (const rule of rules.endpointTypeDetection[type]) if (rule.get !== undefined) paths.add(rule.get);
	}
	rootPaths = [...paths].sort();
	return rootPaths;
}

function parseUrl(baseUrl: string): URL | undefined {
	try {
		return new URL(baseUrl.trim());
	} catch {
		return undefined;
	}
}

/**
 * The server root a base URL is mounted under: the base without query,
 * fragment, trailing slashes or a trailing `/v1` segment, itself without a
 * trailing slash (`http://host:8000/v1/` → `http://host:8000`). `undefined`
 * for an unparsable URL.
 */
export function endpointRootUrl(baseUrl: string): string | undefined {
	const url = parseUrl(baseUrl);
	if (!url) return undefined;
	url.search = "";
	url.hash = "";
	url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
	return url.toString().replace(/\/+$/, "");
}

/** The GETs detection reads for a base URL; `undefined` for an unparsable URL. */
export function endpointProbePlan(baseUrl: string): EndpointProbePlan | undefined {
	const url = parseUrl(baseUrl);
	const root = endpointRootUrl(baseUrl);
	if (!url || root === undefined) return undefined;
	url.hash = "";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
	return {
		models: url.toString(),
		root: detectionRootPaths().map(path => ({ path, url: `${root}${path}` })),
	};
}

type JsonRecord = Record<string, unknown>;

/** Parsed JSON body, or `undefined` when the body is not JSON. */
function parseJson(body: string): unknown {
	try {
		return JSON.parse(body) as unknown;
	} catch {
		return undefined;
	}
}

/** Every `/models` entry when the listing is a successful, non-empty array of objects. */
function modelEntries(observation: EndpointObservation | undefined): readonly JsonRecord[] | undefined {
	if (!observation || observation.status < 200 || observation.status >= 300) return undefined;
	const payload = parseJson(observation.body);
	if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length === 0) return undefined;
	return payload.data.every(isRecord) ? payload.data : undefined;
}

function jsonAt(value: unknown, dottedPath: string): unknown {
	let current = value;
	for (const segment of dottedPath.split(".")) {
		if (Array.isArray(current) && /^\d+$/.test(segment)) current = current[Number(segment)];
		else if (isRecord(current) && Object.hasOwn(current, segment)) current = current[segment];
		else return undefined;
	}
	return current;
}

/** Strongest first: identity of the answering server (headers, unique routes), card owner literal, card shape. */
function ruleStrength(rule: EndpointDetectRule): number {
	if (rule.get !== undefined || rule.server !== undefined || rule.headerPrefix !== undefined) return 3;
	return rule.ownedBy !== undefined ? 2 : 1;
}

function entryMatches(rule: EndpointDetectRule, entry: JsonRecord): boolean {
	if (rule.ownedBy !== undefined && entry.owned_by !== rule.ownedBy) return false;
	if (rule.entryKeys) {
		let count = 0;
		for (const key in entry) {
			if (!rule.entryKeys.includes(key)) return false;
			count++;
		}
		if (count !== rule.entryKeys.length) return false;
	}
	return !rule.entryHas || rule.entryHas.every(key => Object.hasOwn(entry, key));
}

function hasHeaderPrefix(response: EndpointObservation, prefix: string): boolean {
	for (const name in response.headers) if (name.startsWith(prefix)) return true;
	return false;
}

class ProbeView {
	readonly #observations: EndpointObservations;
	readonly #responses: readonly EndpointObservation[];
	readonly #json = new Map<string, unknown>();
	#entries: readonly JsonRecord[] | undefined | null = null;

	constructor(observations: EndpointObservations) {
		this.#observations = observations;
		const responses: EndpointObservation[] = observations.models ? [observations.models] : [];
		for (const path in observations.root) {
			const observation = observations.root[path];
			if (observation) responses.push(observation);
		}
		this.#responses = responses;
	}

	get entries(): readonly JsonRecord[] | undefined {
		if (this.#entries === null) this.#entries = modelEntries(this.#observations.models);
		return this.#entries;
	}

	matches(rule: EndpointDetectRule): boolean {
		if (rule.ownedBy !== undefined || rule.entryKeys || rule.entryHas) {
			const entries = this.entries;
			if (!entries?.every(entry => entryMatches(rule, entry))) return false;
		}
		const server = rule.server;
		if (server !== undefined && !this.#responses.some(response => response.headers.server?.startsWith(server)))
			return false;
		const headerPrefix = rule.headerPrefix;
		if (headerPrefix !== undefined && !this.#responses.some(response => hasHeaderPrefix(response, headerPrefix)))
			return false;
		return rule.get === undefined || this.#bodyMatches(rule, rule.get);
	}

	#bodyMatches(rule: EndpointDetectRule, path: string): boolean {
		const observation = this.#observations.root[path];
		if (!observation || observation.status < 200 || observation.status >= 300) return false;
		if (rule.textPrefix !== undefined) return observation.body.startsWith(rule.textPrefix);
		let json = this.#json.get(path);
		if (!this.#json.has(path)) {
			json = parseJson(observation.body);
			this.#json.set(path, json);
		}
		if (typeof json !== "object" || json === null) return false;
		if (rule.jsonKey === undefined) return true;
		const value = jsonAt(json, rule.jsonKey);
		return rule.jsonEquals === undefined ? value !== undefined : value === rule.jsonEquals;
	}
}

function describeRule(rule: EndpointDetectRule): string {
	const props: string[] = [];
	for (const [field, prop] of RULE_PROPS) {
		const value = rule[field];
		if (value !== undefined) props.push(`${prop}=${JSON.stringify(Array.isArray(value) ? value.join(" ") : value)}`);
	}
	return props.join(" ");
}

/**
 * The one endpoint type the observations fingerprint. Only the strongest
 * matching rule level counts (server identity — headers and unique routes —
 * over card `owned_by` over card shape); two types matching at that level, or
 * none matching, yield `undefined`.
 */
export function detectEndpointType(observations: EndpointObservations): EndpointTypeMatch | undefined {
	const view = new ProbeView(observations);
	let best = 0;
	let match: EndpointTypeMatch | undefined;
	let ambiguous = false;
	for (const type in rules.endpointTypeDetection) {
		for (const rule of rules.endpointTypeDetection[type]) {
			const strength = ruleStrength(rule);
			if (strength < best || !view.matches(rule)) continue;
			if (strength > best) {
				best = strength;
				match = { type, evidence: describeRule(rule) };
				ambiguous = false;
			} else if (match?.type !== type) {
				ambiguous = true;
			}
		}
	}
	return ambiguous ? undefined : match;
}

/**
 * The detection one probe round concludes, for caching. A detected type
 * always concludes; an undetected round concludes only when every planned GET
 * got an HTTP response, so a transport failure is retried rather than cached.
 */
export function concludeEndpointProbe(
	plan: EndpointProbePlan,
	observations: EndpointObservations,
	checkedAt = Date.now(),
): EndpointTypeDetection | undefined {
	const match = detectEndpointType(observations);
	if (match) return { checkedAt, type: match.type, evidence: match.evidence };
	if (!observations.models || plan.root.some(probe => !observations.root[probe.path])) return undefined;
	return { checkedAt };
}

function isDetection(value: unknown): value is EndpointTypeDetection {
	if (!isRecord(value)) return false;
	if (typeof value.checkedAt !== "number" || !Number.isSafeInteger(value.checkedAt) || value.checkedAt < 0)
		return false;
	// A type the current rules no longer declare is stale, not trusted.
	if (value.type !== undefined && (typeof value.type !== "string" || !Object.hasOwn(rules.endpointTypes, value.type)))
		return false;
	return value.evidence === undefined || typeof value.evidence === "string";
}

/** Secret-free cache identity: credentials, query and fragment never key a row. */
function cacheKey(provider: string, baseUrl: string): EndpointTypeCacheKey | undefined {
	const url = parseUrl(baseUrl);
	if (!url) return undefined;
	url.username = "";
	url.password = "";
	url.search = "";
	url.hash = "";
	return { provider, baseUrl: url.toString().replace(/\/+$/, "") };
}

/** Fresh cached detection for this provider endpoint: 7 days when a type was detected, 1 day otherwise. */
export function readEndpointTypeDetection(
	provider: string,
	baseUrl: string,
	dbPath?: string,
): EndpointTypeDetection | undefined {
	const key = cacheKey(provider, baseUrl);
	if (!key) return undefined;
	const serialized = readCachedEndpointType(key, dbPath);
	if (serialized === undefined) return undefined;
	const value = parseJson(serialized);
	if (!isDetection(value)) return undefined;
	const age = Date.now() - value.checkedAt;
	const maxAge = value.type === undefined ? UNDETECTED_MAX_AGE_MS : DETECTED_MAX_AGE_MS;
	return age >= 0 && age < maxAge ? value : undefined;
}

/** Cache a concluded detection for this provider endpoint; best-effort, never throws. */
export function writeEndpointTypeDetection(
	provider: string,
	baseUrl: string,
	detection: EndpointTypeDetection,
	dbPath?: string,
): void {
	const key = cacheKey(provider, baseUrl);
	if (!key || !isDetection(detection)) return;
	const { checkedAt, type, evidence } = detection;
	writeCachedEndpointType(key, JSON.stringify({ checkedAt, type, evidence }), dbPath);
}
