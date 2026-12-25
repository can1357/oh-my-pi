/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight notice under a shaped tool result: one native line (role
 * `omp.tool.spotlight`, key `spotlight:<n>`, its own) saying what shaping
 * saved, with a hover card charting the original's heat. Muted for a cut
 * that was held back (held out, or kept whole for editing) or carries no
 * original, accent with a pulsing star for an applied one. The terminal
 * shows nothing.
 *
 * A read group draws one notice for all its shaped reads
 * ({@link GroupedSpotlightNotice}) and, natively, a compact mark on each
 * shaped read's row ({@link SpotlightMark}) opening that read's own sheet.
 *
 * Tern totals a run's notices on its work fold's head. A click there comes
 * back through one of them as {@link SPOTLIGHT_RUN_ACT}, naming all the
 * run's notices by key ({@link spotlightKey}).
 */
import { formatNumber, tryParseJson } from "@oh-my-pi/pi-utils";
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import type { TspCommonProps, TspPropNode, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import {
	type SpotlightDetails,
	type SpotlightOriginal,
	type SpotlightReason,
	spotlightDetails,
} from "../../../tools/details/spotlight";

/** The notice's action: open the result's Spotlight sheet. */
const SPOTLIGHT_ACT = "spotlight";
/** The notice's `run` action: open the shaped results of the whole work run it belongs to. */
const SPOTLIGHT_RUN_ACT = "spotlight.run";
/** Bars at most in the hover card's chart; a longer original's lines share bars. */
const CARD_BARS = 120;
/** Heat digit from which a line counts as hot. */
const HOT_DIGIT = 9;
/** Nerd Font `fa-star`: shaping changed what the model saw. */
const STAR = "\uf005";
/** Nerd Font `md-star_shooting_outline`: past {@link SHOOTING_STAR_TOKENS} saved. */
const SHOOTING_STAR = "\u{f1742}";
const SHOOTING_STAR_TOKENS = 10_000;

/** Tones of the reasons that show a line. */
const SHOWN: Readonly<Record<string, TspTone>> = { a: "accent", s: "neutral", n: "user", c: "info" };
/** Bar tones, the most notable first (`muted`: a line hidden for no notable reason). */
const BAR_TONES: readonly TspTone[] = ["error", "accent", "user", "info", "neutral", "muted"];

function reasonAt(original: SpotlightOriginal, line: number): SpotlightReason | undefined {
	const c = original.why?.[line];
	return c !== undefined && "asncbrf-".includes(c) ? (c as SpotlightReason) : undefined;
}

/** A line's heat in 0–1, or undefined when Spotlight never scored it. */
function heatAt(heat: string, line: number): number | undefined {
	const c = heat.charCodeAt(line);
	return c >= 48 && c <= 57 ? (c - 48) / 9 : undefined;
}

/**
 * A line's tone: why it was shown (`accent` score, `neutral` structure, `user`
 * named, `info` context); a hidden line `error` when it scored hot, else
 * `muted`; none without a reason.
 */
function lineTone(original: SpotlightOriginal, line: number): TspTone | undefined {
	const reason = reasonAt(original, line);
	if (reason === undefined || reason === "-") return undefined;
	const shown = SHOWN[reason];
	if (shown) return shown;
	const c = original.heat.charCodeAt(line);
	return c >= 48 + HOT_DIGIT && c <= 57 ? "error" : "muted";
}

/** The hover card: the heat as bars (each its lines' hottest, toned by their most notable reason), then the counts. */
function heatCard(original: SpotlightOriginal, heldBack: boolean): TspPropNode {
	const lines = original.heat.length;
	const bars = Math.min(CARD_BARS, lines);
	const series: { value: number; tone?: TspTone }[] = [];
	for (let bar = 0; bar < bars; bar++) {
		let value = 0;
		let best = BAR_TONES.length;
		for (let line = Math.floor((bar * lines) / bars); line < Math.floor(((bar + 1) * lines) / bars); line++) {
			value = Math.max(value, heatAt(original.heat, line) ?? 0);
			const tone = lineTone(original, line);
			if (tone !== undefined) best = Math.min(best, BAR_TONES.indexOf(tone));
		}
		series.push(best < BAR_TONES.length ? { value, tone: BAR_TONES[best] } : { value });
	}
	let scored = 0;
	let hot = 0;
	for (let line = 0; line < (original.why?.length ?? 0); line++) {
		if (reasonAt(original, line) === "a") scored++;
		else if (lineTone(original, line) === "error") hot++;
	}
	const kept = original.kept.reduce((sum, [from, to]) => sum + to - from + 1, 0);
	const count = (n: number): string => n.toLocaleString("en-US");
	const facts = [`${heldBack ? "would keep" : "kept"} ${count(kept)} of ${count(original.lines)} lines`];
	if (scored > 0) facts.push(`${count(scored)} by score`);
	if (hot > 0) facts.push(`${count(hot)} cut though hot`);
	return {
		k: "col",
		p: { gap: "xs" },
		c: [
			{ k: "chart", p: { kind: "bars", size: "sm", min: 0, max: 1, series } },
			{ k: "text", p: { spans: [{ t: facts.join(" · "), s: "muted" }] } },
		],
	};
}

/** Tokens saved against the plain result (negative: it cost more). */
function savingOf(spotlight: SpotlightDetails): number {
	return spotlight.plainTokens === undefined ? spotlight.savedTokens : spotlight.plainTokens - spotlight.outTokens;
}

/** Whether shaping was held back (held out, or kept whole for editing): the model saw the original. */
function heldBackOf(spotlight: SpotlightDetails): boolean {
	return spotlight.holdout === true || spotlight.gated === true;
}

/** One result's outcome in words (`saved 1.2K toks`, `held out · would save 300 toks`, …). */
export function spotlightOutcome(spotlight: SpotlightDetails): string {
	const saving = savingOf(spotlight);
	if (heldBackOf(spotlight)) {
		const why = spotlight.gated ? "kept whole for editing" : "held out";
		return `${why} · would save ${formatNumber(Math.max(0, saving))} toks`;
	}
	return saving > 0 ? `saved ${formatNumber(saving)} toks` : `reshaped, +${formatNumber(-saving)} toks`;
}

/** The star of `saved` tokens: a shooting star past {@link SHOOTING_STAR_TOKENS}. */
function starSpan(saved: number): TspSpan {
	return { t: saved > SHOOTING_STAR_TOKENS ? SHOOTING_STAR : STAR, s: "icon", fx: "pulse" };
}

/**
 * The accessible name of an applied notice: its words with the exact count. Tern adds a run's notes up from it, so
 * its total does not drift from the chooser's by the notes' rounding.
 */
function exactAria(net: number): string {
	const count = Math.abs(net).toLocaleString("en-US");
	return net > 0 ? `spotlight: saved ${count} toks` : `spotlight: reshaped, +${count} toks`;
}

/** The notice line. */
function noticeSpans(spotlight: SpotlightDetails): TspSpan[] {
	const words: TspSpan = { t: `spotlight: ${spotlightOutcome(spotlight)}` };
	return heldBackOf(spotlight) ? [words] : [starSpan(savingOf(spotlight)), words];
}

/** The wire key of the transcript's `n`th notice: its own, as several calls may share an id. */
export function spotlightKey(n: number): string {
	return `spotlight:${n}`;
}

/** What a notice offers for the whole work run it belongs to. */
export interface SpotlightRunProps {
	/** Whether the notice has an original left to open from its run's total. */
	readonly inRun?: Reactive<boolean>;
	/** Open the results of the run whose notices have `keys`, in order. */
	readonly onRun?: (keys: readonly string[]) => void;
}

/** A notice's `actions` and their handler: `open` its own results, and its run's. */
function noticeActions(open: (() => void) | undefined, props: SpotlightRunProps) {
	return {
		actions: (): TspCommonProps["actions"] => {
			const run = props.onRun !== undefined && read(props.inRun) === true;
			if (!open && !run) return undefined;
			return { ...(open ? { click: SPOTLIGHT_ACT } : {}), ...(run ? { run: SPOTLIGHT_RUN_ACT } : {}) };
		},
		onAction: (act: string, event: { readonly value?: string }): void => {
			if (act === SPOTLIGHT_ACT) open?.();
			else if (act === SPOTLIGHT_RUN_ACT && event.value !== undefined) {
				const keys = tryParseJson(event.value);
				if (Array.isArray(keys)) props.onRun?.(keys.filter(key => typeof key === "string"));
			}
		},
	};
}

/** The notice of one shaped result. */
export function SpotlightNotice(
	props: SpotlightRunProps & {
		/** The notice's wire key ({@link spotlightKey}). */
		readonly noticeKey: string;
		readonly spotlight: SpotlightDetails;
		readonly hidden?: Reactive<boolean | undefined>;
		/** Open the result's Spotlight sheet: a notice with an original activates it (click, Enter). */
		readonly onOpen?: () => void;
	},
): JSXNode {
	const spotlight = props.spotlight;
	const heldBack = heldBackOf(spotlight);
	return (
		<text
			role="omp.tool.spotlight"
			propKey={props.noticeKey}
			tone={spotlight.original && !heldBack ? "accent" : "muted"}
			spans={noticeSpans(spotlight)}
			aria={heldBack ? undefined : exactAria(savingOf(spotlight))}
			hovercard={spotlight.original ? heatCard(spotlight.original, heldBack) : undefined}
			hidden={() => (read(props.hidden) ? true : undefined)}
			{...noticeActions(spotlight.original && props.onOpen, props)}
		/>
	);
}

/** One shaped read: its call, how its group names it, its trace and the text the model saw. */
export interface SpotlightGroupItem {
	readonly toolCallId: string;
	readonly label: string;
	readonly spotlight: SpotlightDetails;
	readonly reduced: string;
}

/** Where activating a Spotlight indicator goes. */
export interface SpotlightOpeners {
	/** Open one result's Spotlight sheet. */
	readonly onOpen?: (spotlight: SpotlightDetails, reduced: string) => void;
	/** Choose among several results with an original, then open the chosen one's sheet. */
	readonly onChoose?: (items: readonly SpotlightGroupItem[]) => void;
}

/** A tool result as a Spotlight item when shaping cut it (it carries an original) or held it back; else undefined. */
export function spotlightItem(
	toolCallId: string,
	label: string,
	result: { readonly content: readonly { readonly text?: string }[]; readonly details?: unknown },
): SpotlightGroupItem | undefined {
	const spotlight = spotlightDetails(result.details);
	if (!spotlight || !(spotlight.original || heldBackOf(spotlight))) return undefined;
	return { toolCallId, label, spotlight, reduced: result.content.map(part => part.text ?? "").join("") };
}

/**
 * The totals of shaped `items`: the applied ones' net savings (negative when reshaping cost more than it saved)
 * apart from what the held-back ones would save.
 */
function totalsOf(items: readonly SpotlightGroupItem[]): {
	readonly applied: number;
	readonly held: number;
	readonly net: number;
	readonly wouldSave: number;
} {
	let applied = 0;
	let held = 0;
	let net = 0;
	let wouldSave = 0;
	for (const { spotlight } of items) {
		const saving = savingOf(spotlight);
		if (heldBackOf(spotlight)) {
			held++;
			wouldSave += Math.max(0, saving);
		} else {
			applied++;
			net += saving;
		}
	}
	return { applied, held, net, wouldSave };
}

/** What activating shaped `items` does: open the only one with an original, or choose among several; none: nothing. */
function openerOf(items: readonly SpotlightGroupItem[], openers: SpotlightOpeners): (() => void) | undefined {
	const openable = items.filter(item => item.spotlight.original !== undefined);
	const only = openable.length === 1 ? openable[0] : undefined;
	if (only) return openers.onOpen && (() => openers.onOpen?.(only.spotlight, only.reduced));
	return openable.length > 1 && openers.onChoose ? () => openers.onChoose?.(openable) : undefined;
}

/**
 * The compact indicator: the star and the applied net savings (`★ 1.2K`, `★ +40` when reshaping cost more than it
 * saved), then what held-back results would save, muted (`300 held`). One line, no unit: the hover card carries the
 * words.
 */
function compactSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const { applied, held, net, wouldSave } = totalsOf(items);
	const spans: TspSpan[] = [];
	if (applied > 0) spans.push(starSpan(net), { t: net > 0 ? ` ${formatNumber(net)}` : ` +${formatNumber(-net)}` });
	if (held > 0) spans.push({ t: `${applied > 0 ? " · " : ""}${formatNumber(wouldSave)} held`, s: "muted" });
	return spans;
}

