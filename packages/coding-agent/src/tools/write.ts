import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import {
	BINARY_SNIFF_BYTES,
	errorMessage,
	isEnoent,
	isProbablyBinaryHeader,
	isRecord,
	prompt,
	untilAborted,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import {
	type ArchiveMemberContent,
	archiveFormatFromPath,
	assertInMemorySize,
	DEFAULT_ARCHIVE_LIMITS,
	isWritableArchiveFormat,
	parseArchivePathCandidates,
	readArchiveEntries,
	writeArchive,
} from "@oh-my-pi/pi-utils/ar";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import { readSnapshot } from "../commit/selective/journal";
import { detectLineEnding, normalizeToLF, restoreLineEndings } from "../edit/normalize";
import { InternalUrlRouter, sessionResolveContext, sessionWriteContext, type WriteUrlTarget } from "../internal-urls";
import { createLspWritethrough, type WritethroughCallback, writethroughNoop } from "../lsp";
import { getLspBatchRequest } from "../lsp/batch";
import { DeferredDiagnostics } from "../lsp/deferred-diagnostics";
import { getDiagnosticsLedger } from "../lsp/diagnostics-ledger";
import {
	cfgLspDiagnosticsDeduplicate,
	cfgLspDiagnosticsOnWrite,
	cfgLspEnabled,
	cfgLspFormatOnWrite,
	cfgLspRequestTimeout,
	cfgOperatorLspSources,
} from "../lsp/settings";
import { guardedCwdOf } from "./settings";
import writeDescription from "../prompts/tools/write.md" with { type: "text" };
import type { ToolSession } from "../sdk";
import { shortenPath } from "../utils/render-utils";
import { routeWriteThroughBridge, shouldRouteWriteThroughBridge } from "./acp-bridge";
import { truncateForPrompt } from "./approval";
import {
	assertJudgedTarget,
	earlierCalls,
	type FileTouchingTool,
	fileWriteOrder,
	type FoundTarget,
	type TargetFindingTool,
} from "./earlier-calls";
import { approvalTargetKey } from "./approval-targets";
import { assertEditableFile } from "./auto-generated-guard";
import { splitPathAndSel } from "@oh-my-pi/pi-utils";
import { recoverConflictUriPrefix } from "./conflict-detect";
import type { WriteToolDetails } from "./details/write";
import { docTopicsReadable } from "./doc-topics";
import { isReadTruncationNotice } from "./hashline-format";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";
import { outputMeta } from "./output-meta";
import { hasColumnTruncationClause, isColumnTruncationNotice } from "./output-meta-format";
import {
	formatPathRelativeToCwd,
	formatResolvedPathRelativeToCwd,
	probeLiteralPathExists,
	resolveToCwd,
	specialFileKind,
	writeDestination,
} from "./path-utils";
import { enforcePlanModeWrite, resolvePlanPath } from "./plan-mode-guard";
import { decodeUtf8Text } from "./read-format";
import { routeReadThroughBridge } from "./read-summary";
import {
	deleteRowByKey,
	deleteRowByRowId,
	insertRow,
	isSqliteFile,
	parseSqlitePathCandidates,
	resolveTableRowLookup,
	updateRowByKey,
	updateRowByRowId,
} from "./sqlite-reader";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { maybeWriteSnapshotHeader, stripWriteContent } from "./write-content";

const EXECUTABLE_NOTICE = "[Notice: Made executable via chmod +x]";
const STRIPPED_NOTE = "Note: auto-stripped hashline display prefixes from content before writing.";
const REFORMATTED_NOTE =
	"Note: the file on disk was reformatted on write and differs from what was sent (LSP format-on-write or the editor's format-on-save); read it again before anchoring further edits on it.";
const CHANGED_ON_DISK_NOTE =
	"Note: the file on disk changed after write and differs from what was sent; read it again before anchoring further edits on it.";
const URI_LIKE_WRITE_PATH_RE = /^([a-z][a-z0-9+.-]*):\/{1,2}(.*)$/i;
/** Bytes read per step while looking for a first line break past the binary sniff window. */
const LINE_BREAK_SCAN_BYTES = 64 * 1024;
/** A `conflict://` line that stands for a recorded side of the block, alone or after a block's id. */
const CONFLICT_SIDE_RE = /@(?:ours|theirs|base|both)\s*$/m;

/** Reject an unknown `scheme://` target (issue #6123) instead of creating a literal file by that name. */
function assertWriteTargetAddressable(target: string, router: InternalUrlRouter): void {
	const trimmed = target.trim();
	if (path.win32.isAbsolute(trimmed) || router.canHandle(trimmed)) return;
	const uriLike = trimmed.match(URI_LIKE_WRITE_PATH_RE);
	if (!uriLike) return;
	const scheme = uriLike[1]!.toLowerCase();
	const suggestion = router.spec(scheme) ? ` Did you mean '${scheme}://${uriLike[2]}'?` : "";
	throw new ToolError(
		`Unknown URI-like write target '${trimmed}'.${suggestion} Prefix the path with './' to write it as a filesystem path.`,
	);
}

/**
 * Refuse an empty write to a missing target ending in a read-tool selector (`src/foo.tsx:1-260:raw`,
 * issue #4618): a mis-dispatched read. Non-empty content is the escape hatch for such a filename.
 */
async function assertNotEmptySelectorWrite(
	target: string,
	content: string,
	isMissing: () => boolean | Promise<boolean>,
): Promise<void> {
	if (content.length > 0) return;
	const sel = splitPathAndSel(target).sel;
	if (sel === undefined || !(await isMissing())) return;
	throw new ToolError(
		`write target '${target}' ends with a read-tool selector ':${sel}' and no such file exists — refusing to create a literal file by that name. ` +
			`If you meant to read it, use read({ path: "${target}" }). ` +
			`If you truly intend to create this file, pass its contents in \`content\` (a non-empty write is never blocked).`,
	);
}

/**
 * Fail closed when a missing local target is a mis-dispatched read expression: a `;`-joined selector
 * list (issue #6809, any content) or an empty selector write. An existing or `"unknown"` path passes.
 */
async function assertNotReadSelectorMisfire(target: string, content: string, cwd: string): Promise<void> {
	const isMissing = async () => (await probeLiteralPathExists(target, cwd)) === "missing";
	const segments = target.split(";").map(segment => segment.trim());
	const selectorList =
		segments.length > 1 && segments.every(s => s.length > 0 && splitPathAndSel(s).sel !== undefined);
	if (selectorList && (await isMissing())) {
		throw new ToolError(
			`write target '${target}' is a semicolon-joined list of ${segments.length} read-tool selectors, not a filesystem path — refusing to create it. ` +
				`write creates a single file; issue one read() per path to read these ranges (e.g. read({ path: "<one path>:<range>" })).`,
		);
	}
	await assertNotEmptySelectorWrite(target, content, isMissing);
}

const writeSchema = type({
	path: "string",
	content: "string",
});

/**
 * Write arguments. `content` is required even where it is ignored (`proc://<id>/kill`): strict-mode
 * providers turn an optional property into a nullable one, and models then send `content: null`.
 */
export type WriteToolInput = typeof writeSchema.infer;

/** A string-typed write argument from unvalidated tool-call `args`. */
function stringArg(args: unknown, key: keyof WriteToolInput): string | undefined {
	const value = (args as Partial<WriteToolInput> | null | undefined)?.[key];
	return typeof value === "string" ? value : undefined;
}

/** A `read` notice that its projection is incomplete: truncation, or the column cap cutting long lines. */
function isReadProjectionNotice(line: string): boolean {
	return isReadTruncationNotice(line) || isColumnTruncationNotice(line);
}

/** `normalizeToLF(text).length` without the copy: each CRLF collapses to one LF; a lone CR stays one char. */
function lfNormalizedLength(text: string): number {
	let length = text.length;
	for (let at = text.indexOf("\r\n"); at !== -1; at = text.indexOf("\r\n", at + 2)) length--;
	return length;
}

/** The last non-blank line of `content`, bounded by CR or LF without normalizing; `undefined` when blank. */
function lastContentLine(content: string): string | undefined {
	const contentEnd = content.trimEnd().length;
	if (contentEnd === 0) return undefined;
	const start = Math.max(content.lastIndexOf("\n", contentEnd - 1), content.lastIndexOf("\r", contentEnd - 1)) + 1;
	let end = contentEnd;
	while (end < content.length && content[end] !== "\n" && content[end] !== "\r") end++;
	return content.slice(start, end);
}

/** Current text of a file a write replaces, through the ACP editor when it owns the file; ENOENT → undefined. */
async function readCurrentWriteSource(
	session: ToolSession,
	requestedPath: string,
	absolutePath: string,
): Promise<string | undefined> {
	const bridged = (await shouldRouteWriteThroughBridge(session, requestedPath, absolutePath))
		? await routeReadThroughBridge(session, absolutePath).catch(() => undefined)
		: undefined;
	if (bridged !== undefined) return bridged;
	return Bun.file(absolutePath)
		.text()
		.catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
}

/** UTF-16 length of a read projection's payload before its trailing truncation notice; `undefined` without one.
 * The payload, not the rendered length, is compared: a truncated line plus footer can outgrow the source. */
function readProjectionPayloadLength(content: string): number | undefined {
	const text = normalizeToLF(content);
	const contentEnd = text.trimEnd().length;
	if (contentEnd === 0) return undefined;
	const noticeStart = text.lastIndexOf("\n", contentEnd - 1) + 1;
	const noticeEnd = text.indexOf("\n", contentEnd);
	if (!isReadProjectionNotice(text.slice(noticeStart, noticeEnd === -1 ? text.length : noticeEnd))) return undefined;
	const payloadEnd = text.slice(0, noticeStart).trimEnd().length;
	// The payload keeps its last line's trailing whitespace: it ends at that line's LF.
	return payloadEnd === 0 ? 0 : text.indexOf("\n", payloadEnd);
}

/**
 * Refuse content that ends in an omp read truncation/column-cap notice when it would create an
 * incomplete file or replace the source (`readCurrent`, `undefined` when absent) with less of it.
 */
async function assertCompleteReadProjection(
	displayPath: string,
	rawContent: string,
	writeContent: string,
	readCurrent: () => Promise<string | undefined>,
): Promise<void> {
	const lastLine = lastContentLine(rawContent);
	if (lastLine === undefined || !isReadProjectionNotice(lastLine)) return;
	const currentContent = await readCurrent();
	const rawPayloadLength = readProjectionPayloadLength(rawContent);
	if (rawPayloadLength === undefined) return;
	if (currentContent === undefined) {
		// No source to discard, but the new file would be a silently incomplete copy ending in the notice.
		throw new ToolError(
			`Refusing to create '${displayPath}' from an incomplete read projection: the content ends with an omp read truncation notice, so the new file would be missing the omitted content and contain the notice. Re-read the omitted ranges and write the complete file.`,
		);
	}
	// A column-cap notice (or a truncation notice carrying the column clause) proves the page lossy
	// at any length: a cut line ends in `…`, and a line one column past the cap renders as long as its source.
	const columnCut = hasColumnTruncationClause(lastLine);
	if (!columnCut) {
		const payloadLength = writeContent === rawContent ? rawPayloadLength : lfNormalizedLength(writeContent);
		if (payloadLength >= lfNormalizedLength(currentContent)) return;
	}
	throw new ToolError(
		columnCut
			? `Refusing to overwrite '${displayPath}' with an incomplete read projection: the content ends with an omp read column-cap notice, so its cut lines would replace the full ones. Re-read the cut lines in raw mode and write the complete file, or use edit for a partial change.`
			: `Refusing to overwrite '${displayPath}' with an incomplete read projection: the content ends with an omp read truncation notice and covers less than the current source, so it would discard unseen content. Re-read the omitted ranges and write the complete file, or use edit for a partial change.`,
	);
}

/** Append a note line to the first text block of `result` (mutated in place). */
function appendNoteToResult(result: AgentToolResult<WriteToolDetails>, note: string): void {
	const firstText = result.content.find(block => block.type === "text");
	if (firstText?.type === "text") {
		firstText.text = firstText.text.length > 0 ? `${firstText.text}\n${note}` : note;
	} else {
		result.content.push({ type: "text", text: note });
	}
}

/**
 * `chmod a+x` a file whose content starts with an interpreter shebang (not a Rust `#![`).
 * Failures never fail the write; returns whether execute bits actually stuck (Windows may ignore it).
 */
async function maybeMarkExecutableForShebang(absolutePath: string, content: string): Promise<boolean> {
	if (!content.startsWith("#!") || content.startsWith("#![")) return false;
	try {
		const currentMode = (await fs.stat(absolutePath)).mode & 0o7777;
		const newMode = currentMode | 0o111;
		if (newMode === currentMode) return false;
		await fs.chmod(absolutePath, newMode);
		return ((await fs.stat(absolutePath)).mode & 0o111) === 0o111;
	} catch {
		return false;
	}
}

/** Line-ending and BOM convention of a text file a write is about to replace. */
interface TextFileConvention {
	bom: boolean;
	crlf: boolean;
}

/** BOM and first-line-break convention of the `size`-byte file (the rule `edit` applies); `undefined` when binary. */
async function readTextFileConvention(
	absolutePath: string,
	size: number,
	signal: AbortSignal | undefined,
): Promise<TextFileConvention | undefined> {
	const file = Bun.file(absolutePath);
	let chunk = await file.slice(0, BINARY_SNIFF_BYTES).bytes();
	if (isProbablyBinaryHeader(chunk)) return undefined;
	const bom = chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf;
	let offset = 0;
	let previous: number | undefined;
	for (;;) {
		const lf = chunk.indexOf(0x0a);
		if (lf !== -1) return { bom, crlf: (lf > 0 ? chunk[lf - 1] : previous) === 0x0d };
		offset += chunk.length;
		if (chunk.length === 0 || offset >= size) return { bom, crlf: false };
		signal?.throwIfAborted();
		previous = chunk[chunk.length - 1];
		chunk = await file.slice(offset, offset + LINE_BREAK_SCAN_BYTES).bytes();
	}
}

/** Give LF `content` the CRLF endings and BOM of the file it replaces unless it has its own; `applied` says what. */
function applyTextFileConvention(
	content: string,
	convention: TextFileConvention | undefined,
): { text: string; applied: TextFileConvention } {
	const crlf = convention?.crlf === true && content.includes("\n") && !content.includes("\r");
	const text = crlf ? restoreLineEndings(content, "\r\n") : content;
	const bom = convention?.bom === true && text.length > 0 && !text.startsWith("\uFEFF");
	return { text: bom ? `\uFEFF${text}` : text, applied: { bom, crlf } };
}

/** Name each `applied` convention `finalText` still has (a formatter may have removed it again). */
function textFileConventionNote(applied: TextFileConvention, finalText: string): string | undefined {
	const kept: string[] = [];
	if (applied.crlf && detectLineEnding(finalText) === "\r\n") kept.push("CRLF line endings");
	if (applied.bom && finalText.startsWith("\uFEFF")) kept.push("UTF-8 BOM");
	return kept.length === 0 ? undefined : `Note: kept the replaced file's ${kept.join(" and ")}.`;
}

/** A file a write changes, as {@link FoundTarget} describes it. */
type WrittenFile = Required<Pick<FoundTarget, "file" | "location">> & Pick<FoundTarget, "member">;

interface ResolvedArchiveWritePath {
	absolutePath: string;
	archivePath: string;
	archiveSubPath: string;
	exists: boolean;
}

interface ResolvedSqliteWritePath {
	absolutePath: string;
	sqlitePath: string;
	table: string;
	key?: string;
	exists: boolean;
}

/** Stat of `absolutePath`, or `undefined` when it or a parent component does not exist. */
async function statIfExists(absolutePath: string) {
	try {
		return await Bun.file(absolutePath).stat();
	} catch (error) {
		if (isEnoent(error) || (isRecord(error) && error.code === "ENOTDIR")) return undefined;
		throw error;
	}
}

function normalizeArchiveWriteSubPath(rawPath: string): string {
	const normalized = rawPath.replace(/\\/g, "/");
	if (normalized.endsWith("/")) throw new ToolError("Archive write path must target a file, not a directory");
	const parts = normalized.split("/").filter(part => part && part !== ".");
	if (parts.includes("..")) throw new ToolError("Archive path cannot contain '..'");
	if (parts.length === 0) throw new ToolError("Archive write path must target a file inside the archive");
	return parts.join("/");
}

function parseSqliteWriteTarget(subPath: string, queryString: string): { table: string; key?: string } {
	if (queryString.trim().length > 0) throw new ToolError("SQLite write paths do not support query parameters");
	const normalized = subPath.replace(/^:+/, "").trim();
	const separatorIndex = normalized.indexOf(":");
	const table = separatorIndex === -1 ? normalized : normalized.slice(0, separatorIndex);
	const key = separatorIndex === -1 ? undefined : normalized.slice(separatorIndex + 1);
	if (!table) throw new ToolError("SQLite write path must target a table");
	if (key?.length === 0) throw new ToolError("SQLite row writes require a non-empty row key");
	return { table, key };
}

/** Insert (no key), update (key + JSON5 object), or delete (key + blank content) one row; returns the result line. */
function writeSqliteRow(db: Database, table: string, key: string | undefined, content: string): string {
	if (content.trim().length === 0) {
		if (!key) throw new ToolError("SQLite deletes require a row key in the path");
		const lookup = resolveTableRowLookup(db, table);
		const deleted = lookup.kind === "pk" ? deleteRowByKey(db, table, lookup, key) : deleteRowByRowId(db, table, key);
		return deleted > 0 ? `Deleted row '${key}' from ${table}` : `No row deleted from ${table} for key '${key}'`;
	}
	let row: unknown;
	try {
		row = Bun.JSON5.parse(content);
	} catch (error) {
		throw new ToolError(`SQLite write content must be valid JSON5: ${errorMessage(error)}`);
	}
	if (!isRecord(row)) throw new ToolError("SQLite write content must be a JSON object");
	if (!key) {
		insertRow(db, table, row);
		return `Inserted row into ${table}`;
	}
	const lookup = resolveTableRowLookup(db, table);
	const updated =
		lookup.kind === "pk" ? updateRowByKey(db, table, lookup, key, row) : updateRowByRowId(db, table, key, row);
	return updated > 0 ? `Updated row '${key}' in ${table}` : `No row updated in ${table} for key '${key}'`;
}

/**
 * The one target a `path` argument names: a pasted `[path#TAG]` header unwrapped, a read selector peeled, and
 * `<file>:conflict://N` normalized to its URL (with a note for the model).
 */
function recoverWriteTarget(rawPath: string): { path: string; note?: string } {
	const router = InternalUrlRouter.instance();
	return recoverConflictUriPrefix(router.peelWriteSelector(unwrapHashlineHeaderPath(rawPath), "write"));
}

/** Creates or overwrites files (and archive members / SQLite rows) with optional LSP formatting and diagnostics. */
export class WriteTool implements AgentTool<typeof writeSchema, WriteToolDetails>, FileTouchingTool, TargetFindingTool {
	readonly name = "write";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const rawPath = stringArg(args, "path");
		if (rawPath === undefined) return "write";
		// Unwrap a hashline `[path#TAG]` wrapper (parity with execute) so it gets the bare URL's tier.
		const router = InternalUrlRouter.instance();
		return router.writeTier(unwrapHashlineHeaderPath(rawPath), stringArg(args, "content"), this.session);
	};
	/** Always a write for later calls of its batch, whatever its approval tier (a `local://` write needs none) (#22180). */
	readonly effect = "write";
	readonly formatApprovalDetails = (args: unknown): string[] => [
		`Path: ${truncateForPrompt(stringArg(args, "path") ?? "(missing)")}`,
		`Content:\n${truncateForPrompt(stringArg(args, "content") ?? "")}`,
	];
	#targetKey(target: string): string | undefined {
		return approvalTargetKey(this.session.cwd, target, guardedCwdOf(this.session.settings, this.session.cwd));
	}
	/** `always-ask-cached` key: the unwrapped target path, so all writes to one file share a grant. */
	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const rawPath = stringArg(args, "path");
		if (!rawPath) return undefined;
		const key = this.#targetKey(unwrapHashlineHeaderPath(rawPath));
		return key === undefined ? undefined : [key];
	};
	/**
	 * The file this call writes, keyed as {@link approvalCacheTargets} keys it. A URL whose handler rewrites a local
	 * file (`conflict://N`) names that file, so calls on it wait for each other; `undefined` (wait for every
	 * earlier write) when the handler cannot name it.
	 */
	touchedFiles(args: unknown): readonly string[] | undefined {
		const rawPath = stringArg(args, "path");
		if (rawPath === undefined) return this.approvalCacheTargets(args);
		let rewritten: string | undefined | null;
		try {
			rewritten = InternalUrlRouter.instance().rewrittenFile(recoverWriteTarget(rawPath).path, this.session);
		} catch {
			return undefined;
		}
		if (rewritten === null) return this.approvalCacheTargets(args);
		const key = rewritten === undefined ? undefined : this.#targetKey(rewritten);
		return key === undefined ? undefined : [key];
	}
	readonly label = "Write";
	get description(): string {
		// The archive/SQLite target grammar lives in `help://read/sources`; inline it when that doc is unreachable.
		return prompt.render(writeDescription, { readActive: docTopicsReadable(this.session) });
	}
	readonly parameters = writeSchema;
	readonly strict = true;
	readonly loadMode = "essential";

	/**
	 * Matchers see the text the call puts in the file: not its JSON-escaped argument encoding, and without the copied
	 * display prefixes {@link execute} strips.
	 */
	matcherDigest(args: unknown): string | undefined {
		const content = stringArg(args, "content");
		const rawPath = stringArg(args, "path");
		if (content === undefined || rawPath === undefined) return content;
		try {
			const target = recoverWriteTarget(rawPath).path;
			const url = InternalUrlRouter.instance().writeTarget(target);
			// A conflict:// handler takes its content verbatim and strips every copied prefix itself.
			if (url?.url.protocol === "conflict:") return stripWriteContent(this.session, content).text;
			return this.#cleanContent(target, url, content).text;
		} catch {
			// Nothing is written: `execute` refuses the path.
			return content;
		}
	}

	/**
	 * `content` as a write to `target` (at `url`, when it is one) hands it on: text payloads lose hashline display
	 * prefixes copied from read output; verbatim payloads (messages, stdin, setting values, conflict directives) reach
	 * their handler as written.
	 */
	#cleanContent(
		target: string,
		url: WriteUrlTarget | undefined,
		content: string,
	): { text: string; stripped: boolean } {
		if (url?.spec.write?.payload === "verbatim") return { text: content, stripped: false };
		return stripWriteContent(this.session, content, {
			targetPath: url ? undefined : resolveToCwd(target, this.session.cwd),
		});
	}

	/** The file the call writes, unwrapped as {@link execute} and then `resolvePlanPath` unwrap a `[path#TAG]` header. */
	matcherPaths(args: unknown): readonly string[] | undefined {
		const rawPath = stringArg(args, "path");
		return rawPath ? [unwrapHashlineHeaderPath(unwrapHashlineHeaderPath(rawPath))] : undefined;
	}

	/** A `conflict://` write of a recorded side (`@ours`) writes text its content does not hold, so no prefilter can rule it out. */
	matcherSections(args: unknown): readonly { path: string; text: string; partial: boolean }[] | undefined {
		const content = stringArg(args, "content");
		if (content === undefined || !CONFLICT_SIDE_RE.test(content)) return undefined;
		const router = InternalUrlRouter.instance();
		const files = this.matcherPaths(args)?.filter(
			named => router.rewrittenFile(recoverConflictUriPrefix(named).path, this.session) !== null,
		);
		return files?.map(named => ({ path: named, text: content, partial: true }));
	}

	/**
	 * The files the call would change now, links followed: the file its path names, the archive or database holding the
	 * member or row it names, the file behind a URL, or each file a `conflict://` write resolves blocks in. None when
	 * the path cannot be resolved, which {@link execute} then reports.
	 */
	async findTargets(args: unknown): Promise<FoundTarget[]> {
		const named = this.matcherPaths(args)?.[0];
		const rawPath = stringArg(args, "path");
		if (named === undefined || rawPath === undefined) return [];
		let files: WrittenFile[];
		try {
			files = await this.#filesOf(recoverWriteTarget(rawPath).path, named, stringArg(args, "content") ?? "");
		} catch {
			return [];
		}
		return Promise.all(
			files.map(async file => ({
				...file,
				path: named,
				canonical: await writeDestination(file.location),
			})),
		);
	}

	/** The files a write of `content` to `target` changes, resolved as {@link execute} resolves them. */
	async #filesOf(target: string, named: string, content: string): Promise<WrittenFile[]> {
		const router = InternalUrlRouter.instance();
		const display = (location: string) => formatResolvedPathRelativeToCwd(location, this.session.cwd);
		const url = router.writeTarget(target);
		if (url?.spec.write?.via === "handler") {
			const files = await router.changedFiles(target, content, this.session);
			return files.map(location => ({ file: display(location), location }));
		}
		const archive = await this.#resolveArchiveWritePath(target);
		if (archive) {
			const location = archive.absolutePath;
			return [{ file: display(location), location, member: archive.archiveSubPath }];
		}
		const database = await this.#resolveSqliteWritePath(target);
		if (database) {
			const { absolutePath: location, table, key } = database;
			return [{ file: display(location), location, member: key === undefined ? table : `${table}:${key}` }];
		}
		const location = await resolvePlanPath(this.session, target);
		return [{ file: url ? display(location) : named, location }];
	}

	readonly #deferredDiagnostics: DeferredDiagnostics | undefined;

	constructor(private readonly session: ToolSession) {
		this.#deferredDiagnostics = session.queueDeferredDiagnostics ? new DeferredDiagnostics(session) : undefined;
	}

	/** Resolves the LSP writethrough from the current `lsp.*` settings so changes apply to the next write. */
	#lspWritethrough(): { writethrough: WritethroughCallback; deferred: DeferredDiagnostics | undefined } {
		const { settings } = this.session;
		if (!(this.session.enableLsp ?? true) || !cfgLspEnabled.get(settings)) {
			return { writethrough: writethroughNoop, deferred: undefined };
		}
		const enableDiagnostics = cfgLspDiagnosticsOnWrite.get(settings);
		const dedup = enableDiagnostics && cfgLspDiagnosticsDeduplicate.get(settings);
		const writethrough = createLspWritethrough(this.session.cwd, {
			enableFormat: cfgLspFormatOnWrite.get(settings),
			enableDiagnostics,
			transformDiagnostics: dedup
				? (path, result) => getDiagnosticsLedger(this.session).reduce(path, result)
				: undefined,
			requestTimeoutSec: cfgLspRequestTimeout.get(settings),
			sourcePolicy: cfgOperatorLspSources.get(settings),
		});
		return { writethrough, deferred: enableDiagnostics ? this.#deferredDiagnostics : undefined };
	}

	/** First `archive:member` split whose archive exists as a file, else the last split as a new archive. */
	async #resolveArchiveWritePath(writePath: string, signal?: AbortSignal): Promise<ResolvedArchiveWritePath | null> {
		const candidates = parseArchivePathCandidates(writePath).filter(candidate => candidate.archivePath !== writePath);
		const last = candidates.at(-1);
		if (!last) return null;
		const fallback: ResolvedArchiveWritePath = {
			absolutePath: await resolvePlanPath(this.session, last.archivePath, signal),
			archivePath: last.archivePath,
			archiveSubPath: normalizeArchiveWriteSubPath(last.subPath),
			exists: false,
		};
		for (const { archivePath, subPath } of candidates) {
			const absolutePath = await resolvePlanPath(this.session, archivePath, signal);
			const stat = await statIfExists(absolutePath);
			if (stat && !stat.isDirectory()) {
				return { absolutePath, archivePath, archiveSubPath: normalizeArchiveWriteSubPath(subPath), exists: true };
			}
		}
		return fallback;
	}

	async #writeArchiveEntry(
		resolved: ResolvedArchiveWritePath,
		displayPath: string,
		content: string,
		contentBytes: number,
		rawContent: string,
		signal?: AbortSignal,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const { absolutePath, archiveSubPath } = resolved;
		const parentDir = path.dirname(absolutePath);
		await fs.mkdir(parentDir, { recursive: true });
		// Canonicalize so every spelling (symlinks, a not-yet-existing archive) locks the same resource.
		const finalPath = await fs.realpath(absolutePath).catch(async error => {
			if (!isEnoent(error)) throw error;
			return path.join(await fs.realpath(parentDir), path.basename(absolutePath));
		});
		// A realpath swap can land on a name without an archive extension; rewrite it as a plain tar.
		const format = archiveFormatFromPath(finalPath) ?? "tar";
		if (!isWritableArchiveFormat(format)) {
			throw new ToolError(`Writing entries inside ${format} archives is not supported (read-only format).`);
		}

		return withFileLock(
			finalPath,
			async () => {
				signal?.throwIfAborted();
				// A second writer may have created the archive while this one waited.
				const exists = resolved.exists || (await statIfExists(finalPath)) !== undefined;
				let entries: Map<string, ArchiveMemberContent> = new Map();
				if (exists) {
					try {
						// A plain tar indexes lazily, so nothing upstream bounds its size; the
						// rewrite holds every member in memory, so reject before reading any.
						if (format === "tar") assertInMemorySize((await fs.stat(finalPath)).size, DEFAULT_ARCHIVE_LIMITS);
						entries = await readArchiveEntries({ path: finalPath, format });
					} catch (error) {
						throw new ToolError(errorMessage(error));
					}
				}
				const writeTarget = `${resolved.archivePath}:${archiveSubPath}`;
				const existing = entries.get(archiveSubPath);
				await assertNotEmptySelectorWrite(writeTarget, content, () => existing === undefined);
				await assertCompleteReadProjection(writeTarget, rawContent, content, async () =>
					existing instanceof Uint8Array ? (decodeUtf8Text(existing) ?? undefined) : undefined,
				);
				entries.set(archiveSubPath, content);

				// Publish atomically under the lock; a unique temp path avoids stale leftovers.
				const tmpPath = `${finalPath}.tmp-${process.pid}-${Bun.randomUUIDv7()}`;
				try {
					await writeArchive(tmpPath, format, entries);
					signal?.throwIfAborted();
					await fs.rename(tmpPath, finalPath);
				} catch (error) {
					await fs.rm(tmpPath, { force: true }).catch(() => {});
					throw new ToolError(errorMessage(error));
				}
				return {
					content: [{ type: "text", text: `Successfully wrote ${contentBytes} bytes to ${displayPath}` }],
					details: { resolvedPath: absolutePath },
				};
			},
			{ signal },
		);
	}

	/** First `db:table[:key]` split whose database is a SQLite file, else the last as missing; `null` if none. */
	async #resolveSqliteWritePath(writePath: string, signal?: AbortSignal): Promise<ResolvedSqliteWritePath | null> {
		const candidates = parseSqlitePathCandidates(writePath).filter(candidate => candidate.sqlitePath !== writePath);
		const last = candidates.at(-1);
		if (!last) return null;
		const fallback: ResolvedSqliteWritePath = {
			absolutePath: await resolvePlanPath(this.session, last.sqlitePath, signal),
			sqlitePath: last.sqlitePath,
			...parseSqliteWriteTarget(last.subPath, last.queryString),
			exists: false,
		};
		let sawExistingNonSqlite = false;
		for (const { sqlitePath, subPath, queryString } of candidates) {
			const target = parseSqliteWriteTarget(subPath, queryString);
			const absolutePath = await resolvePlanPath(this.session, sqlitePath, signal);
			const stat = await statIfExists(absolutePath);
			if (!stat || stat.isDirectory()) continue;
			const kind = specialFileKind(stat);
			if (kind) {
				throw new ToolError(`Cannot write '${sqlitePath}': it is a ${kind}, not a regular file or directory.`);
			}
			if (await isSqliteFile(absolutePath)) return { absolutePath, sqlitePath, ...target, exists: true };
			sawExistingNonSqlite = true;
		}
		return sawExistingNonSqlite ? null : fallback;
	}

	async #writeSqliteRow(
		displayPath: string,
		content: string,
		{ absolutePath, table, key, exists }: ResolvedSqliteWritePath,
	): Promise<AgentToolResult<WriteToolDetails>> {
		const notFound = () => new ToolError(`SQLite database '${displayPath}' not found`);
		if (!exists) throw notFound();
		try {
			using db = new Database(absolutePath, { create: false, strict: true });
			db.run("PRAGMA busy_timeout = 3000");
			// FK enforcement is per-connection and off by default; honor REFERENCES and ON DELETE/UPDATE.
			db.run("PRAGMA foreign_keys = ON");
			return toolResult<WriteToolDetails>({ resolvedPath: absolutePath })
				.text(writeSqliteRow(db, table, key, content))
				.sourcePath(absolutePath)
				.done();
		} catch (error) {
			if (isEnoent(error)) throw notFound();
			throw error instanceof ToolError ? error : new ToolError(errorMessage(error));
		}
	}

	async execute(
		toolCallId: string,
		{ path: rawPath, content }: WriteToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<WriteToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<WriteToolDetails>> {
		// After the batch's earlier commands and its earlier calls on this file (or on files they cannot name);
		// writes to other files run alongside. The batch's last edit/write waits for all the others first: its LSP
		// flush covers their files.
		const earlier = earlierCalls(
			context,
			signal,
			fileWriteOrder(this.touchedFiles({ path: rawPath }), context?.toolCall),
		);
		if (earlier) await earlier;
		// Downstream decisions must see one target.
		const router = InternalUrlRouter.instance();
		const recovered = recoverWriteTarget(rawPath);
		const judged = context?.judgedTargets;
		const path = recovered.path;
		const target = router.writeTarget(path);
		const policy = target?.spec.write;
		// Coordination writes touch no files, so neither file gate applies to them.
		const touchesNoFiles =
			policy?.scope === "coordination" || (target !== undefined && policy?.cancels?.(target.url) === true);
		const emitWriteProgress = (byteLength: number, displayPath: string, resolvedPath?: string) =>
			onUpdate?.({
				content: [{ type: "text", text: `Writing ${byteLength} bytes to ${shortenPath(displayPath)}...` }],
				details: resolvedPath ? { resolvedPath } : {},
			});
		return untilAborted(signal, async () => {
			const verbatim = policy?.payload === "verbatim";
			const { text: cleanContent, stripped } = this.#cleanContent(path, target, content);
			const cleanBytes = Buffer.byteLength(cleanContent, "utf8");
			assertWriteTargetAddressable(path, router);
			if (target) {
				if (policy?.via === "handler") {
					if (!verbatim) {
						await assertCompleteReadProjection(path, content, cleanContent, () =>
							router.resolve(path, sessionResolveContext(this.session, { signal })).then(
								// Bytes were never read as text, so no read projection of them can be truncated.
								({ content: current }) => (typeof current === "string" ? current : undefined),
								// A missing target has no source to discard, as for a new disk file.
								error => {
									if (!isEnoent(error)) throw error;
									return undefined;
								},
							),
						);
					}
					if (!touchesNoFiles) {
						await enforcePlanModeWrite(this.session, path, { op: "update", signal });
					}
					emitWriteProgress(cleanBytes, path);
					const handlerResult = await router.write(
						path,
						cleanContent,
						sessionWriteContext(this.session, { signal, toolCall: { id: toolCallId, onUpdate, context } }),
					);
					// The flag tells the prewalk gate this write was not implementation work.
					const fileFreeDetails: WriteToolDetails = touchesNoFiles ? { touchesNoFiles: true } : {};
					if (handlerResult) {
						const result: AgentToolResult<WriteToolDetails> = {
							content: handlerResult.content,
							details: { ...handlerResult.details, ...fileFreeDetails },
							isError: handlerResult.isError,
							useless: handlerResult.useless,
						};
						if (recovered.note) appendNoteToResult(result, recovered.note);
						return result;
					}
					const resultText = `Successfully wrote ${cleanBytes} bytes to ${path}`;
					return {
						content: [{ type: "text", text: stripped ? `${resultText}\n${STRIPPED_NOTE}` : resultText }],
						details: fileFreeDetails,
					};
				}
				// Read-only scheme: the router rejects the write with its uniform error. `via: "file"`
				// falls through so the pipeline below writes the located target (resolvePlanPath).
				if (!policy) await router.write(path, cleanContent);
			}

			const archive = await this.#resolveArchiveWritePath(path, signal);
			if (archive) {
				const op = archive.exists ? "update" : "create";
				await enforcePlanModeWrite(this.session, archive.archivePath, { op, signal });
				const displayPath = `${formatPathRelativeToCwd(archive.absolutePath, this.session.cwd)}:${archive.archiveSubPath}`;
				emitWriteProgress(cleanBytes, displayPath, archive.absolutePath);
				await assertJudgedTarget(judged, archive.absolutePath, displayPath);
				const result = await this.#writeArchiveEntry(
					archive,
					displayPath,
					cleanContent,
					cleanBytes,
					content,
					signal,
				);
				if (stripped) appendNoteToResult(result, STRIPPED_NOTE);
				return result;
			}

			const sqlite = await this.#resolveSqliteWritePath(path, signal);
			if (sqlite) {
				await enforcePlanModeWrite(this.session, sqlite.sqlitePath, { op: "update", signal });
				emitWriteProgress(cleanBytes, path, sqlite.absolutePath);
				await assertJudgedTarget(judged, sqlite.absolutePath, path);
				const result = await this.#writeSqliteRow(path, cleanContent, sqlite);
				if (stripped) appendNoteToResult(result, STRIPPED_NOTE);
				return result;
			}

			await assertNotReadSelectorMisfire(path, cleanContent, this.session.cwd);
			await enforcePlanModeWrite(this.session, path, { op: "create", signal });
			const absolutePath = await resolvePlanPath(this.session, path, signal);
			// A located URL write keeps its URL identity in progress, results, and the hashline header.
			const displayPath = target ? path : formatPathRelativeToCwd(absolutePath, this.session.cwd);
			const batchRequest = getLspBatchRequest(context?.toolCall);

			const existing = await fs.stat(absolutePath).catch(() => undefined);
			if (target && existing?.isDirectory()) {
				throw new ToolError(`${target.url.protocol}// URL must resolve to a file: ${path}`);
			}
			const kind = existing && specialFileKind(existing);
			if (kind) {
				throw new ToolError(`Cannot write '${path}': it is a ${kind}, not a regular file or directory.`);
			}
			if (existing) {
				// Overwriting a live SQLite database or `-shm` destroys it (issue #15586).
				try {
					assertNotHeldOpen(absolutePath);
				} catch (error) {
					throw new ToolError(`Cannot write '${path}': ${errorMessage(error)}`);
				}
				await assertEditableFile(absolutePath, path, this.session.settings);
			}
			await assertCompleteReadProjection(displayPath, content, cleanContent, () =>
				readCurrentWriteSource(this.session, path, absolutePath),
			);

			// An ACP editor saves with its buffer's own line endings and encoding, so a write routed to
			// it goes as given. Elsewhere an unreadable file keeps today's behavior.
			const bridge = this.session.getClientBridge?.();
			const editorOwnsFile =
				bridge?.capabilities.writeTextFile === true &&
				bridge.writeTextFile !== undefined &&
				(await shouldRouteWriteThroughBridge(this.session, path, absolutePath));
			const convention =
				existing?.isFile() && !editorOwnsFile
					? await readTextFileConvention(absolutePath, existing.size, signal).catch(() => undefined)
					: undefined;
			// `untilAborted` has already rejected the call if it was cancelled during the scan; don't write.
			signal?.throwIfAborted();
			const { text: writeContent, applied } = applyTextFileConvention(cleanContent, convention);
			const writeBytes = writeContent === cleanContent ? cleanBytes : Buffer.byteLength(writeContent, "utf8");
			emitWriteProgress(writeBytes, displayPath, absolutePath);

			const before = this.session.recordFileChange ? await readSnapshot(absolutePath) : undefined;
			const fileResult = (
				finalContent: string,
				bytes: number,
				madeExecutable: boolean,
				options: {
					conventionNote?: string;
					diagnostics?: WriteToolDetails["diagnostics"];
					reformatted?: boolean;
					changedOnDisk?: boolean;
				} = {},
			): AgentToolResult<WriteToolDetails> => {
				const { conventionNote, diagnostics, reformatted = false, changedOnDisk = false } = options;
				if (before) {
					this.session.recordFileChange?.({
						path: absolutePath,
						tool: "write",
						before: before.text,
						after: finalContent,
					});
				}
				const lines = [
					maybeWriteSnapshotHeader(this.session, absolutePath, finalContent, displayPath),
					`Successfully wrote ${bytes} bytes to ${displayPath}`,
					stripped ? STRIPPED_NOTE : undefined,
					conventionNote,
					reformatted ? REFORMATTED_NOTE : changedOnDisk ? CHANGED_ON_DISK_NOTE : undefined,
					madeExecutable ? EXECUTABLE_NOTICE : undefined,
				];
				return {
					content: [{ type: "text", text: lines.filter(Boolean).join("\n") }],
					details: {
						resolvedPath: absolutePath,
						madeExecutable: madeExecutable || undefined,
						...(diagnostics && {
							diagnostics,
							meta: outputMeta()
								.diagnostics(diagnostics.summary, diagnostics.messages ?? [])
								.get(),
						}),
					},
				};
			};

			await assertJudgedTarget(judged, absolutePath, displayPath);
			// Editor-visible paths go through the ACP bridge; internal artifacts (local:// plans) are OMP's.
			const bridgeWrite = await routeWriteThroughBridge(this.session, path, absolutePath, cleanContent, signal);
			if (bridgeWrite) {
				// Key the header and executable bit on the verified post-write content so a drifted
				// write (client format-on-save) still hands back a tag that matches the disk.
				const madeExecutable = await maybeMarkExecutableForShebang(absolutePath, bridgeWrite.text);
				const bridgeBytes =
					bridgeWrite.text === cleanContent ? cleanBytes : Buffer.byteLength(bridgeWrite.text, "utf8");
				return fileResult(bridgeWrite.text, bridgeBytes, madeExecutable, {
					reformatted: bridgeWrite.driftedFromRequest,
				});
			}

			const { writethrough, deferred } = this.#lspWritethrough();
			// Linters read a shebang's execute bits (Ruff's EXE001), so they are set once the final
			// bytes land, before the writethrough collects diagnostics for them.
			let madeExecutable = false;
			const result = await writethrough(
				absolutePath,
				writeContent,
				signal,
				undefined,
				batchRequest && {
					...batchRequest,
					onFormatted: (formattedFrom, formatted) => {
						if (!before) return;
						this.session.recordFileChange?.({
							path: absolutePath,
							tool: "write",
							before: formattedFrom,
							after: formatted,
						});
					},
				},
				dst => deferred?.begin(dst),
				async committed => {
					madeExecutable = await maybeMarkExecutableForShebang(absolutePath, committed);
				},
			);
			if (!deferred || batchRequest?.flush === false) {
				this.session.bumpFileMutationVersion?.(absolutePath);
			}
			const { finalContent } = result;
			const finalBytes = finalContent === writeContent ? writeBytes : Buffer.byteLength(finalContent, "utf8");
			// A non-final batch entry returns before the batch's formatter runs: claim nothing yet.
			const conventionNote =
				batchRequest?.flush === false ? undefined : textFileConventionNote(applied, finalContent);
			const changedOnWrite = batchRequest?.flush !== false && finalContent !== writeContent;
			const reformatted = changedOnWrite && Boolean(result.formatted);
			return fileResult(finalContent, finalBytes, madeExecutable, {
				conventionNote,
				diagnostics: result.diagnostics,
				reformatted,
				changedOnDisk: changedOnWrite && !reformatted,
			});
		});
	}
}
