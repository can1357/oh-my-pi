/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight notice under a shaped tool result: one native line (role
 * `omp.tool.spotlight`, key `spotlight:<toolCallId>`) saying what shaping
 * saved, with a hover card charting the original's heat. Muted for a cut
 * that was held back (held out, or kept whole for editing) or carries no
 * original, accent with a pulsing star for an applied one. The terminal
 * shows nothing.
 *
 * A read group draws one notice for all its shaped reads
 * ({@link GroupedSpotlightNotice}) and, natively, a compact mark on each
 * shaped read's row ({@link SpotlightMark}) opening that read's own sheet.
 */
import { formatNumber } from "@oh-my-pi/pi-utils";
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import type { TspPropNode, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import {
	type SpotlightDetails,
	type SpotlightOriginal,
	type SpotlightReason,
	spotlightDetails,
} from "../../../tools/details/spotlight";

/** The notice's action: open the result's Spotlight sheet. */
const SPOTLIGHT_ACT = "spotlight";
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

/** The notice line. */
function noticeSpans(spotlight: SpotlightDetails): TspSpan[] {
	const words: TspSpan = { t: `spotlight: ${spotlightOutcome(spotlight)}` };
	return heldBackOf(spotlight) ? [words] : [starSpan(savingOf(spotlight)), words];
}

/** The notice of one shaped result. */
export function SpotlightNotice(props: {
	readonly toolCallId: string;
	readonly spotlight: SpotlightDetails;
	readonly hidden?: Reactive<boolean | undefined>;
	/** Open the result's Spotlight sheet: a notice with an original activates it (click, Enter). */
	readonly onOpen?: () => void;
}): JSXNode {
	const spotlight = props.spotlight;
	const heldBack = heldBackOf(spotlight);
	return (
		<text
			role="omp.tool.spotlight"
			propKey={`spotlight:${props.toolCallId}`}
			tone={spotlight.original && !heldBack ? "accent" : "muted"}
			spans={noticeSpans(spotlight)}
			hovercard={spotlight.original ? heatCard(spotlight.original, heldBack) : undefined}
			hidden={() => (read(props.hidden) ? true : undefined)}
			actions={spotlight.original && props.onOpen ? { click: SPOTLIGHT_ACT } : undefined}
			onAction={act => {
				if (act === SPOTLIGHT_ACT) props.onOpen?.();
			}}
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
 * The totals of shaped `items`: the applied ones' savings (and net, negative when they cost more) apart from
 * what the held-back ones would save.
 */
function totalsOf(items: readonly SpotlightGroupItem[]): {
	readonly applied: number;
	readonly held: number;
	readonly saved: number;
	readonly net: number;
	readonly wouldSave: number;
} {
	let applied = 0;
	let held = 0;
	let saved = 0;
	let net = 0;
	let wouldSave = 0;
	for (const { spotlight } of items) {
		const saving = savingOf(spotlight);
		if (heldBackOf(spotlight)) {
			held++;
			wouldSave += Math.max(0, saving);
		} else {
			applied++;
			if (spotlight.original) saved += Math.max(0, saving);
			net += saving;
		}
	}
	return { applied, held, saved, net, wouldSave };
}

/** What activating shaped `items` does: open the only one with an original, or choose among several; none: nothing. */
function openerOf(items: readonly SpotlightGroupItem[], openers: SpotlightOpeners): (() => void) | undefined {
	const openable = items.filter(item => item.spotlight.original !== undefined);
	const only = openable.length === 1 ? openable[0] : undefined;
	if (only) return openers.onOpen && (() => openers.onOpen?.(only.spotlight, only.reduced));
	return openable.length > 1 && openers.onChoose ? () => openers.onChoose?.(openable) : undefined;
}

/**
 * The compact indicator: the star and the applied savings (`★ 1.2K`, `★ +40` when reshaping cost more), then
 * what held-back results would save, muted (`300 held`). One line, no unit: the hover card carries the words.
 */
function compactSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const { applied, held, saved, net, wouldSave } = totalsOf(items);
	const spans: TspSpan[] = [];
	if (applied > 0) {
		spans.push(starSpan(saved), { t: saved > 0 || net >= 0 ? ` ${formatNumber(saved)}` : ` +${formatNumber(-net)}` });
	}
	if (held > 0) spans.push({ t: `${applied > 0 ? " · " : ""}${formatNumber(wouldSave)} held`, s: "muted" });
	return spans;
}

/**
 * The grouped notice line: exactly one amount, the applied savings, in a single notice's words
 * (`spotlight: saved 1.2K toks`). Held back only, no amount at all (`spotlight: held out`): the host totals the
 * numbers it reads off the line, and held-back files saved nothing. What they would save stays in the hover card
 * and the files' marks.
 */
function groupSpans(items: readonly SpotlightGroupItem[]): TspSpan[] {
	const { applied, saved, net } = totalsOf(items);
	if (applied === 0) {
		const why = items.every(item => item.spotlight.gated) ? "kept whole for editing" : "held out";
		return [{ t: `spotlight: ${why}` }];
	}
	const outcome =
		saved > 0 || net >= 0 ? `saved ${formatNumber(saved)} toks` : `reshaped, +${formatNumber(-net)} toks`;
	return [starSpan(saved), { t: `spotlight: ${outcome}` }];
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
 * {@link SpotlightNotice}; several share one line keyed by the first, carrying only the applied savings (none when
 * every result was held back), what held-back ones would save in its hover card beside each file's outcome.
 * Activating it opens the only result with an original through `onOpen`, or hands several to `onChoose`.
 */
export function GroupedSpotlightNotice(
	props: SpotlightOpeners & {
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
				toolCallId={first.toolCallId}
				spotlight={first.spotlight}
				hidden={props.hidden}
				onOpen={open}
			/>
		);
	const applied = props.items.some(item => !heldBackOf(item.spotlight));
	return (
		<text
			role="omp.tool.spotlight"
			propKey={`spotlight:${first.toolCallId}`}
			tone={applied ? "accent" : "muted"}
			spans={groupSpans(props.items)}
			hovercard={indicatorCard(props.items)}
			hidden={() => (read(props.hidden) ? true : undefined)}
			actions={open ? { click: SPOTLIGHT_ACT } : undefined}
			onAction={act => {
				if (act === SPOTLIGHT_ACT) open?.();
			}}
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
