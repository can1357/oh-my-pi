/**
 * Compiles the catalog-entry half of `rules/providers/*.kdl` into
 * {@link CompiledProvider} records keyed by provider id.
 *
 * A provider file's root `provider "<id>"` node mixes two vocabularies: the
 * cascade (selectors + compat axes, `compile-cascade.ts`) and the catalog
 * entry nodes handled here — `default-model`, `env`, `base-url`, the boolean
 * flags, `discovery`, `kind-apis`, and `seed`. A file that declares
 * `default-model` is a catalog provider; a file without it is wire-compat only
 * and may not carry any other catalog node.
 *
 * Seed rows *define* models rather than patching them. Wire and thinking axis
 * directives inside a seed `model` block become the row's explicit `compat` /
 * `thinking` overrides (same vocabulary as the cascade, validated against the
 * row's API); catalog axes are rejected because they stay rule-owned.
 */
import { API_COMPAT_RECORDS, type RuleAxes } from "../../src/compat/axes";
import type {
	CompiledProvider,
	CompiledProviderDiscovery,
	EndpointKind,
	CompiledSeed,
	CompiledSeedModel,
	EndpointDetectRule,
	SeedBundlePolicy,
} from "../../src/compat/types";
import {
	INPUT_MODALITIES,
	type InputModality,
	KIND_API_KINDS,
	RUNNER_APIS,
	type Api,
	type KindApiKind,
	type KnownApi,
	runnerApiKind,
	type TokenCost,
} from "../../src/types";
import { axisFor, collectAxis } from "./compile-axes";
import {
	CompatCompileError,
	type KdlNodeView,
	malformed,
	parseKdl,
	positionalStrings,
	propBool,
	propString,
	requiredProp,
	unexpected,
	validateProps,
} from "./kdl-reader";

const KNOWN_APIS = [
	"openai-completions",
	"openai-responses",
	"openrouter",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"bedrock-converse-stream",
	"google-generative-ai",
	"google-vertex",
	"google-interactions",
	"kiro-api",
	"ollama-chat",
	"cursor-agent",
	"gitlab-duo-agent",
	"devin-agent",
	"antigravity-acp",
	"apple-foundation-models",
] as const satisfies readonly KnownApi[];
type _MissingKnownApis = Exclude<KnownApi, (typeof KNOWN_APIS)[number]>;
true satisfies _MissingKnownApis extends never ? true : ["KNOWN_APIS is missing KnownApi values", _MissingKnownApis];

const BUNDLE_POLICIES = ["always", "fallback", "empty", "never"] as const satisfies readonly SeedBundlePolicy[];
const DEFAULT_BUNDLE: SeedBundlePolicy = "always";
const SEED_PROPS = ["api", "base-url", "bundle", "precedence"] as const;
const MODEL_PROPS = ["name", "api", "base-url", "precedence"] as const;
const COST_PROPS = ["input", "output", "cache-read", "cache-write"] as const;
const LIMIT_PROPS = ["context", "max-tokens"] as const;
const DISCOVERY_PROPS = ["label", "oauth-provider", "allow-unauthenticated"] as const;

/** Provider-root node marking the provider id as a models.yml endpoint type; see {@link compileEndpointTypes}. */
export const ENDPOINT_TYPE_NODE = "endpoint-type";
/** Child of `endpoint-type` naming other engines that serve the same wire (models.yml `type` maps them here). */
export const ENDPOINT_ALIAS_NODE = "alias";

/** Child of `endpoint-type` declaring one sufficient fingerprint of the type; see {@link parseDetect}. */
export const ENDPOINT_DETECT_NODE = "detect";

const ENDPOINT_KINDS: readonly EndpointKind[] = ["engine", "gateway"];

const DETECT_PROPS = [
	"owned-by",
	"entry-keys",
	"entry-has",
	"server",
	"header-prefix",
	"get",
	"json-key",
	"json-equals",
	"text-prefix",
] as const;