/** Applied results' net savings in words (`saved 1.2K toks`, `reshaped, +40 toks`). */
function netOutcome(net: number): string {
	return net > 0 ? `saved ${formatNumber(net)} toks` : `reshaped, +${formatNumber(-net)} toks`;
}

/**
 * The grouped notice line: exactly one amount, the applied results' net savings, in a single notice's words
 * (`spotlight: saved 1.2K toks`, or `spotlight: reshaped, +40 toks` when they cost more than they saved). Held back
 * only, no amount at all (`spotlight: held out`): the host totals the numbers it reads off the line, and held-back
 * files saved nothing. What they would save stays in the hover card and the files' marks.
 */
function groupSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const { applied, net } = totalsOf(items);
	if (applied === 0) {
		const why = items.every(item => item.spotlight.gated) ? "kept whole for editing" : "held out";
		return [{ t: `spotlight: ${why}` }];
	}
	return [starSpan(net), { t: `spotlight: ${netOutcome(net)}` }];
}

/**
 * What a run's chooser says over its list, so the results add up to the total clicked: all its applied results' net
 * savings, what its held-back ones would save, and the share of the `unlisted` ones, which have no original left.
 */
export function spotlightRunSummary(
	items: readonly SpotlightGroupItem[],
	unlisted: readonly SpotlightGroupItem[],
): string {
	const { applied, held, net, wouldSave } = totalsOf(items);
	const parts: string[] = [];
	if (applied > 0) parts.push(`${netOutcome(net)} in all`);
	if (held > 0) parts.push(`${held.toLocaleString("en-US")} held back, would save ${formatNumber(wouldSave)} toks`);
	if (unlisted.length > 0) {
		const lost = totalsOf(unlisted);
		const share = lost.applied > 0 ? ` (${netOutcome(lost.net)})` : "";
		parts.push(`${unlisted.length.toLocaleString("en-US")} not listed, original gone${share}`);
	}
	return parts.join(" · ");
}

