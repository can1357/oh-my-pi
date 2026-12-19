import type { MarkedExtension, Tokens } from "@oh-my-pi/pi-utils/marked";
import {
	type MathSpan,
	mathBlockInContext,
	mathSpanInContext,
	mathStartIndex,
} from "@oh-my-pi/pi-utils/math-delimiters";
import type { renderToString as katexRenderToString } from "katex";
import { escapeHtml } from "../../lib/format";

type KatexRenderer = typeof katexRenderToString;

let katexRenderer: KatexRenderer | null = null;
let lazyKatexLoader: (() => Promise<KatexRenderer>) | null = null;
let katexLoading: Promise<void> | null = null;
let mathRevision = 0;
const mathListeners = new Set<() => void>();

function publishMathRevision(): void {
	mathRevision++;
	for (const listener of mathListeners) listener();
}

/** Subscribe to KaTeX becoming available so rendered components can re-render math. */
export function subscribeMath(listener: () => void): () => void {
	mathListeners.add(listener);
	return () => {
		mathListeners.delete(listener);
	};
}

export function getMathRevision(): number {
	return mathRevision;
}

/** Register an already-loaded KaTeX renderer (the export viewer bundle). */
export function registerKatexRenderer(renderer: KatexRenderer): void {
	katexRenderer = renderer;
	publishMathRevision();
}

/** Configure the browser app's on-demand KaTeX chunk loader. */
export function configureLazyMath(loader: () => Promise<KatexRenderer>): void {
	lazyKatexLoader = loader;
}

function requestKatexLoad(): void {
	if (katexRenderer !== null || katexLoading !== null || lazyKatexLoader === null) return;
	katexLoading = lazyKatexLoader()
		.then(renderer => {
			katexRenderer = renderer;
			publishMathRevision();
		})
		.catch(() => {
			katexLoading = null;
		});
}

/**
 * A backtick between the delimiters means the run is prose that merely looks
 * like math (`$x `code` y$`): KaTeX cannot express a code span, so typesetting
 * would swallow it and print an error instead.
 */
function typesettable(span: MathSpan): boolean {
	return !span.body.includes("`");
}

function renderMath(token: Tokens.Generic): string | false {
	if (token.type !== "math" || typeof token.text !== "string" || typeof token.display !== "boolean") return false;
	if (katexRenderer === null) {
		// Keep the initial web bundle free of KaTeX; math renders once its
		// on-demand chunk lands and Markdown components re-subscribe.
		requestKatexLoad();
		return escapeHtml(typeof token.raw === "string" ? token.raw : token.text);
	}
	try {
		const math = katexRenderer(token.text, {
			displayMode: token.display,
			// KaTeX's HTML output needs katex.min.css, which bundles to ~940 KB
			// gzipped here because Bun inlines its 60 @font-face sources.
			output: "mathml",
			throwOnError: false,
			// `trust: false` refuses \href, \htmlClass, \includegraphics.
			strict: false,
			trust: false,
		});
		// A display equation gets a wrapper to scroll in (`.tr-math`), because
		// scrolling the `math` element itself traps a few pixels of vertical scroll:
		// its ink — fraction bars, radical overlines — overflows its own box.
		return token.display ? `<span class="tr-math">${math}</span>` : math;
	} catch {
		// KaTeX threw outside its own error handling (e.g. macro expansion limit):
		// show the source rather than let one span blank the whole message.
		return escapeHtml(typeof token.raw === "string" ? token.raw : token.text);
	}
}

/**
 * Renders LaTeX in transcript Markdown: `$…$` and `\(…\)` inline, `$$…$$` and
 * `\[…\]` in display mode, plus own-line `$$`/`\[` blocks. Delimiters and the
 * scan hint come from `@oh-my-pi/pi-utils/math-delimiters`, so this renderer and
 * the TUI agree on what counts as math; only presentation policy lives here.
 *
 * Two limits follow from that shared behavior, both matching the TUI: a rejected
 * opener hides later spans on its line ("it costs $5, and the growth is $x^2$"
 * typesets nothing, since marked drops a start hint at its own position), and a
 * display block whose body contains a blank line must be preceded by one —
 * attached blocks are tokenized by the inline rule, which a blank line ends.
 */
export const mathExtension: MarkedExtension = {
	extensions: [
		{
			name: "math",
			level: "block",
			// No `start` hint: probed only at a block boundary, so `$$` never
			// interrupts a paragraph (a hint at a line start would end it).
			tokenizer(source) {
				const block = mathBlockInContext(this, source);
				if (!block) return undefined;
				return { type: "math", raw: block.raw, text: block.body, display: true };
			},
			renderer: renderMath,
		},
		{
			name: "math",
			level: "inline",
			startFrom: mathStartIndex,
			tokenizer(source) {
				const span = mathSpanInContext(this, source);
				if (!span || !typesettable(span)) return undefined;
				return { type: "math", raw: source.slice(0, span.end), text: span.body, display: span.display };
			},
			renderer: renderMath,
		},
	],
};
