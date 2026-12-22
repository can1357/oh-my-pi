import type { Database } from "bun:sqlite";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { errorMessage, openSqliteReader } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../sdk";
import { type ReadToolDetails, splitPathAndSel } from "./details/read";
import { applyListLimit } from "./list-limit";
import type { LimitsInput } from "./output-meta";
import { resolveReadPath } from "./path-utils";
import {
	buildInMemorySelectorResult,
	markRawSuffixResolution,
	prependSuffixResolutionNotice,
	toReadTruncationStats,
} from "./read-format";
import { isRawSelector, type ParsedSelector, parseSelSafe } from "./read-selector";
import {
	findSuffixMatchCached,
	isNotFoundError,
	isRemoteMountPath,
	type SuffixMatchCache,
} from "./read-path-resolution";
import * as sqlite from "./sqlite-reader";
import { DEFAULT_MAX_LINES, truncateHead } from "./streaming-output";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

interface ResolvedSqliteReadPath {
	absolutePath: string;
	sqliteSubPath: string;
	queryString: string;
	suffixResolution?: { from: string; to: string };
}

/** Throws when the path cannot be stat'ed; a FIFO or device is never sniffed, since that can block. */
async function isSqliteRegularFile(absolutePath: string): Promise<boolean> {
	const stat = await Bun.file(absolutePath).stat();
	return stat.isFile() && (await sqlite.isSqliteFile(absolutePath));
}

export async function resolveSqliteReadPath(
	session: ToolSession,
	readPath: string,
	suffixCache: SuffixMatchCache,
	signal?: AbortSignal,
): Promise<ResolvedSqliteReadPath | null> {
	for (const { sqlitePath, subPath, queryString } of sqlite.parseSqlitePathCandidates(readPath)) {
		const absolutePath = await resolveReadPath(sqlitePath, session.cwd);
		try {
			if (await isSqliteRegularFile(absolutePath)) return { absolutePath, sqliteSubPath: subPath, queryString };
			continue;
		} catch (error) {
			if (!isNotFoundError(error) || isRemoteMountPath(absolutePath)) continue;
		}
		const suffixMatch = await findSuffixMatchCached(session, suffixCache, sqlitePath, signal);
		if (!suffixMatch) continue;
		try {
			if (await isSqliteRegularFile(suffixMatch.absolutePath)) {
				return {
					absolutePath: suffixMatch.absolutePath,
					sqliteSubPath: subPath,
					queryString,
					suffixResolution: { from: sqlitePath, to: suffixMatch.displayPath },
				};
			}
		} catch (retryError) {
			if (!isNotFoundError(retryError)) throw retryError;
		}
	}

	// A SQLite file without a database extension is recognized by its header alone.
	for (const candidate of sqlite.parseSqliteSelectorBoundaryCandidates(readPath)) {
		const absolutePath = await resolveReadPath(candidate.sqlitePath, session.cwd);
		if (!(await isSqliteRegularFile(absolutePath).catch(() => false))) continue;
		return { absolutePath, sqliteSubPath: candidate.subPath, queryString: candidate.queryString };
	}
	return null;
}

function parseLineOrRawSelector(sel: string): ParsedSelector | undefined {
	const parsed = parseSelSafe(sel);
	return parsed.kind === "raw" || parsed.kind === "lines" || parsed.kind === "tail" ? parsed : undefined;
}

/** Whether `sql` ends inside a SQL comment, string literal, or quoted identifier. */
function endsInsideSqlTokenOrComment(sql: string): boolean {
	let state: "normal" | "single" | "double" | "backtick" | "bracket" | "line-comment" | "block-comment" = "normal";
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		const next = sql[i + 1];
		switch (state) {
			case "normal":
				if (ch === "'") state = "single";
				else if (ch === '"') state = "double";
				else if (ch === "`") state = "backtick";
				else if (ch === "[") state = "bracket";
				else if (ch === "-" && next === "-") {
					state = "line-comment";
					i++;
				} else if (ch === "/" && next === "*") {
					state = "block-comment";
					i++;
				}
				break;
			case "single":
			case "double":
			case "backtick": {
				const quote = state === "single" ? "'" : state === "double" ? '"' : "`";
				if (ch === quote) {
					if (next === quote) i++;
					else state = "normal";
				}
				break;
			}
			case "bracket":
				if (ch === "]") state = "normal";
				break;
			case "line-comment":
				if (ch === "\n") state = "normal";
				break;
			case "block-comment":
				if (ch === "*" && next === "/") {
					state = "normal";
					i++;
				}
				break;
		}
	}
	return state !== "normal";
}

