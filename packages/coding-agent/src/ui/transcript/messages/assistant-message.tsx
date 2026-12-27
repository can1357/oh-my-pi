/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The assistant's turn: a `col` (role `omp.assistant`) of the reply's blocks
 * in order, keyed by content index so streamed deltas reach a native terminal
 * as appends to the same node.
 *
 * - A `label` heads the turn as a badge in its tone (`/live`'s spoken reply).
 * - Text is `md`; the block being written carries `stream: true` until the
 *   reply settles. Relative links are handed to native terminals resolved
 *   (once the block closes). A settled reply's ```svg fences become rasters
 *   in a terminal; a native terminal keeps them in its Markdown and draws
 *   them itself.
 * - A standalone `<img>` / `<iframe>` line leaves the Markdown as an embed:
 *   in a terminal once the reply settles, in a native terminal as soon as
 *   its tag closes (so a picture streams in at the size it keeps). There,
 *   consecutive pictures share a `col` (role `omp.embeds`) Tern lays out
 *   side by side.
 * - A run of thinking items shares one collapsible `section`: "Thinking…" with a starburst,
 *   a ticking timer and tok/s while it streams, then "Thought for 12s"
 *   (folded unless thinking stays expanded). A presenter that answers the section
 *   can hide it or replace it with one row; no answer keeps this drawing.
 *   Hidden thinking shows only the live head.
 * - Images, then tool-result images, then the turn-ending error (an error
 *   card with the status chip and Retry / Copy error / Switch model, the
 *   abort label, or the recovered-retry note).
 * - While the reply shows no progress, the connection line follows its
 *   provider request (`request-line.tsx`); a settled reply whose request
 *   retried or stalled keeps a request note among its markers.
 * - Markers (served model, cache miss, request), the `↺ rewound` tag and the
 *   turn's usage line close the turn; the usage line's hover adds the
 *   request's first-token time, duration and request id.
 * - A reply that opens with an emoji reacts on the prompt before it: the
 *   emoji leaves the prose (`onReaction`).
 *
 * Terminal look: `omp.assistant` (`src/ui/styles/messages/assistant.ts`).
 */
import type { AssistantMessage, ImageContent, ThinkingContent } from "@oh-my-pi/pi-ai";
import type { TranscriptBlock, TranscriptPresentation } from "../../../extensibility/extensions/render-types";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import {
	computed,
	effect,
	For,
	Index,
	type JSXNode,
	nativeRendering,
	onCleanup,
	type Reactive,
	read,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { holdPartialTableRow, speculativeStreamingSource } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, formatNumber, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import type { RichTextTermChip } from "../../../atoms";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import {
	DEFAULT_USAGE_ITEMS,
	type TurnUsageSummary,
	type UsageItem,
} from "../../../modes/view-model/overlays/usage-row";
import type { CacheInvalidation } from "../../../session/transcript/cache-invalidation-marker";
import { chartFence, hasChartTable, lookupTableChart, splitTableCharts } from "../../../session/transcript/table-chart";
import { isSilentAbort } from "../../../session/transcript/messages";
import { splitReaction } from "../../../session/transcript/reaction";
import type { ServedModelMismatch } from "../../../session/transcript/served-model-marker";
import {
	canonicalizeMessage,
	formatThinkingForDisplay,
	hasDisplayableThinking,
} from "../../../session/transcript/thinking-display";
import {
	assistantShowsError,
	resolveAssistantErrorPresentation,
} from "../../../session/transcript/transcript-render-helpers";
import type { AssistantTextRenderer, AssistantThinkingRenderer } from "../../../extensibility/extensions/render-types";
import { extensionTheme, renderExtension } from "../../extensions/render-output";
import type { WireReferenceResolver } from "../../../atoms";
import { type EmbedHost, EmbedFigure, parseEmbed } from "../figures/embed";
import { figureSegments, holdPartialEmbed, mightHaveFigures, SvgFence } from "../figures/figure-markdown";
import type { FigureCell } from "../figures/svg";
import { ChartFigure } from "../figures/table-chart";
import "../../styles/figures/figure";
import { settledRevision } from "../../shell/transcript";
import { providerDisplayText, providerTextView } from "../provider-text";
import { ImageNode } from "./image";
import { ReadGallery } from "./read-gallery";
import { rewriteLinkDestinations } from "./links";
import { CacheMissMarker, ServedModelMarker } from "./markers";
import { RequestLine, RequestNote, requestDiagnostics, requestFacts, requestNote } from "./request-line";
import type { RequestTrace } from "../../../session/request-trace";
import { cardExpansion } from "../expansion";
import { turnHoldEntries } from "./turn-actions";
import type { FleetView } from "../../fleet/types";

/** Wrapped rows an error keeps while collapsed. */
export const ERROR_PREVIEW_ROWS = 8;

/** Media from one grouped read, whether it returned image bytes, a file path, or both. */
export interface ToolResultMedia {
	readonly images: readonly ImageContent[];
	readonly mediaPath?: string;
}

/** What an assistant block shows. Every field may be a signal the host moves. */
export interface AssistantMessageModel {
	/** The reply as last updated (undefined while nothing arrived). */
	readonly message: Reactive<AssistantMessage | undefined>;
	/** The displayed session's secret identities; archived/remote replies can mask anonymously. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** Session-bound lookup for `$$IMG1$$`/`$$VID1$$`/`$$ATT1$$`/`$$MDL1$$` references and hovercards. */
	readonly wireRefs?: () => WireReferenceResolver | undefined;
	/** The last update was a streaming delta (the reply is still being written). */
	readonly transient?: Reactive<boolean>;
	/** The block is settled: nothing streams any more. */
	readonly finalized?: Reactive<boolean>;
	/** Thinking hidden (Ctrl+T): only the live head shows. */
	readonly hideThinking?: Reactive<boolean>;
	/** Keep finished thinking expanded. */
	readonly expandThinking?: Reactive<boolean>;
	/**
	 * A transcript presenter's answer for one thinking section, when presenters are on.
	 * `undefined` (or no callback) keeps today's drawing. Asked while the reply is built,
	 * so a `refreshTranscript` of that id rebuilds it.
	 */
	readonly thinkingPresentation?: (block: Extract<TranscriptBlock, { type: "thinking" }>) => TranscriptPresentation;
	/**
	 * Watch this reply's thinking display for the life of the block. The host replays scrollback
	 * only when the serialized answer changes, the same way a tool card does.
	 */
	readonly watchThinking?: (answers: () => readonly unknown[]) => void;
	/** Elide fenced code in thinking. */
	readonly proseOnlyThinking?: boolean;
	/** Assistant and tool-result images (default true). */
	readonly showImages?: Reactive<boolean>;
	/** Lift accepted SVG code fences out of assistant Markdown. */
	readonly renderSvg?: Reactive<boolean>;
	/** Lift standalone HTML image and page embeds out of assistant Markdown. */
	readonly renderEmbeds?: Reactive<boolean>;
	/** Embed paths and the terminal's iframe capture, supplied by the interactive session. */
	readonly embedHost?: EmbedHost;
	/** Terminal cell when it draws pictures; undefined from the accessor means a text-only terminal. */
	readonly figureCell?: Reactive<FigureCell | undefined>;
	/** Rows a figure may take (a share of the terminal's); undefined: as tall as it draws. */
	readonly figureRows?: Reactive<number | undefined>;
	/** Tool-result images (default true). */
	readonly showToolResultImages?: Reactive<boolean>;
	/** Chart numeric tables when graphics are enabled (default false; a focused subagent's do not). */
	readonly tableCharts?: Reactive<boolean>;
	/** Media grouped reads produced, by tool call id. */
	readonly toolResultMedia?: Reactive<ReadonlyMap<string, ToolResultMedia>>;
	/** Session-resolved destinations of relative prose links. */
	readonly linkTargets?: Reactive<ReadonlyMap<string, string>>;
	/** Render a spoken transcript as accented, italic text, not Markdown. */
	readonly spoken?: boolean;
	/** Show the whole turn-ending error. */
	readonly errorExpanded?: Reactive<boolean>;
	/** The same error is pinned above the composer (the terminal then keeps only the expanded inline copy). */
	readonly errorPinned?: Reactive<boolean>;
	readonly cacheInvalidation?: Reactive<CacheInvalidation | undefined>;
	readonly servedModelMismatch?: Reactive<ServedModelMismatch | undefined>;
	readonly turnUsage?: Reactive<TurnUsageSummary | undefined>;
	/** Usage facts to draw ({@link turnUsage}'s `turn.*` ones); the turn defaults. The copy action stays either way. */
	readonly usageItems?: Reactive<ReadonlySet<UsageItem>>;
	/** The provider request the reply streams from, while the connection line follows it. */
	readonly request?: Reactive<RequestTrace | undefined>;
	/** Show the connection line's details (the transcript-wide expand). */
	readonly requestExpanded?: Reactive<boolean>;
	/** Wait (ms) before the connection line shows (`display.requestStatusDelaySeconds`); undefined: a minute. */
	readonly requestDelayMs?: Reactive<number>;
	/** A TTSR rule rewound this partial answer. */
	readonly rewound?: Reactive<boolean>;
	/** Whether a host handles transcript actions (controls are only shown when one does). */
	readonly actions?: Reactive<boolean>;
	/** Live thinking speed (tok/s); shown from 0.05 up. */
	readonly thinkingRate?: Reactive<number>;
	/** Clock for thinking durations (ms; default `performance.now`). */
	readonly now?: () => number;
	/** The emoji the reply opens with (undefined when it opens with none). */
	readonly onReaction?: (emoji: string | undefined) => void;
	/** The reply's opening emoji is a reaction (default true); false keeps it in the prose (a later reply, nothing to react on). */
	readonly reacts?: boolean;
	/** `retry`, `copy-error`, `switch-model`, `copy-answer` and turn hold-menu actions. */
	readonly onAction?: (act: string, copyText?: string) => void;
	/** Extension text renderers: display-only transforms of each text block's Markdown, in order. */
	readonly textRenderers?: Reactive<readonly AssistantTextRenderer[]>;
	/** Extension thinking renderers: drawn under each shown thinking block, in order. */
	readonly thinkingRenderers?: Reactive<readonly AssistantThinkingRenderer[]>;
	/** Index in the full reply of this segment's first block (a segment drawn after a tool call). */
	readonly contentOffset?: number;
	/** The session's fleet: `agent://<id>` / `proc://<id>` references in the prose are live chips (`md` marks). */
	readonly fleet?: FleetView;
}

/** Renderers that threw once: reported once, then their input is drawn. */
const failedTextRenderers = new WeakSet<AssistantTextRenderer>();

/**
 * `text` through the extension text renderers (`message` is a deep copy: renderers are
 * display-only); a renderer that throws or returns nothing leaves its input.
 */
/** Text part `contentIndex` of `message` as the extensions' text renderers draw it (in order). */
export function renderAssistantText(
	renderers: readonly AssistantTextRenderer[],
	message: AssistantMessage,
	contentIndex: number,
	text: string,
	streaming: boolean,
): string {
	let out = text;
	for (const renderer of renderers) {
		try {
			const rendered = renderer({ message, contentIndex, text: out, streaming });
			if (typeof rendered === "string") out = rendered;
		} catch (error) {
			if (failedTextRenderers.has(renderer)) continue;
			failedTextRenderers.add(renderer);
			logger.warn("Assistant text renderer failed; drawing its input", { error: String(error) });
		}
	}
	return out;
}

/** One rendered part of the reply, by slot (its node key). */
type Part =
	| {
			kind: "text";
			source: string;
			native: string;
			stream: boolean;
			deferFigures?: boolean;
			links?: ReadonlyMap<string, string>;
			marks?: readonly TspSpan[];
			termChips?: readonly RichTextTermChip[];
	  }
	| { kind: "spoken"; text: string }
	| { kind: "chart"; source: string | Promise<void> }
	| { kind: "svg"; source: string }
	| { kind: "embed"; html: string }
	/** Consecutive `<img>` embeds a native terminal lays out side by side. */
	| { kind: "embeds"; html: readonly string[] }
	| { kind: "thinkingStatus"; start: number; tokens: number }
	| {
			kind: "thinking";
			text: string;
			marks?: readonly TspSpan[];
			termChips?: readonly RichTextTermChip[];
			live: boolean;
			stream: boolean;
			collapsed: boolean;
			tokens: number;
			/** When the thought was first seen streaming (clock ms): its live timer's origin. */
			start?: number;
			/**
			 * How long the thought ran (ms): the stream's stamp on the block, which a replay keeps,
			 * else the span it was seen streaming here; unset when neither knows.
			 */
			took?: number;
			/**
			 * A presenter's one-line label, when it asked for `compact`. The terminal draws this
			 * instead of the body while the section is folded; Tern uses it as the section head.
			 * Spans keep their styles. A plain string is muted.
			 */
			label?: readonly TspSpan[];
			spaceAfter: boolean;
	  }
	| {
			kind: "thinkingExtension";
			/** The thinking block's index in the full reply, and among the reply's thinking blocks. */
			contentIndex: number;
			thinkingIndex: number;
			text: string;
	  }
	| { kind: "image"; image: ImageContent; tool: boolean; path?: string }
	| { kind: "reads"; media: ReadonlyMap<string, ToolResultMedia> }
	| { kind: "error"; error: ErrorPart };

/** The turn-ending error part. */
type ErrorPart =
	| { kind: "abort"; text: string }
	| {
			kind: "failed";
			code?: string;
			text: string;
			preview: string;
			actions: boolean;
			termHidden: boolean;
			/** Rows the message keeps while collapsed. */
			lines?: number;
	  }
	| { kind: "recovered"; attempt: number; body: string; note: string };

interface ThinkingClock {
	start: number;
	end?: number;
	tokens: number;
}

type ThinkingPart = Extract<Part, { kind: "thinking" }>;

/** Display-only: each provider item keeps its own timing, signature and extension context. */
interface ThinkingRun {
	first: number;
	last: number;
	text: string;
	took?: number;
	start?: number;
	tokens: number;
	extensions?: Extract<Part, { kind: "thinkingExtension" }>[];
}

function hasVisibleText(content: AssistantMessage["content"][number]): boolean {
	return content.type === "text" && canonicalizeMessage(content.text) !== "";
}

function thinkingText(block: ThinkingContent & { rawThinking?: string }, proseOnly: boolean): string | undefined {
	// The streaming reveal already folded the displayed prefix. Don't strip its fences a second time.
	const raw = block.rawThinking;
	const text = raw === undefined ? formatThinkingForDisplay(block.thinking, proseOnly) : block.thinking;
	return hasDisplayableThinking(raw ?? block.thinking, text) ? text.trim() : undefined;
}

/** Index of the thinking block being produced right now, if the tail of an unsettled reply is thinking. */
export function thinkingTail(message: AssistantMessage): number | undefined {
	let tail: "text" | "thinking" | undefined;
	let index = -1;
	for (let i = 0; i < message.content.length; i++) {
		const content = message.content[i]!;
		if (content.type === "toolCall") return undefined;
		if (hasVisibleText(content)) {
			tail = "text";
			index = i;
		} else if (content.type === "thinking" && canonicalizeMessage(content.thinking)) {
			tail = "thinking";
			index = i;
		}
	}
	return tail === "thinking" ? index : undefined;
}

/** `500 upstream overloaded` → chip `500`; a line the next one repeats with more detail is dropped. */
function errorParts(text: string): { code?: string; detail: string } {
	const lines = text
		.split("\n")
		.map(line => line.trim())
		.filter(line => line.length > 0);
	const code = /^(\d{3})\s+/.exec(lines[0] ?? "");
	if (code) lines[0] = lines[0]!.slice(code[0].length);
	const detail = lines.filter((line, index) => !lines.slice(index + 1).some(next => next.startsWith(line)));
	return { code: code?.[1], detail: detail.join("\n") || "Unknown error" };
}

const DEFAULT_USAGE_ITEM_SET: ReadonlySet<UsageItem> = new Set(DEFAULT_USAGE_ITEMS);

/** `12.4s · 20K tok this turn` (the selected `turn.*` items) and its exact title; undefined when none shows. */
export function formatTurnUsage(
	summary: TurnUsageSummary,
	items: ReadonlySet<UsageItem> = DEFAULT_USAGE_ITEM_SET,
): { text: string; title: string } | undefined {
	const tokens = summary.input + summary.output;
	const cost =
		items.has("turn.cost") && summary.cost > 0
			? summary.cost < 0.005
				? "<$0.01"
				: `$${summary.cost.toFixed(2)}`
			: undefined;
	const seconds =
		items.has("turn.time") && summary.elapsedMs !== undefined ? formatDuration(summary.elapsedMs) : undefined;
	const counted = items.has("turn.tokens");
	const text = [seconds, counted ? `${formatNumber(tokens)} tok` : undefined, cost].filter(part => part !== undefined);
	if (text.length === 0) return undefined;
	const exact = counted
		? `${tokens.toLocaleString("en-US")} tokens (${summary.input.toLocaleString("en-US")} in · ${summary.output.toLocaleString("en-US")} out)`
		: undefined;
	const title = [seconds, exact, cost].filter(part => part !== undefined).join(" · ");
	return { text: `${text.join(" · ")} this turn`, title: `This turn: ${title}` };
}

/** "Thought for 12s" once the thought's time is known, else "Thought". */
function thoughtLine(ms: number | undefined): string {
	if (ms === undefined) return "Thought";
	return `Thought for ${ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : formatDuration(ms)}`;
}

function thoughtLabel(part: ThinkingPart | undefined): string {
	return thoughtLine(part?.took);
}

/** `compact` is one row; `rows` on a thinking answer are ignored (a thought is not a tool card). */
function thinkingDraw(answer: TranscriptPresentation | undefined): "full" | "hidden" | "compact" {
	if (answer === "hidden") return "hidden";
	if (answer === "compact" || (typeof answer === "object" && answer !== null)) return "compact";
	return "full";
}

function mutedLine(text: string): readonly TspSpan[] {
	return [{ t: text, s: "muted" }];
}

/** The presenter's label as one line, or the stock "Thought" line when it gave none. Spans keep their styles. */
function thinkingLabel(answer: TranscriptPresentation, fallback: string): readonly TspSpan[] {
	if (typeof answer !== "object" || answer === null || answer.compact?.label === undefined) return mutedLine(fallback);
	return labelSpans(answer.compact.label, fallback);
}

/** One fragment of a compact label: escapes and controls out, then one line. Styles stay. */
function cleanLabel(text: string): string {
	return sanitizeText(stripEscapes(text)).replace(/\s+/g, " ").trim();
}

function labelSpans(label: TspText, fallback: string): readonly TspSpan[] {
	if (typeof label === "string") {
		const text = cleanLabel(label);
		return mutedLine(text || fallback);
	}
	const spans = label.flatMap(span => {
		const text = cleanLabel(span.t);
		return text.length > 0 ? [{ ...span, t: text }] : [];
	});
	return spans.length > 0 ? spans : mutedLine(fallback);
}

/** An assistant reply. */
export function AssistantMessageBlock(props: { model: AssistantMessageModel }): JSXNode {
	const { model } = props;
	const now = model.now ?? (() => performance.now());
	const clocks = new Map<number, ThinkingClock>();
	/** Last thinking part per slot. A refresh of another section reuses it, so that slot does not redraw. */
	const heldThinking = new Map<string, Extract<Part, { kind: "thinking" }>>();
	/** Thinking sections a native terminal folded or opened, by content index. */
	const toggled = signal<ReadonlyMap<number, boolean>>(new Map());
	const flag = (value: Reactive<boolean> | undefined, fallback: boolean): boolean =>
		value === undefined ? fallback : read(value);

	/** The reply as written (narration shown as answer) and as displayed (reaction lifted). */
	const reply = computed(() => {
		const raw = read(model.message);
		if (!raw) return undefined;
		const answer = presentNarrationAsAnswer(raw);
		const transient = flag(model.transient, false);
		let reaction: string | undefined;
		let reacted = false;
		const reacts = model.reacts !== false;
		const content = answer.content.map(block => {
			if (!reacts || reacted || block.type !== "text") return block;
			reacted = true;
			const split = splitReaction(block.text);
			if (split.emoji) {
				reaction = split.emoji;
				return { ...block, text: split.body };
			}
			// While the opening run could still become an emoji, it is withheld.
			return split.pending && transient ? { ...block, text: "" } : block;
		});
		return { raw, answer, displayed: { ...answer, content }, reaction };
	});
	if (model.onReaction) {
		const onReaction = model.onReaction;
		effect(() => {
			const emoji = reply()?.reaction;
			untrack(() => onReaction(emoji));
		});
	}

	/** Bumped when a model's pick of a table's chart lands: the parts are built again with it. */
	const chartPicks = signal(0);
	const waiting = new Set<Promise<void>>();
	let mounted = true;
	onCleanup(() => {
		mounted = false;
	});
	const awaitChart = (pick: Promise<void>): void => {
		if (waiting.has(pick)) return;
		waiting.add(pick);
		void pick.then(() => {
			waiting.delete(pick);
			if (mounted) chartPicks.set(chartPicks.peek() + 1);
		});
	};

	const showFigureImages = computed(
		() =>
			flag(model.showImages, true) &&
			(nativeRendering() || model.figureCell === undefined || read(model.figureCell) !== undefined),
	);
	const parts = computed((): ReadonlyMap<string, Part> => {
		const out = new Map<string, Part>();
		chartPicks();
		const current = reply();
		if (!current) return out;
		const { answer, displayed } = current;
		const obfuscator = model.obfuscator?.();
		const wireRefs = model.wireRefs?.();
		const finalized = flag(model.finalized, false);
		const live = !finalized && flag(model.transient, false);
		const hide = flag(model.hideThinking, false);
		const expand = flag(model.expandThinking, false);
		const showImages = flag(model.showImages, true);
		const native = nativeRendering();
		// Tern draws a reply's ```svg fences itself, as vectors in its own palette and fonts, streaming or settled.
		const renderSvg = !native && flag(model.renderSvg, false) && showImages;
		const renderEmbeds = flag(model.renderEmbeds, false);
		const charts = flag(model.tableCharts, false) && showFigureImages();
		const tail = finalized ? undefined : thinkingTail(answer);
		const links = read(model.linkTargets);
		const proseOnly = model.proseOnlyThinking ?? true;
		let tailIndex = -1;
		let lastVisible = -1;
		for (let i = displayed.content.length - 1; i >= 0; i--) {
			const content = displayed.content[i]!;
			if (hasVisibleText(content) || (content.type === "thinking" && thinkingText(content, proseOnly))) {
				tailIndex = i;
				if (lastVisible < 0) lastVisible = i;
				break;
			}
			if (lastVisible < 0 && content.type === "image" && content.data && content.mimeType && showImages) {
				lastVisible = i;
			}
		}
		const liveThought = live && tail !== undefined ? (hide ? tail : tailIndex) : -1;
		const toggles = toggled();
		const tokens = answer.usage.reasoningTokens ?? answer.usage.output;
		const textRenderers = read(model.textRenderers) ?? [];
		const thinkingRenderers = read(model.thinkingRenderers) ?? [];
		const offset = model.contentOffset ?? 0;
		let view: AssistantMessage | undefined;
		let thinkingIndex = 0;
		let run: ThinkingRun | undefined;
		let hiddenStart: number | undefined;
		const finishThinking = () => {
			if (!run) return;
			// Keep the first key (and any fold choice) as the provider opens more reasoning items.
			const { first, last, text, took, start, tokens, extensions } = run;
			run = undefined;
			const streaming = live && last === tailIndex;
			const thinkingLive = last === liveThought;
			const shown = providerTextView(text, obfuscator, streaming, wireRefs);
			const drawn = shown?.text ?? text;
			const elapsed = thinkingLive ? undefined : took;
			// Asked here, once per section this host draws. A refresh names one id; the host
			// returns the sibling's cached answer, and the part below is reused.
			// `hideThinking` already returned before this run was opened, so it still wins.
			const presentation = model.thinkingPresentation?.({
				type: "thinking",
				id: `${answer.timestamp}:${offset + first}`,
				text: drawn,
				streaming,
				...(elapsed === undefined ? {} : { took: elapsed }),
			});
			const draw = thinkingDraw(presentation);
			if (draw === "hidden") return;
			// Compact stays one row while the thought streams. A section the user opened stays open.
			const collapsed = toggles.get(first) ?? (draw === "compact" ? true : !thinkingLive && !expand);
			const key = `k${first}`;
			const next: Extract<Part, { kind: "thinking" }> = {
				kind: "thinking",
				text: drawn,
				marks: shown?.marks,
				termChips: shown?.termChips,
				live: thinkingLive,
				stream: streaming,
				collapsed,
				tokens,
				start,
				took: elapsed,
				...(draw === "compact" && presentation ? { label: thinkingLabel(presentation, thoughtLine(elapsed)) } : {}),
				spaceAfter: lastVisible > last,
			};
			const prev = heldThinking.get(key);
			const part = prev && Bun.deepEquals(prev, next) ? prev : next;
			heldThinking.set(key, part);
			out.set(key, part);
			// A folded compact row has no body, so the renderer under it stays hidden until the section opens.
			if (extensions && !(draw === "compact" && collapsed)) {
				for (const extension of extensions) out.set(`x${extension.contentIndex - offset}`, extension);
			}
		};
		for (let i = 0; i < displayed.content.length; i++) {
			const content = displayed.content[i]!;
			const streaming = live && i === tailIndex;
			if (content.type === "text" && !canonicalizeMessage(content.text)) continue;
			if (content.type !== "thinking") {
				finishThinking();
				hiddenStart = undefined;
			}
			if (content.type === "text") {
				const rendered =
					textRenderers.length > 0
						? renderAssistantText(
								textRenderers,
								(view ??= structuredClone(current.raw)),
								offset + i,
								content.text,
								streaming,
							)
						: content.text;
				if (model.spoken) {
					const text = providerDisplayText(rendered.trim(), obfuscator, streaming, wireRefs);
					out.set(`t${i}`, { kind: "spoken", text: replaceTabs(text) });
					continue;
				}
				let count = 0;
				const slot = (): string => (count++ === 0 ? `t${i}` : `t${i}.${count - 1}`);
				const linked = (text: string): string =>
					links?.size
						? rewriteLinkDestinations(text, href => {
								const target = links.get(href);
								return target === undefined || providerDisplayText(target) !== target ? undefined : target;
							})
						: text;
				const markdown = (text: string, stream: boolean, deferFigures = false, maskTokens = false): void => {
					const original = text.trim();
					const source = native && stream ? holdPartialTableRow(text).trim() : original;
					// Chart or figure generation must not derive an asset or URL from a raw secret token.
					const segments =
						!maskTokens && charts && hasChartTable(source) ? splitTableCharts(source, stream) : undefined;
					if (!segments || segments.length === 1) {
						const nativeSource = stream ? source : linked(source);
						const terminalView = providerTextView(original, obfuscator, stream, wireRefs);
						const nativeView =
							nativeSource === original
								? terminalView
								: providerTextView(nativeSource, obfuscator, stream, wireRefs);
						const shown = nativeView?.text ?? nativeSource;
						out.set(slot(), {
							kind: "text",
							source: terminalView?.text ?? original,
							native: stream && !nativeView?.marks.length ? speculativeStreamingSource(shown) : shown,
							stream,
							deferFigures,
							links,
							marks: nativeView?.marks,
							termChips: terminalView?.termChips,
						});
						return;
					}
					// A terminal chart has a different node kind from the prose at its ordinal.
					for (const [at, segment] of segments.entries()) {
						if (segment.kind === "chart") {
							const key = slot();
							const chart = lookupTableChart(segment.table);
							if (chart instanceof Promise) awaitChart(chart);
							if (!native && chart) out.set(`chart:${key}`, { kind: "chart", source: chart });
							else if (typeof chart === "string")
								out.set(key, { kind: "text", source: "", native: chartFence(chart), stream: false });
						} else {
							const tail = stream && at === segments.length - 1;
							const prose = segment.text.trim();
							out.set(slot(), {
								kind: "text",
								source: prose,
								native: native && tail ? speculativeStreamingSource(prose) : linked(prose),
								stream: tail,
								deferFigures: deferFigures && at === 0,
								links,
							});
						}
					}
				};
				if (providerTextView(rendered, obfuscator, streaming, wireRefs)) {
					markdown(rendered, streaming, false, true);
					continue;
				}
				const candidate = mightHaveFigures(rendered, renderSvg, renderEmbeds);
				// A terminal keeps a streaming reply one run: its figures would commit placeholders to scrollback.
				if (!candidate || (live && !native)) {
					markdown(rendered, streaming, candidate);
					continue;
				}
				const text = streaming && renderEmbeds ? holdPartialEmbed(rendered) : rendered;
				const figures = figureSegments(text, { charts: false, showImages, renderSvg, renderEmbeds });
				if (figures.every(figure => figure.kind === "md")) {
					if (text.trim()) markdown(text, streaming);
					continue;
				}
				let pictures: string[] | undefined;
				for (const [at, figure] of figures.entries()) {
					const picture = native && figure.kind === "embed" && parseEmbed(figure.html)?.kind === "img";
					if (!picture) pictures = undefined;
					if (figure.kind === "md") markdown(figure.text, streaming && at === figures.length - 1);
					else if (figure.kind === "svg" && !showFigureImages())
						markdown("SVG figure · `/copy` for source", false);
					else if (picture) {
						if (pictures) pictures.push(figure.html);
						else out.set(`embeds:${slot()}`, { kind: "embeds", html: (pictures = [figure.html]) });
					} else if (figure.kind !== "chart") out.set(`${figure.kind}:${slot()}`, figure);
				}
			} else if (content.type === "thinking") {
				const ordinal = thinkingIndex++;
				const text = hide ? undefined : thinkingText(content, proseOnly);
				if (!hide && !text) continue;
				const thinkingLive = i === liveThought;
				let clock = clocks.get(i);
				if (thinkingLive) {
					if (clock) clock.tokens = tokens || clock.tokens;
					else clocks.set(i, (clock = { start: untrack(now), tokens }));
				} else if (clock && clock.end === undefined) {
					clock.end = untrack(now);
				}
				if (!text) {
					if (native) {
						// Keep one live row across adjacent reasoning items without sending a body to Tern.
						hiddenStart ??= clock?.start;
						if (thinkingLive && hiddenStart !== undefined)
							out.set("thinking-status", { kind: "thinkingStatus", start: hiddenStart, tokens });
					}
					continue;
				}
				const took = content.duration ?? (clock?.end === undefined ? undefined : clock.end - clock.start);
				const count = thinkingLive ? tokens : (clock?.tokens ?? 0);
				if (!run) {
					run = { first: i, last: i, text, took, start: clock?.start, tokens: count };
				} else {
					run.last = i;
					run.text += `\n\n${text}`;
					run.start ??= clock?.start;
					if (took !== undefined) run.took = (run.took ?? 0) + took;
					run.tokens = count || run.tokens;
				}
				if (thinkingRenderers.length > 0) {
					(run.extensions ??= []).push({
						kind: "thinkingExtension",
						contentIndex: offset + i,
						thinkingIndex: ordinal,
						text: providerDisplayText(content.thinking, obfuscator, streaming),
					});
				}
				// Plain terminals render independent Markdown blocks, with extension output beneath each.
				if (!native) finishThinking();
			} else if (content.type === "image" && content.data && content.mimeType && showImages) {
				out.set(`i${i}`, { kind: "image", image: content, tool: false });
			}
		}
		finishThinking();
		// What the turn's reads showed the agent: a gallery on a native host, the images inline on a terminal.
		const toolMedia = read(model.toolResultMedia);
		if (toolMedia?.size && showImages && flag(model.showToolResultImages, true)) {
			if (nativeRendering()) out.set("reads", { kind: "reads", media: toolMedia });
			else
				for (const [id, { images, mediaPath }] of toolMedia)
					images.forEach((image, n) => {
						if (image.data && image.mimeType)
							out.set(`r${id}:${n}`, { kind: "image", image, tool: true, path: mediaPath });
					});
		}
		const error = errorPart(displayed, model);
		if (error) out.set("error", { kind: "error", error });
		for (const key of heldThinking.keys()) if (!out.has(key)) heldThinking.delete(key);
		return out;
	});
	// Keep the section answers subscribed after the reply leaves the viewport, and replay only
	// when they change. `block` is assigned once mount returns; the first run does not read it.
	const thinkingShown = computed(() => {
		const rows: unknown[] = [];
		for (const [key, part] of parts()) {
			if (part.kind !== "thinking") continue;
			rows.push([key, part.collapsed, part.live, part.took ?? null, part.label ?? null, part.text]);
		}
		return rows;
	});
	model.watchThinking?.(thinkingShown);

	// Grouped reads may finish after the assistant's block has settled in the native host.
	const revise = settledRevision();
	effect(() => {
		if (read(model.toolResultMedia)?.size) untrack(revise);
	});

	const answered = (): boolean => reply()?.answer.content.some(hasVisibleText) ?? false;
	const requestFold = cardExpansion(model.requestExpanded ?? false);
	const showsContent = (): boolean =>
		reply()?.answer.content.some(
			block =>
				block.type === "toolCall" ||
				hasVisibleText(block) ||
				(block.type === "thinking" && canonicalizeMessage(block.thinking) !== ""),
		) ?? false;
	// A reply split around tool calls keeps its request's note on its first block.
	const note = computed(() => {
		const message = reply()?.raw;
		if (!message || !flag(model.finalized, false) || (model.contentOffset ?? 0) > 0) return undefined;
		return requestNote(message);
	});
	const rewound = (): boolean => flag(model.rewound, false);
	const actions = (): boolean => flag(model.actions, false);
	const usage = (): TurnUsageSummary | undefined => read(model.turnUsage);
	const slots = computed(() => [...parts().keys()], { equals: sameSlots });
	const thinkingDots = (): { tokens: number; rate: number } | undefined => {
		const current = reply();
		if (!current || !flag(model.hideThinking, false) || flag(model.finalized, false)) return undefined;
		if (!flag(model.transient, false) || thinkingTail(current.answer) === undefined) return undefined;
		return {
			tokens: current.answer.usage.reasoningTokens ?? current.answer.usage.output,
			rate: read(model.thinkingRate) ?? 0,
		};
	};

	return (
		<col
			role={() => (rewound() ? "omp.assistant.rewound" : "omp.assistant")}
			at={() => reply()?.answer.timestamp}
			// Aborted, a user's interrupt included (it draws no label); a silent abort ends the reply as done.
			interrupted={() => {
				const answer = reply()?.answer;
				return answer?.stopReason === "aborted" && !isSilentAbort(answer) ? true : undefined;
			}}
			actions={() => {
				const at = reply()?.answer.timestamp;
				return usage() && answered() && at !== undefined && !rewound() && actions()
					? {
							hold: turnHoldEntries("assistant", {
								id: "copy-answer",
								label: "Copy reply",
								icon: "copy",
							}),
						}
					: undefined;
			}}
			term={() => ({ thinkingDots: thinkingDots() })}
			onAction={(act, event) => {
				if (act === "fleet.thread") {
					// A mention chip in the prose: open that item.
					if (event.value) model.fleet?.openMention(event.value);
				} else if (act === "copy-error") {
					const part = parts().get("error");
					if (part?.kind === "error" && part.error.kind === "failed") model.onAction?.(act, part.error.text);
				} else if (act === "copy-request") {
					const trace = read(model.request);
					if (trace) model.onAction?.(act, requestDiagnostics(trace));
				} else if (act === "copy-answer") {
					const obfuscator = model.obfuscator?.();
					const wireRefs = model.wireRefs?.();
					const streaming = flag(model.transient, false);
					const blocks = reply()?.answer.content.flatMap(block =>
						block.type === "text" && hasVisibleText(block)
							? [providerDisplayText(block.text.trim(), obfuscator, streaming, wireRefs)]
							: [],
					);
					if (blocks?.length) model.onAction?.(act, blocks.join("\n\n"));
				} else model.onAction?.(act);
			}}
			onToggle={(collapsed, event) => {
				if (event.key === "request") {
					requestFold.toggle(collapsed);
					return;
				}
				if (!event.key.startsWith("k")) return;
				const index = Number(event.key.slice(1));
				if (!Number.isInteger(index)) return;
				const next = new Map(toggled());
				next.set(index, collapsed);
				toggled.set(next);
			}}
		>
			<For each={slots}>
				{slot => {
					// A sibling section's refresh re-runs `parts`. The same part object does not redraw this slot.
					const part = computed(() => parts().get(slot));
					return (
						<ReplyPart
							slot={slot}
							part={part}
							now={now}
							figureCell={model.figureCell}
							figureRows={model.figureRows}
							embedHost={model.embedHost}
							showFigureImages={showFigureImages}
							rate={() => read(model.thinkingRate) ?? 0}
							thinkingRenderers={() => read(model.thinkingRenderers) ?? []}
							fleet={model.fleet}
						/>
					);
				}}
			</For>
			<RequestLine
				trace={() => read(model.request)}
				content={showsContent}
				finalized={() => flag(model.finalized, false)}
				expanded={requestFold.expanded}
				actions={actions}
				delayMs={() => read(model.requestDelayMs)}
			/>
			{() => {
				const info = read(model.servedModelMismatch);
				return info && <ServedModelMarker info={info} />;
			}}
			{() => {
				const info = read(model.cacheInvalidation);
				return info && <CacheMissMarker info={info} />;
			}}
			{() => {
				const label = note();
				return label && <RequestNote label={label} />;
			}}
			{() => rewound() && <badge key="rewound" text="↺ rewound" tone="muted" role="omp.assistant.rewound-tag" />}
			{() => {
				const summary = usage();
				if (!summary) return undefined;
				const copy = answered() && actions();
				const line = formatTurnUsage(summary, read(model.usageItems));
				if (!line && !copy) return undefined;
				const message = reply()?.raw;
				const facts = line && message && requestFacts(message);
				return (
					<row
						key="turn-usage"
						role="omp.turn.usage"
						gap="xs"
						align="center"
						title={facts ? `${line.title} · ${facts}` : line?.title}
					>
						{copy && [
							<icon
								key="copy"
								name="copy"
								role="omp.turn.copy"
								title="Copy answer"
								aria="Copy answer"
								actions={{ click: "copy-answer" }}
							/>,
							line && <text key="dot" text="·" />,
						]}
						{line && <text key="text" text={line.text} />}
					</row>
				);
			}}
		</col>
	);
}

function sameSlots(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((slot, i) => slot === b[i]);
}

function errorPart(message: AssistantMessage, model: AssistantMessageModel): ErrorPart | undefined {
	const presentation = resolveAssistantErrorPresentation(message);
	const obfuscator = model.obfuscator?.();
	if (presentation.kind === "compact-recovered") {
		const { detail, outcome, text } = presentation;
		return {
			kind: "recovered",
			attempt: message.retryRecovery?.attempt ?? 1,
			body: providerDisplayText(detail && detail !== outcome ? `${detail}\n${outcome}` : outcome, obfuscator),
			note: providerDisplayText(text, obfuscator),
		};
	}
	if (presentation.kind !== "full" || !assistantShowsError(message)) return undefined;
	const preview = providerDisplayText(presentation.text, obfuscator);
	if (message.stopReason === "aborted") return { kind: "abort", text: preview };
	const { code, detail } = errorParts(preview);
	const expanded = model.errorExpanded === undefined ? false : read(model.errorExpanded);
	const pinned = model.errorPinned === undefined ? false : read(model.errorPinned);
	return {
		kind: "failed",
		code,
		text: detail,
		preview,
		actions: message.stopReason === "error" && (model.actions === undefined ? false : read(model.actions)),
		termHidden: message.stopReason === "error" && pinned && !expanded,
		...(expanded ? {} : { lines: ERROR_PREVIEW_ROWS }),
	};
}

function thinkingTokenTitle(tokens: number | undefined): string | undefined {
	return tokens !== undefined && tokens > 0 ? `${formatNumber(tokens)} tokens` : undefined;
}

/** Native progress row shared by visible and hidden live thinking. */
function LiveThinkingHead(props: {
	key: string;
	role?: string;
	progress: () => { start?: number; tokens: number } | undefined;
	now: () => number;
	rate: () => number;
}): JSXNode {
	return (
		<row key={props.key} role={props.role} gap="sm" title={() => thinkingTokenTitle(props.progress()?.tokens)}>
			<spinner style="starburst" role="omp.thinking.spin" />
			<text spans={[{ t: "Thinking…", s: "muted" }]} />
			<elapsed
				age={() => {
					const start = props.progress()?.start;
					return start === undefined ? 0 : Math.max(0, untrack(props.now) - start);
				}}
				format="short"
			/>
			{() => {
				const rate = Math.round(props.rate() * 10) / 10;
				return rate >= 0.05 && <rate value={rate} unit="tok/s" />;
			}}
		</row>
	);
}

/** One part of the reply, kept by slot. */
function ReplyPart(props: {
	slot: string;
	part: () => Part | undefined;
	now: () => number;
	figureCell?: Reactive<FigureCell | undefined>;
	figureRows?: Reactive<number | undefined>;
	embedHost?: EmbedHost;
	showFigureImages: () => boolean;
	rate: () => number;
	thinkingRenderers: () => readonly AssistantThinkingRenderer[];
	fleet: FleetView | undefined;
}): JSXNode {
	const initial = untrack(props.part);
	const kind = initial?.kind;
	const slot = props.slot;
	if (kind === "spoken") {
		return (
			<text
				key={slot}
				role="omp.assistant.spoken"
				wrap="word"
				spans={() => {
					const part = props.part();
					return part?.kind === "spoken" ? [{ t: part.text, s: "accent em" }] : [];
				}}
			/>
		);
	}
	if (kind === "text") {
		const text = (): Extract<Part, { kind: "text" }> | undefined => {
			const part = props.part();
			return part?.kind === "text" ? part : undefined;
		};
		// Settled prose only: a streaming tail may hold half a reference.
		const prose = computed(() => {
			const part = text();
			if (!part) return undefined;
			const fleet = part.stream ? undefined : props.fleet?.mentions(part.native, part.marks);
			return fleet ?? { text: part.native, marks: part.marks };
		});
		return (
			<md
				key={slot}
				text={() => prose()?.text ?? ""}
				marks={() => prose()?.marks}
				stream={() => (text()?.stream ? true : undefined)}
				// Held before it was trimmed: a second hold would take the finished row for a partial one.
				prepared={() => (text()?.stream ? true : undefined)}
				term={() => ({
					source: text()?.source,
					chips: text()?.termChips,
					links: text()?.links,
					deferFigures: text()?.deferFigures,
				})}
			/>
		);
	}
	if (kind === "chart") {
		const source = computed(() => {
			const part = props.part();
			return part?.kind === "chart" ? part.source : undefined;
		});
		return (
			<ChartFigure
				source={source}
				nodeKey={slot}
				inline
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "svg") {
		const source = computed(() => {
			const part = props.part();
			return part?.kind === "svg" ? part.source : "";
		});
		return (
			<SvgFence
				source={source}
				nodeKey={slot}
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "embed") {
		const html = computed(() => {
			const part = props.part();
			return part?.kind === "embed" ? part.html : "";
		});
		const embed = computed(() => parseEmbed(html()));
		return (
			<EmbedFigure
				embed={embed}
				nodeKey={slot}
				showImages={props.showFigureImages}
				host={props.embedHost}
				cell={props.figureCell}
				maxRows={props.figureRows}
				theme={currentTheme}
			/>
		);
	}
	if (kind === "embeds") {
		const html = (): readonly string[] => {
			const part = props.part();
			return part?.kind === "embeds" ? part.html : [];
		};
		// By position: a streaming reply only appends pictures, so each keeps its node (and its loaded blob).
		return (
			<col key={slot} role="omp.embeds">
				<Index each={html}>
					{(source, n) => (
						<EmbedFigure
							embed={computed(() => parseEmbed(source()))}
							nodeKey={`${slot}.${n}`}
							showImages={props.showFigureImages}
							host={props.embedHost}
							cell={props.figureCell}
							maxRows={props.figureRows}
							theme={currentTheme}
						/>
					)}
				</Index>
			</col>
		);
	}
	if (kind === "thinkingStatus") {
		return (
			<LiveThinkingHead
				key={slot}
				role="omp.thinking.live"
				progress={() => {
					const part = props.part();
					return part?.kind === "thinkingStatus" ? part : undefined;
				}}
				now={props.now}
				rate={props.rate}
			/>
		);
	}
	if (kind === "thinking") {
		const thinking = (): ThinkingPart | undefined => {
			const part = props.part();
			return part?.kind === "thinking" ? part : undefined;
		};
		const live = (): boolean => thinking()?.live === true;
		return (
			<section
				key={slot}
				role={() => (live() ? "omp.thinking.live" : "omp.thinking")}
				collapsible
				collapsed={() => thinking()?.collapsed ?? true}
				took={() => {
					const took = thinking()?.took;
					return took === undefined ? undefined : Math.max(0, Math.round(took));
				}}
				term={() => {
					const part = thinking();
					// The terminal painter ignores `collapsed` and always drew the body. A presenter's
					// folded row is the only case it draws a line instead.
					return {
						spaceAfter: part?.spaceAfter,
						...(part?.collapsed && part.label ? { row: part.label } : {}),
					};
				}}
			>
				{() =>
					thinking()?.label ? (
						<text
							key="head"
							spans={() => thinking()?.label ?? []}
							title={() => thinkingTokenTitle(thinking()?.tokens)}
						/>
					) : live() ? (
						<LiveThinkingHead key="head" progress={thinking} now={props.now} rate={props.rate} />
					) : (
						<text
							key="head"
							spans={() => [{ t: thoughtLabel(thinking()), s: "muted" }]}
							title={() => thinkingTokenTitle(thinking()?.tokens)}
						/>
					)
				}
				<md
					key="body"
					// A thought's links stay as written, as in the terminal: no extension scheme is routed from it.
					links={[]}
					text={() => {
						const part = thinking();
						return part?.stream && !part.marks?.length
							? speculativeStreamingSource(part.text)
							: (part?.text ?? "");
					}}
					marks={() => thinking()?.marks}
					stream={() => (thinking()?.stream ? true : undefined)}
					term={() => ({ source: thinking()?.text, chips: thinking()?.termChips })}
				/>
			</section>
		);
	}
	if (kind === "thinkingExtension") {
		// A renderer's `requestRender` draws it again.
		const revision = signal(0);
		const requestRender = (): void => revision.set(untrack(revision) + 1);
		return (
			<col key={slot} role="omp.thinking.extension">
				{() => {
					revision();
					const part = props.part();
					if (part?.kind !== "thinkingExtension") return undefined;
					const theme = extensionTheme(currentTheme());
					const context = {
						contentIndex: part.contentIndex,
						thinkingIndex: part.thinkingIndex,
						text: part.text,
						requestRender,
					};
					return props.thinkingRenderers().map(renderer => renderExtension(() => renderer(context, theme)));
				}}
			</col>
		);
	}
	if (initial?.kind === "reads") {
		return (
			<ReadGallery
				nodeKey={slot}
				media={() => {
					const part = props.part();
					return part?.kind === "reads" ? part.media : initial.media;
				}}
			/>
		);
	}
	if (initial?.kind === "image") {
		return (
			<ImageNode
				image={initial.image}
				nodeKey={slot}
				alt={initial.image.mimeType}
				path={() => {
					const current = props.part();
					return current?.kind === "image" ? current.path : undefined;
				}}
				term={{ tool: initial.tool, mime: initial.image.mimeType }}
			/>
		);
	}
	if (kind === "error") return <ErrorPartNode part={props.part} />;
	return undefined;
}

/** The turn-ending error, abort label or recovered-retry note. */
function ErrorPartNode(props: { part: () => Part | undefined }): JSXNode {
	const error = (): ErrorPart | undefined => {
		const part = props.part();
		return part?.kind === "error" ? part.error : undefined;
	};
	const kind = computed(() => error()?.kind);
	return () => {
		switch (kind()) {
			case "abort":
				return untrack(() => (
					<text
						propKey="error"
						role="omp.assistant.abort"
						spans={() => {
							const e = error();
							return e?.kind === "abort" ? [{ t: e.text, s: "error" }] : [];
						}}
						wrap="word"
					/>
				));
			case "recovered":
				return untrack(() => {
					const recovered = (): Extract<ErrorPart, { kind: "recovered" }> | undefined => {
						const e = error();
						return e?.kind === "recovered" ? e : undefined;
					};
					return (
						<section
							propKey="error"
							role="omp.assistant.recovered"
							head={() => {
								const attempt = recovered()?.attempt ?? 1;
								return [
									{
										t: `↻ Recovered after ${attempt} ${attempt === 1 ? "retry" : "retries"}`,
										s: "muted",
									},
								];
							}}
							collapsible
							collapsed
							term={() => ({ note: recovered()?.note })}
						>
							<text spans={() => [{ t: recovered()?.body ?? "", s: "mono" }]} wrap="word" />
						</section>
					);
				});
			case "failed":
				return untrack(() => <FailedTurn error={error} />);
			default:
				return undefined;
		}
	};
}

/** A failed request: "Request failed" with its status chip, the message once, and its actions. */
function FailedTurn(props: { error: () => ErrorPart | undefined }): JSXNode {
	const failed = (): Extract<ErrorPart, { kind: "failed" }> | undefined => {
		const e = props.error();
		return e?.kind === "failed" ? e : undefined;
	};
	const button = (act: string, label: string, keys: readonly string[], title: string): JSXNode => (
		<row key={act} gap="xs" role="omp.error.action" actions={{ click: act }} title={title}>
			<text text={label} />
			{keys.length > 0 && <kbd keys={keys} />}
		</row>
	);
	return (
		<card
			propKey="error"
			role="omp.error"
			tone="error"
			term={() => ({
				preview: failed()?.preview,
				hidden: failed()?.termHidden,
			})}
		>
			<row key="head" gap="sm">
				<text spans={[{ t: "Request failed", s: "error strong" }]} />
				{() => {
					const code = failed()?.code;
					return code && <badge text={code} tone="error" role="omp.error.code" />;
				}}
			</row>
			<text
				propKey="message"
				role="omp.error.message"
				spans={(): TspSpan[] => [{ t: failed()?.text ?? "", s: "mono" }]}
				wrap="word"
				lines={() => failed()?.lines}
			/>
			{() =>
				failed()?.actions && (
					<row key="actions" gap="sm" role="omp.error.actions">
						{button("retry", "Retry", ["F5"], "Retry the failed turn")}
						{button("copy-error", "Copy error", [], "Copy the error message")}
						{button("switch-model", "Switch model", ["⌥P"], "Pick another model for this session")}
					</row>
				)
			}
		</card>
	);
}
