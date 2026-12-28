/**
 * What a session's transcripts tell that its change journal does not: `ssh://` edits and writes, where
 * each agent ran commands on SSH hosts, and the commits its own commands reported. Transcripts are
 * streamed, one record in memory at a time.
 */
import * as path from "node:path";
import type { SshDirectory } from "@oh-my-pi/pi-natives";
import { isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ShellTrace, ShellTraceBytes, ShellTraceHistoryEvent } from "@oh-my-pi/pi-wire";
import { isRemoteMirrorPath } from "../../edit/remote-mirror";
import { parseInternalUrl } from "../../internal-urls/parse";
import { sshUrlLocation } from "../../internal-urls/ssh-protocol";
import { MAIN_AGENT_ID } from "../../registry/agent-hub-types";
import { applyPatchShellInput } from "../../tools/bash-apply-patch";
import type { BashToolDetails } from "../../tools/details/bash";
import { type EditToolDetails, type EditToolPerFileResult, getEditInputPaths } from "../../tools/details/edit";
import type { EvalCellResult, EvalToolDetails } from "../../tools/details/eval";
import type { FileEntry } from "../session-entries";
import { visitEntriesFromFileStream } from "../session-loader";
import { isPersistenceTruncatedString } from "../session-persistence";
import { listSubSessionFiles } from "../sub-sessions";
import { isPlainSshDestination, sshDirectories } from "./shell-directories";

/** A directory one agent's command worked in on an SSH host. */
export interface RemoteRun extends SshDirectory {
	agent: string;
}

/** What a commit command of `agent` reported: a short id and the subject. */
export interface ReportedCommit {
	agent: string;
	id: string;
	subject: string;
}

/** One `ssh://` write. A text that the transcript does not hold is absent. */
export interface RemoteWrite {
	agent: string;
	host: string;
	/** Absolute, or `~/…`. */
	path: string;
	at: number;
	/** Whole content before; a `write` call does not know it. */
	before?: string;
	/** Whole content after. */
	after?: string;
	/** The edit's numbered diff (`+12|text`). */
	diff?: string;
}

export interface TranscriptFacts {
	/** Directory the session started in. */
	cwd?: string;
	runs: RemoteRun[];
	commits: ReportedCommit[];
	/** Oldest first. */
	writes: RemoteWrite[];
	/** Transcripts that could not be read in full. */
	unread: number;
}

type PendingCall =
	| { kind: "bash" }
	| { kind: "eval" }
	| { kind: "write"; url: string; content?: string }
	| { kind: "edit"; urls: readonly string[] };

/** The line git, and omp's commit helper, print for a commit they made. */
const REPORT = /^\[(?:detached HEAD|[^\s\]]+)(?: \(root-commit\))? ([0-9a-f]{7,64})\] (.+)$/gm;

function isGitCommit(argv: readonly ShellTraceBytes[]): boolean {
	if (typeof argv[0] !== "string" || path.posix.basename(argv[0]) !== "git") return false;
	let at = 1;
	while (argv[at] === "-c" || argv[at] === "-C") at += 2;
	return argv[at] === "commit";
}

/**
 * The words of the command `event` started: as run, or as the script spells them where the session kept
 * no values, which omp leaves out since 19.4.3.
 */
function commandWords(
	{ script, units }: ShellTrace,
	{ argv, u, n }: ShellTraceHistoryEvent,
): readonly ShellTraceBytes[] {
	if (argv?.length) return argv;
	const unit = u === undefined ? undefined : units[u];
	if (!unit || n === undefined) return [];
	const source = unit.at === undefined ? unit.source : script;
	if (typeof source !== "string") return [];
	const bytes = Buffer.from(source);
	const start = unit.at ?? 0;
	return unit.nodes
		.filter(node => node.k === "word" && node.p === n)
		.map(({ lo, hi }) => bytes.toString("utf8", start + lo, start + hi));
}

/** Commits reported by the `git commit` processes of a traced shell run; what others print does not count. */
function* shellCommits(trace: ShellTrace): Generator<Omit<ReportedCommit, "agent">> {
	// Nearly every run commits nothing.
	if (!trace.script.includes("commit")) return;
	const printed = new Map<string, string>();
	for (const event of trace.history ?? []) {
		const { kind, command, text } = event;
		if (!command) continue;
		const key = `${command.run}:${command.vpid}:${command.seq}`;
		const before = printed.get(key);
		if (kind === "CmdExpanded" && isGitCommit(commandWords(trace, event))) printed.set(key, "");
		else if (kind === "Output" && before !== undefined && typeof text === "string") printed.set(key, before + text);
	}
	for (const text of printed.values()) {
		// Whatever its hooks print comes before git's own line.
		const report = [...text.matchAll(REPORT)].at(-1);
		if (report) yield { id: report[1], subject: report[2] };
	}
}