/** Provider-root catalog-entry node names owned by this compiler; the cascade compiler skips them. */
export const PROVIDER_CATALOG_NODES: ReadonlySet<string> = new Set([
	"default-model",
	"env",
	"base-url",
	"allow-unauthenticated",
	"automatic-default",
	"reported-cost",
	"dynamic-models-authoritative",
	"skip-cross-provider-reference-fills",
	"keep-bundled-names",
	"use-model-names-in-picker",
	"discovery",
	"kind-apis",
	"seed",
]);

interface SeedDefaults {
	api?: Api;
	baseUrl?: string;
}

function isBundlePolicy(value: string): value is SeedBundlePolicy {
	return (BUNDLE_POLICIES as readonly string[]).includes(value);
}

function requiredName(node: KdlNodeView): string {
	if (node.args.length !== 1 || typeof node.args[0] !== "string" || !node.args[0]) malformed(node);
	return node.args[0];
}

function validateApi(node: KdlNodeView, api: string): Api {
	if (!KNOWN_APIS.some(value => value === api) && !RUNNER_APIS.some(value => value === api)) {
		throw new CompatCompileError(node.file, node.line, `unknown api \`${api}\``);
	}
	return api;
}

function propApi(node: KdlNodeView): Api | undefined {
	const api = propString(node, "api");
	return api === undefined ? undefined : validateApi(node, api);
}

function propNumber(node: KdlNodeView, name: string): number | undefined {
	const prop = node.props.find(entry => entry.name === name);
	if (!prop) return undefined;
	if (typeof prop.value !== "number" || !Number.isFinite(prop.value) || prop.value < 0) malformed(node);
	return prop.value;
}

function singleBoolean(node: KdlNodeView, props: readonly string[] = []): boolean {
	validateProps(node, props);
	if (node.args.length !== 1 || typeof node.args[0] !== "boolean" || node.children) malformed(node);
	return node.args[0];
}

function singleString(node: KdlNodeView): string {
	validateProps(node, []);
	if (node.args.length !== 1 || typeof node.args[0] !== "string" || !node.args[0] || node.children) malformed(node);
	return node.args[0];
}

function stringList(node: KdlNodeView): string[] {
	validateProps(node, []);
	if (node.children) malformed(node);
	const values = positionalStrings(node);
	if (values.length === 0) malformed(node);
	return values;
}

/** The single optional `env "<NAME>"` override child of a `base-url` node. */
function parseBaseUrlEnv(node: KdlNodeView): string | undefined {
	if (!node.children) return undefined;
	if (node.children.length !== 1 || node.children[0].name !== "env") malformed(node);
	return singleString(node.children[0]);
}

function parseCost(node: KdlNodeView): TokenCost {
	validateProps(node, COST_PROPS);
	if (node.args.length > 0 || node.children) malformed(node);
	const input = propNumber(node, "input");
	const output = propNumber(node, "output");
	const cacheRead = propNumber(node, "cache-read");
	const cacheWrite = propNumber(node, "cache-write");
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) {
		malformed(node);
	}
	return { input, output, cacheRead, cacheWrite };
}

function parseInput(node: KdlNodeView): InputModality[] {
	const input: InputModality[] = [];
	for (const value of stringList(node)) {
		const modality = INPUT_MODALITIES.find(candidate => candidate === value);
		if (!modality || input.includes(modality)) malformed(node);
		input.push(modality);
	}
	return input;
}

