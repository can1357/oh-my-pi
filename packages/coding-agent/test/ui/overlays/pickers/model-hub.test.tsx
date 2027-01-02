/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	ModelHubCallbacks,
	ModelHubRegistry,
	ModelHubSource,
} from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { keyFromRaw } from "../harness";

const mk = (id: string, provider: string, reasoning = false, input: ("text" | "image")[] = ["text"]): Model =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://x",
		reasoning,
		input,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});

const models = [
	mk("claude-sonnet-4-5", "anthropic", true, ["text", "image"]),
	mk("claude-haiku", "anthropic"),
	mk("gpt-5-codex-extremely-long-model-identifier-名前", "openai", true),
	mk("llama-3.1-70b", "ollama"),
];
const roles: Record<string, string> = { default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-haiku" };
const selectorOf = (model: Model): string => `${model.provider}/${model.id}`;

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	fallbackChains: { default: ["openai/gpt-5-codex-extremely-long-model-identifier-名前"] },
	modelRoleStorage: "global",
	cycleOrder: ["default", "smol"],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: role => roles[role],
	getModelRoleSource: () => "global",
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default", "smol", "slow"],
	mruOrder: ["anthropic/claude-haiku"],
	modelPerf: new Map(),
	getModelRole: role => roles[role],
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: value => ({
		model: models.find(model => selectorOf(model) === value),
		explicitThinkingLevel: false,
	}),
};

const registry: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => models,
	getAll: () => models,
	getWebSearchOnly: () => [],
	authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
	refreshIfStale: async () => false,
	onCatalogLanded: () => () => {},
	refreshProvider: async () => {},
};

function makeHub(hubSource: ModelHubSource, items: Model[], callbacks: Partial<ModelHubCallbacks> = {}) {
	const hub = new ModelHubState(
		hubSource,
		registry,
		items.map(model => ({ model })),
		{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {}, ...callbacks },
	);
	return {
		hub,
		press: (...raws: string[]) => {
			for (const raw of raws) hub.handleKey(keyFromRaw(raw));
		},
		/** The open role strip's model id and chip labels. */
		roleStrip: () => {
			const strip = hub.strip;
			if (strip?.kind !== "role") throw new Error(`expected a role strip, got ${strip?.kind}`);
			return { id: strip.item.model.id, chips: strip.chips.map(chip => chip.label) };
		},
	};
}

const ENTER = "\r";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";

describe("model hub flows the corpus does not record", () => {
	test("Enter on a model offers its roles, assigning one offers its thinking levels", () => {
		const assigned: string[] = [];
		const { hub, press, roleStrip } = makeHub(source, models, {
			onAssign: (_model, role, level, selector) => void assigned.push(`${role}:${selector}:${level}`),
		});
		press(ENTER, ENTER); // sidebar → rows, pick the first model
		expect(roleStrip().chips).toEqual([
			"default",
			"smol",
			"slow",
			"fallbacks:claude-sonnet-4-5",
			"fallbacks:anthropic/*",
			"fallback",
		]);
		press(RIGHT, RIGHT, ENTER); // slow
		expect(assigned).toEqual(["slow:anthropic/claude-sonnet-4-5:inherit"]);
		expect(hub.strip?.kind).toBe("thinking");
		press("\x1b");
		expect(hub.strip).toBeNull();
		hub.dispose();
	});

	test("the Roles view edits the ctrl+p cycle and fallback order", () => {
		const cycles: string[][] = [];
		const { hub, press } = makeHub(source, models, { onCycleOrderChange: order => void cycles.push(order) });
		hub.clickSidebarEntry("roles");
		// default leaves the cycle; smol moves later (nothing after it), then earlier.
		press("c", DOWN, DOWN, "]", "[");
		expect(cycles).toEqual([["smol"], ["smol", "default"]]);
		hub.dispose();
	});
});

