import { afterEach, describe, expect, test, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ModelPickerCallbacks,
	ModelPickerOptions,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-picker";
import type { ResolvedRoleModel } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import { ModelPicker } from "../src/ui/overlays/pickers/model-picker";
import { segmentPalette } from "../src/ui/styles/pickers/model-browser";
import { firstOfKind, type LayerTerminal, mountLayer, paintedIn } from "./helpers/layer-terminal";
import { testModel } from "./helpers/t-model-3";

const DOWN = "\x1b[B";
const ESC = "\x1b";
const makeModel = (id: string, contextWindow = 128_000): Model =>
	testModel({ id, api: "ollama-chat", baseUrl: "https://example.com", contextWindow, maxTokens: 1024 });
const openPickers: LayerTerminal[] = [];

function createPicker(options: {
	models: Model[] | (() => Model[]);
	scoped?: boolean;
	settings?: Settings;
	refreshIfStale?: () => Promise<boolean>;
	onCatalogLanded?: ModelRegistry["onCatalogLanded"];
	picker?: ModelPickerOptions;
	onCatalogRefreshed?: () => Promise<ReadonlyArray<{ model: Model }>>;
}) {
	const { models } = options;
	const modelsFn = typeof models === "function" ? models : () => models;
	const registry = {
		refreshIfStale: options.refreshIfStale ?? (async () => false),
		onCatalogLanded: options.onCatalogLanded ?? (() => () => {}),
		getError: () => undefined,
		getAvailable: modelsFn,
		getAll: modelsFn,
	} as unknown as ModelRegistry;
	const onPick = vi.fn<ModelPickerCallbacks["onPick"]>();
	const onPickRole = vi.fn<(entry: ResolvedRoleModel) => void>();
	const onCancel = vi.fn<() => void>();
	const picker = mountLayer(
		() =>
			ModelPicker({
				source: createModelBrowserSource(options.settings ?? Settings.isolated({})),
				registry,
				scopedModels: options.scoped ? modelsFn().map(model => ({ model })) : [],
				callbacks: { onPick, onPickRole, onCancel, onCatalogRefreshed: options.onCatalogRefreshed },
				options: options.picker ?? {},
				terminalRows: () => 40,
			}),
		{ columns: 220, rows: 40 },
	);
	openPickers.push(picker);
	const text = () => stripVTControlCharacters(picker.render().join("\n")).replace(/\s+/g, " ");
	return { picker, text, onPick, onPickRole, onCancel, picked: () => onPick.mock.calls[0]?.[0] };
}

describe("ModelPicker", () => {
	afterEach(() => {
		for (const picker of openPickers.splice(0)) picker.dispose();
	});

	test.each(["silver wren", "test/silver wren", "test/route-b"])("shows display names and switches by %s", query => {
		const first = testModel({
			provider: "anthropic",
			id: "route-a",
			name: "Bright Finch with Long Context and Extended Thinking",
		});
		const second = testModel({ id: "route-b", name: "Silver Wren" });
		const { picker, text, onPick } = createPicker({
			models: [first, second],
			scoped: true,
			picker: { currentSelector: "anthropic/route-a" },
		});

		expect(text()).toContain(`${first.name} Anthropic`);
		expect(text()).toContain(`${second.name} test`);
		expect(picker.render().join("\n")).toContain(currentTheme().style("dim", "  Anthropic"));
		expect(picker.lines(52).find(line => line.includes("Bright Finch"))).toContain(
			`${currentTheme().symbols.ellipsis}  Anthropic`,
		);

		picker.handleInput(query);
		expect(text()).toContain("Silver Wren");
		expect(text()).toContain("test/route-b");
		picker.handleInput("\n");
		expect(onPick.mock.calls).toEqual([[second, "test/route-b", {}]]);
	});

	test("shows kind-role metadata only on accepted model kinds", () => {
		const image = testModel({ id: "image-model", api: "openai-images", kind: "image" });
		const { picker, text } = createPicker({
			models: [makeModel("chat-model"), image],
			scoped: true,
			settings: Settings.isolated({ modelRoles: { image: `test/${image.id}` } }),
		});

		picker.handleInput("image");
		expect(text()).toContain("● image");
	});

	test.each([
		{ query: "small", overContext: true },
		{ query: "large", overContext: false },
	])("over-context models stay selectable; $query warns about compaction: $overContext", ({ query, overContext }) => {
		const models = [makeModel("a-small", 4096), makeModel("b-large")];
		const { picker, text, onPick } = createPicker({
			models,
			scoped: true,
			picker: { currentContextTokens: 6000 },
		});
		expect(text()).toContain("Session-only switch");

		picker.handleInput(query);
		expect(text().includes("context>4.1k") && text().includes("compacts before the next turn")).toBe(overContext);
		picker.handleInput("\n");
		expect(onPick.mock.calls).toEqual([[models[overContext ? 0 : 1], expect.anything(), {}]]);
	});

	test("names the model a usage fallback stands in for, in the terminal and native heads, outside quick roles", () => {
		const models = [makeModel("fallback-model"), makeModel("left-model")];
		const { picker, text } = createPicker({
			models,
			scoped: true,
			picker: {
				currentSelector: "test/fallback-model",
				preferred: { selector: "test/left-model", returns: true, resetsAt: undefined },
			},
		});
		const standIn = "Standing in for test/left-model while its usage is low; switches back once it recovers";
		const native = () => firstOfKind(picker.term.surface.layer()[0]!, "picker")!.props() as TspPickerProps;
		expect(text()).toContain(standIn);
		expect(native().title).toBe("Session-only model");
		expect(native().search).toBe("head");
		expect(native().subtitle).toEqual([{ s: "warning", t: standIn }]);

		picker.handleInput("@");
		expect(text()).not.toContain(standIn);
		expect(native().title).toBe("Session-only model");
		expect(native().subtitle).toEqual([
			{ s: "muted", t: "Quick role switch — applies its model and thinking for this session" },
		]);
	});

	test("the slider can explicitly pick persistent but does not carry it to an unsupported row", () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
		const previous = getBundledModel("openai-codex", "gpt-6.2-astra")!;
		for (const changeRow of [false, true]) {
			const { picker, text, onPick } = createPicker({
				models: [astra, previous],
				scoped: true,
				picker: { currentSelector: `${astra.provider}/${astra.id}`, thinkingLevelFor: () => Effort.Max },
			});
			picker.handleInput("\x1b[C");
			expect(text()).toContain("Persistent");
			if (changeRow) {
				picker.handleInput("6.2");
				expect(text()).not.toContain("Persistent");
			}
			picker.handleInput("\n");
			expect(onPick.mock.calls).toEqual([
				[changeRow ? previous : astra, expect.anything(), changeRow ? {} : { thinkingLevel: Effort.Persistent }],
			]);
		}
	});

	test("uses cached models for Enter while the catalog catch-up is still pending", () => {
		const cached = makeModel("cached-fast");
		const refreshGate = Promise.withResolvers<boolean>();
		const refreshIfStale = vi.fn(() => refreshGate.promise);
		const { picker, onPick } = createPicker({ models: [cached], refreshIfStale });

		picker.handleInput("\n");
		expect(onPick.mock.calls.map(call => call[0])).toEqual([cached]);
		expect(refreshIfStale).toHaveBeenCalledTimes(1);
		refreshGate.resolve(true);
	});

	test("keeps the highlighted model when a background refresh reorders the list", async () => {
		let available = [makeModel("bb-model"), makeModel("cc-model")];
		const refreshGate = Promise.withResolvers<boolean>();
		const { picker, picked } = createPicker({ models: () => available, refreshIfStale: () => refreshGate.promise });

		picker.handleInput(DOWN); // highlight cc-model
		available = [makeModel("aa-model"), ...available];
		refreshGate.resolve(true);
		// Not a tuned delay: one zero-length tick drains the component's
		// refreshIfStale().then(...) continuation chain deterministically.
		await Bun.sleep(0);
		picker.handleInput("\n");
		expect(picked()?.id).toBe("cc-model");
	});

	test("lists models that land while the rest of the refresh is still pending", async () => {
		let available = [makeModel("old-model")];
		let land = () => {};
		const { picker, picked } = createPicker({
			models: () => available,
			refreshIfStale: () => Promise.withResolvers<boolean>().promise,
			onCatalogLanded: listener => {
				land = listener;
				return () => {};
			},
		});

		available = [...available, makeModel("new-model")];
		land();
		// Drain the re-read's continuation chain.
		for (let i = 0; i < 10; i++) await Promise.resolve();
		picker.handleInput("new-model");
		picker.handleInput("\n");
		expect(picked()?.id).toBe("new-model");
	});

	test("a --models scope lists a model the catalog refresh found", async () => {
		const old = makeModel("old-model");
		const added = makeModel("new-model");
		const refreshGate = Promise.withResolvers<boolean>();
		const { picker, picked } = createPicker({
			models: [old],
			scoped: true,
			refreshIfStale: () => refreshGate.promise,
			onCatalogRefreshed: async () => [{ model: old }, { model: added }],
		});

		refreshGate.resolve(true);
		// Drain the catalog catch-up's continuation chain.
		for (let i = 0; i < 10; i++) await Promise.resolve();
		picker.handleInput("new-model");
		picker.handleInput("\n");
		expect(picked()).toBe(added);
	});

	test.each([
		{ ids: ["aa-model", "bb-model", "cc-model"], current: "bb-model", query: "", expected: "bb-model" },
		// Search jumps to the first result when choices through the current model change...
		{ ids: ["aa-unrelated", "bb-match", "cc-match"], current: "cc-match", query: "match", expected: "bb-match" },
		// ...and keeps the selection when every choice through it stays unchanged.
		{ ids: ["aa-shared", "bb-shared", "cc-shared"], current: "cc-shared", query: "shared", expected: "cc-shared" },
	])("preselects the current model $current; query '$query' picks $expected", ({ ids, current, query, expected }) => {
		const { picker, text, picked } = createPicker({
			models: ids.map(id => makeModel(id)),
			scoped: true,
			picker: { currentSelector: `test/${current}` },
		});
		// The detail block tags the selected (= current) model.
		expect(text()).toContain("current");

		if (query) picker.handleInput(query);
		picker.handleInput("\n");
		expect(picked()?.id).toBe(expected);
	});

	test("shows and applies ctrl+p quick roles when search starts with @", () => {
		const [smol, slow] = [makeModel("smol-model"), makeModel("slow-model")];
		const quickRoles: ResolvedRoleModel[] = [
			{ role: "smol", model: smol, explicitThinkingLevel: false },
			{ role: "slow", model: slow, explicitThinkingLevel: false },
		];
		const { picker, onPick, onPickRole } = createPicker({
			models: [smol, slow],
			scoped: true,
			picker: { quickRoles, quickRoleOrder: ["smol", "slow"], currentQuickRole: "slow" },
		});

		picker.handleInput("@");
		const frame = picker.render().join("\n");
		const palette = segmentPalette(currentTheme(), 2);
		expect(paintedIn(frame, currentTheme().fgSgr(palette[0]!), "@smol")).toBe(true);
		expect(paintedIn(frame, currentTheme().fgSgr(palette[1]!), "@slow")).toBe(true);

		picker.handleInput("\n");
		expect(onPickRole).toHaveBeenCalledWith(quickRoles[1]);
		expect(onPick).not.toHaveBeenCalled();
	});

	test("Esc clears an active query first, then cancels", () => {
		const { picker, onCancel } = createPicker({ models: [makeModel("test-model")], scoped: true });

		picker.handleInput("q");
		picker.handleInput(ESC);
		expect(onCancel).not.toHaveBeenCalled();
		picker.handleInput(ESC);
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
});
