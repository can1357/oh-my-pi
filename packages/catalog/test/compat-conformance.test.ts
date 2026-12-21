import { describe, expect, test } from "bun:test";
import { compileBehavior } from "../scripts/compat-compiler/compile-behavior";
import rules from "../src/compat/rules.json";
import type { CompiledBehavior } from "../src/compat/types";
import { getBundledModels, getBundledProviders } from "../src/models";

/**
 * Providers referenced by rules that have no bundled catalog rows:
 * hosted-search facades, routing-variant device peers, and live-only hosts.
 * Endpoint types (`endpoint-type` in `providers/<id>.kdl`) are resolved at
 * runtime through a custom provider's `providerType` (models.yml `type`) and
 * need no entry. Additions require a comment naming the runtime path that
 * resolves them.
 */
const RUNTIME_ONLY_PROVIDERS = new Set([
	// Hosted-search facades and routing-variant device peers.
	"kimi-search",
	"siliconflow",
	"zai-search",
	"synthetic-search",
	"openai-codex-device",
	// Live (often credential- or deployment-scoped) discovery; nothing frozen into the bundle:
	// charmHyper/singularityapi/otari/bifrost/modal ModelManagerOptions.
	"charm-hyper",
	"singularityapi-dev",
	"singularityapi-tech",
	"otari",
	"arkanecloud",
	"bifrost",
	"modal",
	// Stencil Cloud's account-authenticated omp pass roster; its judges are `bundle="never"` seeds.
	"stencil",
	// KDL seeds served at runtime (they gain rows at the next regen).
	"refuseless",
	"cloudflare-workers-ai",
	// User-configured models.yml provider: the NousResearch inference API.
	"nous",
]);

function collectReferencedProviders(): Map<string, string> {
	const referenced = new Map<string, string>();
	for (const rule of rules.cascade.rules) {
		for (const provider of rule.providers ?? []) referenced.set(provider, rule.source);
	}
	const taxonomy = rules.taxonomy;
	for (const cls of taxonomy.classes) {
		for (const override of cls.overrides) {
			if (override.provider) referenced.set(override.provider, `override ${override.id}`);
		}
	}
	for (const lane of taxonomy.collapse.lanes) {
		for (const provider of lane.providers) referenced.set(provider, `effort-lane ${lane.suffix}`);
	}
	for (const variant of taxonomy.collapse.routingVariants) {
		for (const provider of variant.providers) referenced.set(provider, `routing-variant ${variant.suffix}`);
	}
	for (const family of taxonomy.collapse.effortFamilies)
		referenced.set(family.provider, `effort-family ${family.logical}`);
	for (const provider of taxonomy.discovery.canonicalRecovery) referenced.set(provider, "recover-canonical-params");
	for (const group of taxonomy.discovery.responsesHintGroups) {
		for (const provider of group) referenced.set(provider, "borrow-responses-route");
	}
	for (const provider in taxonomy.discovery.responsesRouteModels) referenced.set(provider, "responses-route-models");
	const behavior = rules.behavior;
	const lists = [
		behavior.modelOperations,
		behavior.quotaTiers,
		behavior.hostedDefaults,
		behavior.apiRoutes,
		behavior.modelLimits,
		behavior.excludeDiscoveryModes,
		behavior.gatewayChatIds,
		behavior.excludeModels,
		behavior.planRequirements,
		behavior.retryResetTimezones,
		behavior.pricingPeers,
	];
	for (const list of lists) {
		for (const entry of list) referenced.set(entry.provider, "behavior");
	}
	return referenced;
}

describe("compat rules conformance", () => {
	test("every referenced provider id is bundled or runtime-only", () => {
		const known = new Set<string>(getBundledProviders());
		for (const endpointType in rules.endpointTypes) known.add(endpointType);
		const offenders: string[] = [];
		for (const [provider, source] of collectReferencedProviders()) {
			if (!known.has(provider) && !RUNTIME_ONLY_PROVIDERS.has(provider)) {
				offenders.push(`${provider} (${source})`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test('every bundle="always" seed row is bundled in the catalog', () => {
		// bundledSeedRows() writes every bundle="always" seed row on each
		// regeneration, so a missing row means the catalog was regenerated from
		// a stale snapshot (#16610 lost web/deepseek that way in 18.12.2).
		const offenders: string[] = [];
		for (const [provider, entry] of Object.entries(rules.providers)) {
			if (entry.seed?.bundle !== "always") continue;
			const bundled = new Set(getBundledModels(provider).map(model => model.id));
			for (const seed of entry.seed.models) {
				if (!bundled.has(seed.id)) offenders.push(`${provider}/${seed.id}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	test("every cascade class/family reference exists in the taxonomy", () => {
		const classes = new Map(rules.taxonomy.classes.map(cls => [cls.id, new Set(cls.families.map(f => f.id))]));
		const offenders: string[] = [];
		for (const rule of rules.cascade.rules) {
			if (rule.class !== undefined) {
				const families = classes.get(rule.class);
				if (!families) {
					offenders.push(`class ${rule.class} (${rule.source})`);
					continue;
				}
				if (rule.family !== undefined && !families.has(rule.family)) {
					offenders.push(`family ${rule.class}/${rule.family} (${rule.source})`);
				}
			} else if (rule.family !== undefined) {
				// Provider-scoped family selectors must name a family of SOME class.
				const known = rules.taxonomy.classes.some(cls => cls.families.some(f => f.id === rule.family));
				if (!known) offenders.push(`family ${rule.family} (${rule.source})`);
			}
		}
		expect(offenders).toEqual([]);
	});
});

describe("runtime behavior compiler", () => {
	/** Compiles `nodes` as the children of `runtime/behavior.kdl`'s root, keeping the error it reports. */
	const compile = (nodes: readonly string[]): { behavior?: CompiledBehavior; error?: unknown } => {
		try {
			return {
				behavior: compileBehavior({ file: "runtime/behavior.kdl", text: `behavior {\n${nodes.join("\n")}\n}\n` }),
			};
		} catch (error) {
			return { error };
		}
	};

	test("the gateway list's chat modes and Google's vertex_ai namespace are behavior nodes", () => {
		const compiled = compile([
			'gateway-chat-modes "chat" provider="anthropic"',
			'gateway-chat-modes "chat" provider="google"',
			'gateway-chat-modes "responses" provider="openai"',
			'gateway-namespace "vertex_ai" provider="google"',
		]);
		expect(compiled.error).toBeUndefined();
		expect(compiled.behavior).toMatchObject({
			gatewayChatModes: [
				{ provider: "anthropic", modes: ["chat"] },
				{ provider: "google", modes: ["chat"] },
				{ provider: "openai", modes: ["responses"] },
			],
			gatewayNamespaces: [{ provider: "google", namespaces: ["vertex_ai"] }],
		});
		// Control: a node the compiler does not know is an error it reports, so the absence above is not a blind catch.
		expect(compile(['gateway-chat-mode "chat" provider="anthropic"']).error).toBeDefined();
	});
});
