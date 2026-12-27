import { afterEach, describe, expect, type Mock, test, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgCycleOrder, cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelHubCallbacks } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-hub";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "./helpers/native-shell";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme, setSymbolPreset } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import {
	buildBrowserItems,
	buildSearchAffinity,
	buildSessionModelScope,
	modelSearchText,
	rankModelItems,
} from "../src/modes/view-model/overlays/model-browser";
import { isSeparator } from "../src/ui/overlays/pickers/model-browser-state";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import { ModelHubState, resetProviderAutoRefreshGuard } from "../src/ui/overlays/pickers/model-hub-state";
import { prewarmModelPicker } from "../src/ui/overlays/pickers/model-picker";
import { fuzzyRank } from "../src/utils/fuzzy";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ENTER = "\n";
const ESC = "\x1b";
const F5 = "\x1b[15~";
const ALT_RIGHT = "\x1b[1;3C";
/** What macOS terminals (ghostty, Terminal.app, iTerm) emit for Option+→. */
const OPTION_RIGHT_MAC = "\x1bf";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";

function press(hub: LayerTerminal, ...keys: string[]): void {
	for (const key of keys) hub.handleInput(key);
}

function lines(hub: LayerTerminal, width = 220): string[] {
	return hub.render(width).map(line => stripVTControlCharacters(line));
}

/** The whole frame, ANSI-stripped and whitespace-collapsed. */
function screen(hub: LayerTerminal, width = 220): string {
	return lines(hub, width).join("\n").replace(/\s+/g, " ").trim();
}

/** The footer row (hint line or an active chip strip) of a rendered frame. */
function footer(hub: LayerTerminal, width = 220): string {
	const frame = lines(hub, width);
	return frame[frame.length - 2] ?? "";
}

function rowWith(hub: LayerTerminal, needle: string): string {
	return lines(hub).find(line => line.includes(needle)) ?? "";
}

function expectText(text: string, has: readonly string[], lacks: readonly string[] = []): void {
	for (const fragment of has) expect(text).toContain(fragment);
	for (const fragment of lacks) expect(text).not.toContain(fragment);
}

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