function splitTrailingQuerySelector(queryString: string): { queryString: string; lineSelector: ParsedSelector } | null {
	const split = splitPathAndSel(queryString);
	if (split.sel === undefined) return null;
	const lineSelector = parseLineOrRawSelector(split.sel);
	if (!lineSelector) return null;
	const lastParam = [...new URLSearchParams(split.path)].at(-1);
	if (lastParam && (lastParam[0] === "q" || lastParam[0] === "where") && endsInsideSqlTokenOrComment(lastParam[1])) {
		return null;
	}
	return { queryString: split.path, lineSelector };
}

/**
 * Separate an optional read selector (`:raw`, `:N-M`, `:N-M:raw`, …) from the
 * already-split SQLite `subPath` and `queryString`. Table names and colon-bearing
 * row keys keep their existing grammar unless unambiguous.
 */
function resolveSqliteSelectors(
	db: Database,
	subPath: string,
	queryString: string,
): { subPath: string; queryString: string; lineSelector?: ParsedSelector } {
	const normalizedSubPath = subPath.replace(/^:+/, "").trim();
	if (queryString) {
		const trailing = splitTrailingQuerySelector(queryString);
		const effectiveQueryString = trailing?.queryString ?? queryString;
		let lineSelector = trailing?.lineSelector;
		let effectiveSubPath = normalizedSubPath;
		// `?q=` runs against the whole database, so a selector segment before `?`
		// (inserted by `translateReadRangeArguments` for extensionless DBs) cannot
		// name a table; non-`q` params (`?limit=2`) still address a table named `raw`.
		if (!lineSelector && effectiveSubPath && new URLSearchParams(effectiveQueryString).get("q") !== null) {
			const parsedSub = parseLineOrRawSelector(effectiveSubPath);
			if (parsedSub) {
				lineSelector = parsedSub;
				effectiveSubPath = "";
			}
		}
		return { subPath: effectiveSubPath, queryString: effectiveQueryString, lineSelector };
	}

	if (!normalizedSubPath) return { subPath: "", queryString: "" };
	const separatorIndex = normalizedSubPath.indexOf(":");
	if (separatorIndex === -1) {
		const parsedSub = parseLineOrRawSelector(normalizedSubPath);
		if (parsedSub && isRawSelector(parsedSub) && !sqlite.hasTable(db, normalizedSubPath)) {
			return { subPath: "", queryString: "", lineSelector: parsedSub };
		}
		return { subPath: normalizedSubPath, queryString: "" };
	}
	const table = normalizedSubPath.slice(0, separatorIndex);
	const key = normalizedSubPath.slice(separatorIndex + 1);
	if (table && sqlite.hasTable(db, table)) {
		// Preserve keys containing colons (e.g. `kv:user:1`). Peel only a trailing `:raw`
		// when no literal row holds that key.
		if (/:raw$/i.test(normalizedSubPath) && !sqlite.hasRow(db, table, key)) {
			return { subPath: normalizedSubPath.slice(0, -4), queryString: "", lineSelector: { kind: "raw" } };
		}
		return { subPath: normalizedSubPath, queryString: "" };
	}
	const parsedSub = parseLineOrRawSelector(normalizedSubPath);
	if (parsedSub && isRawSelector(parsedSub)) {
		return { subPath: "", queryString: "", lineSelector: parsedSub };
	}
	return { subPath: normalizedSubPath, queryString: "" };
}

function prependFirstTextNotice(
	result: AgentToolResult<ReadToolDetails>,
	suffixResolution?: ReadToolDetails["suffixResolution"],
): void {
	const firstText = result.content.find((part): part is TextContent => part.type === "text");
	if (firstText) firstText.text = prependSuffixResolutionNotice(firstText.text, suffixResolution);
}

/** Renders every selector but the table listing, which is truncated and limit-flagged separately. */
function renderSelection(
	db: Database,
	selector: Exclude<sqlite.SqliteSelector, { kind: "list" }>,
	dbPath: string,
	raw = false,
): string {
	switch (selector.kind) {
		case "schema": {
			const { table, sampleLimit } = selector;
			const sample = sqlite.queryRows(db, table, { limit: sampleLimit, offset: 0 });
			const schema = sqlite.getTableSchema(db, table);
			const output = sqlite.renderSchema(schema, { columns: sample.columns, rows: sample.rows }, { raw });
			const remaining = sqlite.formatRemainingRows(sample.totalCount, sample.rows.length);
			if (remaining === null) return output;
			return `${output}\n[${remaining}; append :${table}?limit=20&offset=${sample.rows.length} to the database path to continue]`;
		}
		case "row": {
			const { table, key } = selector;
			const lookup = sqlite.resolveTableRowLookup(db, table);
			const row =
				lookup.kind === "pk" ? sqlite.getRowByKey(db, table, lookup, key) : sqlite.getRowByRowId(db, table, key);
			return row ? sqlite.renderRow(row, { raw }) : `No row found in table '${table}' for key '${key}'.`;
		}
		case "query": {
			const { table, offset, limit, where, order } = selector;
			const { columns, rows, totalCount } = sqlite.queryRows(db, table, selector);
			return sqlite.renderTable(columns, rows, { totalCount, offset, limit, table, dbPath, where, order, raw });
		}
		case "raw": {
			const { sql, page } = selector;
			const result = sqlite.executeReadQuery(db, sql, page);
			const output = sqlite.renderTable(result.columns, result.rows, {
				totalCount: { kind: "exact", rows: result.rows.length },
				offset: 0,
				limit: result.rows.length || DEFAULT_MAX_LINES,
				table: "query",
				dbPath,
				raw,
			});
			if (!result.truncated) return output;
			if (!page) {
				return `${output}\n[Output capped at ${sqlite.MAX_RAW_QUERY_ROWS} rows; add a LIMIT/OFFSET clause to the query to page through more]`;
			}
			const offset = String(page.offset + result.rows.length);
			const next = `q=${encodeURIComponent(sql)}&limit=${page.limit}&offset=${offset}`;
			return `${output}\n[More rows; append ?${next} to the database path to continue]`;
		}
	}
}

