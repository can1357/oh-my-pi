/**
 * Runtime validators for the `details` payload of tool results, for the `read`, `write`, `edit`,
 * `ast_edit`, `bash` and `eval` tools. Use them on `details` that arrives untyped, such as from
 * `tool_result` events or persisted sessions.
 *
 * Each schema is callable: it returns the validated value on success and a `type.errors` instance
 * on failure.
 *
 * - Optional fields accept an explicit `undefined` as well as absence.
 * - Undeclared keys are not rejected or stripped; they pass through unchanged.
 * - Nested structures owned by other modules (`OutputMeta`, `ShellTrace`, `FileDiagnosticsResult`,
 *   tool command dispatches, `ProcReadDetails`/`ProcWriteDetails`, `CoordinationDetails`,
 *   `PublishedShellJob`, `SpotlightDetails`, `ImageContent`) are only checked to be objects and are
 *   typed as their interfaces. Eval status events are checked only to be objects with a string `op`.
 *   Their inner fields are not validated.
 *
 * Each schema's inferred type is checked for exact two-way equality with its `*ToolDetails`
 * interface, so a schema that narrows, widens or misses a field fails the type check.
 *
 * @example
 * ```ts
 * const d = readToolDetailsSchema(evt.details);
 * if (d instanceof type.errors) {
 * 	console.error(d.summary);
 * } else {
 * 	console.log(d.resolvedPath); // d is ReadToolDetails
 * }
 * ```
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type } from "@oh-my-pi/omptype";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import type { PublishedShellJob } from "../../exec/shell-job-controller";
import type { OutputMeta } from "../output-meta-format";
import type { AstEditToolDetails } from "./ast-edit";
import type { BashToolDetails } from "./bash";
import type { EditToolDetails } from "./edit";
import type { EvalStatusEvent, EvalToolDetails } from "./eval";
import type { FileDiagnosticsResult } from "./lsp";
import type { ProcReadDetails, ProcWriteDetails } from "./proc-render";
import type { ReadToolDetails } from "./read";
import type { SpotlightDetails } from "./spotlight";
import type { ToolCommandRenderDispatch } from "./tool-commands";
import type { CoordinationDetails } from "./wait";
import type { WriteToolDetails } from "./write";

const opaque = <T extends object>() => type("object | undefined").as<T | undefined>();
const outputMeta = opaque<OutputMeta>();
const diagnostics = opaque<FileDiagnosticsResult>();
const toolCommandDispatches = opaque<ToolCommandRenderDispatch[]>();
const asyncState = "'running' | 'completed' | 'failed' | 'cancelled'";
const editOperation = "'create' | 'delete' | 'update' | undefined";
const evalStatusEvents = type({ op: "string" }).array().or("undefined").as<EvalStatusEvent[] | undefined>();

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const exactly =
	<Expected>() =>
	<S extends { infer: unknown }>(schema: S & (Equal<S["infer"], Expected> extends true ? unknown : never)): S =>
		schema;

/** Validates the `details` of a `read` tool result ({@link ReadToolDetails}). */
export const readToolDetailsSchema = exactly<ReadToolDetails>()(
	type({
		"kind?": "'file' | 'url' | undefined",
		"proc?": opaque<ProcReadDetails>(),
		"cfg?": type({ path: "string", count: "number", modified: "number" }).or("undefined"),
		"displayTarget?": "string | undefined",
		"truncation?": type({
			"truncated?": "boolean | undefined",
			"truncatedBy?": "'lines' | 'bytes' | 'middle' | undefined",
			totalLines: "number",
			totalBytes: "number",
			"outputLines?": "number | undefined",
			"outputBytes?": "number | undefined",
			"elidedBytes?": "number | undefined",
			"elidedLines?": "number | undefined",
			"headLines?": "number | undefined",
			"tailLines?": "number | undefined",
			"partialByteWindows?": "boolean | undefined",
			"lastLinePartial?": "boolean | undefined",
			"firstLineExceedsLimit?": "boolean | undefined",
		}).or("undefined"),
		"isDirectory?": "boolean | undefined",
		"resolvedPath?": "string | undefined",
		"mediaPath?": "string | undefined",
		"suffixResolution?": type({ from: "string", to: "string", "raw?": "boolean | undefined" }).or("undefined"),
		"raw?": "boolean | undefined",
		"url?": "string | undefined",
		"finalUrl?": "string | undefined",
		"contentType?": "string | undefined",
		"method?": "string | undefined",
		"notes?": "string[] | undefined",
		"meta?": outputMeta,
		"fileSize?": "number | undefined",
		"totalLines?": "number | undefined",
		"rowPrefixes?": "boolean | undefined",
		"displayContent?": type({
			text: "string",
			startLine: "number",
			"lineNumbers?": type("number | null").array().or("undefined"),
		}).or("undefined"),
		"summary?": type({ lines: "number", elidedSpans: "number", elidedLines: "number" }).or("undefined"),
		"conflictCount?": "number | undefined",
		"displayReadTargets?": "string[] | undefined",
		"displayReadTargetLinks?": type("string | null").array().or("undefined"),
	}),
);

/** Validates the `details` of a `write` tool result ({@link WriteToolDetails}). */
export const writeToolDetailsSchema = exactly<WriteToolDetails>()(
	type({
		"diagnostics?": diagnostics,
		"meta?": outputMeta,
		"madeExecutable?": "boolean | undefined",
		"resolvedPath?": "string | undefined",
		"message?": opaque<CoordinationDetails>(),
		"proc?": opaque<ProcWriteDetails>(),
		"cfg?": type({
			path: "string",
			save: "boolean",
			previous: "string",
			value: "string",
			outcome: "'applied' | 'declined' | 'unchanged'",
			"effective?": "string | undefined",
			"presetEdit?": "string | undefined",
			"sessionEdit?": "true | undefined",
		}).or("undefined"),
		"touchesNoFiles?": "boolean | undefined",
	}),
);

