import { isNonBlankContext } from "@oh-my-pi/pi-agent-core/tool-context";
import { HL_FILE_PREFIX, HL_FILE_SUFFIX } from "../tools/hashline-format";
import type { ToolCallEventResult } from "./shared-events";

const LEGACY_HASHLINE_FILE_PREFIX = "¶";
const HASHLINE_FILE_TAG_RE = /#[0-9a-fA-F]{4}$/u;
const WHITE_SPACE_CHAR_RE = /^\p{White_Space}$/u;

/** The parts of a tool that shape the input its extension/hook events carry. */
interface ToolEventInputSource {
	name: string;
	/** The edit tool's active edit format. */
	mode?: string;
	approvalTargets?: (args: unknown) => readonly string[];
	resolveEventInput?: (input: string) => string;
}

/** Resolves mode-specific textual tool input before extension/hook event normalization. */
export function resolveToolEventInput(
	tool: ToolEventInputSource,
	input: Record<string, unknown>,
): Record<string, unknown> {
	if (tool.name !== "edit" || typeof tool.resolveEventInput !== "function") return input;
	let resolved = input;
	for (const key of ["input", "_input"] as const) {
		const value = stringField(resolved, key);
		if (value === undefined) continue;
		const nextValue = tool.resolveEventInput(value);
		if (nextValue === value) continue;
		if (resolved === input) resolved = { ...input };
		resolved[key] = nextValue;
	}
	return resolved;
}

function stringField(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function normalizeHashlineHeaderPath(body: string): string | undefined {
	const trimmed = body.trim();
	if (trimmed.length === 0) return undefined;
	const hashStart = HASHLINE_FILE_TAG_RE.exec(trimmed)?.index;
	const rawPath = hashStart === undefined ? trimmed : trimmed.slice(0, hashStart);
	if (rawPath.length < 2) return rawPath.length > 0 ? rawPath : undefined;
	const first = rawPath[0];
	const last = rawPath[rawPath.length - 1];
	if ((first === '"' || first === "'") && first === last) return rawPath.slice(1, -1);
	return rawPath;
}

/**
 * Strips trailing Unicode White_Space like Rust's `trim_end`, which the patch
 * parser applies to headers (`String.prototype.trimEnd` misses U+0085). Scans
 * backward once: an unanchored `/\p{White_Space}+$/` is quadratic on rows
 * with long interior whitespace runs. Every White_Space code point is in the
 * BMP, so stepping by UTF-16 code unit is exact.
 */
function trimEndWhiteSpace(line: string): string {
	let end = line.length;
	while (end > 0 && WHITE_SPACE_CHAR_RE.test(line[end - 1])) end--;
	return end === line.length ? line : line.slice(0, end);
}

function extractHashlinePaths(input: string): string[] {
	const paths: string[] = [];
	const stripped = input.startsWith("\uFEFF") ? input.slice(1) : input;
	for (const rawLine of stripped.split("\n")) {
		const line = trimEndWhiteSpace(rawLine);
		let body: string;
		if (line.startsWith(HL_FILE_PREFIX) && line.endsWith(HL_FILE_SUFFIX)) {
			body = line.slice(HL_FILE_PREFIX.length, line.length - HL_FILE_SUFFIX.length);
		} else {
			const legacyLine = line.trimStart();
			if (!legacyLine.startsWith(LEGACY_HASHLINE_FILE_PREFIX)) continue;
			let prefixEnd = 0;
			while (prefixEnd < legacyLine.length && legacyLine[prefixEnd] === LEGACY_HASHLINE_FILE_PREFIX) {
				prefixEnd++;
			}
			body = legacyLine.slice(prefixEnd);
		}
		const path = normalizeHashlineHeaderPath(body);
		if (path) paths.push(path);
	}
	return paths;
}

/**
 * Files an edit payload names as targets. The active edit mode decides how the payload is read, never
 * its text: a row that is a file header in one format is file text in another. Move destinations are
 * included, except those of hashline `MV`.
 */
function editPayloadPaths(tool: ToolEventInputSource, payload: string): string[] {
	if (tool.mode === undefined || tool.mode === "hashline" || !tool.approvalTargets) {
		return extractHashlinePaths(payload);
	}
	return [...new Set(tool.approvalTargets({ input: payload }))];
}

/**
 * Adds derived compatibility fields to tool event input without changing tool execution parameters.
 * An `edit` payload gets `paths`, the files it targets, and `path` when that is a single file.
 */
export function normalizeToolEventInput(
	tool: ToolEventInputSource,
	input: Record<string, unknown>,
): Record<string, unknown> {
	if (tool.name !== "edit" || stringField(input, "path")) return input;

	// Textual edit modes: the only authoritative target list is the one inside
	// the payload. Trusting a passthrough `_path` here would let a model-supplied
	// field override the real edit target and bypass extension path allowlists.
	const rawInput = stringField(input, "input") ?? stringField(input, "_input");
	if (rawInput !== undefined) {
		const paths = editPayloadPaths(tool, rawInput);
		if (paths.length === 0) return input;
		if (paths.length === 1) return { ...input, path: paths[0], paths };
		return { ...input, paths };
	}

	// Replace/patch modes: `path` is the real parameter; some hosts forward
	// it as `_path` after schema normalization, so propagate it for gates.
	const directPath = stringField(input, "_path");
	if (directPath) return { ...input, path: directPath };

	return input;
}

/**
 * Apply an aggregated `tool_call` result inside a tool wrapper: throws when blocked, otherwise
 * returns the passive context to forward and the replacement input (never for `computer` calls,
 * whose event input is a synthetic view rather than the real execution params).
 */
export function applyToolCallResult(
	callResult: ToolCallEventResult | undefined,
	defaultBlockReason: string,
	isComputerCall: boolean,
): { additionalContext: string | undefined; input: Record<string, unknown> | undefined } {
	if (callResult?.block) {
		throw new Error(callResult.reason || defaultBlockReason);
	}
	return {
		additionalContext: isNonBlankContext(callResult?.additionalContext) ? callResult.additionalContext : undefined,
		input: isComputerCall ? undefined : callResult?.input,
	};
}