function makeModel(provider: string, id: string, kind?: Model["kind"]): Model {
	return buildModel({
		id,
		name: id,
		api: kind === "image" ? "openai-images" : "ollama-chat",
		...(kind ? { kind } : {}),
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
}

const CHAT = makeModel("test", "chat-model");
const IMAGE = makeModel("test", "image-model", "image");
const STT = makeModel("local", "fluid-speech-pro", "stt");
const HAIKU = makeModel("test", "claude-haiku-4.5");
const MODEL_A = makeModel("test", "model-a");
const MODEL_B = makeModel("test", "model-b");
const MODEL_C = makeModel("test", "model-c");
const PROV_A = makeModel("prov-a", "model-a");
const PROV_B = makeModel("prov-b", "model-b");
const GPT_55 = bundled("openai", "gpt-5.5");
const GPT_56 = bundled("openai", "gpt-5.6");

interface RegistryOverrides {
	refreshIfStale?: () => Promise<boolean>;
	refreshProvider?: ModelRegistry["refreshProvider"];
	getAvailable?: (kind?: ModelKind | "all") => Model[];
	getAll?: () => Model[];
	getDiscoverableProviders?: () => string[];
	getProviderDiscoveryState?: (providerId: string) => unknown;
	hasAuth?: (providerId: string) => boolean;
}

function makeRegistry(models: () => Model[], overrides: RegistryOverrides = {}): ModelRegistry {
	const getAll = overrides.getAll ?? models;
	return {
		refreshIfStale: overrides.refreshIfStale ?? (async () => false),
		onCatalogLanded: () => () => {},
		refreshProvider: overrides.refreshProvider ?? (async () => {}),
		getError: () => undefined,
		getAvailable: overrides.getAvailable ?? models,
		getAll,
		// Mirrors the production lookup's case-insensitivity.
		find: (provider: string, id: string) =>
			getAll().find(
				model =>
					model.provider.toLowerCase() === provider.toLowerCase() && model.id.toLowerCase() === id.toLowerCase(),
			),
		getDiscoverableProviders: overrides.getDiscoverableProviders ?? (() => []),
		getProviderDiscoveryState: overrides.getProviderDiscoveryState ?? (() => undefined),
		authStorage: {
			keys: {
				source: (providerId: string) =>
					overrides.hasAuth?.(providerId) ? { kind: "api_key", concrete: true } : undefined,
			},
		},
	} as unknown as ModelRegistry;
}

type AssignMock = Mock<ModelHubCallbacks["onAssign"]>;

interface HubOptions {
	scoped?: boolean;
	/** A settings instance, or overrides for a fresh isolated one. */
	settings?: Settings | Record<string, unknown>;
	registry?: RegistryOverrides;
	callbacks?: Partial<ModelHubCallbacks>;
	terminalRows?: number;
}

const openHubs: LayerTerminal[] = [];

function createHub(models: Model[] | (() => Model[]), options: HubOptions = {}) {
	const modelsFn = typeof models === "function" ? models : () => models;
	const settings = options.settings instanceof Settings ? options.settings : Settings.isolated(options.settings);
	const rows = options.terminalRows ?? 40;
	const onAssign: AssignMock = vi.fn();
	const onUnassign = vi.fn<ModelHubCallbacks["onUnassign"]>();
	const onLoginRequest = vi.fn<(providerId: string) => void>();
	const onCancel = vi.fn<() => void>();
	// Mirror the controller: persist chain edits so the hub's re-read sees them.
	const onFallbackChainChange = vi.fn((role: string, chain: string[]) => {
		const chains = { ...cfgRetryFallbackChains.get(settings) };
		if (chain.length === 0) delete chains[role];
		else chains[role] = chain;
		cfgRetryFallbackChains.override(settings, chains);
	});
	const callbacks: ModelHubCallbacks = {
		onAssign,
		onUnassign,
		onLoginRequest,
		onCancel,
		onFallbackChainChange,
		...options.callbacks,
	};
	const hub = mountLayer(
		() =>
			ModelHub({
				source: createModelBrowserSource(settings),
				registry: makeRegistry(modelsFn, options.registry),
				scopedModels: options.scoped ? modelsFn().map(model => ({ model })) : [],
				callbacks,
				terminalRows: () => rows,
			}),
		{ columns: 120, rows },
	);
	openHubs.push(hub);
	return { hub, onAssign, onUnassign, onLoginRequest, onCancel, onFallbackChainChange };
}

function assignment(onAssign: AssignMock, index = 0) {
	const [model, role, thinking, selector, scope] = onAssign.mock.calls[index] ?? [];
	return { model, role, thinking, selector, scope };
}

describe("ModelHub", () => {
	afterEach(() => {
		vi.useRealTimers();
		resetProviderAutoRefreshGuard();
		for (const hub of openHubs.splice(0)) hub.dispose();
	});

	test("scoped browser ranking and catalog-wide provider counts match independent searches on every edit", () => {
		const models = [makeModel("demo", "axxxbc"), makeModel("demo", "abc"), makeModel("other", "abc")];
		const source = createModelBrowserSource(Settings.isolated({}));
		const items = buildBrowserItems(models);
		const state = new ModelHubState(
			source,
			makeRegistry(() => models),
			models.map(model => ({ model })),
			{ onAssign: vi.fn(), onUnassign: vi.fn(), onCancel: vi.fn() },
			{ initialProviderId: "demo" },
		);
		try {
			for (const query of ["ab", "abc", "ab", "de/abc", "free"]) {
				state.browser.editQuery({ text: query, cursor: query.length });
				const counts = new Map<string, number>();
				for (const { item } of fuzzyRank(items, query, modelSearchText)) {
					counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
				}
				expect(state.searchCounts).toEqual(counts);
				const provider = state.activeEntry().providerId;
				const ranked = rankModelItems(
					query,
					items.filter(item => !provider || item.provider === provider),
					{ roles: {}, mruOrder: [], affinity: buildSearchAffinity(source.modelProviderOrder, {}, []) },
				);
				expect(state.browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual(
					ranked.map(item => item.selector),
				);
			}
		} finally {
			state.dispose();
		}
	});

	test("a native /model role action changes the quick-switch cycle in isolated settings", async () => {
		await using ui = await nativeShell();
		const settings = Settings.isolated();
		const model = makeModel("ollama", "local");
		const ctx = {
			shell: ui.shell,
			session: {
				model,
				modelRegistry: makeRegistry(() => [model]),
				scopedModels: [{ model }],
				effectiveServiceTier: () => undefined,
				refreshScopedModels: async () => {},
			},
			settings,
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showModelSelector();
		const picker = ui.node("picker");
		const shown = (): TspPickerProps => ui.node("picker").p;
		const roles = shown().scopes!.find(scope => scope.id === "roles")!;
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: roles.id });
		const slow = shown().items!.find(item => item.id === "role:slow")!;
		ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: slow.id });
		expect(shown().selected).toBe(slow.id);
		const leave = shown().actions!.find(action => action.label === "Leave cycle")!;
		const before = [...cfgCycleOrder.get(settings)];
		expect(before).toContain("slow");
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: leave.id });
		expect(cfgCycleOrder.get(settings)).toEqual(before.filter(role => role !== "slow"));
		expect(shown().actions!.some(action => action.label === "Add to cycle")).toBe(true);
	});

	describe("frontier chart in the native preview", () => {
		const scored = (provider: string, id: string, int: number, price: number): Model => ({
			...makeModel(provider, id),
			int,
			cost: { input: price, output: price, cacheRead: 0, cacheWrite: 0 },
		});
		/** The hub over `models` in a native shell `cols` wide, `prov/smart-one` holding the default role. */
		const open = async (models: Model[], cols: number) => {
			const ui = await nativeShell(undefined, { cols });
			const ctx = {
				shell: ui.shell,
				session: {
					model: models[0],
					modelRegistry: makeRegistry(() => models),
					scopedModels: [],
					effectiveServiceTier: () => undefined,
					refreshScopedModels: async () => {},
				},
				settings: Settings.isolated({ modelRoles: { default: "prov/smart-one" } }),
				showStatus: () => {},
				showError: (message: string) => {
					throw new Error(message);
				},
			} as unknown as InteractiveModeContext;
			new SelectorController(ctx).showModelSelector();
			return ui;
		};
		const pair = (provider: string) => [scored(provider, "smart-one", 60, 3), scored(provider, "cheap-one", 30, 0.2)];

		test("a wide terminal leads All models' preview with the chart, the role holder in the Assigned group", async () => {
			await using ui = await open(pair("prov"), 160);
			const points = ui.node("chart").p.points as { id: string; group?: string }[];
			expect(points.find(point => point.id === "prov/smart-one")?.group).toBe("Assigned");
			// Another scope (a provider) shows the model facts alone.
			const picker = ui.node("picker");
			const provider = (picker.p as TspPickerProps).scopes!.find(scope => scope.id === "provider:prov")!;
			ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: provider.id });
			expect((ui.node("picker").p as TspPickerProps).scope).toBe("provider:prov");
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("a narrow terminal leaves the chart out", async () => {
			await using ui = await open(pair("prov"), 100);
			ui.node("picker"); // The hub is up, so the missing chart is the width gate, not a closed hub.
			expect(() => ui.node("chart")).toThrow("No chart");
		});

		test("clicking a point whose preferred route the query hides selects the model's listed route", async () => {
			await using ui = await open([...pair("prov"), ...pair("prov-b")], 160);
			ui.type("prov-b");
			const chart = ui.node("chart");
			const picker = ui.node("picker");
			const order = (picker.p as TspPickerProps).order!;
			const other = order.find(id => typeof id === "string" && id !== "prov-b/smart-one") as string;
			ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: other });
			expect(ui.node("picker").p.selected).toBe(other);
			const point = (chart.p.points as { id: string }[]).find(p => p.id.endsWith("/smart-one"))!;
			expect(point.id).toBe("prov/smart-one");
			ui.send({ ev: "select", sf: ui.sf, id: chart.id, item: point.id });
			expect(ui.node("picker").p.selected).toBe("prov-b/smart-one");
		});
	});

	test("phone-sized widths keep scopes visible and shrink a wide provider sidebar so model rows stay readable", () => {
		const { hub } = createHub([makeModel("github-copilot-enterprise", "phone-model")]);
		const frame = lines(hub, 36);
		expectText(frame.join("\n"), ["Models", "All models"]);
		expect(frame[0]).toStartWith("╭─ Models ───────────┬");
		// Body row (not the sidebar's "● github-…" entry) keeps the provider-qualified name.
		expect(frame.some(line => /│ {2,}github-/.test(line))).toBe(true);
	});

	describe("role chips and roles view", () => {
		test("a prewarmed chat picker opens the hub without resolving roles again or hiding kind runners", async () => {
			const settings = Settings.isolated({ modelRoles: { image: "test/image-model" } });
			const registry = Object.assign(
				makeRegistry(() => [CHAT, IMAGE]),
				{ prewarmCatalog: () => undefined },
			);
			await prewarmModelPicker({ source: createModelBrowserSource(settings), registry, scopedModels: [CHAT] });

			const source = createModelBrowserSource(settings);
			const resolve = vi.spyOn(source, "resolveRoleValue");
			const hub = new ModelHubState(source, registry, [{ model: CHAT }], {
				onAssign: () => {},
				onUnassign: () => {},
				onCancel: () => {},
			});
			try {
				expect(hub.roles.image?.model).toBe(IMAGE);
				expect(hub.availableItems.map(item => item.model)).toContain(IMAGE);
				expect(buildSessionModelScope(source, registry, [CHAT]).items.map(item => item.model)).toEqual([CHAT]);
				expect(resolve).not.toHaveBeenCalled();
			} finally {
				hub.dispose();
			}
		});

		test("separates chat and kind roles and filters role tabs", () => {
			const settings = { modelRoles: { default: "test/chat-model", image: "test/image-model" } };
			const { hub } = createHub([CHAT, IMAGE], { scoped: true, settings });
			press(hub, UP);
			const frame = lines(hub);
			const chatIndex = frame.findIndex(line => line.includes("DEFAULT"));
			const kindIndex = frame.findIndex(line => line.includes("IMAGE"));
			expect(chatIndex).toBeGreaterThan(-1);
			expect(kindIndex).toBeGreaterThan(chatIndex);
			expect(frame.slice(chatIndex + 1, kindIndex).some(line => line.includes("─"))).toBe(true);

			press(hub, ALT_RIGHT);
			expectText(screen(hub), ["DEFAULT"], ["IMAGE"]);
			press(hub, OPTION_RIGHT_MAC);
			expectText(screen(hub), ["IMAGE"], ["DEFAULT"]);
		});

		test.each([
			["role assignment", [UP, ALT_RIGHT, ALT_RIGHT, ENTER, ENTER], "Assigning IMAGE", "image-model", "chat-model"],
			["role fallback", [UP, ENTER, "f"], "Adding fallback for", "chat-model", "image-model"],
			// Strip for chat-model → retry-fallback → fallbacks:test/*.
			[
				"keyed fallback",
				[..."chat-model", ENTER, LEFT, LEFT, ENTER],
				"fallback for test/*",
				"chat-model",
				"image-model",
			],
			["browser kind tab", [ALT_RIGHT, ALT_RIGHT, ALT_RIGHT], "Kind:", "image-model", "chat-model"],
		])("%s lists only the accepted model kinds", (_flow, keys, header, shown, hidden) => {
			const { hub } = createHub([CHAT, IMAGE], { scoped: true });
			press(hub, ...keys);
			expectText(screen(hub), [header, shown], [hidden]);
		});

		test("a chat-only --models scope keeps non-chat runners and their role assignments (#14016)", () => {
			const judge = makeModel("openrouter", "~typesafe/jev-latest", "judge");
			const { hub } = createHub([CHAT], {
				scoped: true,
				settings: { modelRoles: { judge: "openrouter/~typesafe/jev-latest" } },
				registry: { getAvailable: kind => (kind === "all" ? [CHAT, judge] : [CHAT]) },
			});
			press(hub, UP, OPTION_RIGHT_MAC, OPTION_RIGHT_MAC); // Roles → kind roles tab.
			expect(rowWith(hub, "JUDGE")).toContain("~typesafe/jev-latest");
			press(hub, DOWN, ..."jev"); // Roles → All models, then search.
			expectText(screen(hub), ["● judge"], ["No matching models"]);
		});

		test("tags the selected model's roles in the detail line, including custom roles", () => {
			const model = bundled("anthropic", "claude-sonnet-4-5");
			const selector = `${model.provider}/${model.id}`;
			const settings = {
				cycleOrder: ["smol", "custom-fast", "default"],
				modelRoles: { default: selector, "custom-fast": `${selector}:low`, smol: selector },
			};
			const { hub } = createHub([model], { scoped: true, settings });
			// Explicit :low suffix surfaces as the low thinking glyph (◔) on the chip.
			expectText(screen(hub), ["● default", "● custom-fast", "◔", "● smol"]);
		});

		test("list rows carry no role chips; only the selected model's detail line is tagged", () => {
			const { hub } = createHub([makeModel("test", "gpt-5.1-codex"), HAIKU], { scoped: true });
			// Auto-selection tags smol → haiku and slow → codex; with row chips both would appear.
			const rendered = screen(hub);
			expect(["○ smol", "○ slow"].filter(chip => rendered.includes(chip))).toHaveLength(1);
			expect(rendered).not.toContain("● smol");
		});

		test("roles view reflects auto thinking from defaultThinkingLevel and :auto suffixes", () => {
			const settings = {
				defaultThinkingLevel: AUTO_THINKING,
				modelRoles: { default: "openai/gpt-5.5", smol: "openai/gpt-5.5:auto" },
			};
			const { hub } = createHub([GPT_55], { scoped: true, settings });
			press(hub, UP);
			expectText(rowWith(hub, "DEFAULT"), ["auto"], ["inherit"]);
			expect(rowWith(hub, "SMOL")).toContain("auto");
		});

		test("thinking-only edits preserve the model and scope from the persisted role layer", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "openai/gpt-5.5");
			settings.overrideModelRoles({ default: "openai/gpt-5.6" });
			const { hub, onAssign } = createHub([GPT_55, GPT_56], { scoped: true, settings });
			press(hub, UP, ENTER, "t", RIGHT, ENTER); // DEFAULT row: thinking inherit → off.
			expect(assignment(onAssign)).toMatchObject({ model: GPT_55, role: "default", scope: "global" });
		});

		test("on a model preset, thinking-only edits keep the session's model and pick no scope", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "openai/gpt-5.5");
			cfgModelPresets.setEntry(settings, "p", { modelRoles: { default: "openai/gpt-5.6" } });
			settings.setSessionModelPreset({ preset: "p" });
			const { hub, onAssign } = createHub([GPT_55, GPT_56], { scoped: true, settings });
			press(hub, UP, ENTER, "t", RIGHT, ENTER); // DEFAULT row: thinking inherit → off.
			expect(assignment(onAssign)).toMatchObject({ model: GPT_56, role: "default", scope: undefined });
		});

		test("x clears a configured role back to auto-selection", () => {
			const settings = Settings.isolated({ modelRoles: { smol: "test/model-a" } });
			// Emulate the controller: clearing deletes the persisted role.
			const onUnassign = (role: string) => settings.setModelRole(role, undefined);
			const { hub } = createHub([MODEL_A], { scoped: true, settings, callbacks: { onUnassign } });
			press(hub, UP, ENTER, DOWN, "x"); // Roles rows: default → smol, clear.
			expect(settings.getModelRole("smol")).toBeUndefined();
			// No auto candidate resolves for this synthetic model, so the row reads as unassigned.
			expectText(rowWith(hub, "SMOL"), ["—"], ["model-a"]);
		});
	});

	describe("sidebar navigation", () => {
		test("Roles is a preview: arrows keep hopping and typing switches to All models", () => {
			const { hub } = createHub([PROV_A]);
			press(hub, UP);
			expect(screen(hub)).not.toContain("All available models");
			press(hub, DOWN); // continues to All models — not a role row
			expect(screen(hub)).toContain("All available models");
			press(hub, UP, "t");
			expect(screen(hub)).toContain("All available models");
		});

		test("while searching, the hop skips Roles and providers without matches", () => {
			const { hub } = createHub([makeModel("openrouter", "z-ai/glm-5.2"), makeModel("custom-provider", "other")]);
			press(hub, ..."z-ai", LEFT, DOWN); // sidebar focus; DOWN skips custom-provider (0 matches)
			expect(screen(hub)).toContain("OpenRouter ·");
			press(hub, UP, UP); // back to All models, then past Roles, wrapping to the last provider with matches
			expect(screen(hub)).toContain("OpenRouter ·");
		});

		test("keeps focus on a surviving provider when the focused entry vanishes on refresh", async () => {
			vi.useFakeTimers();
			// A keyless discoverable local endpoint starts visible ("empty"), then its on-focus
			// refresh finds it unreachable and it flips to hidden, vanishing from the list.
			let localStatus = "empty";
			const { hub } = createHub([makeModel("alpha", "m"), makeModel("beta", "m"), makeModel("gamma", "m")], {
				registry: {
					getDiscoverableProviders: () => ["delta-local"],
					getProviderDiscoveryState: id =>
						id === "delta-local" ? { optional: true, status: localStatus } : undefined,
					refreshProvider: async id => {
						if (id === "delta-local") localStatus = "unavailable";
					},
				},
			});
			press(hub, DOWN, DOWN, DOWN); // all → alpha → beta → delta-local
			expect(screen(hub)).toContain("delta-local ·");
			vi.advanceTimersByTime(200);
			await Promise.resolve();
			await Promise.resolve();
			// Focus lands on the neighbouring provider, not back on "All models".
			expectText(screen(hub), ["gamma ·"], ["All available models"]);
		});

		test("wheel over the sidebar never changes the active scope or schedules refreshes", () => {
			vi.useFakeTimers();
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub([PROV_A, PROV_B], { registry: { refreshProvider } });
			for (const report of ["\x1b[<65;3;10M", "\x1b[<65;3;10M", "\x1b[<64;3;10M"]) {
				press(hub, report); // SGR wheel down/up at column 3 (the sidebar)
				expect(screen(hub)).toContain("All available models");
			}
			vi.advanceTimersByTime(200); // past the 120ms provider-refresh debounce
			expect(refreshProvider).not.toHaveBeenCalled();
		});
	});

	describe("discoverable providers", () => {
		function discoveryState(provider: string, status: string, optional = true): Record<string, unknown> {
			return { provider, status, optional, stale: false, models: [] };
		}

		/** Hub whose registry exposes one discoverable provider, `lm-studio`. */
		function localHub(models: Model[] | (() => Model[]), registry: RegistryOverrides) {
			return createHub(models, { registry: { getDiscoverableProviders: () => ["lm-studio"], ...registry } });
		}

		/** Flush the constructor's freshness-check promise chain and any re-probes. */
		async function settle(): Promise<void> {
			for (let i = 0; i < 5; i++) await Bun.sleep(0);
		}

		// Optional (implicit) locals hide while idle/unavailable; explicitly configured, authed,
		// reachable-but-empty, and never-probed (fail open) providers stay visible.
		test.each([
			{ name: "idle implicit local", status: "idle", visible: false },
			{ name: "unreachable implicit local", status: "unavailable", visible: false },
			{ name: "reachable local serving zero models", status: "empty", visible: true },
			{ name: "explicitly configured unreachable provider", status: "unavailable", optional: false, visible: true },
			{ name: "unreachable local with stored auth", status: "unavailable", auth: true, visible: true },
			{ name: "provider with unknown discovery state", status: undefined, visible: true },
		])("$name visible: $visible", async ({ status, optional, auth, visible }) => {
			const { hub } = localHub([PROV_A], {
				getProviderDiscoveryState: id => (status ? discoveryState(id, status, optional) : undefined),
				hasAuth: id => auth === true && id === "lm-studio",
			});
			await settle();
			expect(screen(hub)).toContain("prov-a");
			expect(screen(hub).includes("LM Studio")).toBe(visible);
		});

		test.each([true, false])("open-time refresh re-probes a hidden local once (up: %p)", async up => {
			let serving = false;
			const refreshIfStale = vi.fn(async () => {
				serving = up;
				return true;
			});
			const { hub } = localHub(() => [PROV_A, ...(serving ? [makeModel("lm-studio", "local-model")] : [])], {
				getProviderDiscoveryState: id => discoveryState(id, serving ? "ok" : "unavailable"),
				refreshIfStale,
			});
			await settle();
			expect(refreshIfStale).toHaveBeenCalledTimes(1);
			expect(screen(hub).includes("LM Studio")).toBe(up);
			expect(screen(hub).includes("local-model")).toBe(up);
		});

		test.each([
			{
				name: "discovery succeeds with zero models",
				state: { status: "empty" },
				hints: ["Discovery succeeded but returned 0 models", "/models returns { data: [{ id }] }"],
			},
			{
				name: "the discovery endpoint returns 404",
				state: { status: "unavailable", error: "HTTP 404 from http://192.168.5.3:8085/v1/models" },
				hints: ["http://192.168.5.3:8085/v1/models returned 404", "baseUrl"],
			},
		])("shows a provider-tab hint when $name", async ({ state, hints }) => {
			const { hub } = localHub([], {
				getProviderDiscoveryState: id => ({ ...discoveryState(id, "", false), ...state }),
			});
			await Bun.sleep(0);
			press(hub, DOWN); // All models → the sole provider entry.
			await Bun.sleep(0);
			expectText(screen(hub, 200), hints);
		});
	});

	describe("quick-switch cycle, custom roles, and presets", () => {
		test("c toggles cycle membership, [ reorders, and the preview tracks the order", () => {
			const settings = Settings.isolated({});
			const onCycleOrderChange = vi.fn((order: string[]) => cfgCycleOrder.set(settings, order));
			const { hub } = createHub([MODEL_A], { scoped: true, settings, callbacks: { onCycleOrderChange } });
			// Default cycle is [smol, default, slow]; cursor on DEFAULT: remove, re-append, move earlier.
			press(hub, UP, ENTER, "c", "c", "[");
			expect(onCycleOrderChange.mock.calls).toEqual([
				[["smol", "slow"]],
				[["smol", "slow", "default"]],
				[["smol", "default", "slow"]],
			]);
			expect(rowWith(hub, "cycle:")).toMatch(/smol.*default.*slow/);
		});

		test("the + New role row names a custom role and lands the arrows on the model rows to assign it", () => {
			const { hub, onAssign } = createHub([MODEL_A, MODEL_B], { scoped: true });
			press(hub, UP, ENTER, UP, UP, ENTER); // wrap past "+ New fallback…" and the divider to "+ New role…"
			expect(footer(hub)).toContain("New role name:");
			press(hub, ..."reviewer", ENTER);
			expect(screen(hub)).toContain("Assigning reviewer");
			press(hub, DOWN, ENTER); // DOWN moves through the models, not the sidebar
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(assignment(onAssign)).toMatchObject({ role: "reviewer", selector: "test/model-b" });
		});

		test("a refused role name keeps the prompt open and says why until the name is edited", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP, ENTER, UP, UP, ENTER);
			const steps: [string[], string][] = [
				[[..."Taste Advisor", ENTER], "No spaces"],
				[[..."\x7f".repeat(13), ..."default", ENTER], 'Role "default" already exists'],
				[[..."\x7f".repeat(7), ..."1abc", ENTER], "Start with a letter"],
				[[..."\x7f".repeat(4), ..."a.b", ENTER], "Use only letters, digits, - and _"],
				[[..."\x7f".repeat(3), ENTER], "Enter a name"],
				[["x"], "letters, digits, - and _"],
			];
			for (const [keys, notice] of steps) {
				press(hub, ...keys);
				expectText(footer(hub), ["New role name:", notice]);
			}
			expect(screen(hub)).not.toContain("Assigning");
		});

		test("s saves the current setup as a named model preset", () => {
			const onSavePreset = vi.fn();
			const { hub } = createHub([MODEL_A], { scoped: true, callbacks: { onSavePreset } });
			press(hub, UP, ENTER);
			expect(footer(hub)).toContain("save preset");
			press(hub, "s");
			expect(footer(hub)).toContain("Preset name:");
			press(hub, ..."work-setup", ENTER);
			expect(onSavePreset.mock.calls).toEqual([["work-setup"]]);

			press(hub, "s", ..."1bad", ENTER); // invalid name keeps the prompt open
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(footer(hub)).toContain("Preset name:");

			const { hub: bareHub } = createHub([MODEL_A], { scoped: true });
			press(bareHub, UP, ENTER);
			expect(footer(bareHub)).not.toContain("save preset");
			press(bareHub, "s");
			expect(footer(bareHub)).not.toContain("Preset name:");
		});

		test("ctrl+←/→ and p/P switch between saved model presets from the Roles view", () => {
			const settings = Settings.isolated();
			const presets: Record<string, string> = { alpha: "test/model-a", beta: "test/model-b", gamma: "test/model-c" };
			for (const name in presets) {
				cfgModelPresets.setEntry(settings, name, { modelRoles: { default: presets[name] } });
			}
			settings.setSessionModelPreset({ preset: "alpha" });
			// Mirror the controller: applying a preset puts the session on it; "beta" is refused and changes nothing.
			const onSwitchPreset = vi.fn((name: string) => {
				if (name !== "beta") settings.setSessionModelPreset({ preset: name });
			});
			const { hub } = createHub([MODEL_A, MODEL_B, MODEL_C], {
				scoped: true,
				settings,
				callbacks: { onSwitchPreset },
			});
			press(hub, UP);
			expect(screen(hub)).toContain("Preset: alpha");
			// [keys, preset requested, preset shown]: the refused beta keeps alpha; the ends wrap; the
			// p/P letter twins (macOS reserves ctrl+←/→) work on the role rows.
			const steps: [string[], string, string][] = [
				[[CTRL_RIGHT], "beta", "alpha"],
				[[CTRL_RIGHT], "gamma", "gamma"],
				[[CTRL_RIGHT], "alpha", "alpha"],
				[[CTRL_LEFT], "gamma", "gamma"],
				[[ENTER, "p"], "alpha", "alpha"],
				[["P"], "gamma", "gamma"],
			];
			for (const [keys, requested, shown] of steps) {
				press(hub, ...keys);
				expect(onSwitchPreset).toHaveBeenLastCalledWith(requested);
				expect(screen(hub)).toContain(`Preset: ${shown}`);
			}
			expect(settings.getModelRole("default")).toBe("test/model-c");
			// Outside the Roles view the keys never switch presets.
			press(hub, LEFT, DOWN, CTRL_RIGHT);
			expect(onSwitchPreset).toHaveBeenCalledTimes(6);
		});
	});

	describe("assignment strips", () => {
		test("Enter opens the role strip; assigning fires onAssign and opens the thinking strip", () => {
			const { hub, onAssign } = createHub([GPT_55], { scoped: true });
			press(hub, ENTER, ENTER); // sidebar → model list → strip
			expectText(footer(hub), ["default", "retry-fallback"], ["project default", "global default"]);
			press(hub, ENTER); // assign to default (first chip)
			expect(onAssign.mock.calls).toEqual([[GPT_55, "default", ThinkingLevel.Inherit, "openai/gpt-5.5", "global"]]);
		});

		// After assigning the first chip, the thinking strip follows the model's real ladder: no invented
		// max tier, a reasoner without an effort dial still gets the always-on levels, and a model with
		// no reasoning surface (STT: first chip dictation) completes without a strip (#13111).
		test.each([
			[GPT_55, ["inherit", "xhigh"], ["max"]],
			[GPT_56, ["xhigh", "max"], ["persistent"]],
			[bundled("openai-codex", "gpt-6.3-astra"), ["max", "persistent"], ["ultra"]],
			[bundled("xai", "grok-code-fast-1"), ["inherit", "off", "auto"], ["high"]],
			[STT, [], ["inherit", "auto"]],
		])("thinking strip for %#  follows the model's ladder", (model, shown, hidden) => {
			const { hub, onAssign } = createHub([model], { scoped: true });
			press(hub, ENTER, ENTER, ENTER);
			expect(assignment(onAssign)).toMatchObject({ model, thinking: ThinkingLevel.Inherit });
			expectText(footer(hub), shown, hidden);
		});

		// #21016: the strip resolved level glyphs from the unicode table, ignoring the theme's preset.
		test("thinking strip chips draw the theme's symbol preset", async () => {
			const previous = currentTheme().symbols.preset;
			initTheme({ symbolPreset: "ascii" });
			try {
				const { hub } = createHub([GPT_56], { scoped: true });
				press(hub, ENTER, ENTER, ENTER);
				expectText(footer(hub), ["[med] medium", "[high] high"], ["◑"]);
			} finally {
				await setSymbolPreset(previous);
			}
		});

		test("t and its hint stay inert on a role row whose model cannot reason", () => {
			const settings = { modelRoles: { dictation: "local/fluid-speech-pro" } };
			const { hub } = createHub([STT], { scoped: true, settings });
			press(hub, UP, ENTER);
			for (let step = 0; step < 20 && !rowWith(hub, "❯").includes("DICTATION"); step++) press(hub, DOWN);
			expect(rowWith(hub, "❯")).toContain("DICTATION");
			expect(footer(hub)).not.toContain("t thinking");
			press(hub, "t");
			expect(footer(hub)).not.toContain("inherit");
		});

		// Accepted: the thinking strip opens and confirming its preselected level does not recommit.
		// Rejected: no thinking controls open.
		test.each([true, false])("awaits an async default assignment (accepted: %p)", async accepted => {
			const pending = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => pending.promise);
			const { hub } = createHub([GPT_55], { scoped: true, callbacks: { onAssign } });
			press(hub, ENTER, ENTER, ENTER);
			expect(screen(hub)).toContain("Applying model");
			press(hub, ENTER); // A repeated Enter while persistence is pending is ignored.
			expect(onAssign).toHaveBeenCalledTimes(1);
			pending.resolve(accepted);
			await pending.promise;
			await Promise.resolve();
			expect(footer(hub).includes("inherit")).toBe(accepted);
			press(hub, ENTER);
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("hides thinking chips while a changed level is being applied", async () => {
			const thinking = Promise.withResolvers<boolean>();
			let assignments = 0;
			const onAssign = vi.fn(() => (++assignments === 1 ? true : thinking.promise));
			const { hub } = createHub([GPT_55], { scoped: true, callbacks: { onAssign } });
			press(hub, ENTER, ENTER, ENTER, RIGHT, ENTER); // assign, then inherit → off
			expect(screen(hub)).toContain("Applying model");
			expect(footer(hub)).not.toContain("inherit");
			thinking.resolve(true);
			await thinking.promise;
			await Promise.resolve();
			expect(onAssign).toHaveBeenCalledTimes(2);
		});

		// Project-storage strip chips in order; claude-haiku auto-selects smol.
		const SCOPED_CHIPS = [
			["default", "project"],
			["default", "global"],
			["smol", "project"],
			["smol", "global"],
		] as const;

		test("project storage exposes project and global role chips, including auto-selected roles", () => {
			// Nothing is stored, so every chip assigns.
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			for (const [index, [role, scope]] of SCOPED_CHIPS.slice(0, 3).entries()) {
				const { hub, onAssign, onUnassign } = createHub([HAIKU], { scoped: true, settings });
				expect(screen(hub)).toContain("○ smol");
				press(hub, ENTER, ENTER);
				expectText(footer(hub), ["project default", "global default"]);
				press(hub, ...Array<string>(index).fill(DOWN), ENTER);
				expect(assignment(onAssign)).toMatchObject({ role, scope });
				expect(onUnassign).not.toHaveBeenCalled();
			}
		});

		test("shadowed global assignments unassign from the global chip", () => {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", "test/a-global-role-model");
			settings.setProjectModelRole("default", "test/z-project-role-model");
			const models = [makeModel("test", "a-global-role-model"), makeModel("test", "z-project-role-model")];
			const { hub, onAssign, onUnassign } = createHub(models, { scoped: true, settings });
			// List focus, effective project model → shadowed global model, strip: project → global default.
			press(hub, "\t", DOWN, ENTER, DOWN, ENTER);
			expect(onUnassign).toHaveBeenCalledWith("default", "global");
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("overlay tombstones do not hide stored scoped default assignments", async () => {
			await using root = await TempDir.create("omp-model-hub-");
			const roles = "modelRoles:\n  default: test/claude-haiku-4.5\n  smol: test/claude-haiku-4.5\n";
			await Bun.write(root.join("agent", "config.yml"), `modelRoleStorage: project\n${roles}`);
			await Bun.write(root.join("project", ".omp", "config.yml"), roles);
			await Bun.write(root.join("overlay.yml"), "modelRoles:\n  default: null\n  smol: null\n");
			const [cwd, agentDir, overlay] = ["project", "agent", "overlay.yml"].map(name => root.join(name));
			const settings = await Settings.loadReadOnly({ cwd, agentDir, configFiles: [overlay] });
			expect(settings.getModelRole("default")).toBeUndefined();
			expect(settings.getGlobalModelRole("default")).toBe("test/claude-haiku-4.5");
			expect(settings.getProjectModelRole("default")).toBe("test/claude-haiku-4.5");
			for (const [index, [role, scope]] of SCOPED_CHIPS.entries()) {
				const { hub, onAssign, onUnassign } = createHub([HAIKU], { scoped: true, settings });
				expect(screen(hub)).toContain("○ smol");
				press(hub, ENTER, ENTER, ...Array<string>(index).fill(DOWN), ENTER);
				expect(onUnassign).toHaveBeenCalledWith(role, scope);
				expect(onAssign).not.toHaveBeenCalled();
			}
		});

		/** gpt-5.5 configured via global smol (:low plus an unavailable fallback); both defaults point at @smol. */
		function aliasHub(projectSmol?: string) {
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("smol", "openai/gpt-5.5:low,missing/unavailable:high");
			settings.setModelRole("default", "@smol");
			if (projectSmol) settings.setProjectModelRole("smol", `openai/gpt-5.5:${projectSmol}`);
			settings.setProjectModelRole("default", "@smol");
			return createHub([GPT_55, GPT_56], { scoped: true, settings });
		}

		test("global assignments preserve thinking from the global role instead of the project override", () => {
			const { hub, onAssign } = aliasHub("high");
			press(hub, "\t", DOWN, ENTER, DOWN, ENTER); // gpt-5.6 strip: project → global default
			expect(assignment(onAssign)).toMatchObject({ thinking: ThinkingLevel.Low, scope: "global" });
			press(hub, ENTER); // Confirm the already committed thinking level.
			expect(onAssign).toHaveBeenCalledTimes(1);
		});

		test("project-scope alias falls back to the global role when the project role is absent", () => {
			// Assignment thinking comes from the global smol fallback (:low), not built-in priority defaults.
			const assign = aliasHub();
			press(assign.hub, "\t", DOWN, ENTER, ENTER); // gpt-5.6 strip → "project default"
			expect(assign.onAssign).toHaveBeenCalledTimes(1);
			const expected = { role: "default", thinking: ThinkingLevel.Low, scope: "project" };
			expect(assignment(assign.onAssign)).toMatchObject(expected);

			// On gpt-5.5 the project default chip is "assigned here": @smol falls back to global smol.
			const classify = aliasHub();
			press(classify.hub, "\t", ENTER, ENTER);
			expect(classify.onUnassign).toHaveBeenCalledWith("default", "project");
			expect(classify.onAssign).not.toHaveBeenCalled();
		});

		test("a chip holding this model unassigns; retry-fallback appends once; neither opens thinking", () => {
			const settings = { modelRoles: { smol: "test/model-a" } };
			const { hub, onAssign, onUnassign, onFallbackChainChange } = createHub([MODEL_A], { scoped: true, settings });
			press(hub, ENTER, ENTER, DOWN, ENTER); // strip: default → smol chip, which already holds this model
			expect(onUnassign).toHaveBeenCalledWith("smol");
			expect(footer(hub)).not.toContain("inherit");
			press(hub, ENTER, LEFT, ENTER); // LEFT wraps to the trailing retry-fallback chip
			expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/model-a"]);
			expect(footer(hub)).not.toContain("inherit");
			press(hub, ENTER, LEFT, ENTER); // re-registering the same model is a no-op
			expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("role strip offers only roles the model can fill", () => {
			const { hub } = createHub([CHAT, makeModel("web", "perplexity", "search")], { scoped: true });
			press(hub, "\t", ..."chat-model", ENTER);
			const chatRoles = ["default", "smol", "judge", "retry-fallback"];
			expectText(footer(hub, 400), chatRoles, ["image", "web", "speech", "dictation"]);
			press(hub, ESC, ESC, ..."perplexity", ENTER); // close strip, clear query
			// Fallback chains feed chat-section roles: a search model is no chain key.
			expectText(footer(hub, 400), ["web"], ["fallbacks:", ...chatRoles]);
		});

		test("overflowing role strip scrolls left so the selected chip stays visible", () => {
			const { hub } = createHub([makeModel("test", "narrow-strip-model")], { scoped: true });
			press(hub, ENTER, ENTER);
			expect(footer(hub)).not.toContain("…"); // every chip fits at full width
			press(hub, LEFT); // wrap to the trailing retry-fallback chip
			expectText(footer(hub, 80), ["[ retry-fallback ]", "…"]);
			press(hub, RIGHT); // back on the first chip the window resets
			expect(footer(hub, 80)).toContain("[ default");
			expect(footer(hub, 80).trimStart().startsWith("…")).toBe(false);
		});
	});

	describe("fallback chains in the roles view", () => {
		/** Hub on the Roles view rows; `default` chained to `chain` when given. */
		function rolesHub(models: Model[], chains?: Record<string, string[]>, registry?: RegistryOverrides) {
			const harness = createHub(models, { scoped: true, settings: { "retry.fallbackChains": chains }, registry });
			press(harness.hub, UP, ENTER);
			return harness;
		}

		test("f on a role opens fallback assignment and Enter appends the picked model", () => {
			const { hub, onFallbackChainChange, onAssign } = rolesHub([MODEL_A]);
			press(hub, "f", ENTER); // add a fallback for default; focus already on the sole model row
			expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/model-a"]);
			expect(onAssign).not.toHaveBeenCalled(); // no role assignment, no thinking strip
			expect(screen(hub)).toContain("↳ test/model-a");
		});

		test("] moves a chain entry with the cursor; Enter replaces it and x removes it", () => {
			const chain = { default: ["test/model-a", "test/model-b"] };
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A, MODEL_B, MODEL_C], chain);
			press(hub, DOWN, "]"); // the first entry (model-a) moves later
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b", "test/model-a"]);
			press(hub, ENTER); // the cursor followed model-a: replace it
			expect(screen(hub)).toContain("Replacing fallback of");
			press(hub, ..."model-c", ENTER); // search: arrows hop scopes in assign mode
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b", "test/model-c"]);
			press(hub, "x"); // cursor landed on the replaced entry
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b"]);
			press(hub, UP, "x"); // remove the last entry
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", []);
			expect(screen(hub)).not.toContain("↳");
		});

		test("windows the roles list so model-keyed chains past the panel height stay reachable", () => {
			// Model-keyed chains sort alphabetically after the built-in roles, which alone fill a short panel.
			const keys = ["aa-provider/head-chain", "mm-provider/mid-chain", "zz-provider/tail-chain-marker"];
			const chains = Object.fromEntries(keys.map(key => [key, ["x/y"]]));
			const { hub } = createHub([MODEL_A], { settings: { "retry.fallbackChains": chains }, terminalRows: 16 });
			press(hub, UP, ENTER);
			expectText(screen(hub, 120), ["more"], ["tail-chain-marker"]);
			press(hub, UP); // wraps to the trailing "+ New fallback…" row, scrolling to the bottom
			expect(screen(hub, 120)).toContain("tail-chain-marker");
		});

		test("clicking a roles row hits the row under the pointer", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP);
			// The fullscreen overlay paints from screen row 0, so frame index == screen row.
			const screenRow = lines(hub).findIndex(line => line.includes("DEFAULT"));
			expect(screenRow).toBeGreaterThan(0);
			const click = `\x1b[<0;61;${screenRow + 1}M`; // SGR reports are 1-based
			press(hub, click, click); // select (dive into rows), then click-again activates
			expect(screen(hub)).toContain("Assigning DEFAULT");
		});

		test.each([
			["fallbacks:model-a", 3, "test/model-a"],
			["fallbacks:test/*", 2, "test/*"],
		])("%s chip keys a new chain by the selected model", (_chip, lefts, key) => {
			const { hub, onFallbackChainChange } = createHub([MODEL_A, MODEL_B], { scoped: true });
			press(hub, ..."model-a", ENTER, ...Array<string>(lefts).fill(LEFT), ENTER);
			expect(screen(hub)).toContain(`Adding fallback for ${key}`);
			press(hub, ..."model-b", ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith(key, ["test/model-b"]);
			expectText(screen(hub), [key, "↳ test/model-b"]);
		});

		test("+ New fallback… picks the protected model, then keys the chain via the strip", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A, MODEL_B]);
			press(hub, UP, ENTER); // wrap to the trailing "+ New fallback…"
			expect(screen(hub)).toContain("New fallback chain");
			press(hub, ..."model-a", ENTER); // pick the protected model
			expectText(footer(hub), ["for test/model-a", "for test/*"]);
			press(hub, ENTER); // key by the exact model
			expect(screen(hub)).toContain("Adding fallback for test/model-a");
			press(hub, ..."model-b", ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/model-a", ["test/model-b"]);
		});

		test("model-keyed chains render below the separator and x clears the whole chain", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A], { "test/*": ["test/model-a"] });
			expectText(screen(hub), ["test/*", "↳ test/model-a", "+ New fallback…"]);
			expect(screen(hub)).toMatch(/─{10,}/); // the roles/fallbacks divider
			press(hub, UP, UP, UP, "x"); // + New fallback… → entry → test/* header (separator skipped)
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/*", []);
			expect(screen(hub)).not.toContain("↳ test/model-a");
		});

		const glm = [makeModel("openrouter", "z-ai/glm-4.7")];
		const routed = "openrouter/z-ai/glm-4.7@fireworks";
		const locked = { getAvailable: () => [MODEL_A], getAll: () => [MODEL_A, makeModel("locked", "model-x")] };
		// [entry, key, saved, models, registry]: routes (@upstream) survive, a literal @ in the id is
		// no route, locked entries resolve their ladder from the catalog, case variants save canonically.
		test.each([
			["openai/gpt-5.5", RIGHT, "openai/gpt-5.5:off", [GPT_55], {}],
			["openai/gpt-5.5:off", LEFT, "openai/gpt-5.5", [GPT_55], {}],
			[routed, RIGHT, `${routed}:off`, glm, {}],
			[`${routed}:off`, LEFT, routed, glm, {}],
			["test/model@default", RIGHT, "test/model@default:off", [makeModel("test", "model@default")], {}],
			["locked/model-x", RIGHT, "locked/model-x:off", [MODEL_A], locked],
			["OpenAI/GPT-5.5", RIGHT, "openai/gpt-5.5:off", [GPT_55], {}],
		] as const)("t on fallback entry %s saves %#", (entry, key, saved, models, registry: RegistryOverrides) => {
			const { hub, onFallbackChainChange } = rolesHub([...models], { default: [entry] }, registry);
			press(hub, DOWN); // default → its fallback entry
			expect(screen(hub)).toContain(`↳ ${entry}`);
			expect(footer(hub)).toContain("t thinking");
			press(hub, "t");
			expectText(footer(hub), ["inherit", "off"], ["auto"]);
			press(hub, key, ENTER);
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", [saved]);
			expect(screen(hub)).toContain(`↳ ${saved}`);
			if (!saved.endsWith(":off")) expect(screen(hub)).not.toContain(`${saved}:off`);
		});

		test("wildcard fallback rows hide the thinking hint and ignore t", () => {
			const { hub, onFallbackChainChange } = rolesHub([MODEL_A], { default: ["test/*"] });
			press(hub, DOWN); // default → its wildcard entry
			expect(screen(hub)).toContain("↳ test/*");
			expect(footer(hub)).not.toContain("t thinking");
			press(hub, "t"); // inert: no strip, no chain write
			expect(onFallbackChainChange).not.toHaveBeenCalled();
			expect(footer(hub)).not.toContain("inherit");
		});
	});

	describe("mouse wheel over the body", () => {
		// SGR wheel reports: button 64 = up, 65 = down, at column 100 (the body pane).
		const wheel = (hub: LayerTerminal, button: 64 | 65, times: number) =>
			press(hub, ...Array<string>(times).fill(`\x1b[<${button};100;10M`));

		test("pans the model list without moving the selection and clamps at the ends", () => {
			const models = Array.from({ length: 40 }, (_, i) => makeModel("test", `model-${String(i).padStart(2, "0")}`));
			const { hub } = createHub(models, { scoped: true });
			press(hub, ENTER); // Sidebar → model list.
			const before = screen(hub); // establishes mouse geometry
			press(hub, ENTER); // the role strip footer (`<model-id> → …`) identifies the selection
			const initialStrip = footer(hub);
			expect(initialStrip).toContain("→");
			press(hub, ESC);

			wheel(hub, 65, 8);
			const ids = (frame: string) => Array.from(frame.matchAll(/model-\d\d/g), match => match[0]);
			expect(ids(screen(hub)).some(id => !ids(before).includes(id))).toBe(true); // rows below the fold appear
			press(hub, ENTER); // the selection did not move
			expect(footer(hub)).toBe(initialStrip);
			press(hub, ESC);

			wheel(hub, 65, 500); // clamps at the bottom instead of wrapping
			const saturated = screen(hub);
			wheel(hub, 65, 1);
			expect(screen(hub)).toBe(saturated);
			wheel(hub, 64, 500); // scrolling back up restores the original window exactly
			expect(screen(hub)).toBe(before);
		});

		test("clamps at the top of the roles view instead of wrapping to the bottom rows", () => {
			const { hub } = createHub([MODEL_A], { scoped: true });
			press(hub, UP);
			hub.render(220); // establish mouse geometry
			wheel(hub, 64, 4); // cursor stays on the first role
			press(hub, ENTER, ENTER); // dive in and activate the cursor row
			expect(screen(hub)).toContain("Assigning DEFAULT");
		});
	});

	describe("provider scopes and search", () => {
		test("search inside a provider scope keeps that provider's model (#4522) until it loses every match", () => {
			const { hub } = createHub([makeModel("openrouter", "z-ai/glm-5.2"), makeModel("custom-provider", "glm-5.2")]);
			press(hub, DOWN, DOWN); // All models → custom-provider → openrouter
			expect(screen(hub)).toContain("OpenRouter ·");
			press(hub, ..."glm-5.2", ENTER);
			expect(footer(hub)).toContain("z-ai/glm-5.2 →");
			press(hub, ESC, ..."-missing"); // close the strip; the scope then falls back to All models
			expectText(screen(hub), ["All available models", "No matching models"]);
		});

		test("providers with matches float to the top while searching; Escape clears the query before closing", () => {
			const models = [makeModel("aaa-provider", "different-model"), makeModel("zzz-provider", "target-model")];
			const { hub, onCancel } = createHub(models);
			// Sidebar cell = the first `│`-delimited column; body rows may also mention providers.
			const aaaFirst = (): boolean => {
				const cells = lines(hub).map(line => line.split("│")[1] ?? "");
				const indexOf = (provider: string) => cells.findIndex(cell => cell.includes(provider));
				return indexOf("aaa-provider") < indexOf("zzz-provider");
			};
			expect(aaaFirst()).toBe(true);
			press(hub, ..."target");
			expect(aaaFirst()).toBe(false);
			press(hub, ESC); // clearing the query restores the alphabetical order
			expect(aaaFirst()).toBe(true);
			expect(onCancel).not.toHaveBeenCalled();
			press(hub, ESC);
			expect(onCancel).toHaveBeenCalledTimes(1);
		});

		test("left/right arrows switch between the sidebar and the model list", () => {
			const { hub } = createHub([PROV_A, PROV_B]);
			press(hub, RIGHT, DOWN); // list mode: DOWN moves the selection, scope stays
			expect(screen(hub)).toContain("All available models");
			press(hub, LEFT, DOWN); // sidebar: DOWN hops to the first provider
			expect(screen(hub)).toContain("prov-a ·");
		});

		test("catalog providers without credentials appear locked and forward to login", () => {
			const { hub, onLoginRequest } = createHub([makeModel("anthropic", "claude-locked-test")], {
				registry: { getAvailable: () => [] },
			});
			press(hub, DOWN); // All models → locked anthropic (separator skipped)
			expectText(screen(hub), ["Anthropic has no credentials configured", "claude-locked-test"]);
			press(hub, ENTER);
			expect(onLoginRequest).toHaveBeenCalledWith("anthropic");
			expect(screen(hub)).not.toContain("All available models");
			press(hub, "t"); // typing switches to All models
			expect(screen(hub)).toContain("All available models");
		});
	});

	// Real waits: the hub debounces provider refreshes with a real 120ms setTimeout and the
	// fetch completion is a promise chain — fake timers cannot drive the mixed path.
	describe("provider refresh lifecycle", () => {
		const CREDENTIALS = { refreshCommandCredentials: true };

		test("a fresh catalog opens without discovery; providers auto-refresh once per process; F5 re-fetches", async () => {
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(async () => {});
			const refreshIfStale = vi.fn(async () => false);
			const onCatalogRefreshed = vi.fn(async () => undefined);
			const registry = { refreshProvider, refreshIfStale };
			const { hub } = createHub([PROV_A], { registry, callbacks: { onCatalogRefreshed } });
			await Bun.sleep(0);
			expect(refreshIfStale).toHaveBeenCalledTimes(1);
			expect(onCatalogRefreshed).not.toHaveBeenCalled(); // the session scope is not reloaded
			press(hub, DOWN); // All models → prov-a, schedules the refresh
			await Bun.sleep(140);
			expect(refreshProvider.mock.calls).toEqual([["prov-a", "online"]]);
			press(hub, UP, DOWN); // revisiting must not re-fetch (lifetime guard)
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			press(hub, F5);
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", CREDENTIALS);
		});

		test("F5 during the hover debounce upgrades the pending catalog refresh", async () => {
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub([PROV_A], { registry: { refreshProvider } });
			press(hub, DOWN, F5); // F5 before the 120ms debounce fires
			await Bun.sleep(40);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", CREDENTIALS);
			await Bun.sleep(140);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
		});

		test.each([
			["queues a credential re-mint", []],
			["still re-mints after navigating away", [UP]],
		])("F5 while a catalog refresh is in flight %s", async (_name, after) => {
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub([PROV_A, PROV_B], { registry: { refreshProvider } });
			press(hub, DOWN); // All models → prov-a
			await Bun.sleep(140);
			expect(refreshProvider.mock.calls).toEqual([["prov-a", "online"]]);
			expect(screen(hub)).toContain("refreshing model list");
			press(hub, F5, ...after);
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await Bun.sleep(0);
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", CREDENTIALS);
			await Bun.sleep(0);
			expect(screen(hub)).not.toContain("refreshing model list");
		});
	});

	describe("native judge routes", () => {
		const CTRL_R = "\x12";
		const CTRL_N = "\x0e";
		const CTRL_T = "\x14";
		const BACKSPACE = "\x7f";
		const nativeJudge = (id: string, baseUrl = "https://native.example") =>
			buildModel({ ...makeModel("fixture", id), api: "typesafe", kind: "judge", baseUrl });
		/** The hub's picker props as a native terminal receives them. */
		const pickerProps = (hub: LayerTerminal): TspPickerProps => {
			const layer = hub.term.surface.layer()[0];
			const picker = layer && firstOfKind(layer, "picker");
			if (!picker) throw new Error("Expected the model picker");
			return picker.props() as TspPickerProps;
		};
		const subtitle = (hub: LayerTerminal) => JSON.stringify(pickerProps(hub).subtitle);
		/** Whether the Ctrl+R / Ctrl+N form is open (it owns the picker's strip and actions). */
		const formOpen = (hub: LayerTerminal) =>
			pickerProps(hub).actions?.some(action => action.id === "nativeRouteSubmit") ?? false;
		/** A picker action, as Tern sends it. */
		const act = (hub: LayerTerminal, id: string, value?: string) => {
			const layer = hub.term.surface.layer()[0];
			const picker = layer && firstOfKind(layer, "picker");
			picker?.handlers.onAction?.(id, { type: "action", key: "", act: id, mods: [], ...(value ? { value } : {}) });
		};
		const select = (hub: LayerTerminal, item: string) => {
			const layer = hub.term.surface.layer()[0];
			const picker = layer && firstOfKind(layer, "picker");
			picker?.handlers.onSelect?.(item, { type: "select", key: "", item });
		};
		/** Roles → Kinds tab → Judge row → Enter: the Judge assignment picker. */
		const pickJudge = (hub: LayerTerminal) => {
			hub.handleInput(UP);
			act(hub, "tab", "kind");
			select(hub, "role:judge");
			hub.handleInput("\n");
		};
		const type = (hub: LayerTerminal, text: string) => {
			for (const ch of text) hub.handleInput(ch);
		};
		const settle = async (result: unknown) => {
			await result;
			await Bun.sleep(0);
		};

		test("Ctrl+R declares a chat candidate's native protocol and root without assigning it", async () => {
			const chat = makeModel("fixture", "chat-judge");
			let models = [chat];
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) => {
				const saved = buildModel({ ...model, api, kind: "judge", baseUrl: baseUrl.replace(/\/+$/, "") });
				models = [saved];
				return saved;
			});
			const { hub, onAssign } = createHub(() => models, { callbacks: { onSaveNativeRoute: save } });
			pickJudge(hub);
			select(hub, "fixture/chat-judge");
			expect(subtitle(hub)).toContain("judges through prompts (ollama-chat)");
			expect(pickerProps(hub).actions).toContainEqual(expect.objectContaining({ id: "nativeRoute" }));

			hub.handleInput(CTRL_R);
			expect(formOpen(hub)).toBe(true);
			hub.handleInput(DOWN); // typesafe → openrouter-decisions
			hub.handleInput("\n");
			type(hub, "https://openrouter.ai/api/alpha/");
			expect(screen(hub)).toContain("POST https://openrouter.ai/api/alpha/decisions");
			hub.handleInput("\n");
			await settle(save.mock.results[0]?.value);

			expect(save).toHaveBeenCalledWith(chat, "openrouter-decisions", "https://openrouter.ai/api/alpha/");
			expect(onAssign).not.toHaveBeenCalled();
			expect(formOpen(hub)).toBe(false);
			expect(pickerProps(hub).selected).toBe("fixture/chat-judge");
			expect(subtitle(hub)).toContain("judges natively · POST https://openrouter.ai/api/alpha/decisions");
			hub.handleInput("\n");
			expect(onAssign.mock.calls[0]?.[0]).toBe(models[0]);
		});

		test("a full operation URL is rejected in the form and never saved", () => {
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>();
			const { hub } = createHub([makeModel("fixture", "chat-judge")], { callbacks: { onSaveNativeRoute: save } });
			pickJudge(hub);
			hub.handleInput(CTRL_R);
			hub.handleInput("\n");
			type(hub, "https://native.example/v1/systemone");
			hub.handleInput("\n");
			expect(screen(hub)).toContain("typesafe appends /v1/systemone itself");
			expect(save).not.toHaveBeenCalled();
			hub.handleInput(ESC);
			expect(formOpen(hub)).toBe(false);
		});

		test("Ctrl+T tests the drafted route without saving it and shows the outcome", async () => {
			const chat = makeModel("fixture", "chat-judge");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>();
			const { promise, resolve } = Promise.withResolvers<{ ok: boolean; message: string }>();
			const probe = vi.fn<NonNullable<ModelHubCallbacks["onTestNativeRoute"]>>(() => promise);
			const { hub } = createHub([chat], { callbacks: { onSaveNativeRoute: save, onTestNativeRoute: probe } });
			pickJudge(hub);
			hub.handleInput(CTRL_R);
			hub.handleInput(CTRL_T); // protocol step: no route to test yet
			hub.handleInput("\n");
			type(hub, "https://native.example/v1/systemone");
			hub.handleInput(CTRL_T);
			expect(probe).not.toHaveBeenCalled();
			expect(screen(hub)).toContain("typesafe appends /v1/systemone itself");

			for (let i = 0; i < "/v1/systemone".length; i++) hub.handleInput(BACKSPACE);
			hub.handleInput(CTRL_T);
			expect(probe).toHaveBeenCalledTimes(1);
			expect(probe.mock.calls[0]?.[0]).toEqual({
				model: chat,
				route: { provider: "fixture", id: "chat-judge", api: "typesafe", baseUrl: "https://native.example" },
			});
			expect(probe.mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
			expect(screen(hub)).toContain("Testing native route…");

			resolve({ ok: false, message: "Test of fixture/chat-judge failed · HTTP 401:\tthe API key was refused" });
			await settle(promise);
			expect(screen(hub)).toContain("Test of fixture/chat-judge failed · HTTP 401: the API key was refused");
			expect(subtitle(hub)).toContain("the API key was refused");
			expect(save).not.toHaveBeenCalled();
			expect(formOpen(hub)).toBe(true);

			hub.handleInput(ESC);
			expect(probe.mock.calls[0]?.[1]?.aborted).toBe(true);
		});

		test("Ctrl+T on the Ctrl+N key step sends the typed key with the draft", () => {
			const probe = vi.fn<NonNullable<ModelHubCallbacks["onTestNativeRoute"]>>(async () => ({
				ok: true,
				message: "passed",
			}));
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
			const { hub } = createHub([makeModel("fixture", "chat")], {
				callbacks: { onCreateNativeJudgeRoute: create, onTestNativeRoute: probe },
			});
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["new-judge", "judge"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // typesafe
			type(hub, "https://native.example");
			hub.handleInput("\n");
			type(hub, "secret-key");
			expect(screen(hub)).not.toContain("secret-key");
			hub.handleInput(CTRL_T);
			expect(probe.mock.calls[0]?.[0]).toEqual({
				route: { provider: "new-judge", id: "judge", api: "typesafe", baseUrl: "https://native.example" },
				credential: { token: "secret-key" },
			});
			expect(create).not.toHaveBeenCalled();
		});

		test("an invalid native route is flagged and cannot be picked; prompted and valid native judges can", () => {
			const broken = nativeJudge("broken", "https://native.example/v1/systemone");
			const { hub, onAssign } = createHub([broken, nativeJudge("good"), makeModel("fixture", "chat")]);
			pickJudge(hub);
			select(hub, "fixture/broken");
			expect(subtitle(hub)).toContain("fixture/broken has an invalid native route");
			expect(pickerProps(hub).actions?.find(action => action.id === "assign")?.disabled).toContain(
				"invalid native route",
			);
			hub.handleInput("\n");
			expect(onAssign).not.toHaveBeenCalled();
			expect(screen(hub)).toContain("fixture/broken has an invalid native route");

			select(hub, "fixture/good");
			expect(subtitle(hub)).toContain("judges natively · POST https://native.example/v1/systemone");
			hub.handleInput("\n");
			expect(onAssign.mock.calls[0]?.[0]).toMatchObject({ id: "good" });
		});

		test("an assigned judge with an invalid route is marked on its Roles row", () => {
			const settings = Settings.isolated({ modelRoles: { judge: "fixture/broken" } });
			const { hub } = createHub([nativeJudge("broken", "https://native.example/decisions")], { settings });
			hub.handleInput(UP);
			hub.handleInput(OPTION_RIGHT_MAC);
			hub.handleInput(OPTION_RIGHT_MAC);
			const row = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("JUDGE"));
			expect(row).toContain("invalid native route");
			const judgeItem = pickerProps(hub).items?.find(item => item.id === "role:judge");
			expect(judgeItem?.badges).toContainEqual(expect.objectContaining({ text: "invalid native route" }));
		});

		for (const withKey of [false, true]) {
			test(`Ctrl+N declares an uncataloged judge ${withKey ? "and stores its key " : ""}then selects it unassigned`, async () => {
				const chat = makeModel("fixture", "chat");
				let models = [chat];
				const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
					const saved = buildModel({
						...makeModel(draft.provider, draft.id),
						api: draft.api,
						kind: "judge",
						baseUrl: draft.baseUrl,
					});
					models = [chat, saved];
					return saved;
				});
				const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>(async () => {});
				const { hub, onAssign } = createHub(() => models, {
					callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
				});
				pickJudge(hub);
				hub.handleInput(CTRL_N);
				type(hub, "new-judge");
				hub.handleInput("\n");
				type(hub, "@cf/nested/judge");
				hub.handleInput("\n");
				hub.handleInput(DOWN);
				hub.handleInput(DOWN); // workers-ai-systemone
				hub.handleInput("\n");
				type(hub, "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run");
				expect(screen(hub)).toContain("ai/run/@cf/nested/judge");
				hub.handleInput("\n");
				if (withKey) {
					type(hub, "cf-token");
					hub.handleInput("\n");
					expect(screen(hub)).toContain("Cloudflare account ID");
					type(hub, "cf-account");
				}
				hub.handleInput("\n");
				await settle(create.mock.results[0]?.value);
				await Bun.sleep(0);

				expect(create).toHaveBeenCalledWith({
					provider: "new-judge",
					id: "@cf/nested/judge",
					api: "workers-ai-systemone",
					baseUrl: "https://api.cloudflare.com/client/v4/accounts/<account>/ai/run",
				});
				if (withKey) {
					expect(credentials).toHaveBeenCalledWith(models[1], { token: "cf-token", accountId: "cf-account" });
				} else {
					expect(credentials).not.toHaveBeenCalled();
				}
				expect(onAssign).not.toHaveBeenCalled();
				expect(formOpen(hub)).toBe(false);
				expect(pickerProps(hub).selected).toBe("new-judge/@cf/nested/judge");
			});
		}

		test("a failed key store keeps the form open and retries only the key", async () => {
			let models = [makeModel("fixture", "chat")];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = buildModel({
					...makeModel(draft.provider, draft.id),
					api: draft.api,
					kind: "judge",
					baseUrl: draft.baseUrl,
				});
				models = [...models, saved];
				return saved;
			});
			const credentials = vi
				.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>()
				.mockRejectedValueOnce(new Error("Storing the API key for new-judge failed."))
				.mockResolvedValueOnce(undefined);
			const { hub } = createHub(() => models, {
				callbacks: { onCreateNativeJudgeRoute: create, onSaveNativeJudgeCredential: credentials },
			});
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["new-judge", "judge"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // typesafe
			type(hub, "https://native.example");
			hub.handleInput("\n");
			type(hub, "secret-key");
			hub.handleInput("\n");
			await settle(create.mock.results[0]?.value);
			await Bun.sleep(0);
			expect(formOpen(hub)).toBe(true);
			expect(screen(hub)).toContain("Storing the API key for new-judge failed.");

			hub.handleInput("\n");
			await Bun.sleep(0);
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).toHaveBeenCalledTimes(2);
			expect(pickerProps(hub).selected).toBe("new-judge/judge");
		});

		test("Ctrl+N names a key source that outranks a stored key and asks for no key", async () => {
			let models = [makeModel("fixture", "chat")];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = buildModel({
					...makeModel(draft.provider, draft.id),
					api: draft.api,
					kind: "judge",
					baseUrl: draft.baseUrl,
				});
				models = [...models, saved];
				return saved;
			});
			const credentials = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeJudgeCredential"]>>(async () => {});
			const keySource = vi.fn((provider: string) =>
				provider === "gateway" ? "the GATEWAY_API_KEY environment variable" : undefined,
			);
			const { hub, onAssign } = createHub(() => models, {
				callbacks: {
					onCreateNativeJudgeRoute: create,
					onSaveNativeJudgeCredential: credentials,
					nativeJudgeKeySource: keySource,
				},
			});
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["gateway", "judge"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // typesafe
			type(hub, "https://native.example");
			hub.handleInput("\n");
			const form = screen(hub);
			expect(form).toContain("Requests to gateway authenticate with the GATEWAY_API_KEY environment variable");
			expect(form).not.toContain("Provider API key (optional)");
			hub.handleInput("\n");
			await settle(create.mock.results[0]?.value);
			await Bun.sleep(0);

			expect(keySource).toHaveBeenCalledWith("gateway");
			expect(create).toHaveBeenCalledTimes(1);
			expect(credentials).not.toHaveBeenCalled();
			expect(onAssign).not.toHaveBeenCalled();
			expect(pickerProps(hub).selected).toBe("gateway/judge");
		});

		test("Ctrl+N still asks for the optional key when a stored key would be used", () => {
			const { hub } = createHub([makeModel("fixture", "chat")], {
				callbacks: {
					onCreateNativeJudgeRoute: vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(),
					nativeJudgeKeySource: () => undefined,
				},
			});
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["new-judge", "judge"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // typesafe
			type(hub, "https://native.example");
			hub.handleInput("\n");
			expect(screen(hub)).toContain("Provider API key (optional)");
		});

		test("judge status rows and the route editor title sanitize tabs and control characters in ids", () => {
			const hostile = nativeJudge("bad\tid\x1b[31mred");
			const broken = nativeJudge("broken\tid\x1b[31mred", "https://native.example/v1/systemone");
			const { hub } = createHub([hostile, broken], {
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			pickJudge(hub);
			select(hub, `${hostile.provider}/${hostile.id}`);
			const status = subtitle(hub);
			expect(status).toContain("fixture/bad   idred judges natively");
			expect(status).not.toMatch(/\\t|\\u001b/);

			select(hub, `${broken.provider}/${broken.id}`);
			const statusRow = hub.render(220).find(line => line.includes("invalid native route")) ?? "";
			expect(stripVTControlCharacters(statusRow)).toContain("fixture/broken   idred has an invalid native route");
			expect(statusRow).not.toContain("\t");
			expect(statusRow).not.toContain("\x1b[31mred");

			hub.handleInput(CTRL_R);
			const title = hub.render(220).find(line => line.includes("Judge native route")) ?? "";
			expect(stripVTControlCharacters(title)).toContain("Judge native route · fixture/broken   idred");
			expect(title).not.toContain("\t");
			expect(title).not.toContain("\x1b[31mred");
		});

		test("Ctrl+R preselects a provider's catalog protocol and prefills its catalog root", async () => {
			const chat = makeModel("openrouter", "some-chat");
			const save = vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>(async (model, api, baseUrl) =>
				buildModel({ ...model, api, kind: "judge", baseUrl }),
			);
			const { hub } = createHub([chat], { callbacks: { onSaveNativeRoute: save } });
			pickJudge(hub);
			select(hub, "openrouter/some-chat");
			hub.handleInput(CTRL_R);
			hub.handleInput("\n"); // the preselected openrouter-decisions
			const form = screen(hub);
			expect(form).toContain("POST https://openrouter.ai/api/alpha/decisions");
			expect(form).toContain("Prefilled from the catalog's OpenRouter Decisions root for openrouter");
			hub.handleInput("\n");
			await settle(save.mock.results[0]?.value);
			expect(save).toHaveBeenCalledWith(chat, "openrouter-decisions", "https://openrouter.ai/api/alpha");
		});

		test("Ctrl+R prefills OpenAI Decisions from the provider's chat root", () => {
			const chat = buildModel({
				...makeModel("gateway", "chat"),
				api: "openai-completions",
				baseUrl: "https://gateway.example/v1",
			});
			const { hub } = createHub([chat], {
				callbacks: { onSaveNativeRoute: vi.fn<NonNullable<ModelHubCallbacks["onSaveNativeRoute"]>>() },
			});
			pickJudge(hub);
			select(hub, "gateway/chat");
			hub.handleInput(CTRL_R);
			// No catalog protocol for this provider, so nothing is preselected: move to openai-decisions.
			for (let step = 0; step < 3; step++) hub.handleInput(DOWN);
			hub.handleInput("\n");
			const form = screen(hub);
			expect(form).toContain("POST https://gateway.example/v1/decisions");
			expect(form).toContain("Prefilled from gateway's chat endpoint (gateway/chat)");
		});

		test("Ctrl+N under a catalog provider preselects its protocol and prefills its root", async () => {
			let models = [makeModel("fixture", "chat")];
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(async draft => {
				const saved = buildModel({
					...makeModel(draft.provider, draft.id),
					api: draft.api,
					kind: "judge",
					baseUrl: draft.baseUrl,
				});
				models = [...models, saved];
				return saved;
			});
			const { hub } = createHub(() => models, { callbacks: { onCreateNativeJudgeRoute: create } });
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["liquid", "d1-new"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // the preselected liquid-systemone
			expect(screen(hub)).toContain("POST https://api.liquid.ai/decisions/v1/systemone");
			hub.handleInput("\n"); // accept the root
			hub.handleInput("\n"); // no key
			await settle(create.mock.results[0]?.value);
			expect(create).toHaveBeenCalledWith({
				provider: "liquid",
				id: "d1-new",
				api: "liquid-systemone",
				baseUrl: "https://api.liquid.ai",
			});
		});

		test("Ctrl+N under a new namespace preselects nothing and asks for the root", () => {
			const { hub } = createHub([makeModel("fixture", "chat")], {
				callbacks: {
					onCreateNativeJudgeRoute: vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>(),
				},
			});
			pickJudge(hub);
			hub.handleInput(CTRL_N);
			for (const value of ["brand-new", "judge"]) {
				type(hub, value);
				hub.handleInput("\n");
			}
			hub.handleInput("\n"); // the first protocol, typesafe
			const form = screen(hub);
			expect(form).toContain("POST <base URL>/v1/systemone");
			expect(form).not.toContain("Prefilled from");
		});

		test("Ctrl+N is offered only for the Judge role, and Esc leaves everything untouched", () => {
			const create = vi.fn<NonNullable<ModelHubCallbacks["onCreateNativeJudgeRoute"]>>();
			const { hub, onAssign } = createHub([makeModel("fixture", "chat")], {
				callbacks: { onCreateNativeJudgeRoute: create },
			});
			hub.handleInput(UP);
			select(hub, "role:default");
			expect(pickerProps(hub).actions?.some(action => action.id === "nativeJudgeCreate")).toBe(false);
			hub.handleInput(CTRL_N);
			expect(formOpen(hub)).toBe(false);
			act(hub, "tab", "kind");
			select(hub, "role:judge");
			act(hub, "nativeJudgeCreate");
			expect(formOpen(hub)).toBe(true);
			type(hub, "new-judge");
			hub.handleInput("\n");
			hub.handleInput(ESC);
			expect(formOpen(hub)).toBe(false);
			expect(create).not.toHaveBeenCalled();
			expect(onAssign).not.toHaveBeenCalled();
		});
	});
});