const editPerFileResultSchema = type({
	path: "string",
	"checkoutNotice?": "string | undefined",
	diff: "string",
	"firstChangedLine?": "number | undefined",
	"diagnostics?": diagnostics,
	"op?": editOperation,
	"move?": "string | undefined",
	"isError?": "boolean | undefined",
	"errorText?": "string | undefined",
	"rejected?": "string | undefined",
	"displayErrorText?": "string | undefined",
	"meta?": outputMeta,
	"oldText?": "string | undefined",
	"newText?": "string | undefined",
	"snapshotsPruned?": "boolean | undefined",
	"sourcePath?": "string | undefined",
});

/** Validates the `details` of an `edit` tool result ({@link EditToolDetails}). */
export const editToolDetailsSchema = exactly<EditToolDetails>()(
	type({
		diff: "string",
		"diffOmitted?": "boolean | undefined",
		"errorKind?": "string | undefined",
		"rejected?": "string | undefined",
		"firstChangedLine?": "number | undefined",
		"diagnostics?": diagnostics,
		"op?": editOperation,
		"move?": "string | undefined",
		"meta?": outputMeta,
		"perFileResults?": editPerFileResultSchema.array().or("undefined"),
		"path?": "string | undefined",
		"checkoutNotice?": "string | undefined",
		"oldText?": "string | undefined",
		"newText?": "string | undefined",
		"snapshotsPruned?": "boolean | undefined",
		"sourcePath?": "string | undefined",
	}),
);

/** Validates the `details` of an `ast_edit` tool result ({@link AstEditToolDetails}). */
export const astEditToolDetailsSchema = exactly<AstEditToolDetails>()(
	type({
		totalReplacements: "number",
		filesTouched: "number",
		filesSearched: "number",
		applied: "boolean",
		limitReached: "boolean",
		"parseErrors?": "string[] | undefined",
		"parseErrorsTotal?": "number | undefined",
		"scopePath?": "string | undefined",
		"files?": "string[] | undefined",
		"fileReplacements?": type({ path: "string", count: "number" }).array().or("undefined"),
		"meta?": outputMeta,
		"displayContent?": "string | undefined",
		"searchPath?": "string | undefined",
		"cwd?": "string | undefined",
	}),
);

/** Validates the `details` of a `bash` tool result ({@link BashToolDetails}). */
export const bashToolDetailsSchema = exactly<BashToolDetails>()(
	type({
		"backgroundJobs?": opaque<readonly PublishedShellJob[]>(),
		"meta?": outputMeta,
		"timeoutSeconds?": "number | undefined",
		"requestedTimeoutSeconds?": "number | undefined",
		"timeoutDisabled?": "boolean | undefined",
		"wallTimeMs?": "number | undefined",
		"wallTimeNoticeEmitted?": "boolean | undefined",
		"exitCode?": "number | undefined",
		"timedOut?": "boolean | undefined",
		"outputIncomplete?": "boolean | undefined",
		"trace?": opaque<ShellTrace>(),
		"cwd?": "string | undefined",
		"cdSeparator?": "';' | undefined",
		"toolCommands?": toolCommandDispatches,
		"access?": "'read' | 'write' | 'execute' | undefined",
		"changes?": toolCommandDispatches,
		"changesOmitted?": "number | undefined",
		"spotlight?": opaque<SpotlightDetails>(),
		"job?": "string | undefined",
		"terminalId?": "string | undefined",
		"service?": type({
			name: "string",
			state: "string",
			ready: "boolean",
			timedOut: "boolean",
			"pid?": "number | undefined",
		}).or("undefined"),
		"async?": type({ state: asyncState, jobId: "string", type: "'bash'" }).or("undefined"),
	}),
);

const evalViewSchema = type({
	kind: "'table'",
	columns: type({ head: "string", "numeric?": "boolean | undefined" }).array(),
	rows: "string[][]",
})
	.or({ kind: "'json'", value: "unknown" })
	.or({ kind: "'markdown'", text: "string" });

const evalCellResultSchema = type({
	index: "number",
	"title?": "string | undefined",
	code: "string",
	"language?": "'python' | 'js' | undefined",
	output: "string",
	"views?": type({ text: "string", view: evalViewSchema }).array().or("undefined"),
	status: "'pending' | 'running' | 'complete' | 'error'",
	"durationMs?": "number | undefined",
	"exitCode?": "number | undefined",
	"statusEvents?": evalStatusEvents,
	"statusEventsElided?": "number | undefined",
});

/** Validates the `details` of an `eval` tool result ({@link EvalToolDetails}). */
export const evalToolDetailsSchema = exactly<EvalToolDetails>()(
	type({
		"cells?": evalCellResultSchema.array().or("undefined"),
		"images?": opaque<ImageContent[]>(),
		"statusEvents?": evalStatusEvents,
		"statusEventsElided?": "number | undefined",
		"changes?": toolCommandDispatches,
		"changesOmitted?": "number | undefined",
		"isError?": "boolean | undefined",
		"meta?": outputMeta,
		"language?": "'python' | 'js' | undefined",
		"languages?": type("'python' | 'js'").array().or("undefined"),
		"notice?": "string | undefined",
		"async?": type({ state: asyncState, jobId: "string", type: "'eval'" }).or("undefined"),
	}),
);