/** Commits omp's commit helper made in an eval cell: its successful calls, with the lines they printed. */
function* helperCommits({ code, output, statusEvents = [] }: EvalCellResult): Generator<Omit<ReportedCommit, "agent">> {
	// A silent call prints no line, so one with its subject comes from elsewhere.
	if (/\bsilent\b/.test(code)) return;
	const calls = statusEvents.filter(event => event.op === "commit" && event.error === undefined);
	const reports = Map.groupBy(output.matchAll(REPORT), report => report[2]);
	for (const [subject, lines] of calls.length > 0 ? reports : []) {
		const call = `commit.commit(${JSON.stringify(subject)})`;
		const ids = new Set(lines.map(line => line[1]));
		if (ids.size === calls.filter(event => event.detail === call).length) for (const id of ids) yield { id, subject };
	}
}

/** `text`, unless the session kept only its start. */
function whole(text: string | undefined): string | undefined {
	return isPersistenceTruncatedString(text) ? undefined : text;
}

function remoteLocation(url: string): { host: string; path: string } | undefined {
	try {
		const { host, path: spelled } = sshUrlLocation(parseInternalUrl(url));
		const file = path.posix.normalize(spelled);
		return isPlainSshDestination(host) && /^~?\//.test(file) ? { host, path: file } : undefined;
	} catch {
		// A malformed URL never reached a host.
		return undefined;
	}
}

/**
 * What an edit did to each of the `ssh://` files it names, one item per result. Results name the
 * local mirrors of remote files, in the order of the files; where one is missing, the file name has
 * to tell, and a file it does not tell apart comes without a result.
 */
function* remoteEdits(
	urls: readonly string[],
	details: EditToolDetails,
): Generator<{ url: string; result?: EditToolDetails | EditToolPerFileResult }> {
	const results: Array<EditToolDetails | EditToolPerFileResult> = details.perFileResults ?? [details];
	const byMirror = Map.groupBy(
		results.filter(result => result.path !== undefined && isRemoteMirrorPath(result.path)),
		result => result.path!,
	);
	const mirrors = [...byMirror.keys()];
	const nameOf = (url: string): string => path.posix.basename(remoteLocation(url)?.path ?? "");
	const mirrorOf = (url: string, index: number): string | undefined => {
		if (mirrors.length === urls.length) return mirrors[index];
		const name = nameOf(url);
		const [mirror, ...others] = mirrors.filter(item => path.basename(item) === name);
		return others.length === 0 && urls.filter(item => nameOf(item) === name).length === 1 ? mirror : undefined;
	};
	for (const [index, url] of urls.entries()) {
		const mirror = mirrorOf(url, index);
		// A file that could not be edited is reported under the URL itself.
		const found = mirror === undefined ? results.filter(result => result.path === url) : byMirror.get(mirror)!;
		if (found.length === 0) yield { url };
		for (const result of found) yield { url, result };
	}
}

/** Directory the agent of transcript `file` ran in, from the header; `undefined` without a readable one. */
export async function transcriptCwd(file: string, signal: AbortSignal): Promise<string | undefined> {
	const stop = new AbortController();
	let cwd: string | undefined;
	await visitTranscript(
		file,
		entry => {
			if (entry.type === "session") cwd ??= entry.cwd;
			stop.abort();
		},
		AbortSignal.any([signal, stop.signal]),
	);
	return cwd;
}

/** Visits the entries of a transcript, plain or compressed by `omp gc`; `false` when some of it is unreadable. */
async function visitTranscript(file: string, visit: (entry: FileEntry) => void, signal: AbortSignal): Promise<boolean> {
	let whole = true;
	// A parsed line can be any JSON value.
	const visitEntry = (entry: FileEntry): void => {
		if (isRecord(entry)) visit(entry);
		else whole = false;
	};
	try {
		const source = file.endsWith(".gz") ? Bun.file(file).stream().pipeThrough(new DecompressionStream("gzip")) : file;
		await visitEntriesFromFileStream(source, visitEntry, {
			shouldContinue: () => !signal.aborted,
			onMalformedRecord: () => void (whole = false),
		});
	} catch (error) {
		if (isEnoent(error)) return whole;
		logger.warn("Transcript is unreadable", { file, error: String(error) });
		return false;
	}
	return whole;
}

