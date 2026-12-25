/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A reply's Markdown with its figures: ```` ```svg ```` fences drawn as
 * rasters, chartable tables followed by their chart, and HTML `<img>` /
 * `<iframe>` blocks as embeds; the prose between them stays Markdown.
 *
 * While the reply streams it is one streaming `md` node (figures appear once
 * it settles). With images off, SVG fences and tables stay code and tables;
 * embeds still show as notes. Where a terminal cannot draw a figure, an SVG
 * fence shows its code and a chart nothing (see the terminal look).
 *
 * Terminal look: `src/ui/styles/figures/figure.ts` (`omp.figures`).
 */
import {
	computed,
	effect,
	For,
	Index,
	type JSXNode,
	nativeRendering,
	type Reactive,
	read,
	Show,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import {
	DIRECTIVES,
	type DirectiveToken,
	GROUP_MEMBER,
	isDirective,
	lexMarkdown,
	linkDefinitions,
	type Token,
} from "@oh-my-pi/pi-tui/text/markdown/lexer";
import { holdPartialTableRow, speculativeStreamingSource } from "@oh-my-pi/pi-tui/text/markdown/index";
import { groupPanels } from "@oh-my-pi/pi-tui/text/markdown/render";
import { type EmbedHost, EmbedFigure, parseEmbed } from "./embed";
import { fenced, type FigureOptions, RasterImage, SvgRaster } from "./svg-figure";
import type { FigureTerm } from "./svg-figure";
import { TableChart, tableChartSvg } from "./table-chart";

/** A figure-bearing container and its panels in source order. */
export type DirectiveRun = {
	readonly kind: "directive";
	readonly token: DirectiveToken;
	readonly panels: readonly { title: string; body: Segment[] }[];
};

type Segment =
	| DirectiveRun
	| { readonly kind: "md"; readonly text: string; readonly stream?: boolean }
	| { readonly kind: "svg"; readonly source: string }
	| { readonly kind: "chart"; readonly table: string }
	| { readonly kind: "embed"; readonly html: string };

export interface FigureMarkdownOptions extends FigureOptions {
	/** Chart tables. */
	readonly charts: boolean;
	/** Draw figures and load embeds (the images setting). */
	readonly showImages: boolean;
	/** Lift SVG fences and HTML embeds independently; both default on for standalone figure Markdown. */
	readonly renderSvg?: boolean;
	readonly renderEmbeds?: boolean;
	readonly host?: EmbedHost;
}

const SVG_FENCE = /^(?: {0,3}>[ \t]?)? {0,3}(?:`{3,}|~{3,})[ \t]*svg[ \t]*(?=[\r\n]|$)/m;
const EMBED_CANDIDATE = /^(?: {0,3}>[ \t]?)? {0,3}<(?:img|iframe)\b/im;
const EMBED_LINE = /^ {0,3}<(?:img|iframe)\b/im;

/** Cheap check before lexing a reply; false positives stay Markdown. */
export function mightHaveFigures(text: string, svg: boolean, embeds: boolean): boolean {
	return (svg && SVG_FENCE.test(text)) || (embeds && EMBED_CANDIDATE.test(text));
}

/**
 * A streaming reply without the embed tag still being written on its last line: Tern shows the
 * embed once the tag closes, not its source letter by letter.
 */
export function holdPartialEmbed(text: string): string {
	const start = text.lastIndexOf("\n") + 1;
	const line = text.slice(start).replace(/^ {0,3}>[ \t]?/, "");
	return EMBED_LINE.test(line) && !parseEmbed(line.trim()) ? text.slice(0, start) : text;
}

function closedFence(raw: string): boolean {
	const opener = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
	const closer = /\n {0,3}(`{3,}|~{3,})[ \t]*\n?$/.exec(raw)?.[1];
	return !!opener && !!closer && closer[0] === opener[0] && closer.length >= opener.length;
}

type SplitOptions = Pick<FigureMarkdownOptions, "charts" | "showImages" | "renderSvg" | "renderEmbeds"> & {
	/** Flat overlays leave directives in Markdown. */
	directives?: boolean;
	streaming?: boolean;
	/** Resolve prose links only, never an embed's source. */
	linked?: (text: string) => string;
};

/** Split a reply, preserving each figure's owning panel. */
export function figureSegments(text: string, options: SplitOptions): Segment[] {
	const tokens = lexMarkdown(text);
	return splitBlocks(tokens, options, options.streaming === true);
}

