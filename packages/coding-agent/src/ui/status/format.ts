/**
 * Formatting shared by the status line and the footer: context usage levels,
 * billing summaries, the displayed working directory.
 */
import * as os from "node:os";
import * as path from "node:path";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import { formatNumber, normalizePremiumRequests, stripWindowsExtendedLengthPathPrefix } from "@oh-my-pi/pi-utils";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { shortenPath } from "../../utils/render-utils";
import { type AiuTotals, formatAiuCredits } from "../../session/aiu-billing";
import type { SessionSpend } from "../../session/session-entries";
import type { StatusContext } from "./facts";

/** How full the context window reads. */
export type ContextLevel = "normal" | "warning" | "purple" | "error";

/** Level thresholds: a level starts at its percent or its token count, whichever comes first. */
const CONTEXT_LEVELS: readonly { level: ContextLevel; percent: number; tokens: number }[] = [
	{ level: "error", percent: 90, tokens: 500_000 },
	{ level: "purple", percent: 70, tokens: 270_000 },
	{ level: "warning", percent: 50, tokens: 150_000 },
];

export function contextLevel(percent: number, window: number): ContextLevel {
	if (!Number.isFinite(percent) || percent <= 0) return "normal";
	for (const { level, percent: atPercent, tokens } of CONTEXT_LEVELS) {
		const start = Number.isFinite(window) && window > 0 ? Math.min(atPercent, (tokens / window) * 100) : atPercent;
		if (percent >= start) return level;
	}
	return "normal";
}

/** Theme color of a context level. */
export function contextColor(level: ContextLevel): string {
	switch (level) {
		case "error":
			return "error";
		case "purple":
			return "thinkingHigh";
		case "warning":
			return "warning";
		default:
			return "statusLineContext";
	}
}

/** Chrome tone of a context level; undefined while normal. */
export function contextTone(level: ContextLevel): TspTone | undefined {
	if (level === "error") return "error";
	return level === "normal" ? undefined : "warning";
}

/** `25.0%/200K`; `<tokens>/?` when the window is unknown (`?` percent while usage is unknown). */
export function formatContextUsage(percent: number | null, window: number, tokens: number): string {
	if (!Number.isFinite(window) || window <= 0) return `${formatNumber(tokens)}/?`;
	return `${percent === null ? "?" : `${percent.toFixed(1)}%`}/${formatNumber(window)}`;
}

/** ` ×2` after the context window (`1M ×2`): the active branch was compacted twice; empty before the first. */
export function compactionMark(context: StatusContext): string {
	return context.compactions ? ` ×${context.compactions}` : "";
}

/** What a billing summary covers. */
export interface Billing {
	readonly cost: number;
	readonly usingSubscription: boolean;
	readonly premiumRequests: number;
	/** Decimals of the amounts (status line 2, footer 3). */
	readonly digits: number;
	readonly pricingPeriod?: "peak" | "off-peak";
	/** Subagent-tree spend, shown `(+…)` after the session's own. */
	readonly subagentCost?: number;
	readonly advisor?: { readonly cost: number; readonly usingSubscription: boolean };
	/** Server-reported AI credits of the session and its tree, a separate meter from `cost`; `+` marks a lower bound. */
	readonly aiu?: AiuTotals;
	/** What the session held when it was forked, shown `[…]` after the spend since. */
	readonly forkBaseline?: SessionSpend;
}

/**
 * `$0.42`, `$1.234 ★ 3`, `S1.20 (+0.30) 4.56+ cr`, `(sub)`…: the session's spend with
 * its unit printed once, subagent spend, the pricing period, premium requests,
 * AI credits and advisor spend. Undefined when there is nothing to bill.
 */
