/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The alt+p model switcher: pick a model for this session (role models stay
 * as they are), with the thinking slider for the highlighted model; the
 * task-mode key flips it to picking the model Task subagents use; a query
 * starting with `@` lists the ctrl+p quick roles instead.
 *
 * A `picker` sheet rising from the composer: the header carries the mode's
 * hint (Tern's narrow md title names the temporary scope; the full status is
 * its subtitle where shown), providers form a logo rail
 * (Tab / ⇧Tab step through them, the active one again goes back to all), the
 * Recent block heads the list. Keys are the
 * program's: ↑/↓ and paging move, ←/→ step the slider, Enter picks, Esc
 * clears the query then closes. The catalog is read at once and refreshed
 * in the background when stale, each provider's models showing as they land;
 * a refresh error shows in the head.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, resolveServedEffortForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { batch, computed, effect, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerLevel, TspPickerScope } from "@oh-my-pi/pi-wire";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { formatModelString } from "../../../config/model-resolver";
import { MODEL_SPEED_TIERS, modelSpeedError } from "../../../config/service-tier";
import {
	modelMentionSelector,
	type ModelMentionSelectorParts,
	parseModelMentionModifier,
	splitModelMentionModifiers,
} from "../../../session/model-mention-syntax";
import { AUTO_THINKING } from "../../../thinking/levels";
import type { ScopedModelItem } from "../../../modes/view-model/overlays/model-hub";
import {
	buildSessionModelScope,
	type ModelBrowserItem,
	type ModelBrowserRegistry,
	type ModelBrowserSource,
	providerMark,
	type SessionModelScope,
	sessionModelScopeWork,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import { frontierChart as buildFrontierChart } from "../../../modes/view-model/overlays/model-frontier";
import {
	type ModelPickerCallbacks,
	type ModelPickerOptions,
	type ResolvedRoleModel,
	type ThinkingSlider,
	thinkingSlider,
} from "../../../modes/view-model/overlays/model-picker";
import { describePreferredModel } from "../../../session/retry-fallback-reason";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import "../../styles/pickers/model-picker";
import { segmentPalette } from "../../styles/pickers/model-browser";
import type { ModelPickerLookTerm } from "../../styles/pickers/model-picker";
import { END_SLICE, runSlicedWork, type SlicedWork } from "../../../utils/sliced-work";
import { ModelBrowserState } from "./model-browser-state";
import { pickerAction } from "./select-sheet";
import { formatKeyHint } from "../../keys/hints";
import { bindingGlyph, keyGlyph, selectNavGlyphs } from "../../styles/panels/common";

/** Catalog access the switcher needs: the browser's reads plus a refresh when stale. */
export interface ModelPickerRegistry extends ModelBrowserRegistry {
	/** Bring the catalog up to date without rebuilding a current one; true when it moved. */
	refreshIfStale(): Promise<boolean>;
	/** Follow discovered models as they land; returns the unsubscribe function. */
	onCatalogLanded(listener: () => void): () => void;
}

export interface ModelPickerProps {
	readonly source: ModelBrowserSource;
	readonly registry: ModelPickerRegistry;
	/** The `--models` scope (empty: every available chat model). */
	readonly scopedModels: ReadonlyArray<ScopedModelItem>;
	readonly callbacks: ModelPickerCallbacks;
	readonly options?: ModelPickerOptions;
	/** Terminal height; the sheet takes 40% of it (default 40 rows). */
	readonly terminalRows?: () => number;
}

/** Rows of chrome around the list: frame, status and hint rows. */
const CHROME_ROWS = 4;
/** Rows the browser draws around its window: search + blank, blank + two detail rows. */
const BROWSER_FRAME_ROWS = 5;
/** The list's least rows on short terminals. */
const MIN_VISIBLE = 5;
/** Share of the terminal the sheet takes. */
const HEIGHT_FRACTION = 0.4;

const STATUS_HINT = "Session-only switch — role models stay unchanged";
const QUICK_ROLE_HINT = "Quick role switch — applies its model and thinking for this session";
const TASK_HINT = "Task subagent switch — spawned task agents use this model (session-only)";

/** The scope listing every model. */
const ALL_SCOPE = "all";
const PROVIDER_SCOPE = "provider:";

/** Slider step labels. */
const STEP_LABELS: Readonly<Record<string, string>> = {
	auto: "Auto",
	off: "Off",
	minimal: "Min",
	low: "Low",
	medium: "Med",
	high: "High",
	xhigh: "XHigh",
	max: "Max",
	persistent: "Persistent",
};

/** The thinking color of a slider level (`max` falls back to `xhigh` in themes without one). */
function levelColor(theme: Theme, level: ConfiguredThinkingLevel): string {
	const token = thinkingDotToken(level) ?? "thinkingOff";
	return token === "thinkingMax" && !theme.has("thinkingMax") ? "thinkingXhigh" : token;
}

type Mode = "session" | "role" | "task";
const MODIFIER_KEYWORDS = [...THINKING_EFFORTS, AUTO_THINKING, ...Object.keys(MODEL_SPEED_TIERS)];

interface AgentModelSearch extends ModelMentionSelectorParts {
	incomplete?: boolean;
}

/** Keep the model rows visible while a suffix is being typed, without applying an unfinished modifier. */
function agentModelSearch(query: string, isLiteral: (selector: string) => boolean): AgentModelSearch {
	const selector = modelMentionSelector(query);
	const parsed = splitModelMentionModifiers(selector, isLiteral);
	if (parsed.base !== selector) return parsed;
	const colon = selector.lastIndexOf(":");
	if (colon <= 0) return parsed;
	const tail = selector.slice(colon + 1);
	// A complete but repeated modifier isn't a draft of another one.
	if (parseModelMentionModifier(tail) || !MODIFIER_KEYWORDS.some(keyword => keyword.startsWith(tail))) return parsed;
	if (isLiteral(selector)) return parsed;
	return { ...splitModelMentionModifiers(selector.slice(0, colon), isLiteral), incomplete: true };
}

/** The browser state behind a picker; {@link prewarmModelPicker} builds rows through the same one. */
function pickerBrowser(
	source: ModelBrowserSource,
	currentContextTokens: number | undefined,
	emptyText?: () => string | undefined,
	searchQuery?: (query: string) => string,
): ModelBrowserState {
	const browser = new ModelBrowserState(source, {
		currentContextTokens,
		markOverContext: true,
		emptyText,
		searchQuery,
	});
	// The rail's logos name each row's provider and the thinking chip the highlighted one's ID: rows show names.
	browser.setPickerNames(true);
	return browser;
}

/** What {@link prewarmModelPicker} builds from: the inputs the picker will be opened with. */
export interface ModelPickerPrewarm {
	readonly source: ModelBrowserSource;
	readonly registry: ModelBrowserRegistry & {
		/** Compose the catalog ahead of its first reader, in slices (`ModelRegistry.prewarmCatalog`). */
		prewarmCatalog(): Promise<void> | undefined;
	};
	/** The `--models` scope (empty: every available chat model). */
	readonly scopedModels: ReadonlyArray<Model>;
	readonly currentContextTokens?: number;
	/** Stops the work between slices. */
	readonly signal?: AbortSignal;
}

/**
 * Builds what the first picker reads (the composed catalog, the session's
 * model scope and its rows) in slices that yield the event loop between
 * them, so the first open costs what a reopen does. Every result lands in
 * the caches a picker reads; one opened meanwhile builds what is missing.
 */
export async function prewarmModelPicker(prewarm: ModelPickerPrewarm): Promise<void> {
	const { source, registry, signal } = prewarm;
	await registry.prewarmCatalog();
	let scope: SessionModelScope | undefined;
	await runSlicedWork(
		untilAborted(
			(function* () {
				scope = yield* sessionModelScopeWork(source, registry, prewarm.scopedModels);
			})(),
			signal,
		),
	);
	if (!scope || signal?.aborted) return;
	const browser = pickerBrowser(source, prewarm.currentContextTokens);
	browser.setRoles(scope.roles);
	browser.setPerfStats(source.modelPerf);
	await runSlicedWork(untilAborted(browser.pickerItemsWork(scope.items), signal));
}

/**
 * `work` in a fresh turn (the phase before it may have filled the current one),
 * stopping at its next pause once `signal` aborts.
 */
function* untilAborted(work: SlicedWork, signal: AbortSignal | undefined): SlicedWork {
	yield END_SLICE;
	while (!signal?.aborted) {
		const step = work.next();
		if (step.done) return;
		yield step.value;
	}
}

export function ModelPicker(props: ModelPickerProps): JSXNode {
	const { source, registry, callbacks } = props;
	const options = props.options ?? {};
	const quickRoleKey = `@`;
	const cycleKey = formatKeyHint("ctrl+p");
	const taskBindings = !options.agentTargets && callbacks.onPickTask ? options.taskModeKeys : undefined;
	const taskKey = taskBindings?.[0];
	const taskKeys = new Set<string>(taskBindings);
	const currentQuickRole = options.currentQuickRole ? `${quickRoleKey}${options.currentQuickRole}` : undefined;

	const roleMode = signal(false);
	const taskMode = signal(false);
	/** The slider's pending level; undefined while untouched (each model shows the session's level). */
	const thinking = signal<ConfiguredThinkingLevel | undefined>(undefined);
	const scope = signal(ALL_SCOPE);
	const configError = signal<string | undefined>(undefined);
	const pickError = signal<string | undefined>(undefined);
	const modelItems = signal<ModelBrowserItem[]>([]);
	let scopedModels = props.scopedModels;
	let selectors: Set<string> | undefined;
	let lastSearch: { query: string; parsed: AgentModelSearch } | undefined;

	const isLiteral = (selector: string): boolean => {
		if (!selectors) {
			selectors = new Set();
			for (const item of modelItems.peek()) {
				selectors.add(item.id.toLowerCase());
				selectors.add(item.selector.toLowerCase());
			}
			for (const model of registry.getAll()) {
				selectors.add(model.id.toLowerCase());
				selectors.add(formatModelString(model).toLowerCase());
			}
		}
		return selectors.has(selector.toLowerCase());
	};

	const agentSearch = (query: string): AgentModelSearch => {
		if (lastSearch?.query === query) return lastSearch.parsed;
		const parsed = agentModelSearch(query, isLiteral);
		lastSearch = { query, parsed };
		return parsed;
	};

	const quickRoles = new Map<string, ResolvedRoleModel>();
	const quickRoleItems: ModelBrowserItem[] = (() => {
		const entries = options.quickRoles ?? [];
		const order = options.quickRoleOrder?.length ? options.quickRoleOrder : entries.map(entry => entry.role);
		const palette = segmentPalette(currentTheme(), order.length);
		return entries.map((entry, index) => {
			const selector = `${quickRoleKey}${entry.role}`;
			quickRoles.set(selector, entry);
			const at = order.indexOf(entry.role);
			return {
				provider: "",
				id: selector,
				model: entry.model,
				selector,
				labelColor: palette[(at >= 0 ? at : index) % palette.length],
			};
		});
	})();

	const browser = pickerBrowser(
		source,
		options.currentContextTokens,
		() => (roleMode() ? `  No quick roles in the ${cycleKey} cycle` : undefined),
		options.agentTargets ? query => agentSearch(query).base : undefined,
	);

	const mode = (): Mode => (taskMode() ? "task" : roleMode() ? "role" : "session");

	/** A pending opt-in only applies on rows that offer it; it never becomes a request to switch thinking off. */
	const pendingLevel = (model: Model): ConfiguredThinkingLevel | undefined => {
		const level = thinking();
		return level === Effort.Persistent && !getSupportedEfforts(model).includes(level) ? undefined : level;
	};

	/** The highlighted model's slider; session mode only. */
	const slider = (): ThinkingSlider | undefined => {
		const levelFor = options.thinkingLevelFor;
		if (!levelFor || mode() !== "session") return undefined;
		const model = browser.selected()?.model;
		if (!model) return undefined;
		const typedEffort = options.agentTargets ? agentSearch(browser.query.trim()).thinkingLevel : undefined;
		const typed =
			typedEffort === undefined || typedEffort === AUTO_THINKING
				? typedEffort
				: resolveServedEffortForModel(model, typedEffort);
		return thinkingSlider(model, typed ?? pendingLevel(model) ?? levelFor(model));
	};

	/** The pending level as picking `model` applies it; undefined when untouched or the model has no effort. */
	const pendingThinking = (model: Model): ConfiguredThinkingLevel | undefined => {
		const pending = pendingLevel(model);
		if (pending === undefined || mode() !== "session") return undefined;
		const shown = thinkingSlider(model, pending);
		return shown.disabled ? undefined : shown.value;
	};

	/** One scope per provider with models, alphabetical. */
	const scopes = (): TspPickerScope[] => {
		const counts = new Map<string, number>();
		for (const item of modelItems()) counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
		return [...counts.keys()]
			.sort((a, b) => a.localeCompare(b))
			.map(provider => ({
				id: `${PROVIDER_SCOPE}${provider}`,
				label: providerDisplayName(provider),
				mark: providerMark(provider),
				count: counts.get(provider),
			}));
	};

	/** The active scope's models; a provider scope that lost its models falls back to all. */
	const scopedItems = (): ModelBrowserItem[] => {
		const all = modelItems.peek();
		if (scope.peek() === ALL_SCOPE) return all;
		const provider = scope.peek().slice(PROVIDER_SCOPE.length);
		const items = all.filter(item => item.provider === provider);
		if (items.length > 0) return items;
		scope.set(ALL_SCOPE);
		return all;
	};

	/** The browser's rows for the query's mode: a leading `@` lists the quick roles (outside task mode). */
	const syncItems = (query: string, refresh = false): void => {
		const wantRoles = !options.agentTargets && query.startsWith(quickRoleKey) && !taskMode.peek();
		const changed = wantRoles !== roleMode.peek();
		if (!changed && !refresh) return;
		batch(() => {
			roleMode.set(wantRoles);
			if (wantRoles) scope.set(ALL_SCOPE);
			browser.setShowProvider(!wantRoles);
			browser.setMarkOverContext(!wantRoles && !taskMode.peek());
			browser.setPreserveQueryOrder(wantRoles);
			const current = wantRoles
				? currentQuickRole
				: taskMode.peek()
					? options.taskSelector
					: options.currentSelector;
			browser.setCurrentSelector(current);
			browser.setItems(wantRoles ? quickRoleItems : scopedItems());
			if (changed && current) browser.selectSelector(current);
		});
	};

	const syncFromRegistry = (): void => {
		const scoped = buildSessionModelScope(
			source,
			registry,
			scopedModels.map(entry => entry.model),
		);
		batch(() => {
			configError.set(scoped.error);
			modelItems.set(scoped.items);
			lastSearch = undefined;
			selectors = undefined;
			browser.setRoles(scoped.roles);
			browser.setMruOrder(scoped.mruOrder);
			browser.setPerfStats(source.modelPerf);
			syncItems(browser.query, true);
		});
	};

	/** Show scope `picked` (the active one again shows all); the highlight falls back to the current model when it leaves. */
	const setScope = (picked: string): void => {
		const id = picked === scope.peek() ? ALL_SCOPE : picked;
		if (roleMode.peek() || id === scope.peek()) return;
		if (id !== ALL_SCOPE && !scopes().some(entry => entry.id === id)) return;
		const before = browser.pickerSelected;
		batch(() => {
			scope.set(id);
			syncItems(browser.query, true);
			const target = taskMode.peek() ? options.taskSelector : options.currentSelector;
			if (browser.pickerSelected !== before && target) browser.selectSelector(target);
		});
	};

	const cycleScope = (delta: -1 | 1): void => {
		const ids = [ALL_SCOPE, ...scopes().map(entry => entry.id)];
		const next = ids[(ids.indexOf(scope.peek()) + delta + ids.length) % ids.length];
		if (next) setScope(next);
	};

	const stepThinking = (delta: -1 | 1): void => {
		if (options.agentTargets && agentSearch(browser.query.trim()).thinkingLevel !== undefined) return;
		const shown = slider();
		if (!shown || shown.disabled) return;
		const index = shown.steps.indexOf(shown.value);
		const next = shown.steps[Math.max(0, Math.min(shown.steps.length - 1, index + delta))];
		if (next !== undefined && next !== shown.value) thinking.set(next);
	};

	const setThinking = (value: string | undefined): void => {
		if (options.agentTargets && agentSearch(browser.query.trim()).thinkingLevel !== undefined) return;
		const shown = slider();
		if (!shown || shown.disabled) return;
		const step = shown.steps.find(level => level === value);
		if (step !== undefined) thinking.set(step);
	};

	const toggleTaskMode = (): void => {
		batch(() => {
			taskMode.set(!taskMode.peek());
			syncItems(browser.query, true);
			const target = taskMode.peek() ? options.taskSelector : options.currentSelector;
			if (target) browser.selectSelector(target);
		});
	};

	browser.onActivate = item => {
		const quickRole = quickRoles.get(item.selector);
		if (quickRole) {
			callbacks.onPickRole?.(quickRole);
			return;
		}
		if (taskMode.peek()) {
			callbacks.onPickTask?.(item.model, item.selector);
			return;
		}
		const typed = options.agentTargets ? agentSearch(browser.query.trim()) : undefined;
		if (typed?.incomplete) {
			pickError.set("Complete or remove the model suffix.");
			return;
		}
		const { speed, thinkingLevel: typedEffort } = typed ?? {};
		const effort =
			typedEffort === undefined || typedEffort === AUTO_THINKING
				? typedEffort
				: resolveServedEffortForModel(item.model, typedEffort);
		const error =
			(typedEffort && typedEffort !== AUTO_THINKING && effort === undefined
				? `${item.model.name} does not support ${typedEffort} effort.`
				: undefined) ??
			(speed && modelSpeedError(item.model, speed));
		if (error) {
			pickError.set(error);
			return;
		}
		pickError.set(undefined);
		const thinkingLevel = effort ?? pendingThinking(item.model);
		callbacks.onPick(item.model, item.selector, {
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			...(speed ? { speed } : {}),
		});
	};
	browser.onCancel = () => {
		if (!options.agentTargets && callbacks.onKeepThinking) {
			const selected = browser.selected();
			const kept =
				selected && selected.selector === options.currentSelector ? pendingThinking(selected.model) : undefined;
			if (kept !== undefined) callbacks.onKeepThinking(kept);
		}
		callbacks.onCancel();
	};
	browser.onQueryChange = query => {
		pickError.set(undefined);
		syncItems(query);
	};

	// Read the catalog as it is now, so the first Enter acts on cached models.
	syncFromRegistry();
	if (options.currentSelector) browser.selectSelector(options.currentSelector);
	// Re-read only when the catalog moved (discovery landing, a models.yml edit).
	const resync = async (): Promise<void> => {
		const scope = await callbacks.onCatalogRefreshed?.();
		if (scope) scopedModels = scope;
		syncFromRegistry();
	};
	const showError = (error: unknown): void => configError.set(error instanceof Error ? error.message : String(error));
	const stopFollowing = registry.onCatalogLanded(() => void resync().catch(showError));
	onCleanup(stopFollowing);
	registry
		.refreshIfStale()
		.then(changed => (changed ? resync() : undefined))
		.catch(showError)
		.finally(stopFollowing);

	effect(() => {
		const rows = Math.max(16, props.terminalRows?.() ?? 40);
		const budget = Math.floor(rows * HEIGHT_FRACTION) - CHROME_ROWS - BROWSER_FRAME_ROWS;
		browser.setMaxVisible(Math.max(MIN_VISIBLE, budget));
	});

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (taskKeys.has(key.id)) {
			toggleTaskMode();
			return true;
		}
		if (!roleMode()) {
			if (key.id === "tab") {
				cycleScope(1);
				return true;
			}
			if (key.id === "shift+tab") {
				cycleScope(-1);
				return true;
			}
		}
		// ←/→ step the slider; the query keeps ⌥←/→ and ⌃←/→ for its caret.
		if (options.thinkingLevelFor && mode() === "session" && (key.id === "left" || key.id === "right")) {
			stepThinking(key.id === "left" ? -1 : 1);
			return true;
		}
		browser.handleKey(key);
		return true;
	};

	const level = (): TspPickerLevel | null => {
		const shown = slider();
		if (!shown) return null;
		// The rows show names: the chip names the highlighted one's `provider/id`.
		const selector = browser.selected()?.selector;
		return {
			label: "Thinking",
			steps: shown.steps.map(id => ({ id, label: STEP_LABELS[id] ?? id })),
			value: shown.value,
			...(selector ? { detail: selector } : {}),
			icon: "brain",
			keys: ["left", "right"],
			...(shown.disabled ? { disabled: shown.disabled } : {}),
		};
	};

	// The frontier card follows the rail's scope and the catalog, never the query or the highlight.
	const frontierChart = computed(() => {
		const all = modelItems();
		const active = scope();
		const provider = active.slice(PROVIDER_SCOPE.length);
		const scoped = active === ALL_SCOPE ? all : all.filter(item => item.provider === provider);
		return buildFrontierChart(scoped.length > 0 ? scoped : all, source, browser.roles);
	});

	const current = (): string | undefined =>
		mode() === "role" ? currentQuickRole : mode() === "task" ? options.taskSelector : options.currentSelector;

	/** The sheet's heading: the terminal look's frame title and Tern's native picker base title. */
	const heading = computed(() =>
		mode() === "task"
			? "Switch Task Model"
			: options.agentTargets === 1
				? "Switch Agent Model"
				: options.agentTargets
					? "Switch Agent Models"
					: "Switch Model",
	);

	/** Tern's narrow md head truncates long titles and hides subtitles beside its search. */
	const nativeTitle = computed(() => {
		if (options.agentTargets) return heading();
		return mode() === "task" ? "Session task model" : "Session-only model";
	});

	// One computation per change: `pickerItems` tracks which rows went out whole.
	const rows = computed(() => {
		const query = browser.query;
		const catalogue = browser.pickerItems(roleMode() ? quickRoleItems : modelItems());
		return browser.pickerRows(
			catalogue,
			{ providers: false, rest: mode() === "role" ? null : query.trim() ? "Matches" : "All" },
			current(),
		);
	});

	const footer = (): string => {
		const close = `${bindingGlyph("tui.select.cancel", "escape")} close`;
		const nav = selectNavGlyphs();
		const confirm = bindingGlyph("tui.select.confirm", "enter");
		const provider = `${keyGlyph("tab")} provider`;
		let hint: string;
		switch (mode()) {
			case "role":
				hint = `${nav} roles · ${confirm} apply role model · type to search · ${close}`;
				break;
			case "task":
				hint = `${nav} models · ${confirm} use for Task subagents · ${provider} · type to search · ${close}`;
				break;
			default: {
				const steps = options.thinkingLevelFor ? ` · ${keyGlyph("left")}/${keyGlyph("right")} thinking` : "";
				const use = options.agentTargets ? "use for selected agents" : "use for this session";
				const search = options.agentTargets ? "type to search · :effort:speed" : "type to search · @ quick roles";
				hint = `${nav} models · ${confirm} ${use} · ${provider}${steps} · ${search} · ${close}`;
			}
		}
		if (taskKey !== undefined && !roleMode())
			hint += ` · ${keyGlyph(taskKey)} ${taskMode() ? "session model" : "task model"}`;
		return hint;
	};

	/** The session-mode head while a usage fallback stands in for another model. */
	const standIn = (): string | undefined =>
		options.preferred && mode() === "session" ? describePreferredModel(options.preferred, Date.now()) : undefined;

	/** The head's status line, shared by the terminal look and Tern's native picker. */
	const status = (): { text: string; tone: "error" | "warning" | "muted" } => {
		const error = pickError() ?? configError();
		if (error) return { text: error, tone: "error" };
		if (taskMode()) return { text: TASK_HINT, tone: "error" };
		if (roleMode()) return { text: QUICK_ROLE_HINT, tone: "muted" };
		const note = standIn();
		return note ? { text: note, tone: "warning" } : { text: STATUS_HINT, tone: "muted" };
	};

	const term = (): ModelPickerLookTerm => {
		const shown = slider();
		const theme = currentTheme();
		return {
			look: "omp.model-picker",
			browser,
			heading: heading(),
			...(taskMode() ? { tone: "error" } : {}),
			status: status(),
			...(shown
				? {
						thinking: shown.disabled
							? ("frozen" as const)
							: { label: STEP_LABELS[shown.value] ?? shown.value, color: levelColor(theme, shown.value) },
					}
				: {}),
			footer: footer(),
		};
	};

	return (
		<picker
			icon="cpu"
			noun={() => (mode() === "role" ? "roles" : "models")}
			size="md"
			anchor="composer"
			search="head"
			density="snug"
			layout="rows"
			preview={() => (roleMode() ? "none" : "aside")}
			placeholder={() =>
				mode() === "task" ? "Search Task models…" : options.agentTargets ? "Search models…" : "Search, @ for roles…"
			}
			scopes={() => (mode() === "role" ? undefined : scopes())}
			scope={() => (mode() === "role" ? undefined : scope())}
			scopeStyle={() => (mode() === "role" ? undefined : "rail")}
			query={() => rows().query}
			cursor={() => rows().cursor}
			columns={() => rows().columns}
			items={() => rows().items}
			itemsAdd={() => rows().itemsAdd}
			itemsDel={() => rows().itemsDel}
			order={() => rows().order}
			hits={() => rows().hits}
			selected={() => rows().selected}
			current={() => rows().current}
			total={() => rows().total}
			level={level}
			title={nativeTitle}
			subtitle={() => {
				const { text, tone } = status();
				return [{ s: tone, t: text }];
			}}
			empty={() => (mode() === "role" ? `No quick roles in the ${cycleKey} cycle` : "No models available")}
			actions={() =>
				taskKey !== undefined && mode() !== "role"
					? [
							pickerAction("task", "Task / Main", taskKey.split("+"), {
								on: mode() === "task",
								head: true,
								icon: "users",
							}),
						]
					: []
			}
			term={term}
			onKey={onKey}
			onSelect={id => void browser.routePickerItem(id, false)}
			onActivate={id => void browser.routePickerItem(id, true)}
			onAction={(act, event) => {
				switch (act) {
					case "close":
						if (options.agentTargets) callbacks.onCancel();
						else browser.handleCancel();
						return;
					case "clear":
						if (browser.query.length > 0) browser.handleCancel();
						return;
					case "task":
						if (taskKey !== undefined && !roleMode.peek()) toggleTaskMode();
						return;
					case "scope":
						if (event.value !== undefined) setScope(event.value);
						return;
					case "level":
						setThinking(event.value);
						return;
				}
			}}
		>
			{() =>
				roleMode()
					? null
					: [
							<text key="frontier-head" text="Frontier" role="omp.picker.title" />,
							<chart
								key="frontier"
								kind="scatter"
								frontier="up-left"
								xLog
								xUnit="$"
								xLabel="$/M"
								yLabel="Int"
								points={() => frontierChart().points}
								selected={() => {
									const row = rows().selected;
									return row ? frontierChart().pointIds.get(row) : undefined;
								}}
								// The first of the point's model's routes the list shows (the query may hide some).
								onSelect={id =>
									void frontierChart()
										.routes.get(id)
										?.some(route => browser.routePickerItem(route, false))
								}
							/>,
						]
			}
		</picker>
	);
}
