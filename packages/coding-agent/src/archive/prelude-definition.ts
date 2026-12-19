import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";
import { PUBLIC_TRANSCRIPT_KINDS, withoutThinkingDetail } from "../session/transcript-view";
import { getHistoryDbPath, getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { resolveRestrictedFolderPaths } from "../tools/approval";
import { sessionDirForCwd } from "../session/session-paths";
import { approvalDirectoryKey } from "../tools/approval-cache";
import { shortenPath } from "../utils/render-utils";
import { ToolError } from "../tools/tool-errors";
import type { HostEvalPreludeDefinition } from "../eval/preludes";
import archiveDocumentation from "../prompts/tools/archive.md" with { type: "text" };
import type { TimeWindow } from "../session/time-window";
import type { ToolSession } from "../tools";
import { resolveToCwd } from "../tools/path-utils";
import type { TranscriptRegexFlags } from "@oh-my-pi/pi-natives";
import { approvalTargetKey } from "../tools/approval-targets";
import { cfgArchiveEnabled } from "../tools/settings";
import { type ActivityScope, archiveCalls, archiveGrep, archiveMessages, archiveStats } from "./activity";
import {
	type ArchiveView,
	archiveProjects,
	archivePrompts,
	archiveRecaps,
	archiveSearch,
	archiveSession,
	archiveSessions,
} from "./archive";
import { archiveTranscript } from "./transcript";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import archiveJavascript from "./prelude.js" with { type: "text" };
import archivePython from "./prelude.py" with { type: "text" };

/** Grant key for archive calls that read across every project's sessions. */
const ARCHIVE_ALL_TARGET = "archive:all";
/** Listing size when a call omits `limit`. */
const DEFAULT_LIMIT = 20;
/** Characters of a transcript rendering when a call omits `budget`: about a thousand tokens. */
const DEFAULT_TRANSCRIPT_BUDGET = 4000;
/** Milliseconds per unit of a relative `since`/`until` age. */
const AGE_UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

const limit = "1 <= number.integer <= 500";
/** Records an activity view may return: they are built for analysis, so far more than a listing shows. */
const recordLimit = "1 <= number.integer <= 10000";
const project = "string > 0";
const pattern = "string > 0";
const tools = "string > 0 | (string > 0)[]";
const windowed = { "since?": "string > 0", "until?": "string > 0", "+": "reject" } as const;
const scoped = { "project?": project, "limit?": limit, ...windowed } as const;
const detailLevel = type("'auto' | 'omit' | 'brief' | 'normal' | 'full'");
const callFilter = {
	"tool?": tools,
	"match?": pattern,
	"result?": pattern,
	"error?": "boolean",
	"flags?": "string",
	"project?": project,
	"subagents?": "boolean",
} as const;

const paramsSchema = type({ action: "'projects'", "limit?": limit, ...windowed })
	.or({ action: "'sessions' | 'recaps'", ...scoped })
	.or({ action: "'session'", id: "string > 0", "limit?": limit, "+": "reject" })
	.or({ action: "'prompts'", "query?": "string > 0", ...scoped })
	.or({ action: "'search'", query: "string > 0", ...scoped })
	.or({ action: "'calls'", ...callFilter, "limit?": recordLimit, ...windowed })
	.or({
		action: "'grep'",
		pattern,
		"sources?": type("'user' | 'assistant' | 'thinking' | 'args' | 'result'").array().atLeastLength(1),
		"tool?": tools,
		"flags?": "string",
		"project?": project,
		"subagents?": "boolean",
		"limit?": recordLimit,
		...windowed,
	})
	.or({
		action: "'stats'",
		"by?": "'tool' | 'day' | 'model' | 'version' | 'project' | 'session'",
		...callFilter,
		"limit?": limit,
		...windowed,
	})
	.or({
		action: "'messages'",
		id: "string > 0",
		"kinds?": type("'user' | 'assistant' | 'thinking' | 'call' | 'result'").array().atLeastLength(1),
		"limit?": recordLimit,
		...windowed,
	})
	.or({
		action: "'transcript'",
		id: "string > 0",
		"budget?": "500 <= number.integer <= 1000000",
		"detail?": detailLevel.or({
			"user?": detailLevel,
			"assistant?": detailLevel,
			"thinking?": detailLevel,
			"call?": detailLevel,
			"result?": detailLevel,
			"+": "reject",
		}),
		"turns?": type("number.integer").or(type(["number.integer", "number.integer"])),
		...windowed,
	});

type ArchiveParams = typeof paramsSchema.infer;

/**
 * Whether a session `id` names a transcript file, as `archiveView` and `resolveSessionFile` read it: a
 * `.jsonl` path (resolved against the cwd) or an absolute path. Any other id is a prefix searched under the
 * sessions directory.
 */
function isSessionFileId(id: string): boolean {
	return id.endsWith(".jsonl") || path.isAbsolute(id);
}

/**
 * Unix milliseconds of a `since`/`until` argument: an age before now (`90m`, `36h`, `8d`, `2w`), an ISO date (local
 * midnight), or an ISO date-time (local unless it names a zone).
 *
 * @throws {ToolError} when the value is none of these.
 */
function parseInstant(value: string, name: "since" | "until", now: number): number {
	const text = value.trim();
	const age = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(text);
	if (age) return now - Number(age[1]) * AGE_UNIT_MS[age[2].toLowerCase()];
	const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	// Date.parse reads a bare date as UTC midnight; a user means their own.
	if (day) return new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime();
	const at = Date.parse(text);
	if (Number.isNaN(at)) {
		throw new ToolError(`archive ${name} must be an age like "8d", an ISO date, or an ISO date-time; got "${value}"`);
	}
	return at;
}

/**
 * The window of `since`/`until` arguments; `undefined` when neither is given.
 *
 * @throws {ToolError} when a bound is unreadable or `since` is not before `until`.
 */
function resolveWindow(params: { since?: string; until?: string }): TimeWindow | undefined {
	if (params.since === undefined && params.until === undefined) return undefined;
	const now = Date.now();
	const span: TimeWindow = {
		since: params.since === undefined ? undefined : parseInstant(params.since, "since", now),
		until: params.until === undefined ? undefined : parseInstant(params.until, "until", now),
	};
	if (span.since !== undefined && span.until !== undefined && span.since >= span.until) {
		throw new ToolError("archive since must be before until");
	}
	return span;
}

/**
 * Regex flags of the grep tool's dialect: `i` ignores case, `s` lets `.` and matches cross newlines; `m` is always on.
 *
 * @throws {ToolError} when the flags hold any other letter.
 */
function regexFlags(flags: string | undefined): TranscriptRegexFlags {
	const letters = flags ?? "";
	if (!/^[ims]*$/.test(letters)) throw new ToolError(`archive flags may hold only i, m, and s; got "${letters}"`);
	return { ignoreCase: letters.includes("i"), dotAll: letters.includes("s") };
}

function toolList(tool: string | string[] | undefined): string[] | undefined {
	return typeof tool === "string" ? [tool] : tool;
}

/** `recapJournal`: the history.db whose recap journal `recaps` reads; undefined, the process agent dir's. */
async function archiveView(
	params: ArchiveParams,
	cwd: string,
	recapJournal: string | undefined,
	visibility: { includeThinking: boolean },
	signal?: AbortSignal,
): Promise<ArchiveView<unknown>> {
	// A session id prefix as given, or a `.jsonl` transcript path resolved against the cwd.
	const ref = (id: string) => (id.endsWith(".jsonl") ? resolveToCwd(id, cwd) : id);
	// A transcript is bounded by its character budget, not a record limit.
	if (params.action === "transcript") {
		const budget = params.budget ?? DEFAULT_TRANSCRIPT_BUDGET;
		return archiveTranscript(ref(params.id), {
			budget,
			detail: visibility.includeThinking
				? (params.detail ?? "auto")
				: withoutThinkingDetail(params.detail ?? "auto"),
			kinds: visibility.includeThinking ? undefined : PUBLIC_TRANSCRIPT_KINDS,
			turns: params.turns,
			window: resolveWindow(params),
			signal,
		});
	}
	const count = params.limit ?? DEFAULT_LIMIT;
	if (params.action === "projects") return archiveProjects(count, resolveWindow(params));
	if (params.action === "session") return archiveSession(ref(params.id), count);
	if (params.action === "messages")
		return archiveMessages(ref(params.id), {
			kinds: visibility.includeThinking
				? params.kinds
				: (params.kinds?.filter(kind => kind !== "thinking") ?? PUBLIC_TRANSCRIPT_KINDS),
			window: resolveWindow(params),
			limit: count,
			signal,
		});
	// Omitted `project` means the session's own working directory, `"*"` every project, anything else a path.
	const scope = (): ActivityScope => ({
		cwd: params.project === "*" ? undefined : params.project === undefined ? cwd : resolveToCwd(params.project, cwd),
		window: resolveWindow(params),
		limit: count,
		subagents: "subagents" in params && params.subagents === true,
		includeThinking: visibility.includeThinking,
	});
	switch (params.action) {
		case "sessions":
			return archiveSessions(scope());
		case "prompts":
			return archivePrompts(params.query, scope());
		case "search":
			return archiveSearch(params.query, scope());
		case "recaps":
			return archiveRecaps(scope(), recapJournal);
		case "grep": {
			const sources = params.sources ?? ["user", "assistant", "thinking", "args", "result"];
			const options = {
				sources: visibility.includeThinking ? sources : sources.filter(source => source !== "thinking"),
				tools: toolList(params.tool),
			};
			return archiveGrep(params.pattern, regexFlags(params.flags), options, scope(), signal);
		}
	}
	const filter = { tools: toolList(params.tool), args: params.match, result: params.result, error: params.error };
	if (params.action === "calls") return archiveCalls(filter, regexFlags(params.flags), scope(), signal);
	return archiveStats(params.by ?? "tool", filter, regexFlags(params.flags), scope(), signal);
}

/** Status-tree line for a completed archive call: `archive.search("retry")`, `archive.sessions(*)`. */
function describeArchiveCall(parameters: unknown): string | undefined {
	const parsed = paramsSchema(parameters);
	if (parsed instanceof type.errors) return undefined;
	let arg = "";
	if ("id" in parsed) arg = parsed.id;
	else if (parsed.action === "grep") arg = JSON.stringify(parsed.pattern);
	else if (parsed.action === "stats") arg = parsed.by ?? "tool";
	else if ((parsed.action === "search" || parsed.action === "prompts") && parsed.query) {
		arg = JSON.stringify(parsed.query);
	} else if ("project" in parsed && parsed.project) arg = shortenPath(parsed.project);
	return `archive.${parsed.action}(${arg})`;
}

/**
 * Create the read-only archive prelude: prompt history, recent projects, past
 * sessions, recaps, session search, and tool-call activity.
 */
export function createArchivePrelude(session: ToolSession): HostEvalPreludeDefinition {
	return {
		name: "archive",
		documentation: archiveDocumentation,
		javascript: archiveJavascript,
		python: archivePython,
		exports: ["archive"],
		approval: "read",
		// One target per call, the narrowest the call reads: a single project's folder or a session file never
		// satisfies a call across the whole sessions directory.
		approvalCacheTargets: parameters => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors) return undefined;
			if (parsed.action === "projects") return [ARCHIVE_ALL_TARGET];
			if ("id" in parsed) {
				if (!isSessionFileId(parsed.id)) return [ARCHIVE_ALL_TARGET];
				const key = approvalTargetKey(session.cwd, parsed.id);
				return key ? [key] : undefined;
			}
			const project = "project" in parsed ? parsed.project : undefined;
			if (project === "*") return [ARCHIVE_ALL_TARGET];
			const projectPath = project === undefined ? session.cwd : resolveToCwd(project, session.cwd);
			return [approvalDirectoryKey(sessionDirForCwd(projectPath))];
		},
		approvalRestrictionPaths: parameters => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors) return undefined;
			const paths = [getSessionsDir()];
			const project = "project" in parsed ? parsed.project : undefined;
			if (project !== "*" && !("id" in parsed) && parsed.action !== "projects") {
				const projectPath = project === undefined ? session.cwd : resolveToCwd(project, session.cwd);
				paths.push(projectPath, sessionDirForCwd(projectPath));
			}
			if (parsed.action === "recaps") {
				paths.push(session.sessionManager?.getRecapJournalPath?.() ?? getHistoryDbPath());
			}
			const acrossProjects =
				parsed.action === "projects" || ("id" in parsed && !isSessionFileId(parsed.id)) || project === "*";
			if (acrossProjects) paths.push(...resolveRestrictedFolderPaths(session.settings, session.cwd));
			return paths;
		},
		enabled: () => cfgArchiveEnabled.get(session.settings) === true,
		invoke: async (parameters, context) => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors)
				throw new ToolError(`archive received invalid arguments: ${parsed.summary}`);
			// A session rooted in an agent dir of its own journals its recaps in that dir's history.db; the
			// other views list sessions under the process agent dir and read its journal.
			const recapJournal = session.sessionManager?.getRecapJournalPath?.();
			const reader = session.getActiveModel?.();
			const view = await archiveView(
				parsed,
				session.cwd,
				recapJournal,
				{ includeThinking: !!reader && readerIncludesThinking(reader) },
				context.signal,
			);
			return { content: [{ type: "text", text: view.text }], details: view.records };
		},
		status: describeArchiveCall,
	};
}