/** Read every transcript of the session tree rooted at `sessionFile`. */
export async function readTranscripts(sessionFile: string, signal: AbortSignal): Promise<TranscriptFacts> {
	const facts: TranscriptFacts = { runs: [], commits: [], writes: [], unread: 0 };
	// A forked agent's transcript repeats its parent's calls.
	const seen = new Set<string>();
	const transcripts = [
		{ file: sessionFile, agentId: MAIN_AGENT_ID },
		...(await listSubSessionFiles(sessionFile, {
			includeCompressed: true,
			onUnlistable: (dir, error) => {
				logger.warn("Folder of transcripts is unreadable", { dir, error: String(error) });
				facts.unread++;
			},
		})),
	];
	for (const { file, agentId: agent } of transcripts) {
		const pending = new Map<string, PendingCall>();
		const visit = (entry: FileEntry): void => {
			const at =
				"timestamp" in entry && typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
			if (entry.type === "session") {
				facts.cwd ??= entry.cwd;
				return;
			}
			if (entry.type !== "message" || !Number.isFinite(at)) return;
			const { message } = entry;
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					const key = `${block.id}\0${message.timestamp}`;
					if (seen.has(key)) continue;
					seen.add(key);
					const call = pendingCall(block.name, block.arguments ?? {}, agent);
					if (call) pending.set(block.id, call);
				}
				return;
			}
			if (message.role !== "toolResult") return;
			const call = pending.get(message.toolCallId);
			if (!call) return;
			pending.delete(message.toolCallId);
			if (call.kind === "bash") {
				const { trace } = (message.details ?? {}) as BashToolDetails;
				for (const commit of trace ? shellCommits(trace) : []) facts.commits.push({ agent, ...commit });
				return;
			}
			if (call.kind === "eval") {
				const { cells = [] } = (message.details ?? {}) as Partial<EvalToolDetails>;
				for (const commit of cells.flatMap(cell => [...helperCommits(cell)]))
					facts.commits.push({ agent, ...commit });
				return;
			}
			if (call.kind === "write") {
				const location = message.isError ? undefined : remoteLocation(call.url);
				if (location) facts.writes.push({ agent, ...location, at, after: call.content });
				return;
			}
			const details = message.details as EditToolDetails | undefined;
			if (!details || (message.isError && !details.rejected)) return;
			for (const { url, result } of remoteEdits(call.urls, details)) {
				const location = remoteLocation(url);
				if (!location || (result && "isError" in result && result.isError && !result.rejected)) continue;
				facts.writes.push({
					agent,
					...location,
					at,
					before: whole(result?.oldText),
					after: whole(result?.newText),
					// Empty, as without a diff the whole content would count as written.
					diff: isPersistenceTruncatedString(result?.diff) ? "" : result?.diff,
				});
			}
		};
		const readable = await visitTranscript(file, visit, signal);
		signal.throwIfAborted();
		if (!readable) facts.unread++;
	}
	facts.writes.sort((a, b) => a.at - b.at);
	return facts;

	function pendingCall(name: string, args: Record<string, unknown>, agent: string): PendingCall | undefined {
		if (name === "write" && typeof args.path === "string" && args.path.startsWith("ssh://")) {
			const content = typeof args.content === "string" ? args.content : "";
			return { kind: "write", url: args.path, content: whole(content) };
		}
		// The history keeps the name OpenAI's custom edit tool has on the wire.
		if (name === "edit" || name === "apply_patch") {
			// The replace and patch modes name their one file beside the edits.
			const targets =
				typeof args.input === "string"
					? args.input.includes("ssh://")
						? getEditInputPaths(args.input)
						: []
					: typeof args.path === "string"
						? [args.path]
						: [];
			// Several sections of one file have one result.
			const urls = [...new Set(targets.filter(target => target.startsWith("ssh://")))];
			return urls.length > 0 ? { kind: "edit", urls } : undefined;
		}
		if (name === "bash" && typeof args.command === "string") {
			// `apply_patch` called as a program goes to the edit tool, and nothing of its result is kept.
			const patch = applyPatchShellInput(args.command);
			if (patch) return pendingCall("apply_patch", { input: patch }, agent);
			facts.runs.push(...sshDirectories(args.command).map(directory => ({ ...directory, agent })));
		}
		return name === "bash" || name === "eval" ? { kind: name } : undefined;
	}
}
