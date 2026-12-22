/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type {
	ModelHubCallbacks,
	ModelHubRegistry,
	ModelHubSource,
} from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHub } from "../../../../src/ui/overlays/pickers/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { type Driver, keyFromRaw, pickerSuite } from "./harness";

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
	authStorage: { keys: { source: () => undefined }, credentials: { list: () => [] } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
	refreshIfStale: async () => false,
	onCatalogLanded: () => () => {},
	refreshProvider: async () => {},
};

const scope = (value: string) => (d: Driver) => void d.emit({ type: "action", key: "", act: "scope", value, mods: [] });
const key = (raw: string) => (d: Driver) => d.press(raw);

pickerSuite({
	dir: "overlays/model-hub",
	mount() {
		let hub: ModelHubState | undefined;
		return {
			view: () => (
				<ModelHub
					source={source}
					registry={registry}
					scopedModels={models.map(model => ({ model }))}
					callbacks={{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {}, onSavePreset: () => {} }}
					options={{ currentSelector: () => "anthropic/claude-sonnet-4-5" }}
					terminalRows={() => 30}
					onState={state => {
						hub = state;
					}}
				/>
			),
			steps: {
				refresh: () => hub?.refreshAfterExternalMutation(),
				"click roles": scope("roles"),
				down: key("\x1b[B"),
				save: key("s"),
				type: key("p"),
				esc: key("\x1b"),
				fallback: key("f"),
				enter: key("\r"),
				provider: scope("provider:openai"),
				enter2: key("\r"),
			},
		};
	},
});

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
