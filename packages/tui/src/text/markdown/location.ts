/**
 * File:line locations (`src/foo.ts:42`, `./a/b.rs:3:7`, `src/x.ts:4-9`,
 * `src/y.rs:108,234`) as inline chips: a code span whose whole content is a
 * location, or a bare location in text between word boundaries.
 */
import type { TokenizerAndRendererExtension } from "@oh-my-pi/pi-utils/marked";

/** A parsed location. */
export interface Location {
	readonly path: string;
	/** The first line; a list's later lines (`:108,234`) stay in the text only. */
	readonly line: number;
	readonly col?: number;
	/** End of the first line's range (`:4-9`). */
	readonly endLine?: number;
}

/** A file:line chip. */
export type LocationToken = Location & {
	readonly type: "location";
	readonly raw: string;
	/** The location as written (a code span's content without its backticks). */
	readonly text: string;
	/** Written as a code span. */
	readonly code: boolean;
};

const SEGMENT = "[A-Za-z0-9_.@+-]+";
const NUMBER = "\\d{1,7}";
/** A path, `:line`, then `:col`, or an optional `-end` and more `,line[-end]` (`:4-9`, `:108,234`). */
const LOCATION = new RegExp(
	`^((?:\\/|(?:\\.\\.?\\/)+|~\\/)?${SEGMENT}(?:\\/${SEGMENT})*):(${NUMBER})(?::(${NUMBER})|(?:[-–](${NUMBER}))?(?:,${NUMBER}(?:[-–]${NUMBER})?)*)`,
);
/** Characters that may follow a bare location. */
const RIGHT_BOUNDARY = /[\s)\]"',.;:!?]/;
/** Characters that may precede a bare location. */
const LEFT_BOUNDARY = /[\s(["']/;
/** Where a bare location may start: no path character before it, a `:` and a digit after a path. */
const LOCATION_SCAN = new RegExp(
	`(?<![A-Za-z0-9_.@+~/-])(?:\\/|(?:\\.\\.?\\/)+|~\\/)?${SEGMENT}(?:\\/${SEGMENT})*:\\d`,
	"g",
);
/** A file name's extension: a `.` past the name's first character and 1–12 alphanumerics starting with a letter. */
const EXTENSION = /^[^.].*\.[A-Za-z][A-Za-z0-9]{0,11}$/;

/** The location `src` starts with and its length, when what follows it ends a word. */
function locationAt(src: string): (Location & { readonly length: number }) | undefined {
	const match = LOCATION.exec(src);
	if (!match) return undefined;
	const next = src[match[0].length];
	if (next !== undefined && !RIGHT_BOUNDARY.test(next)) return undefined;
	const path = match[1]!;
	if (!path.includes("/") && !EXTENSION.test(path)) return undefined;
	const line = Number(match[2]);
	if (line < 1) return undefined;
	return {
		path,
		line,
		...(match[3] === undefined ? {} : { col: Number(match[3]) }),
		...(match[4] === undefined ? {} : { endLine: Number(match[4]) }),
		length: match[0].length,
	};
}

/** `text` as a location, when the whole of it is one. */
export function parseLocation(text: string): Location | undefined {
	const location = locationAt(text);
	if (location?.length !== text.length) return undefined;
	const { length: _, ...parsed } = location;
	return parsed;
}

const CODE_SPAN = /^(`+)([^`]*)\1(?!`)/;

/** File:line chips. URLs and `www.` autolinks stay links; link labels draw them as text (see `renderInline`). */
export const locationExtension: TokenizerAndRendererExtension = {
	name: "omp-location",
	level: "inline",
	startFrom(src, from) {
		LOCATION_SCAN.lastIndex = from;
		return LOCATION_SCAN.exec(src)?.index;
	},
	tokenizer(src, tokens) {
		if (src[0] === "`") {
			const span = CODE_SPAN.exec(src);
			if (!span) return undefined;
			let text = span[2]!.replaceAll("\n", " ");
			if (text.length > 2 && text.startsWith(" ") && text.endsWith(" ")) text = text.slice(1, -1);
			const location = parseLocation(text);
			return location ? { type: "location", raw: span[0], text, code: true, ...location } : undefined;
		}
		const previous = tokens.at(-1)?.raw?.at(-1);
		if (previous !== undefined && !LEFT_BOUNDARY.test(previous)) return undefined;
		if (/^www\./i.test(src)) return undefined;
		const location = locationAt(src);
		if (!location) return undefined;
		const { length, ...parsed } = location;
		const text = src.slice(0, length);
		return { type: "location", raw: text, text, code: false, ...parsed };
	},
};