function splitBlocks(
	tokens: readonly Token[],
	options: SplitOptions,
	streaming: boolean,
	inherited?: string,
): Segment[] {
	const nested = inherited !== undefined;
	const local = linkDefinitions(tokens);
	const definitions = inherited && local ? `${inherited}\n${local}` : inherited || local;
	const segments: Segment[] = [];
	let prose = "";
	const flush = (stream = false): void => {
		const trimmed = (stream ? holdPartialTableRow(prose) : prose).replace(/^\n+/, "").trimEnd();
		if (trimmed) {
			const text = stream
				? speculativeStreamingSource(trimmed)
				: nested && options.linked
					? options.linked(trimmed)
					: trimmed;
			segments.push({ kind: "md", text, stream });
		}
		prose = "";
	};
	const addEmbed = (html: string): boolean => {
		if (!EMBED_LINE.test(html) || !parseEmbed(html)) return false;
		flush();
		segments.push({ kind: "embed", html: html.trim() });
		return true;
	};
	for (const token of tokens) {
		if (options.directives && isDirective(token)) {
			const kind = DIRECTIVES[token.name].kind;
			if (kind !== "steps" && kind !== "stats" && kind !== "tree") {
				const tail = streaming && token === tokens.at(-1) && !token.closed;
				const panels = groupPanels(token, GROUP_MEMBER[token.name])?.map(({ member, blocks }, index, group) => ({
					title: member.title,
					body: splitBlocks(blocks, options, tail && index === group.length - 1 && !member.closed, definitions),
				}));
				if (panels?.some(panel => panel.body.some(run => run.kind !== "md"))) {
					flush();
					segments.push({ kind: "directive", token, panels });
					continue;
				}
			}
		}
		if (
			options.showImages &&
			options.renderSvg !== false &&
			token.type === "code" &&
			token.lang?.trim() === "svg" &&
			closedFence(token.raw)
		) {
			flush();
			segments.push({ kind: "svg", source: token.text });
			continue;
		}
		if (options.renderEmbeds !== false) {
			if (token.type === "html" && addEmbed(token.raw)) continue;
			if (token.type === "paragraph" && token.tokens && EMBED_LINE.test(token.raw)) {
				// Lift only a standalone HTML tag, not an example inside an inline code span.
				let start = 0;
				let at = 0;
				for (const inline of token.tokens) {
					const end = at + inline.raw.length;
					if (
						inline.type === "html" &&
						/^ {0,3}$/.test(token.raw.slice(token.raw.lastIndexOf("\n", at - 1) + 1, at)) &&
						/^[ \t]*(?:\n|$)/.test(token.raw.slice(end)) &&
						EMBED_LINE.test(inline.raw) &&
						parseEmbed(inline.raw)
					) {
						prose += token.raw.slice(start, at);
						addEmbed(inline.raw);
						start = end;
					}
					at = end;
				}
				prose += token.raw.slice(start);
				continue;
			}
		}
		prose += token.raw;
		if (
			!nested &&
			options.charts &&
			options.showImages &&
			token.type === "table" &&
			tableChartSvg(token.raw) !== undefined
		) {
			flush();
			segments.push({ kind: "chart", table: token.raw.trimEnd() });
		}
	}
	flush(nested && streaming);
	if (definitions && (nested || segments.some(segment => segment.kind !== "md"))) {
		return segments.map(segment =>
			segment.kind === "md" ? { ...segment, text: `${definitions}\n\n${segment.text}` } : segment,
		);
	}
	return segments;
}

/** A segment as an identity key (equal runs keep their node, and its raster, across edits). */
function keyOf(segment: Segment, index: number): string {
	switch (segment.kind) {
		case "directive":
			return `directive\0${index}:${segment.token.name}`;
		case "md":
			return `md\0${index}`;
		case "svg":
			return `svg\0${segment.source}`;
		case "chart":
			return `chart\0${segment.table}`;
		case "embed":
			return `embed\0${segment.html}`;
	}
}

/** An SVG fence of a reply: its raster once drawn, its code until then (and wherever it cannot be drawn). */
export function SvgFence(
	props: { readonly source: Reactive<string>; readonly nodeKey?: string } & FigureOptions,
): JSXNode {
	const raster = new SvgRaster(props);
	const code = computed(() => fenced("svg", read(props.source)));
	effect(() => {
		const source = read(props.source);
		untrack(() => raster.update(source, true));
	});
	return () => {
		const state = raster.state();
		if (state.status !== "ready") return <md key={props.nodeKey} role="omp.figure.code" text={code} />;
		const term: FigureTerm = { code: code() };
		return untrack(() => (
			<RasterImage raster={state.raster} role="omp.figure.svg" nodeKey={props.nodeKey} term={term} />
		));
	};
}

type DirectiveProps = FigureOptions & {
	run: () => DirectiveRun;
	nodeKey: string;
	showImages: Reactive<boolean>;
	host?: EmbedHost;
};