/** Head-truncates a listing to the output budget, recording the truncation on `details`. */
export function headTruncatedResult(
	details: ReadToolDetails,
	text: string,
	sourcePath: string,
	limits?: LimitsInput,
): AgentToolResult<ReadToolDetails> {
	const truncation = truncateHead(text, { maxLines: Number.MAX_SAFE_INTEGER });
	const resultBuilder = toolResult<ReadToolDetails>(details).text(truncation.content).sourcePath(sourcePath);
	if (limits) resultBuilder.limits(limits);
	if (truncation.truncated) {
		details.truncation = toReadTruncationStats(truncation);
		resultBuilder.truncation(truncation, { direction: "head" });
	}
	return resultBuilder.done();
}

export interface ReadSqliteOptions {
	signal?: AbortSignal;
	programmatic?: boolean;
}

export async function readSqlite(
	session: ToolSession,
	resolvedSqlitePath: ResolvedSqliteReadPath,
	options: ReadSqliteOptions = {},
): Promise<AgentToolResult<ReadToolDetails>> {
	const { signal, programmatic } = options;
	throwIfAborted(signal);
	const { absolutePath, suffixResolution } = resolvedSqlitePath;
	const details: ReadToolDetails = { resolvedPath: absolutePath, suffixResolution };

	let db: Database | null = null;
	try {
		db = openSqliteReader(absolutePath);
		throwIfAborted(signal);
		const resolvedSelector = resolveSqliteSelectors(
			db,
			resolvedSqlitePath.sqliteSubPath,
			resolvedSqlitePath.queryString,
		);
		const selector = sqlite.parseSqliteSelector(resolvedSelector.subPath, resolvedSelector.queryString);
		const parsedLineSelector = resolvedSelector.lineSelector;
		const raw = parsedLineSelector ? isRawSelector(parsedLineSelector) : false;
		markRawSuffixResolution(suffixResolution, raw);
		const applyLineSelector = (output: string): Promise<AgentToolResult<ReadToolDetails>> | undefined =>
			parsedLineSelector
				? buildInMemorySelectorResult(session, output, parsedLineSelector, {
						details,
						sourcePath: absolutePath,
						entityLabel: "SQLite output",
						programmatic,
						immutable: true,
					})
				: undefined;
		if (selector.kind !== "list") {
			const output = renderSelection(db, selector, absolutePath, raw);
			const selected = await applyLineSelector(output);
			if (selected) {
				prependFirstTextNotice(selected, suffixResolution);
				return selected;
			}
			return toolResult<ReadToolDetails>(details)
				.text(prependSuffixResolutionNotice(output, suffixResolution))
				.sourcePath(absolutePath)
				.done();
		}
		const listLimit = applyListLimit(sqlite.listTables(db), { limit: 500 });
		const output = sqlite.renderTableList(listLimit.items, { raw });
		const selected = await applyLineSelector(output);
		if (selected) {
			prependFirstTextNotice(selected, suffixResolution);
			if (listLimit.meta.resultLimit) {
				selected.details = {
					...selected.details,
					meta: {
						...selected.details?.meta,
						limits: {
							...selected.details?.meta?.limits,
							resultLimit: listLimit.meta.resultLimit,
						},
					},
				};
			}
			return selected;
		}
		return headTruncatedResult(details, prependSuffixResolutionNotice(output, suffixResolution), absolutePath, {
			resultLimit: listLimit.meta.resultLimit?.reached,
		});
	} catch (error) {
		if (error instanceof ToolError) throw error;
		throw new ToolError(errorMessage(error));
	} finally {
		db?.close();
	}
}
