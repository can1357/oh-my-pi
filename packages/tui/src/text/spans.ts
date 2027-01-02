/**
 * Composing `TspText`: one line of spans out of parts that keep their own
 * tokens, for facts where only some of the text is styled (a struck price).
 */
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";

/**
 * `parts` joined by `sep`, all in the `tone` tokens; a part's own tokens
 * apply on top of them. Neighbouring strings become one span.
 */
export function joinText(parts: readonly TspText[], sep: string, tone?: string): TspSpan[] {
	const out: TspSpan[] = [];
	let run: TspSpan | undefined;
	const append = (t: string): void => {
		if (run) {
			run.t += t;
			return;
		}
		run = tone === undefined ? { t } : { s: tone, t };
		out.push(run);
	};
	parts.forEach((part, i) => {
		if (i > 0 && sep !== "") append(sep);
		if (typeof part === "string") {
			append(part);
			return;
		}
		run = undefined;
		for (const span of part) {
			out.push(tone === undefined ? span : { ...span, s: span.s ? `${tone} ${span.s}` : tone });
		}
	});
	return out;
}