/** The hover card's totals: the notice's words, then what the held-back files would save. */
function totalSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const { held, wouldSave } = totalsOf(items);
	const spans = groupSpans(items);
	if (held > 0) {
		const files = `${held.toLocaleString("en-US")} ${held === 1 ? "file" : "files"}`;
		spans.push({ t: ` · ${files} held back, would save ${formatNumber(wouldSave)} toks`, s: "muted" });
	}
	return spans;
}

/** The indicator's hover card: one result's outcome over its heat chart, or the totals over each file's outcome. */
function indicatorCard(items: readonly SpotlightGroupItem[]): TspPropNode {
	const only = items.length === 1 ? items[0] : undefined;
	if (only) {
		const words: TspPropNode = { k: "text", p: { spans: [{ t: `spotlight: ${spotlightOutcome(only.spotlight)}` }] } };
		const original = only.spotlight.original;
		return original
			? { k: "col", p: { gap: "xs" }, c: [words, heatCard(original, heldBackOf(only.spotlight))] }
			: words;
	}
	return {
		k: "col",
		p: { gap: "xs" },
		c: [
			{ k: "text", p: { spans: totalSpans(items) } },
			...items.map((item): TspPropNode => ({
				k: "text",
				p: { spans: [{ t: item.label }, { t: ` · ${spotlightOutcome(item.spotlight)}`, s: "muted" }] },
			})),
		],
	};
}

