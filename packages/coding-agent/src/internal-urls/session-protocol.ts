/**
 * Protocol handler for `session://` URLs: read-only access to past conversations
 * (sessions) stored on disk, rendered with the same concise transcript view as
 * `history://`.
 *
 * URL forms:
 * - `session://` — recent sessions for the caller's cwd (id, title, updated, turns).
 * - `session://<id>` — whole transcript of that session, compacted turns included
 *   (accepts full id or unique prefix). Supports
 *   `?detail=brief|normal|full|user:full,call:brief|brief,user:full`, `?budget=<chars>`,
 *   and `?turns=-5|1,3` (one turn or an inclusive range).
 */
import * as fs from "node:fs/promises";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { readerIncludesThinking } from "@oh-my-pi/snapcompact";
import sessionPromptDoc from "../prompts/internal-urls/session.md" with { type: "text" };
import {
	listAllSessionsForPicker,
	listSessionsForPicker,
	sessionDisplayName,
	type SessionInfo,
} from "../session/session-listing";
import { loadSessionTranscriptReadOnly } from "../session/session-loader";
import { sessionDirForCwd } from "../session/session-paths";
import { FileSessionStorage } from "../session/session-storage";
import {
	renderTranscriptMessages,
	TRANSCRIPT_KINDS,
	TRANSCRIPT_LEVELS,
	type TranscriptDetail,
	type TranscriptDetailRequest,
	type TranscriptDetails,
	type TranscriptKind,
	type TranscriptViewOptions,
	withoutThinkingDetail,
} from "../session/transcript-view";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

const COMPLETE_DETAIL: TranscriptDetails = {
	user: "full",
	assistant: "full",
	thinking: "omit",
	call: "normal",
	result: "omit",
};
const MIN_BUDGET = 500;
const LIST_CAP = 30;

/** One level for every kind, `kind:level` pairs, or a level the pairs override (`brief,user:full`). */
function parseDetail(text: string): TranscriptDetailRequest {
	const all = TRANSCRIPT_LEVELS.find(level => level === text);
	if (all) return all;
	let global: TranscriptDetail | "auto" | undefined;
	const pinned: Partial<Record<TranscriptKind, TranscriptDetail | "auto">> = {};
	for (const part of text.split(",")) {
		const [name, value] = part.split(":");
		if (value === undefined) {
			const level = TRANSCRIPT_LEVELS.find(candidate => candidate === name);
			if (!level || global) throw detailError(text);
			global = level;
			continue;
		}
		const kind = TRANSCRIPT_KINDS.find(candidate => candidate === name);
		const level = TRANSCRIPT_LEVELS.find(candidate => candidate === value);
		if (!kind || !level) throw detailError(text);
		pinned[kind] = level;
	}
	const request: Partial<TranscriptDetails> = {};
	for (const kind of TRANSCRIPT_KINDS) {
		// A global level does not opt into thinking; only a `thinking:` pair does.
		const level = pinned[kind] ?? (kind === "thinking" ? undefined : global);
		if (level && level !== "auto") request[kind] = level;
	}
	return request;
}

function detailError(text: string): Error {
	return new Error(
		`Invalid session:// detail "${text}". Use one level (${TRANSCRIPT_LEVELS.join("|")}), kind:level pairs with kinds ${TRANSCRIPT_KINDS.join("|")}, or both, like brief,user:full.`,
	);
}

function parseBudget(text: string): number {
	const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
	if (!(value >= MIN_BUDGET)) {
		throw new Error(`Invalid session:// budget "${text}". Expected a whole number >= ${MIN_BUDGET}.`);
	}
	return value;
}

/** `3` (one turn), `3,5` (inclusive); negatives count back from the last turn. */
function parseTurns(text: string): number | [number, number] {
	const match = /^(-?\d+)(?:,(-?\d+))?$/.exec(text.trim());
	if (!match) {
		throw new Error(`Invalid session:// turns "${text}". Expected a turn or range like 3,5 or -3,-1.`);
	}
	return match[2] === undefined ? Number(match[1]) : [Number(match[1]), Number(match[2])];
}

function sessionViewOptions(url: InternalUrl, title: string): TranscriptViewOptions {
	const detail = url.searchParams.get("detail");
	const budget = url.searchParams.get("budget");
	const turns = url.searchParams.get("turns");
	return {
		budget: budget === null ? Number.POSITIVE_INFINITY : parseBudget(budget),
		detail: detail !== null ? parseDetail(detail) : budget !== null ? "auto" : COMPLETE_DETAIL,
		turns: turns !== null ? parseTurns(turns) : undefined,
		window: undefined,
		title,
	};
}