function parseModel(node: KdlNodeView, provider: string, defaults: SeedDefaults): CompiledSeedModel {
	validateProps(node, MODEL_PROPS);
	const id = requiredName(node);
	const name = requiredProp(node, "name");
	const api = propApi(node) ?? defaults.api;
	const baseUrl = propString(node, "base-url") ?? defaults.baseUrl;
	if (api === undefined || baseUrl === undefined) {
		throw new CompatCompileError(node.file, node.line, `model \`${id}\` has no api/base-url (own or seed default)`);
	}
	if (!node.children) malformed(node);
	const records = API_COMPAT_RECORDS[api] ?? [];

	let reasoning: boolean | undefined;
	let input: InputModality[] | undefined;
	let cost: TokenCost | undefined;
	let limits: { contextWindow: number | null; maxTokens: number | null } | undefined;
	let supportsTools: boolean | undefined;
	let requestModelId: string | undefined;
	const axes: RuleAxes = { wire: {}, thinking: {}, catalog: {} };
	for (const child of node.children) {
		switch (child.name) {
			case "reasoning":
				if (reasoning !== undefined) malformed(child);
				reasoning = singleBoolean(child);
				break;
			case "input":
				if (input !== undefined) malformed(child);
				input = parseInput(child);
				break;
			case "cost":
				if (cost !== undefined) malformed(child);
				cost = parseCost(child);
				break;
			case "limits":
				if (limits !== undefined) malformed(child);
				validateProps(child, LIMIT_PROPS);
				if (child.args.length > 0 || child.children) malformed(child);
				limits = {
					contextWindow: propNumber(child, "context") ?? null,
					maxTokens: propNumber(child, "max-tokens") ?? null,
				};
				break;
			case "supports-tools":
				if (supportsTools !== undefined) malformed(child);
				supportsTools = singleBoolean(child);
				break;
			case "request-model-id":
				if (requestModelId !== undefined) malformed(child);
				requestModelId = singleString(child);
				break;
			default: {
				const axis = axisFor(child);
				if (axis.set === "catalog") {
					throw new CompatCompileError(
						child.file,
						child.line,
						`catalog axis \`${child.name}\` is rule-owned; declare it in the provider's cascade block`,
					);
				}
				if (axis.set === "wire" && !axis.records?.some(record => records.includes(record))) {
					throw new CompatCompileError(
						child.file,
						child.line,
						`wire axis \`${child.name}\` does not apply to api \`${api}\``,
					);
				}
				collectAxis(child, axes);
			}
		}
	}
	if (reasoning === undefined || input === undefined || cost === undefined || limits === undefined) {
		throw new CompatCompileError(
			node.file,
			node.line,
			`model \`${id}\` must declare reasoning, input, cost, and limits`,
		);
	}
	const hasThinking = Object.keys(axes.thinking).length > 0;
	if (hasThinking && (axes.thinking.mode === undefined || axes.thinking.efforts === undefined)) {
		throw new CompatCompileError(
			node.file,
			node.line,
			`model \`${id}\` thinking overrides need both thinking-mode and thinking-efforts`,
		);
	}
	return {
		id,
		name,
		api,
		provider,
		baseUrl,
		reasoning,
		input,
		...(requestModelId !== undefined && { requestModelId }),
		...(supportsTools !== undefined && { supportsTools }),
		cost,
		contextWindow: limits.contextWindow,
		maxTokens: limits.maxTokens,
		...(hasThinking && { thinking: axes.thinking }),
		...(Object.keys(axes.wire).length > 0 && { compat: axes.wire }),
	};
}

interface ParsedSeed {
	seed: CompiledSeed;
	modelsFrom?: string;
	node: KdlNodeView;
}

