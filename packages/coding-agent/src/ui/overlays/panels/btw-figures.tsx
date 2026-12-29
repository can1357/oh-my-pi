/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Figures of side answers (`/btw`, asides): standalone `<img>` / `<iframe>` lines as embeds and, in a terminal,
 * ```` ```svg ```` fences as rasters, lifted out of the answer's Markdown as in the agent's replies.
 *
 * Terminal look: `src/ui/styles/panels/btw-pictures.ts` (`omp.btw.figure`).
 */
import {
	type Accessor,
	createRoot,
	getOwner,
	type JSXNode,
	nativeRendering,
	onCleanup,
	runWithOwner,
} from "@oh-my-pi/pi-tui";
import { type EmbedHost, EmbedFigure, parseEmbed } from "../../transcript/figures/embed";
import { figureSegments, holdPartialEmbed, mightHaveFigures, SvgFence } from "../../transcript/figures/figure-markdown";
import type { FigureCell } from "../../transcript/figures/svg";
import "../../styles/figures/figure";
import "../../styles/panels/btw-pictures";

/** The view's settings for figures in answers. */
export interface FigureDisplay {
	readonly showImages: Accessor<boolean>;
	readonly renderSvg: Accessor<boolean>;
	readonly renderEmbeds: Accessor<boolean>;
	/** Cell size when the terminal supports inline pictures. */
	readonly figureCell: Accessor<FigureCell | undefined>;
	/** Rows a figure may take; undefined: as tall as it draws. */
	readonly figureRows: Accessor<number | undefined>;
}

export interface SideFigureOptions {
	readonly display: FigureDisplay;
	readonly host: EmbedHost;
}

interface FigureNode {
	readonly node: JSXNode;
	readonly dispose: () => void;
}

/** One run of a side answer: prose, or a figure's nodes. */
export type SideRun = { readonly text: string } | { readonly figure: JSXNode };

/**
 * The figures of one side-answer view. Create it in the component's setup: the view rebuilds its body on every
 * change, and each figure keeps its loaded picture here instead of loading again.
 */
export class SideFigures {
	readonly #options: SideFigureOptions;
	readonly #owner = getOwner();
	/** The figures each scope's text shows, by source and occurrence: one keeps its picture as text around it changes. */
	readonly #scopes = new Map<string, Map<string, FigureNode>>();

	constructor(options: SideFigureOptions) {
		this.#options = options;
		onCleanup(() => {
			for (const nodes of this.#scopes.values()) for (const { dispose } of nodes.values()) dispose();
			this.#scopes.clear();
		});
	}

	/** Subscribes to the settings {@link runs} reads, for a view that builds its body untracked. */
	track(): void {
		const { display } = this.#options;
		nativeRendering();
		display.showImages();
		display.renderSvg();
		display.renderEmbeds();
		display.figureCell();
	}

	/** `text` split around its figures, or undefined when it has none to lift. `scope` names the text in this view. */
	runs(text: string, scope: string, streaming: boolean): SideRun[] | undefined {
		const { display } = this.#options;
		const native = nativeRendering();
		// A terminal shows figures once the answer settles; Tern draws ```svg fences itself.
		if (streaming && !native) return undefined;
		const showImages = display.showImages();
		const renderSvg = !native && showImages && display.renderSvg() && display.figureCell() !== undefined;
		const renderEmbeds = display.renderEmbeds();
		if (!mightHaveFigures(text, renderSvg, renderEmbeds)) return undefined;
		const segments = figureSegments(streaming ? holdPartialEmbed(text) : text, {
			charts: false,
			showImages,
			renderSvg,
			renderEmbeds,
		});
		const known = this.#scopes.get(scope);
		const shown = new Map<string, FigureNode>();
		const runs: SideRun[] = [];
		let pictures: JSXNode[] = [];
		// Tern lays consecutive pictures out side by side.
		const flushPictures = (): void => {
			if (pictures.length > 0) runs.push({ figure: <col role="omp.embeds">{pictures}</col> });
			pictures = [];
		};
		for (const segment of segments) {
			if (segment.kind === "md") {
				flushPictures();
				runs.push({ text: segment.text });
				continue;
			}
			const source = segment.kind === "svg" ? segment.source : segment.kind === "embed" ? segment.html : undefined;
			if (source === undefined) continue;
			let occurrence = 0;
			while (shown.has(`${occurrence}\0${source}`)) occurrence++;
			const key = `${occurrence}\0${source}`;
			const figure =
				known?.get(key) ??
				runWithOwner(this.#owner, () =>
					createRoot(dispose => ({
						node: segment.kind === "svg" ? this.#svg(source) : this.#embed(source),
						dispose,
					})),
				);
			shown.set(key, figure);
			if (!native) {
				runs.push({ figure: <col role="omp.btw.figure">{figure.node}</col> });
			} else if (parseEmbed(source)?.kind === "img") {
				pictures.push(figure.node);
			} else {
				flushPictures();
				runs.push({ figure: figure.node });
			}
		}
		flushPictures();
		for (const [key, figure] of known ?? []) if (!shown.has(key)) figure.dispose();
		this.#scopes.set(scope, shown);
		return runs;
	}

	#svg(source: string): JSXNode {
		const { figureCell, figureRows } = this.#options.display;
		return <SvgFence source={source} cell={figureCell} maxRows={figureRows} />;
	}

	#embed(html: string): JSXNode {
		const { display, host } = this.#options;
		return (
			<EmbedFigure
				embed={parseEmbed(html)}
				showImages={() => display.showImages() && (nativeRendering() || display.figureCell() !== undefined)}
				host={host}
				cell={display.figureCell}
				maxRows={display.figureRows}
			/>
		);
	}
}
