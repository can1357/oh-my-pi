import { highlightSpans } from "@oh-my-pi/pi-tui/text/highlight";
import type { TspText } from "@oh-my-pi/pi-wire";
import { nameTable } from "./args";

export const JSON_OUTPUT = { kind: "json-output" } as const;
export const JSON_LINES_OUTPUT = { kind: "json-lines" } as const;
export type BashJsonOutput = typeof JSON_OUTPUT | typeof JSON_LINES_OUTPUT;

// Allow known JSON-producing modes only, including combined short flags. In particular, raw
// output can print a string whose contents look exactly like a serialized object.
const JQ_SWITCHES = /^-[acenRsSM]+$/;
const JQ_LONG = nameTable(
	"--ascii-output --compact-output --exit-status --monochrome-output --null-input --raw-input --slurp --sort-keys --tab",
);

export function jqOutputFormat(argv: readonly string[]): typeof JSON_OUTPUT | undefined {
	if (argv[0] !== "jq") return undefined;
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--") break;
		if (arg === "--arg" || arg === "--argjson") {
			// Both operands are data, even if the value looks like an output switch.
			i += 2;
			if (i >= argv.length) return undefined;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-" && !JQ_SWITCHES.test(arg) && !Object.hasOwn(JQ_LONG, arg))
			return undefined;
	}
	return JSON_OUTPUT;
}

// Unlike JSONL, jq writes standalone values in column zero. After `tail`, an
// indented {} or [] can be the surviving child of a missing pretty-printed root.
const JQ_RECORD_START = /^[[{]/;
const JSONL_RECORD_START = /^[ \t]*[[{]/;
const RECORD_END = /[\]}][ \t]*$/;

function validJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

export function styleJsonRows(
	lines: readonly string[],
	rows: TspText[],
	first: number,
	end: number,
	start: number,
	format: BashJsonOutput,
): void {
	const jq = format.kind === "json-output";
	const recordStart = jq ? JQ_RECORD_START : JSONL_RECORD_START;
	for (let i = jq ? first : start; i < end; i++) {
		const line = lines[i]!;
		// jq's pretty printer puts the root delimiters alone in column zero. Inspect hidden
		// rows too: an independently valid nested object is not proof the root is complete.
		if (jq && (line === "{" || line === "[")) {
			const begin = i;
			const closer = line === "{" ? "}" : "]";
			i++;
			while (i < end && lines[i] !== closer) i++;
			if (i >= end) return;
			if (i < start) continue;
			const document = lines.slice(begin, i + 1).join("\n");
			if (!validJson(document)) continue;
			const visible = Math.max(start, begin);
			// Tokenize with the root in context so folding cannot change a key or delimiter's style.
			const colored = highlightSpans(document, "json");
			for (let j = visible; j <= i; j++) rows[j] = colored[j - begin]!;
		} else if (i >= start && recordStart.test(line) && RECORD_END.test(line) && validJson(line)) {
			rows[i] = highlightSpans(line, "json")[0]!;
		}
	}
}