function formatAge(date: Date): string {
	const sec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
	if (sec < 60) return `${sec}s ago`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
	return `${Math.floor(sec / 86400)}d ago`;
}

function matchSession(sessions: readonly SessionInfo[], idQuery: string): SessionInfo | undefined {
	const exact = sessions.find(s => s.id === idQuery);
	if (exact) return exact;
	const lower = idQuery.toLowerCase();
	const prefixed = sessions.filter(s => s.id.toLowerCase().startsWith(lower));
	return prefixed.length === 1 ? prefixed[0] : undefined;
}

async function listProjectSessions(cwd: string): Promise<SessionInfo[]> {
	const storage = new FileSessionStorage();
	const dir = sessionDirForCwd(cwd);
	try {
		await fs.access(dir);
	} catch {
		return [];
	}
	const listing = await listSessionsForPicker(dir, storage, new Set());
	const scanned = await listing.complete;
	return scanned.length > 0 ? scanned : listing.sessions;
}

/** The session id or prefix `url` names; empty for the list of sessions. */
function sessionQuery(url: InternalUrl): string {
	return decodeURIComponent(url.rawHost || url.hostname).trim();
}

/** The session `idQuery` names: one of this project (`local`), else one of any project. */
async function findSession(local: readonly SessionInfo[], idQuery: string): Promise<SessionInfo | undefined> {
	const found = matchSession(local, idQuery);
	if (found) return found;
	const all = await listAllSessionsForPicker(new FileSessionStorage(), new Set(), getSessionsDir());
	return matchSession(all.sessions, idQuery) ?? matchSession(await all.complete, idQuery);
}

/** Read-only protocol handler for past conversation transcripts (`session://`). */
export class SessionProtocolHandler implements ProtocolHandler {
	readonly scheme = "session";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: false,
	};

	promptDoc(): string {
		return sessionPromptDoc.trim();
	}

	openedNames(url: InternalUrl): string[] {
		return [`session://${sessionQuery(url)}`];
	}

	/** The session by its whole id, for a URL that gives a prefix or another letter case. */
	async otherNames(url: InternalUrl, context?: ResolveContext): Promise<string[]> {
		const targetId = sessionQuery(url);
		if (!targetId) return [];
		const found = await findSession(await listProjectSessions(context?.cwd ?? process.cwd()), targetId);
		return found ? [`session://${found.id}`] : [];
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const cwd = context?.cwd ?? process.cwd();
		const targetId = sessionQuery(url);
		const local = await listProjectSessions(cwd);

		if (!targetId) {
			const lines = ["# Recent Sessions", ""];
			if (local.length === 0) {
				lines.push("No past sessions found for this project.");
			} else {
				lines.push("| id | title | updated |", "|---|---|---|");
				for (const info of local.slice(0, LIST_CAP)) {
					const title = sessionDisplayName(info).replaceAll("|", "\\|");
					lines.push(`| ${info.id} | ${title} | ${formatAge(info.modified)} |`);
				}
				lines.push("", "Read a session transcript with `read session://<id>`.");
			}
			const content = `${lines.join("\n")}\n`;
			return {
				url: url.href,
				content,
				contentType: "text/markdown",
				size: Buffer.byteLength(content, "utf-8"),
			};
		}

		const found = await findSession(local, targetId);
		if (!found) {
			throw new Error(`Session not found: ${targetId}. List recent project sessions with session://`);
		}

		const messages = await loadSessionTranscriptReadOnly(found.path);
		const title = sessionDisplayName(found);
		const options = sessionViewOptions(url, `# ${title} (${found.id})`);
		const reader = context?.session?.getActiveModel?.();
		// Global detail/budget does not opt into reasoning. Only an explicit per-kind request can do so.
		if (
			typeof options.detail === "string" ||
			!options.detail.thinking ||
			(context?.session && (!reader || !readerIncludesThinking(reader)))
		) {
			options.detail = withoutThinkingDetail(options.detail);
		}
		const content = renderTranscriptMessages(messages, options).text;
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: found.path,
			notes: [`Session: ${found.id} (${formatAge(found.modified)})`],
		};
	}

	async complete(_query: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const cwd = context?.cwd ?? process.cwd();
		const sessions = await listProjectSessions(cwd);
		return sessions.slice(0, LIST_CAP).map(info => ({
			value: info.id,
			label: sessionDisplayName(info),
			description: formatAge(info.modified),
		}));
	}
}