function parseSeed(node: KdlNodeView, provider: string): ParsedSeed {
	validateProps(node, SEED_PROPS);
	if (node.args.length > 0 || !node.children) malformed(node);
	const bundle = propString(node, "bundle");
	if (bundle !== undefined && !isBundlePolicy(bundle)) {
		throw new CompatCompileError(node.file, node.line, `seed bundle must be one of "${BUNDLE_POLICIES.join('"|"')}"`);
	}
	const precedence = propString(node, "precedence") ?? "upstream";
	if (precedence !== "upstream" && precedence !== "seed") malformed(node);
	const defaults: SeedDefaults = { api: propApi(node), baseUrl: propString(node, "base-url") };
	const models: CompiledSeedModel[] = [];
	let modelPrecedence: Record<string, "upstream" | "seed"> | undefined;
	let modelsFrom: string | undefined;
	for (const child of node.children) {
		switch (child.name) {
			case "model": {
				const model = parseModel(child, provider, defaults);
				if (models.some(own => own.id === model.id)) {
					throw new CompatCompileError(child.file, child.line, `duplicate seed model \`${model.id}\``);
				}
				models.push(model);
				const own = propString(child, "precedence");
				if (own !== undefined && own !== "upstream" && own !== "seed") malformed(child);
				if (own !== undefined && own !== precedence) {
					// Split rows land in two generator passes; `empty` would see the first pass's rows.
					if (bundle === "empty") {
						throw new CompatCompileError(
							child.file,
							child.line,
							'model precedence cannot differ under bundle "empty"',
						);
					}
					modelPrecedence ??= {};
					modelPrecedence[model.id] = own;
				}
				break;
			}
			case "models-from":
				if (modelsFrom !== undefined) malformed(child);
				modelsFrom = requiredName(child);
				validateProps(child, []);
				if (child.children) malformed(child);
				break;
			default:
				unexpected(child, "seed");
		}
	}
	if (models.length === 0 && modelsFrom === undefined) malformed(node);
	return {
		seed: { bundle: bundle ?? DEFAULT_BUNDLE, precedence, ...(modelPrecedence && { modelPrecedence }), models },
		modelsFrom,
		node,
	};
}

function parseKindApis(node: KdlNodeView): Partial<Record<KindApiKind, Api>> {
	validateProps(node, []);
	if (node.args.length > 0 || !node.children || node.children.length === 0) malformed(node);
	const kindApis: Partial<Record<KindApiKind, Api>> = {};
	for (const child of node.children) {
		const kind = KIND_API_KINDS.find(value => value === child.name);
		if (kind === undefined) unexpected(child, "kind-apis");
		if (kindApis[kind] !== undefined) malformed(child);
		validateProps(child, []);
		if (child.children) malformed(child);
		const api = validateApi(child, requiredName(child));
		// A runner API serves one kind; chat APIs (hosted image generation) and
		// multi-kind `local-inference` may back any kind.
		const apiKind = runnerApiKind(api);
		if (apiKind !== undefined && apiKind !== kind) {
			throw new CompatCompileError(
				child.file,
				child.line,
				`kind-apis \`${kind}\` names api \`${api}\`, which serves kind \`${apiKind}\``,
			);
		}
		kindApis[kind] = api;
	}
	return kindApis;
}

function parseDiscovery(node: KdlNodeView): CompiledProviderDiscovery {
	validateProps(node, DISCOVERY_PROPS);
	if (node.args.length > 0) malformed(node);
	const discovery: CompiledProviderDiscovery = { label: requiredProp(node, "label") };
	const oauthProvider = propString(node, "oauth-provider");
	if (oauthProvider !== undefined) discovery.oauthProvider = oauthProvider;
	const allowUnauthenticated = propBool(node, "allow-unauthenticated");
	if (allowUnauthenticated !== undefined) discovery.allowUnauthenticated = allowUnauthenticated;
	for (const child of node.children ?? []) {
		if (child.name !== "env") unexpected(child, "discovery");
		if (discovery.envVars !== undefined) malformed(child);
		discovery.envVars = stringList(child);
	}
	return discovery;
}

interface ParsedProvider {
	provider: CompiledProvider;
	seed?: ParsedSeed;
	node: KdlNodeView;
}