/**
 * The one notice of a read group's shaped results (none: nothing). One result draws its own
 * {@link SpotlightNotice}; several share one line, carrying only the applied net savings (none when
 * every result was held back), what held-back ones would save in its hover card beside each file's outcome.
 * Activating it opens the only result with an original through `onOpen`, or hands several to `onChoose`.
 */
export function GroupedSpotlightNotice(
	props: SpotlightOpeners &
		SpotlightRunProps & {
			/** The notice's wire key ({@link spotlightKey}). */
			readonly noticeKey: string;
			readonly items: readonly SpotlightGroupItem[];
			readonly hidden?: Reactive<boolean | undefined>;
		},
): JSXNode {
	const first = props.items[0];
	if (!first) return undefined;
	const open = openerOf(props.items, props);
	if (props.items.length === 1)
		return (
			<SpotlightNotice
				noticeKey={props.noticeKey}
				spotlight={first.spotlight}
				hidden={props.hidden}
				onOpen={open}
				inRun={props.inRun}
				onRun={props.onRun}
			/>
		);
	const applied = props.items.some(item => !heldBackOf(item.spotlight));
	return (
		<text
			role="omp.tool.spotlight"
			propKey={props.noticeKey}
			tone={applied ? "accent" : "muted"}
			spans={groupSpans(props.items)}
			aria={applied ? exactAria(totalsOf(props.items).net) : undefined}
			hovercard={indicatorCard(props.items)}
			hidden={() => (read(props.hidden) ? true : undefined)}
			{...noticeActions(open, props)}
		/>
	);
}

/**
 * The compact Spotlight indicator inline in a file's row (role `omp.tool.spotlight.mark`, not a notice): the star
 * and totals of the row's shaped results, its hover card their outcome, a click opening the only one with an
 * original or choosing among several. None shaped: nothing.
 */
export function SpotlightMark(props: SpotlightOpeners & { readonly items: readonly SpotlightGroupItem[] }): JSXNode {
	if (props.items.length === 0) return undefined;
	const open = openerOf(props.items, props);
	return (
		<text
			role="omp.tool.spotlight.mark"
			spans={compactSpans(props.items)}
			lines={1}
			wrap="none"
			shrink={0}
			hovercard={indicatorCard(props.items)}
			actions={open ? { click: SPOTLIGHT_ACT } : undefined}
			onAction={act => {
				if (act === SPOTLIGHT_ACT) open?.();
			}}
		/>
	);
}