export function billingSummary(billing: Billing, symbols: SymbolSet): string | undefined {
	const premium = normalizePremiumRequests(billing.premiumRequests);
	const advisorCost = billing.advisor?.cost ?? 0;
	const subagentCost = billing.subagentCost ?? 0;
	if (
		!billing.cost &&
		!subagentCost &&
		!advisorCost &&
		!billing.usingSubscription &&
		!premium &&
		!billing.aiu &&
		!billing.pricingPeriod &&
		!billing.forkBaseline
	) {
		return undefined;
	}
	const parts: string[] = [];
	const subscription = symbols.icon("subscription");
	const subscriptionUnit = symbols.preset === "nerd" && subscription ? `${subscription} ` : "S";
	let shown: boolean | undefined;
	const unit = billing.usingSubscription ? subscriptionUnit : "$";
	if (billing.cost || billing.pricingPeriod || subagentCost || billing.forkBaseline) {
		parts.push(`${unit}${billing.cost.toFixed(billing.digits)}`);
		shown = billing.usingSubscription;
	} else if (billing.usingSubscription) {
		parts.push(subscription || "(sub)");
		shown = true;
	}
	if (subagentCost) parts.push(`(+${subagentCost.toFixed(billing.digits)})`);
	if (billing.pricingPeriod) parts.push(billing.pricingPeriod === "peak" ? "↑" : "↓");
	if (premium) parts.push(`★ ${formatNumber(premium)}`);
	if (billing.aiu) parts.push(`${formatAiuCredits(billing.aiu, billing.digits)} cr`);
	const before = billing.forkBaseline;
	if (before) {
		const held = before.own + before.subagents;
		const inner = [
			held ? `${unit}${held.toFixed(billing.digits)}` : "",
			before.aiu ? `${formatAiuCredits(before.aiu, billing.digits)} cr` : "",
		].filter(Boolean);
		if (inner.length > 0) parts.push(`[${inner.join(" ")}]`);
	}
	if (advisorCost && billing.advisor) {
		const usingSubscription = billing.advisor.usingSubscription;
		const unit = shown === usingSubscription ? "" : usingSubscription ? subscriptionUnit : "$";
		const amount = `${unit}${advisorCost.toFixed(billing.digits)}`;
		const advisor = symbols.icon("advisor") || "(adv)";
		const labelled = advisor === "(adv)" ? `${amount} ${advisor}` : `${advisor} ${amount}`;
		parts.push(parts.length > 0 ? `+ ${labelled}` : labelled);
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

function within(root: string, dir: string): string | null {
	if (dir === root) return "";
	const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
	return dir.startsWith(prefix) ? dir.slice(prefix.length) : null;
}

/**
 * Collapse one directory component: leading dots are kept (`..` stays `..`, `..cache` becomes `..c`, `.` stays `.`),
 * then the first grapheme of the remainder.
 */
function collapseSegment(segment: string): string {
	const firstGrapheme = (text: string): string => segmentGraphemes(text).containing(0)?.segment ?? text;
	if (segment === "~" || /^[A-Za-z]:$/.test(segment)) return segment;
	let dots = 0;
	while (segment.charCodeAt(dots) === 46 /* . */) dots++;
	if (dots === 0) return firstGrapheme(segment);
	if (dots === segment.length) return segment;
	return segment.slice(0, dots) + firstGrapheme(segment.slice(dots));
}

/**
 * Collapse every directory component but the last to its first grapheme: a fish-style `~/p/s/torchtitan`.
 * The leaf, a leading `~`, drive letters (`C:`), the UNC server and share, and leading dot runs keep their spelling.
 * Extended-length prefixes (`\\?\`, `\\?\UNC\`) are normalized first so the UNC server and share survive collapsing.
 * `\\` is a separator only in a Windows-shaped path (drive letter, UNC root, or `style: "windows"`); on POSIX it is an ordinary filename character.
 * `style` overrides the flavor inferred from `text`; pass it for prefix-stripped Windows paths so they keep their separator after collapsing.
 * POSIX style never treats `x:` as a drive or `\\` as a root, so `a:project` and `\\leaf` stay one component.
 * Separators render as `\\` for Windows-shaped paths and `/` otherwise.
 */
export function collapsePathSegments(text: string, style?: "windows" | "posix"): string {
	const source = style === "posix" ? text : stripWindowsExtendedLengthPathPrefix(text, "win32");
	const unc = style === "posix" ? undefined : /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.exec(source)?.[0];
	const drive = style === "posix" || unc ? undefined : /^[A-Za-z]:(?=[\\/]|$)/.exec(source)?.[0];
	const windows = style ? style === "windows" : unc !== undefined || drive !== undefined;
	const separator = windows ? "\\" : "/";
	const rooted = source.startsWith("/") || (windows && source.startsWith("\\"));
	const anchored = unc ?? drive;
	const prefix = unc ? `${unc}${separator}` : drive ? `${drive}${separator}` : rooted ? separator : "";
	const body = source
		.slice((anchored?.length ?? 0) + (anchored === undefined && rooted ? 1 : 0))
		.split(windows ? /[\\/]+/ : /\/+/)
		.filter(segment => segment.length > 0);
	if (body.length === 0) return source;
	const collapsed = body.map((segment, index) => (index === body.length - 1 ? segment : collapseSegment(segment)));
	return prefix + collapsed.join(separator);
}

/** Directories whose children are throwaway (shown with the scratch icon, relative to the root). */
function scratchRoots(home: string): string[] {
	const roots = [os.tmpdir(), path.join(home, "tmp"), "/tmp", "/var/tmp"];
	if (process.platform === "darwin") roots.push("/private/tmp", "/private/var/tmp");
	return roots.map(root => path.resolve(root));
}

/**
 * The working directory as the path segment shows it: relative to a scratch
 * root (flagged `scratch`) or to a project root (`~/Projects`, `~/repos`,
 * `/work`) when `strip`, then `~`-shortened when `abbreviate`, then fish-style collapsed when `collapse`.
 */
export function displayCwd(
	cwd: string,
	options: { home?: string; strip: boolean; abbreviate: boolean; collapse?: boolean },
): { text: string; scratch: boolean } {
	const home = options.home ?? os.homedir();
	const dir = path.resolve(cwd);
	let text = cwd;
	let scratch = false;
	if (options.strip) {
		for (const root of scratchRoots(home)) {
			const relative = within(root, dir);
			if (relative !== null) {
				scratch = true;
				text = relative || cwd;
				break;
			}
		}
		if (!scratch) {
			for (const root of [path.join(home, "Projects"), path.join(home, "repos"), "/work"]) {
				const relative = within(path.resolve(root), dir);
				if (relative) {
					text = relative;
					break;
				}
			}
		}
	}
	const shown = options.abbreviate ? shortenPath(text, home) : text;
	const windows = /^[A-Za-z]:[\\/]|^[\\/]{2}/.test(stripWindowsExtendedLengthPathPrefix(cwd, "win32"));
	return { text: options.collapse ? collapsePathSegments(shown, windows ? "windows" : "posix") : shown, scratch };
}

/** `text` kept to `max` characters from its end, led by `…` when cut. */
export function clampStart(text: string, max: number): string {
	return text.length <= max ? text : `…${text.slice(-Math.max(0, max - 1))}`;
}