describe("model hub fallback chains reject non-chat models (#20897)", () => {
	const base = {
		baseUrl: "https://x",
		reasoning: false,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
	const imageModel = buildModel({
		...base,
		id: "gpt-image-2",
		name: "gpt-image-2",
		api: "openai-images",
		provider: "openai-codex",
		input: ["image"],
		kind: "image",
	});
	const tinyModel = buildModel({
		...base,
		id: "tiny-helper",
		name: "tiny-helper",
		api: "ollama-chat",
		provider: "ollama",
		input: ["text"],
		kind: "tiny",
	});

	const kindOf = (model: Model) => model.kind ?? "chat";
	// Mirror production: chat-section roles accept chat, and tiny/memory also accept tiny.
	const kindSource: ModelHubSource = {
		...source,
		fallbackChains: {},
		knownRoleIds: ["default"],
		getRoleInfo: role => ({
			name: role,
			section: "chat",
			accepts: model =>
				kindOf(model) === "chat" || ((role === "tiny" || role === "memory") && kindOf(model) === "tiny"),
		}),
	};
	const chatModels = [models[0]!, tinyModel, imageModel];

	test.each([
		[
			"a chat model offers the fallback chips",
			0,
			"claude-sonnet-4-5",
			["default", "fallbacks:claude-sonnet-4-5", "fallbacks:anthropic/*", "fallback"],
		],
		// `retry-fallback` appends to the `default` chain, which accepts chat models only.
		[
			"a tiny-kind model offers the model-keyed chips but not retry-fallback",
			1,
			"tiny-helper",
			["fallbacks:tiny-helper", "fallbacks:ollama/*"],
		],
		["a non-chat model offers no fallback chips", 2, "gpt-image-2", []],
	])("role strip: %s", (_label, downs, id, chips) => {
		const { hub, press, roleStrip } = makeHub(kindSource, chatModels);
		press(ENTER, ...Array<string>(downs).fill(DOWN), ENTER);
		expect(roleStrip()).toEqual({ id, chips });
		hub.dispose();
	});

	test("candidate browsers filter to models the chain or role accepts", () => {
		const modelKeyed = makeHub(kindSource, chatModels);
		// Open the chat model's strip, then browse candidates for `fallbacks:claude-sonnet-4-5`.
		modelKeyed.press(ENTER, ENTER, RIGHT, ENTER);
		expect(modelKeyed.hub.strip).toBeNull();
		expect(modelKeyed.hub.candidateItems.map(item => item.model.id)).toEqual(["claude-sonnet-4-5", "tiny-helper"]);
		modelKeyed.hub.dispose();

		const roleKeyed = makeHub(kindSource, chatModels);
		roleKeyed.hub.clickSidebarEntry("roles");
		roleKeyed.press("f"); // a brand-new chain key for the highlighted `default` role
		expect(roleKeyed.hub.candidateItems.map(item => item.model.id)).toEqual(["claude-sonnet-4-5"]);
		roleKeyed.hub.dispose();
	});
});

describe("Gemini web rows reach the Web role (PR 20412)", () => {
	const vertex = buildModel({
		id: "gemini-2.5-flash",
		name: "gemini-2.5-flash",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
		webSearch: "gemini",
	});
	const webSource: ModelHubSource = {
		...source,
		knownRoleIds: ["default", "web"],
		getRoleInfo: role => ({
			name: role,
			section: role === "web" ? "kind" : "chat",
			accepts: model => (role === "web" ? model.webSearch !== undefined : model.webSearch === undefined),
		}),
	};
	const webRegistry: ModelHubRegistry = {
		...registry,
		getAll: () => [...models, vertex],
		getAvailable: () => models,
		getWebSearchOnly: () => [vertex],
	};
	const vertexSelector = "google/gemini-2.5-flash";

	let savedKey: string | undefined;
	beforeEach(() => {
		savedKey = process.env.GOOGLE_CLOUD_API_KEY;
		process.env.GOOGLE_CLOUD_API_KEY = "test-key";
	});
	afterEach(() => {
		if (savedKey === undefined) delete process.env.GOOGLE_CLOUD_API_KEY;
		else process.env.GOOGLE_CLOUD_API_KEY = savedKey;
	});

	/** A hub assigning the Web role, opened through the Roles view as a user does. */
	function assigningWeb() {
		const hub = new ModelHubState(
			webSource,
			webRegistry,
			models.map(model => ({ model })),
			{
				onAssign: () => true,
				onUnassign: () => {},
				onCancel: () => {},
			},
		);
		hub.clickSidebarEntry("roles");
		const web = hub.rolesRows.findIndex(row => row.kind === "role" && row.role === "web");
		for (let steps = 0; hub.roleIndex < web && steps < 20; steps++) hub.handleKey(keyFromRaw(DOWN));
		hub.handleKey(keyFromRaw(ENTER));
		return hub;
	}

	test("the native catalogue reads the Web role's Vertex rows from the same list the terminal lists", () => {
		const hub = assigningWeb();
		expect(hub.assigning).toEqual({ kind: "role", role: "web" });
		expect(hub.availableItems.map(item => item.selector)).toContain(vertexSelector);
		hub.dispose();
	});

	test("a provider sidebar scope does not list the Web rows of another provider", () => {
		const hub = assigningWeb();
		expect(hub.candidateItems.map(item => item.selector)).toContain(vertexSelector);
		hub.clickSidebarEntry("provider:anthropic");
		expect(hub.candidateItems.map(item => item.selector)).not.toContain(vertexSelector);
		hub.dispose();
	});

	test("a scope without Google still resolves a saved Web google model, so Clear can clear it", () => {
		const saved: ModelHubSource = {
			...webSource,
			getGlobalModelRole: role => (role === "web" ? vertexSelector : undefined),
			getModelRole: role => (role === "web" ? vertexSelector : undefined),
			resolveRoleValue: (value, pool) => ({
				model: pool.find(entry => selectorOf(entry) === value),
				explicitThinkingLevel: false,
			}),
		};
		const hub = new ModelHubState(
			saved,
			webRegistry,
			models.map(model => ({ model })),
			{
				onAssign: () => true,
				onUnassign: () => {},
				onCancel: () => {},
			},
		);
		expect(hub.roles.web?.autoSelected).toBe(false);
		expect(hub.roles.web?.model?.id).toBe("gemini-2.5-flash");
		hub.dispose();
	});

	test("a chat role never resolves to a Vertex-only google model, even in a scope without Google", () => {
		const chatAccepts = (model: Model) => (model.kind ?? "chat") === "chat";
		const saved: ModelHubSource = {
			...source,
			knownRoleIds: ["default", "smol", "web"],
			getRoleInfo: role => ({
				name: role,
				section: role === "web" ? "kind" : "chat",
				accepts: role === "web" ? (model: Model) => model.webSearch !== undefined : chatAccepts,
			}),
			getGlobalModelRole: role => (role === "smol" ? vertexSelector : undefined),
			getModelRole: role => (role === "smol" ? vertexSelector : undefined),
			resolveRoleValue: (value, pool) => ({
				model: pool.find(entry => selectorOf(entry) === value),
				explicitThinkingLevel: false,
			}),
		};
		const hub = new ModelHubState(
			saved,
			webRegistry,
			models.map(model => ({ model })),
			{
				onAssign: () => true,
				onUnassign: () => {},
				onCancel: () => {},
			},
		);
		expect(hub.roles.smol).toBeUndefined();
		hub.dispose();
	});

	test("the Web role's provider filter lists Google signed in, with its Vertex rows, unscoped", () => {
		const hub = assigningWeb();
		const google = hub.entries.find(entry => entry.id === "provider:google");
		expect(google?.locked).toBe(false);
		hub.clickSidebarEntry("provider:google");
		expect(hub.candidateItems.map(item => item.selector)).toEqual([vertexSelector]);
		hub.dispose();
	});

	test("the Web role's provider filter lists Google with its Vertex rows under a --models scope", () => {
		const hub = new ModelHubState(webSource, webRegistry, [{ model: models[0]! }], {
			onAssign: () => true,
			onUnassign: () => {},
			onCancel: () => {},
		});
		hub.clickSidebarEntry("roles");
		const web = hub.rolesRows.findIndex(row => row.kind === "role" && row.role === "web");
		for (let steps = 0; hub.roleIndex < web && steps < 20; steps++) hub.handleKey(keyFromRaw(DOWN));
		hub.handleKey(keyFromRaw(ENTER));
		expect(hub.entries.find(entry => entry.id === "provider:google")?.locked).toBe(false);
		hub.clickSidebarEntry("provider:google");
		expect(hub.candidateItems.map(item => item.selector)).toEqual([vertexSelector]);
		hub.dispose();
	});

	test("a chat role's provider filter never lists the Vertex-only google rows", () => {
		const hub = new ModelHubState(
			webSource,
			webRegistry,
			models.map(model => ({ model })),
			{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {} },
		);
		hub.clickSidebarEntry("roles");
		hub.handleKey(keyFromRaw(ENTER));
		hub.clickSidebarEntry("provider:google");
		expect(hub.candidateItems.map(item => item.selector)).not.toContain(vertexSelector);
		hub.dispose();
	});

	test("typing a query in the Web role counts the Vertex rows and the keyboard provider hop reaches Google", () => {
		const hub = assigningWeb();
		for (const ch of "gemini-2.5-flash") hub.handleKey(keyFromRaw(ch));
		expect(hub.searchCounts?.get("google")).toBe(1);
		hub.handleKey(keyFromRaw(LEFT));
		for (let steps = 0; hub.activeEntryId !== "provider:google" && steps < 40; steps++) {
			hub.handleKey(keyFromRaw(DOWN));
		}
		expect(hub.activeEntryId).toBe("provider:google");
		hub.dispose();
	});
});