/** Reads the catalog nodes of one root `provider` node; `undefined` when it is wire-compat only. */
function parseProvider(node: KdlNodeView): ParsedProvider | undefined {
	const id = requiredName(node);
	const provider: CompiledProvider = { id, defaultModel: "" };
	let seed: ParsedSeed | undefined;
	let sawCatalogNode = false;
	let defaultModel: string | undefined;
	for (const child of node.children ?? []) {
		if (!PROVIDER_CATALOG_NODES.has(child.name)) continue;
		sawCatalogNode = true;
		switch (child.name) {
			case "default-model":
				if (defaultModel !== undefined) malformed(child);
				defaultModel = requiredName(child);
				validateProps(child, []);
				if (child.children) malformed(child);
				break;
			case "env":
				if (provider.envVars !== undefined) malformed(child);
				provider.envVars = stringList(child);
				break;
			case "base-url":
				if (provider.baseUrl !== undefined) malformed(child);
				validateProps(child, []);
				if (child.args.length !== 1 || typeof child.args[0] !== "string" || !child.args[0]) malformed(child);
				provider.baseUrl = child.args[0];
				provider.baseUrlEnv = parseBaseUrlEnv(child);
				break;
			case "allow-unauthenticated":
				if (provider.allowUnauthenticated !== undefined) malformed(child);
				provider.allowUnauthenticated = singleBoolean(child);
				break;
			case "automatic-default":
				if (provider.automaticDefault !== undefined) malformed(child);
				provider.automaticDefault = singleBoolean(child);
				break;
			case "reported-cost": {
				if (provider.reportedCost !== undefined) malformed(child);
				const mode = singleString(child);
				if (mode !== "total" && mode !== "credits") malformed(child);
				provider.reportedCost = mode;
				break;
			}
			case "dynamic-models-authoritative":
				if (provider.dynamicModelsAuthoritative !== undefined) malformed(child);
				provider.dynamicModelsAuthoritative = singleBoolean(child, ["runners"]);
				if (propBool(child, "runners")) {
					if (!provider.dynamicModelsAuthoritative) malformed(child);
					provider.dynamicRunnersAuthoritative = true;
				}
				break;
			case "skip-cross-provider-reference-fills":
				if (provider.skipCrossProviderReferenceFills !== undefined) malformed(child);
				provider.skipCrossProviderReferenceFills = singleBoolean(child);
				break;
			case "keep-bundled-names":
				if (provider.keepBundledNames !== undefined) malformed(child);
				provider.keepBundledNames = singleBoolean(child);
				break;
			case "use-model-names-in-picker":
				if (provider.useModelNamesInPicker !== undefined) malformed(child);
				provider.useModelNamesInPicker = singleBoolean(child);
				break;
			case "discovery":
				if (provider.discovery !== undefined) malformed(child);
				provider.discovery = parseDiscovery(child);
				break;
			case "kind-apis":
				if (provider.kindApis !== undefined) malformed(child);
				provider.kindApis = parseKindApis(child);
				break;
			case "seed":
				if (seed !== undefined) malformed(child);
				seed = parseSeed(child, id);
				break;
		}
	}
	if (defaultModel === undefined) {
		if (sawCatalogNode) {
			throw new CompatCompileError(
				node.file,
				node.line,
				`provider \`${id}\` has catalog nodes but no default-model`,
			);
		}
		return undefined;
	}
	provider.defaultModel = defaultModel;
	if (seed !== undefined) provider.seed = seed.seed;
	return { provider, seed, node };
}

/**
 * Compiles provider-root `endpoint-type "engine"|"gateway"` markers into the
 * endpoint-type vocabulary, keyed by provider id (sorted). Independent of the
 * catalog entry: rules-only engine files declare one without `default-model`.
 */
