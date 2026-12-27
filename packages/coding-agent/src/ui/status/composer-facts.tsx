/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The status line's facts inside the native composer, where no status strip
 * is drawn: the context meter along the field's top edge
 * (`omp.composer.context`), the session cost (`omp.composer.usage`), every
 * other item of `composer.bar` as a fact (`omp.composer.extras`, the bar's
 * flexible space, in the setting's order), the host's chips the bar takes
 * (`hostChips`), and the model chip's label and the effort level for the
 * composer's own chips.
 *
 * Items shown elsewhere stay out of the extras: the usage readout (cost) and
 * Tern's own chips for the folder (path), the branch's pull request (pr) and,
 * while Tern shows the checkout (the facts then carry none), the branch and
 * changes (git).
 */
import { type Accessor, computed, For, type JSXNode, Show } from "@oh-my-pi/pi-tui";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type {
	TspHostChip,
	TspMeterMark,
	TspMeterPart,
	TspPropNode,
	TspSpan,
	TspText,
	TspTone,
} from "@oh-my-pi/pi-wire";
import { runningLabel } from "../../modes/view-model/overlays/running-subagent-badge";
import { type ComposerBarItem, DEFAULT_COMPOSER_BAR, type StatusLineSegmentId } from "../../config/status-line-schema";
import { sanitizeStatusText } from "../../modes/view-model/chrome/shared";
import type { PromptCacheStatus } from "../../modes/view-model/status-line/host";
import { promptCacheBrief } from "../../modes/view-model/status-line/prompt-cache";
import type { StatusLineSettings } from "../../modes/view-model/status-line/types";
import { compactionLabel } from "../../session/compaction/labels";
import {
	CANCEL_COMPACTION_ACTION,
	type ComposerPendingCompaction,
	pendingCompactionBudget,
} from "../composer/composer";
import type { StatusFacts } from "./facts";
import { compactionMark } from "./format";
import { keyedItems } from "./keyed-items";
import {
	effectiveStatusSettings,
	type SegMotion,
	type SegView,
	segmentView,
	spendTotals,
	thinkingWord,
} from "./segments";
import { SegMotionNode } from "./status-line";

/** Composer bar items drawn outside its facts: the usage readout and Tern's own chips. */
const HOMED: Partial<Record<ComposerBarItem, true>> = {
	cost: true,
	path: true,
	pr: true,
};

/** The host's own composer-bar chips (`hostChips`), by the item that shows each. */
const HOST_CHIPS: Partial<Record<ComposerBarItem, TspHostChip>> = {
	path: "place",
	git: "git",
	pr: "pull",
};

/**
 * Status-bar segments that outlast every other as the native status bar narrows: among them the
 * mode the session runs in (plan, a goal and its budget, a loop and its limit), which the user set
 * and must see.
 */
const PINNED: Partial<Record<StatusLineSegmentId, true>> = {
	model: true,
	mode: true,
	context_pct: true,
	context_total: true,
	git: true,
	tree: true,
};
const PINNED_PRIORITY = 1000;

/**
 * Controls on the native composer bar. The effort menu also supplies a level with `thinking.set`,
 * and Tern's folder chip the directory it picked with `session.move`.
 */
const COMPOSER_BAR_ACTIONS = [
	"status.model",
	"status.context",
	"status.git",
	"status.cost",
	"status.usage",
	"status.cache",
	"status.path",
	"status.tree",
	"thinking.cycle",
	"thinking.set",
	"session.move",
	"dictation.toggle",
] as const;

/** A control on the native composer bar. */
export type ComposerBarAction = (typeof COMPOSER_BAR_ACTIONS)[number];

/** Whether the composer action `act` comes from a bar control (the frame routes those, see {@link ComposerBarRoutes}). */
export function isComposerBarAction(act: string): act is ComposerBarAction {
	return COMPOSER_BAR_ACTIONS.some(action => action === act);
}

/** Where the live session sends each bar control's clicks. */
export type ComposerBarRoutes = Readonly<Record<ComposerBarAction, (value?: string) => void>>;

const FACT_ACTIONS: Partial<Record<StatusLineSegmentId, ComposerBarAction>> = {
	model: "status.model",
	context_pct: "status.context",
	context_total: "status.context",
	git: "status.git",
	cost: "status.cost",
	usage: "status.usage",
	path: "status.path",
	cache: "status.cache",
	tree: "status.tree",
};

/** One fact of the extras. */
interface Fact {
	readonly key: string;
	readonly role: string;
	readonly priority: number;
	readonly side?: "right";
	readonly spans: TspSpan[];
	readonly icon?: string;
	readonly tone?: TspTone;
	readonly title?: string;
	readonly aria?: string;
	readonly hovercard?: TspPropNode;
	readonly actions?: { readonly click: ComposerBarAction };
	readonly motion?: SegMotion;
}

function cacheFactProps(
	cache: PromptCacheStatus,
	now: number,
): Pick<Fact, "role" | "side" | "aria" | "title" | "hovercard"> {
	const [head, next] = promptCacheBrief(cache, now);
	return {
		role: "omp.composer.cache",
		side: "right",
		aria: head,
		title: `${head}\n${next}`,
		hovercard: {
			k: "col",
			p: { role: "omp.composer.cache.card" },
			c: [
				{ k: "text", p: cache.state === "cold" ? { spans: [{ t: head, s: "warning" }] } : { text: head } },
				{ k: "text", p: { spans: [{ t: next, s: "muted" }] } },
			],
		},
	};
}

/**
 * The context meter's mark for the compaction queued for the next send, at `at` (its target, else
 * the fill's end): clicking it cancels the compaction.
 */
function pendingCompactionMark(pending: ComposerPendingCompaction, at: number): TspMeterMark {
	const budget = pendingCompactionBudget(pending);
	const target = budget ? ` to ${budget} tokens` : "";
	const trigger = pending.reason === "model-switch" ? " (model switch)" : pending.reason ? " (cold resume)" : "";
	return {
		at,
		icon: "context.shrink",
		tone: "accent",
		title: `${compactionLabel(pending.method, "pending")}${target} on send${trigger} · ⌫ at start or click to cancel`,
		act: CANCEL_COMPACTION_ACTION,
	};
}

/** Where a context level starts, as a share of the window: its percent or its token count, whichever comes first. */
function levelShare(window: number, percent: number, tokens: number): number {
	return (window > 0 ? Math.min(percent, (tokens / window) * 100) : percent) / 100;
}

/** The composer facts of `settings` over `facts` (see the module docs). */
export function composerFacts(props: {
	readonly settings: Accessor<StatusLineSettings>;
	readonly facts: Accessor<StatusFacts>;
	/** `composer.bar`: what the bar shows, in order; {@link DEFAULT_COMPOSER_BAR} without it. */
	readonly items?: Accessor<readonly ComposerBarItem[] | undefined>;
}): {
	readonly context: JSXNode;
	readonly extras: JSXNode;
	readonly usage: JSXNode;
	/** The host's chips the bar shows (`place`, `git`, `pull`): those of the items it lists. */
	readonly hostChips: Accessor<readonly TspHostChip[]>;
	/** The model chip's label. */
	readonly model: Accessor<TspSpan[]>;
	/** The model chip's tone (its segment's). */
	readonly modelTone: Accessor<TspTone | undefined>;
	/** The effort chip's level; undefined without thinking. */
	readonly effort: Accessor<string | undefined>;
} {
	const effective = computed(() => effectiveStatusSettings(props.settings()));
	const items = computed(() => props.items?.() ?? DEFAULT_COMPOSER_BAR);
	const dim = (spans: TspSpan[]) =>
		props.facts().focusedAgentId ? spans.map(part => ({ ...part, s: part.s ? `${part.s} dim` : "dim" })) : spans;

	const facts = computed((): Fact[] => {
		const settings = effective();
		const state = props.facts();
		const ids = items();
		const out: Fact[] = [];
		// In the setting's order; as the bar narrows, the first outlasts the rest.
		ids.forEach((id, index) => {
			if (HOMED[id]) return;
			const view = segmentView(id, state, settings);
			if (!view) return;
			const action = FACT_ACTIONS[id];
			const cache = id === "cache" ? state.promptCache : undefined;
			out.push({
				key: id,
				...(cache ? cacheFactProps(cache, state.now) : { role: "omp.composer.fact", title: view.title }),
				priority: ids.length - index,
				spans: dim(view.spans),
				...(view.icon !== undefined ? { icon: view.icon } : {}),
				...(view.tone !== undefined ? { tone: view.tone } : {}),
				...(action ? { actions: { click: action } } : {}),
				...(view.motion ? { motion: view.motion } : {}),
			});
		});
		if ((settings.showHookStatus ?? true) && !ids.includes("status")) {
			state.hooks.forEach((status, index) => {
				const text = sanitizeStatusText(status);
				if (text)
					out.push({ key: `hook-${index}`, role: "omp.composer.fact", priority: 0, spans: dim([{ t: text }]) });
			});
		}
		return out;
	});
	const { byKey, keys } = keyedItems(facts);

	const meter = computed(() => {
		const state = props.facts();
		const { percent, window, tokens, compactions } = state.context;
		const boundaries = state.autoCompact ? state.compaction : undefined;
		const lines = [
			percent === null ? "Context usage unknown" : `Context ${Math.round(percent)}% used`,
			window > 0 ? `${formatNumber(tokens)} of ${formatNumber(window)} tokens` : "No context window",
		];
		if (compactions) lines.push(`Compacted ${compactions === 1 ? "once" : `${compactions} times`}`);
		// The compaction mark is a dim span: hosts set it smaller than the window it follows.
		const mark = compactionMark(state.context);
		const total: TspText = mark ? [{ t: formatNumber(window) }, { t: mark, s: "dim" }] : formatNumber(window);
		if (boundaries) lines.push(`Auto-compact at ${Math.round(boundaries.thresholdPercent)}%`);
		if (state.speculation === "running") lines.push("Compaction summary in progress");
		else if (state.speculation === "armed") lines.push("Compaction summary ready");
		const used = percent === null ? null : Math.min(1, percent / 100);
		const speculationAt =
			boundaries?.speculationPercent == null ? null : Math.min(1, boundaries.speculationPercent / 100);
		const marks: TspMeterMark[] = [];
		if (boundaries) {
			if (speculationAt !== null) {
				marks.push({
					at: speculationAt,
					icon: "context.speculation",
					title: `Compaction summary starts at ${Math.round(speculationAt * 100)}%`,
					...(state.speculation && state.speculation !== "idle" ? { tone: "accent" as const } : {}),
				});
			}
			marks.push({
				at: Math.min(1, boundaries.thresholdPercent / 100),
				icon: "context.compaction",
				title: `Auto-compact at ${Math.round(boundaries.thresholdPercent)}%`,
			});
		}
		// The compaction queued for the next send: marked at its target, the share it cuts hatched.
		const pending = state.pendingCompaction;
		const targetAt =
			pending?.targetTokens !== undefined && window > 0 ? Math.min(1, pending.targetTokens / window) : null;
		if (pending) marks.push(pendingCompactionMark(pending, targetAt ?? used ?? 0));
		// What the queued compaction cuts is hatched; that outranks the speculation split.
		let parts: TspMeterPart[] | undefined;
		if (used !== null && targetAt !== null && used > targetAt)
			parts = [{ value: targetAt }, { value: used - targetAt, hatch: true }];
		else if (used !== null && speculationAt !== null && used > speculationAt)
			parts = [{ value: speculationAt }, { value: used - speculationAt, token: "accent" }];
		return {
			value: used,
			thresholds: { warn: levelShare(window, 50, 150_000), bad: levelShare(window, 90, 500_000) },
			parts,
			marks: marks.length > 0 ? marks : undefined,
			label: percent === null ? undefined : `${Math.round(percent)}%`,
			total: window > 0 ? total : undefined,
			title: lines.join("\n"),
		};
	});
	// The session's spend (a Nerd Font subscription marker in it travels as an `icon` span); none
	// while the bar leaves the cost out.
	const cost = computed(() =>
		items().includes("cost")
			? (segmentView("cost", props.facts(), effective())
					?.spans.map(part => part.t)
					.join("") ?? "")
			: "",
	);
	const hostChips = computed(() => items().flatMap(id => HOST_CHIPS[id] ?? []));

	// The composer shows effort in its own chip; keep the user's other model options (`showProvider`, `display`).
	const modelView = computed(() => {
		const options = effective();
		return segmentView("model", props.facts(), {
			...options,
			segmentOptions: {
				...options.segmentOptions,
				model: { ...options.segmentOptions.model, showThinkingLevel: false },
			},
		});
	});

	return {
		context: (
			<meter
				key="context"
				role="omp.composer.context"
				style="bar"
				value={() => meter().value}
				thresholds={() => meter().thresholds}
				parts={() => meter().parts}
				marks={() => meter().marks}
				label={() => meter().label}
				total={() => meter().total}
				title={() => meter().title}
				actions={{ click: "status.context" }}
			/>
		),
		extras: (
			<status key="extras" role="omp.composer.extras" transparent grow={1}>
				<For each={keys}>
					{key => {
						const fact = () => byKey().get(key);
						return (
							<seg
								key={key}
								role={() => fact()?.role}
								side={() => fact()?.side}
								priority={() => fact()?.priority}
								spans={() => fact()?.spans}
								icon={() => fact()?.icon}
								tone={() => fact()?.tone}
								title={() => fact()?.title}
								aria={() => fact()?.aria}
								hovercard={() => fact()?.hovercard}
								actions={() => fact()?.actions}
							>
								<Show when={() => fact()?.motion}>{motion => <SegMotionNode motion={motion} />}</Show>
							</seg>
						);
					}}
				</For>
			</status>
		),
		usage: (
			<text
				key="usage"
				role="omp.composer.usage"
				text={cost}
				spend={() => (cost() ? spendTotals(props.facts()) : undefined)}
				wrap="none"
				title={() => (cost() ? `Session cost ${cost()}` : undefined)}
				actions={{ click: "status.cost" }}
			/>
		),
		hostChips,
		model: computed(() => dim(modelView()?.spans ?? [])),
		modelTone: computed(() => modelView()?.tone),
		effort: computed(() => thinkingWord(props.facts())),
	};
}

/**
 * The status bar as Tern is sent it (the settings screen's live preview): every configured segment
 * with its drop priority and its click, the live-work badges, and the hook rows under it.
 */
export function StatusBarPreview(props: {
	readonly settings: Accessor<StatusLineSettings>;
	readonly facts: Accessor<StatusFacts>;
}): JSXNode {
	return () => {
		const settings = effectiveStatusSettings(props.settings());
		const state = props.facts();
		const faint = state.focusedAgentId !== undefined;
		const badge = state.subagents > 0;
		const segs: JSXNode[] = [];
		const push = (
			key: string,
			side: "left" | "right",
			order: number,
			view: Pick<SegView, "spans" | "icon" | "tone" | "title" | "aria" | "motion">,
		): void => {
			const action = FACT_ACTIONS[key as StatusLineSegmentId];
			segs.push(
				<seg
					key={key}
					role={`omp.status.${key}`}
					side={side}
					priority={(PINNED[key as StatusLineSegmentId] ? PINNED_PRIORITY : 0) + order}
					// The path truncates before anything drops.
					min={key === "path" ? { w: "12ch" } : undefined}
					actions={action ? { click: action } : undefined}
					spans={faint ? view.spans.map(part => ({ ...part, s: part.s ? `${part.s} dim` : "dim" })) : view.spans}
					icon={view.icon}
					tone={view.tone}
					title={view.title}
					aria={view.aria}
				>
					{view.motion && <SegMotionNode motion={view.motion} />}
				</seg>,
			);
		};
		const collect = (side: "left" | "right", ids: readonly StatusLineSegmentId[]): void => {
			ids.forEach((id, index) => {
				if (badge && id === "subagents") return;
				const view = segmentView(id, state, settings);
				if (view) push(id, side, side === "left" ? ids.length - index : index + 1, view);
			});
		};
		collect("left", settings.leftSegments);
		// Live-work badges lead the right group: on its inner edge, they drop before any configured segment.
		if (badge) {
			const label = runningLabel(state.subagents, "agent");
			push("subagent-badge", "right", 0, {
				spans: [{ t: String(state.subagents), s: "statusLineSubagents" }],
				icon: "agents",
				title: label,
				aria: label,
			});
		}
		if (state.jobs > 0) {
			const label = runningLabel(state.jobs, "job");
			push("jobs", "right", 0, {
				spans: [{ t: String(state.jobs), s: "statusLineSubagents" }],
				icon: "job",
				title: label,
				aria: label,
			});
		}
		collect("right", settings.rightSegments);
		const bar = (
			<status key="bar" role="omp.status" transparent={settings.transparent === true}>
				{segs}
			</status>
		);
		if (!(props.settings().showHookStatus ?? true) || state.hooks.length === 0) return bar;
		return (
			<col role="omp.status.panel">
				{bar}
				{state.hooks.map((status, index) => (
					<text key={`hook-${index}`} role="omp.status.hook" text={sanitizeStatusText(status)} wrap="none" />
				))}
			</col>
		);
	};
}