/** Keep child identity by position inside a panel, not by the growing source of the whole group. */
export function FigureDirective(props: DirectiveProps): JSXNode {
	const native = nativeRendering();
	const name = untrack(props.run).token.name;
	const spec = DIRECTIVES[name];
	const panels = () => props.run().panels;
	const body = (index: number): JSXNode => <FigureRuns {...props} runs={() => panels()[index]?.body ?? []} />;
	if (!native)
		return (
			<col key={props.nodeKey} role="omp.directive" term={() => ({ token: props.run().token })}>
				<Index each={panels}>{(_, i) => <col key={`panel:${i}`}>{body(i)}</col>}</Index>
			</col>
		);
	const title = () => props.run().token.title || spec.label;
	if (spec.kind === "fold") {
		// Undefined until the first expansion: don't load hidden images, or reload them on reopen.
		const collapsed = signal<boolean | undefined>(undefined);
		return (
			<section
				key={props.nodeKey}
				role="omp.details"
				head={title}
				collapsible
				collapsed={() => collapsed() ?? true}
				onToggle={collapsed.set}
			>
				<Show when={() => collapsed() !== undefined}>{() => body(0)}</Show>
			</section>
		);
	}
	if (spec.kind === "callout")
		return (
			<section key={props.nodeKey} head={title} role={`omp.${name}`}>
				{body(0)}
			</section>
		);
	if (name === "tabs" || name === "tab") {
		const active = signal("0");
		effect(() => {
			if (!panels()[Number(active())]) active.set("0");
		});
		return (
			<col key={props.nodeKey}>
				<tabs
					key="tabs"
					active={active}
					onSelect={id => active.set(id)}
					items={() =>
						panels().map((panel, i) => ({
							id: String(i),
							label: panel.title || `Tab ${i + 1}`,
						}))
					}
				/>
				<Index each={panels}>
					{(_, i) => {
						const visible = () => active() === String(i);
						const visited = signal(false);
						effect(() => {
							if (visible()) visited.set(true);
						});
						return (
							<col key={`panel:${i}`} hidden={() => !visible()}>
								<Show when={visited}>{() => body(i)}</Show>
							</col>
						);
					}}
				</Index>
			</col>
		);
	}
	return (
		<row key={props.nodeKey} gap="md" wrap>
			<Index each={panels}>
				{(panel, i) =>
					name === "cards" || name === "card" ? (
						<card key={`card:${i}`} head={() => panel().title} grow={1} basis={30}>
							{body(i)}
						</card>
					) : (
						<section key={`column:${i}`} head={() => panel().title} grow={1} basis={30}>
							{body(i)}
						</section>
					)
				}
			</Index>
		</row>
	);
}

/** See the module docs. */
export function FigureMarkdown(
	props: { readonly text: Reactive<string>; readonly streaming?: Reactive<boolean> } & FigureMarkdownOptions,
): JSXNode {
	const streaming = (): boolean => read(props.streaming) === true;
	const runs = computed(() =>
		streaming() ? [] : figureSegments(read(props.text), { ...props, streaming: false, directives: true }),
	);
	return (
		<col role="omp.figures">
			<Show when={streaming} fallback={<FigureRuns {...props} runs={runs} />}>
				<md stream text={() => read(props.text)} />
			</Show>
		</col>
	);
}

function FigureRuns(props: Omit<DirectiveProps, "run" | "nodeKey"> & { runs: () => readonly Segment[] }): JSXNode {
	const runs = props.runs;
	const keys = computed(() => runs().map(keyOf));
	const segment = (_key: string, index: () => number): JSXNode => {
		const initial = runs()[index()]!;
		switch (initial.kind) {
			case "directive": {
				return (
					<FigureDirective
						{...props}
						nodeKey={`directive:${index()}:${initial.token.name}`}
						run={() => {
							const run = runs()[index()];
							return run?.kind === "directive" ? run : initial;
						}}
					/>
				);
			}
			case "md": {
				const prose = () => {
					const run = runs()[index()];
					return run?.kind === "md" ? run : initial;
				};
				const stream = () => prose().stream || undefined;
				return <md text={() => prose().text} stream={stream} prepared={stream} />;
			}
			case "svg":
				return () =>
					read(props.showImages) ? (
						<SvgFence source={initial.source} cell={props.cell} maxRows={props.maxRows} theme={props.theme} />
					) : (
						<md text="SVG figure · `/copy` for source" />
					);
			case "chart":
				return (
					<TableChart
						markdown={initial.table}
						inline
						cell={props.cell}
						maxRows={props.maxRows}
						theme={props.theme}
					/>
				);
			case "embed":
				return (
					<EmbedFigure
						embed={parseEmbed(initial.html)}
						showImages={props.showImages}
						host={props.host}
						cell={props.cell}
						maxRows={props.maxRows}
						theme={props.theme}
					/>
				);
		}
	};
	return <For each={keys}>{segment}</For>;
}