export function compileEndpointTypes(sources: readonly { file: string; text: string }[]): {
	endpointTypes: Record<string, EndpointKind>;
	endpointTypeAliases: Record<string, string>;
	endpointTypeDetection: Record<string, EndpointDetectRule[]>;
} {
	const declared = new Map<string, EndpointKind>();
	const aliases = new Map<string, { id: string; file: string; line: number }>();
	const detection = new Map<string, EndpointDetectRule[]>();
	// Canonical rule JSON → declaring type; an identical rule on two types could only ever tie.
	const ruleOwners = new Map<string, string>();
	for (const { file, text } of sources) {
		for (const node of parseKdl(file, text)) {
			if (node.name !== "provider") continue;
			for (const child of node.children ?? []) {
				if (child.name === ENDPOINT_DETECT_NODE) {
					throw new CompatCompileError(file, child.line, `detect must sit under ${ENDPOINT_TYPE_NODE}`);
				}
				if (child.name !== ENDPOINT_TYPE_NODE) continue;
				// The marker's own value; `alias` children are read below.
				const kind = singleString({ ...child, children: null });
				if (!ENDPOINT_KINDS.some(value => value === kind)) {
					throw new CompatCompileError(
						file,
						child.line,
						`endpoint-type \`${kind}\` must be one of ${ENDPOINT_KINDS.join(", ")}`,
					);
				}
				const id = requiredName(node);
				if (declared.has(id)) {
					throw new CompatCompileError(file, child.line, `duplicate endpoint-type for provider \`${id}\``);
				}
				declared.set(id, kind as EndpointKind);
				for (const aliasNode of child.children ?? []) {
					if (aliasNode.name === ENDPOINT_DETECT_NODE) {
						const rule = parseDetect(aliasNode);
						const canonical = JSON.stringify(rule);
						const owner = ruleOwners.get(canonical);
						if (owner !== undefined) {
							throw new CompatCompileError(file, aliasNode.line, `detect rule already detects \`${owner}\``);
						}
						ruleOwners.set(canonical, id);
						const rules = detection.get(id);
						if (rules) rules.push(rule);
						else detection.set(id, [rule]);
						continue;
					}
					if (aliasNode.name !== ENDPOINT_ALIAS_NODE) {
						throw new CompatCompileError(
							file,
							aliasNode.line,
							`unexpected \`${aliasNode.name}\` under endpoint-type`,
						);
					}
					for (const alias of stringList(aliasNode)) {
						const owner = aliases.get(alias);
						if (owner !== undefined) {
							throw new CompatCompileError(
								file,
								aliasNode.line,
								`endpoint-type alias \`${alias}\` already names \`${owner.id}\``,
							);
						}
						aliases.set(alias, { id, file, line: aliasNode.line });
					}
				}
			}
		}
	}
	const aliasTargets = new Map<string, string>();
	for (const [alias, site] of aliases) {
		if (declared.has(alias)) {
			throw new CompatCompileError(
				site.file,
				site.line,
				`endpoint-type alias \`${alias}\` of \`${site.id}\` is itself an endpoint type`,
			);
		}
		aliasTargets.set(alias, site.id);
	}
	return {
		endpointTypes: sortedRecord(declared),
		endpointTypeAliases: sortedRecord(aliasTargets),
		endpointTypeDetection: sortedRecord(detection),
	};
}

/**
 * One `detect` node: string properties only, each non-empty, combined into one
 * {@link EndpointDetectRule}. Body checks need `get`; `json-equals` needs
 * `json-key`; a body is checked as text or JSON, not both.
 */
