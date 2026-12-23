/**
 * LaTeX math as one line of terminal text: unicode symbols and scripts,
 * `a/b` fractions, text styles and colors as SGR. `renderMathInText` finds
 * math in prose (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`, bare math environments,
 * color commands) and converts it in place.
 */
import { PLAIN, renderInline, serialize, trimSegments } from "./latex/inline";
import { parseMath } from "./latex/parse";

/** Rendering options. */
export interface LatexOptions {
	/** Colors as 24-bit SGR (default) or the nearest 256-color index. */
	readonly trueColor?: boolean;
	/** Emit SGR 3 for italic commands (`\emph`, `\textit`, `\textsl`); default true. */
	readonly italics?: boolean;
}

/** LaTeX math (without `$` delimiters) as one styled line. */
export function latexToUnicode(latex: string, options: LatexOptions = {}): string {
	return serialize(trimSegments(renderInline(parseMath(latex), PLAIN, options)));
}
