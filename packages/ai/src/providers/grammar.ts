/**
 * Wire grammars of custom (freeform) tools.
 *
 * Codex-trained models close freeform input with the `apply_patch` envelope's
 * last row, `*** End Patch`, whatever format the tool speaks. Rather than every
 * format knowing about that row, {@link wireGrammarDefinition} admits one at the
 * end of any grammar that does not spell it already, and
 * {@link customToolInput} removes it again before the tool sees its input. A
 * format whose grammar spells `End Patch` itself (`apply_patch`, hashline) owns
 * the row, and so does a payload that opened with `*** Begin Patch`: either is
 * returned as written.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomToolFormat } from "../types";

/** The rule a format's own `start` becomes once {@link wireGrammarDefinition} wraps it. */
const PAYLOAD_RULE = "omp_payload";
/** The closing row, any case, at column zero. */
const END_PATCH_ROW = /^\*{3}[ \t]+end[ \t]+patch\s*$/i;
/** A payload that opens the envelope, whose closing row is its own. */
const OPENS_PATCH = /^\s*\*{3}[ \t]+begin[ \t]+patch[ \t]*\r?(?:\n|$)/i;
/** The closing fence of a payload the model wrapped in a markdown block. */
const FENCE_ROW = /^[ \t]*(?:```|~~~)/;
/** A string or regex literal, which a rule rename must skip, or the `start` rule name. */
const LARK_START_TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/(?:\\.|[^/\\\n])+\/|\bstart\b/g;

/** Schema keyword that holds a string argument to a grammar, on hosts with `supportsArgumentGrammars`. */
export const ARGUMENT_GRAMMAR_KEY = "x-grammar";

/**
 * `parameters` with `format` on `input`, the argument that carries a freeform tool's
 * payload when the tool is sent as a function. Unchanged without a string `input`.
 */
export function withArgumentGrammar(
	parameters: Record<string, unknown>,
	format: CustomToolFormat,
): Record<string, unknown> {
	const { properties } = parameters;
	if (!isRecord(properties) || !isRecord(properties.input) || properties.input.type !== "string") return parameters;
	const { syntax } = format;
	const grammar = { syntax, definition: compactGrammarDefinition(syntax, format.definition) };
	const input = { ...properties.input, [ARGUMENT_GRAMMAR_KEY]: grammar };
	return { ...parameters, properties: { ...properties, input } };
}

export function compactGrammarDefinition(syntax: "lark" | "regex", definition: string): string {
	if (syntax !== "lark") {
		return definition;
	}

	return compactLarkGrammarDefinition(definition);
}

/**
 * The grammar `format` goes on the wire with: compacted and, unless it spells
 * `End Patch` itself, accepting one trailing `*** End Patch` row.
 */
export function wireGrammarDefinition(format: CustomToolFormat): string {
	const definition = compactGrammarDefinition(format.syntax, format.definition);
	if (ownsPatchTrailer(definition)) return definition;
	if (format.syntax === "regex") return `(?:${definition})(?:\\n?\\*\\*\\* End Patch\\n?)?`;
	const payload = definition.replace(LARK_START_TOKEN, token => (token === "start" ? PAYLOAD_RULE : token));
	return `${payload}\nstart: ${PAYLOAD_RULE} ("\\n"? "*** End Patch" "\\n"?)?`;
}

/**
 * `input` as `format` reads it: without the trailing `*** End Patch` row (and
 * blank or fence rows after it) that {@link wireGrammarDefinition} admitted.
 * Unchanged when the format or the payload owns the row, or another row ends
 * the input.
 */
export function customToolInput(format: CustomToolFormat, input: string): string {
	if (!input || formatOwnsPatchTrailer(format) || OPENS_PATCH.test(input)) return input;
	for (let end = input.length; end > 0;) {
		const start = input.lastIndexOf("\n", end - 1) + 1;
		const row = input.slice(start, end);
		if (END_PATCH_ROW.test(row)) return input.slice(0, start);
		if (row.trim() !== "" && !FENCE_ROW.test(row)) break;
		end = start - 1;
	}
	return input;
}

/** A compacted grammar that spells the closing row itself requested it. */
function ownsPatchTrailer(definition: string): boolean {
	return definition.includes("End Patch");
}

// Streamed previews consult the same format on every delta. Keep only the decision, not a second grammar.
const larkTrailerOwnership = new WeakMap<CustomToolFormat, { definition: string; owned: boolean }>();

function formatOwnsPatchTrailer(format: CustomToolFormat): boolean {
	const { syntax, definition } = format;
	if (syntax === "regex") return ownsPatchTrailer(definition);
	const cached = larkTrailerOwnership.get(format);
	if (cached?.definition === definition) return cached.owned;
	const owned = ownsPatchTrailer(compactLarkGrammarDefinition(definition));
	larkTrailerOwnership.set(format, { definition, owned });
	return owned;
}

function compactLarkGrammarDefinition(definition: string): string {
	const lines: string[] = [];

	for (const line of definition.split(/\r?\n/)) {
		const uncommented = stripLarkLineComment(line).trimEnd();
		if (uncommented.trim()) {
			lines.push(uncommented);
		}
	}

	return lines.join("\n");
}

function stripLarkLineComment(line: string): string {
	let inString: string | undefined;
	let inRegex = false;
	let escaped = false;

	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		const next = line[i + 1];

		if (escaped) {
			escaped = false;
			continue;
		}

		if (char === "\\") {
			escaped = true;
			continue;
		}

		if (inString) {
			if (char === inString) {
				inString = undefined;
			}
			continue;
		}

		if (inRegex) {
			if (char === "/") {
				inRegex = false;
			}
			continue;
		}

		if (char === "/" && next === "/") {
			return line.slice(0, i);
		}

		if (char === '"' || char === "'") {
			inString = char;
			continue;
		}

		if (char === "/") {
			inRegex = true;
		}
	}

	return line;
}