function parseDetect(node: KdlNodeView): EndpointDetectRule {
	if (node.args.length > 0 || node.children !== null) malformed(node);
	validateProps(node, DETECT_PROPS);
	if (node.props.length === 0) {
		throw new CompatCompileError(node.file, node.line, "detect needs at least one signal property");
	}
	const values = new Map<string, string>();
	for (const { name } of node.props) {
		const value = propString(node, name);
		if (value === undefined || value.trim() === "") {
			throw new CompatCompileError(node.file, node.line, `detect \`${name}\` must be a non-empty string`);
		}
		values.set(name, value);
	}
	const fail = (message: string): never => {
		throw new CompatCompileError(node.file, node.line, `detect ${message}`);
	};
	const keyList = (name: string): string[] | undefined => {
		const value = values.get(name);
		if (value === undefined) return undefined;
		const keys = value.trim().split(/\s+/);
		if (new Set(keys).size !== keys.length) fail(`\`${name}\` repeats a key`);
		return keys.sort();
	};
	const rule: EndpointDetectRule = {};
	const ownedBy = values.get("owned-by");
	if (ownedBy !== undefined) rule.ownedBy = ownedBy;
	const entryKeys = keyList("entry-keys");
	const entryHas = keyList("entry-has");
	if (entryKeys && entryHas) fail("takes `entry-keys` or `entry-has`, not both");
	if (entryKeys) rule.entryKeys = entryKeys;
	if (entryHas) rule.entryHas = entryHas;
	const server = values.get("server");
	if (server !== undefined) rule.server = server;
	const headerPrefix = values.get("header-prefix");
	if (headerPrefix !== undefined) {
		if (headerPrefix !== headerPrefix.toLowerCase()) fail("`header-prefix` must be lowercase");
		rule.headerPrefix = headerPrefix;
	}
	const get = values.get("get");
	const jsonKey = values.get("json-key");
	const jsonEquals = values.get("json-equals");
	const textPrefix = values.get("text-prefix");
	if (get !== undefined) {
		if (!get.startsWith("/")) fail("`get` must be a root-relative path starting with `/`");
		rule.get = get;
	} else if (jsonKey !== undefined || jsonEquals !== undefined || textPrefix !== undefined) {
		fail("body checks need `get`");
	}
	if (jsonEquals !== undefined && jsonKey === undefined) fail("`json-equals` needs `json-key`");
	if (jsonKey !== undefined && textPrefix !== undefined) fail("takes `json-key` or `text-prefix`, not both");
	if (jsonKey !== undefined) {
		if (jsonKey.split(".").some(segment => segment === "")) fail("`json-key` has an empty path segment");
		rule.jsonKey = jsonKey;
	}
	if (jsonEquals !== undefined) rule.jsonEquals = jsonEquals;
	if (textPrefix !== undefined) rule.textPrefix = textPrefix;
	return rule;
}

function sortedRecord<V>(entries: ReadonlyMap<string, V>): Record<string, V> {
	return Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Compiles the catalog entries declared by `providers/*.kdl` (`file` is rules-relative). */
export function compileProviders(sources: readonly { file: string; text: string }[]): Record<string, CompiledProvider> {
	const parsed: ParsedProvider[] = [];
	for (const { file, text } of sources) {
		for (const node of parseKdl(file, text)) {
			if (node.name !== "provider") continue;
			const entry = parseProvider(node);
			if (entry === undefined) continue;
			if (parsed.some(other => other.provider.id === entry.provider.id)) {
				throw new CompatCompileError(file, node.line, `duplicate catalog provider \`${entry.provider.id}\``);
			}
			parsed.push(entry);
		}
	}
	for (const entry of parsed) {
		const seed = entry.seed;
		if (seed?.modelsFrom === undefined) continue;
		const source = parsed.find(other => other.provider.id === seed.modelsFrom);
		if (!source?.seed || source.seed.modelsFrom !== undefined) {
			throw new CompatCompileError(
				seed.node.file,
				seed.node.line,
				`models-from \`${seed.modelsFrom}\` must name a provider seed with its own model rows`,
			);
		}
		for (const model of source.seed.seed.models) {
			if (seed.seed.models.some(own => own.id === model.id)) {
				throw new CompatCompileError(
					seed.node.file,
					seed.node.line,
					`seed for \`${entry.provider.id}\` redeclares inherited model \`${model.id}\``,
				);
			}
			seed.seed.models.push({ ...model, provider: entry.provider.id });
		}
	}
	parsed.sort((a, b) => (a.provider.id < b.provider.id ? -1 : a.provider.id > b.provider.id ? 1 : 0));
	const providers: Record<string, CompiledProvider> = {};
	for (const entry of parsed) providers[entry.provider.id] = entry.provider;
	return providers;
}
