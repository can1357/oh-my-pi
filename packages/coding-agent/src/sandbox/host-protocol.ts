/**
 * JSONL wire protocol between the trusted parent ({@link ./shell-client}) and the in-sandbox host
 * ({@link ./host}). One JSON value per line; the host's stdout carries nothing else.
 *
 * Binary payloads (`Uint8Array`/`Buffer`) and `bigint`s, which the filesystem bridge carries,
 * travel as `{"$b": base64}` / `{"$n": decimal}` objects; {@link encodeHostMessage} and
 * {@link decodeHostMessage} apply that mapping to every message.
 *
 * {@link readHostLines} frames incoming streams, capping a line at {@link MAX_HOST_LINE_BYTES}.
 */
import type {
	HeldProcess,
	AstFindOptions,
	AstFindResult,
	AstReplaceOptions,
	AstReplaceResult,
	FileChangePrivacy,
	GlobOptions,
	GlobResult,
	GrepMatch,
	GrepOptions,
	GrepResult,
	ListWorkspaceOptions,
	ListWorkspaceResult,
	PipeStreamInfo,
	PipeStreamLineRequest,
	PipeStreamLines,
	PtyArgvStartOptions,
	PtyRunResult,
	ShellCommandRequest,
	ShellCommandResult,
	ShellAccess,
	ShellFileChange,
	ShellFsRequest,
	ShellFsResponse,
	ShellJobEvent,
	ShellJobInfo,
	ShellOptions,
	ShellRunOptions,
	ShellRunResult,
} from "@oh-my-pi/pi-natives";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { LogEvent } from "@oh-my-pi/pi-utils/logger";
import { LineTooLongError, readLines } from "@oh-my-pi/pi-utils/stream";
import type { ReadToolDetails } from "../tools/details/read";
import type { ResolvedSqliteReadPath } from "../tools/read-sqlite";

/** Bumped on every incompatible message change; the client refuses a host announcing another. */
export const SANDBOX_HOST_PROTOCOL_VERSION = 7;

/** `ShellOptions` minus `filesystem` (a parent-side callback; runs bridge it per call instead). */
export type HostShellOptions = Omit<ShellOptions, "filesystem">;

/** The serializable part of `ShellRunOptions`. */
type HostRunSpec = Pick<ShellRunOptions, "command" | "cwd" | "env" | "timeoutMs">;

/** `PtyArgvStartOptions` minus the abort signal (the client turns an abort into `pty.kill`). */
export type HostPtyStart = Omit<PtyArgvStartOptions, "signal">;

/** A unit as the host reports it: its streams as of the report (stream 0's `lines` seeds notify). */
export type HostJobInfo = ShellJobInfo & { streams: PipeStreamInfo[] };
export type HostJobEvent = Omit<ShellJobEvent, "children"> & { children?: HostJobInfo[] };

/** Present on `shell.run` when the parent supplied a filesystem for URL paths. */
export interface HostRunFs {
	nativeLocalPaths?: boolean;
	/** Host-private paths the run's change reports leave out. */
	changePrivacy?: FileChangePrivacy;
	/** The parent listens for the run's changes: the host sends each as `fs.change`. */
	changes?: boolean;
	/** The parent listens for the run's access escalations: the host sends each as `fs.access`. */
	access?: boolean;
	/**
	 * Tracks what the run's launched programs change, through a touch route of the host's own: the
	 * staged touch hook dir (interpreter preloads where seccomp tracking is missing) and the ovnfs command.
	 */
	touch?: { hook: string; ovnfs?: string };
}

/**
 * Proxy credentials of one run: the host puts them into the proxy URLs (its own `HTTP_PROXY` and
 * kin) of the command's environment, so the egress proxy knows the requests as this run's. Secret.
 */
export interface HostRunEgress {
	user: string;
	password: string;
}

/** Answer to a `cmd.request`: the parent handler's result, or the message it rejected with. */
export type HostCommandOutcome = { ok: true; result: ShellCommandResult } | { ok: false; error: string };

/**
 * A file mutation an in-process file tool (`write`, `edit`, `ast_edit`, `lsp`) delegates to the
 * host, so the OS sandbox decides it at the syscall. `write` creates missing parent directories,
 * like `Bun.write`; `mkdir` is recursive; `create` makes an empty file and fails with `EEXIST` when
 * the path exists; `rmdir` removes an empty directory.
 */
export type HostFileMutation =
	| { kind: "write"; path: string; data: string | Uint8Array }
	/** Appends `data` to an existing file: the later chunks of a write too large for one line. */
	| { kind: "append"; path: string; data: Uint8Array }
	| { kind: "create"; path: string }
	| { kind: "unlink"; path: string }
	| { kind: "mkdir"; path: string }
	| { kind: "rmdir"; path: string }
	| { kind: "rename"; from: string; to: string }
	| { kind: "rm"; path: string; recursive: boolean; force: boolean }
	| { kind: "chmod"; path: string; mode: number };

/** Identity of the file the host opened: what the parent compares its own handle against. */
export interface HostFileIdentity {
	dev: bigint;
	ino: bigint;
}

/** `astEdit` options minus the parent-side callbacks (the filesystem is bridged per request). */
type HostAstEditOptions = Omit<AstReplaceOptions, "filesystem" | "signal">;
/** `astGrep` options minus the parent-side callbacks. */
type HostAstGrepOptions = Omit<AstFindOptions, "filesystem" | "signal">;
/** `grep` options minus the parent-side callbacks (`onMatches` streams as `search.matches`). */
type HostGrepOptions = Omit<GrepOptions, "filesystem" | "signal" | "onMatches">;
/** `glob` options minus the parent-side callbacks. */
type HostGlobOptions = Omit<GlobOptions, "filesystem" | "signal">;

/** One `write`-tool row write into an existing SQLite database (empty `content`: delete the row). */
interface HostSqliteWrite {
	dbPath: string;
	table: string;
	key: string | undefined;
	content: string;
}

export type HostRequest =
	| { id: number; op: "shell.create"; shell: number; options: HostShellOptions }
	| { id: number; op: "shell.fork"; shell: number; from: number }
	| { id: number; op: "shell.adopt"; shell: number; from: number }
	/** `commands`: names of the parent's session tool commands; the host sends each invocation back as `cmd.request`. */
	| {
			id: number;
			op: "shell.run";
			shell: number;
			run: HostRunSpec;
			trace: boolean;
			fs: HostRunFs | null;
			commands: string[] | null;
			/** Absent from parents that predate it: the command keeps the host's proxy URLs. */
			egress?: HostRunEgress;
			/** Present: the run tracks its background units (`observeJobs`), at most `limit` of them. */
			jobs?: { limit?: number };
	  }
	| { id: number; op: "shell.abort"; shell: number }
	| { id: number; op: "shell.jobs"; shell: number }
	| { id: number; op: "shell.jobScan"; shell: number; token: number }
	| { id: number; op: "shell.jobLines"; shell: number; token: number; stream: number; request: PipeStreamLineRequest }
	| { op: "shell.jobCancel"; shell: number; token: number }
	| { op: "shell.jobRelease"; shell: number; token: number }
	| { op: "shell.jobWatch"; shell: number; token: number; on: boolean }
	| { id: number; op: "shell.dispose"; shell: number }
	| { id: number; op: "pty.start"; pty: number; start: HostPtyStart }
	| { op: "pty.write"; pty: number; data: string }
	| { op: "pty.resize"; pty: number; cols: number; rows: number }
	| { id: number; op: "pty.kill"; pty: number }
	| { op: "fs.reply"; req: number; response: ShellFsResponse }
	| { op: "cmd.reply"; req: number; outcome: HostCommandOutcome }
	/** `track`: snapshot `mutation.path` before and answer with what the mutation changed. */
	| { id: number; op: "file.mutate"; mutation: HostFileMutation; track?: FileChangePrivacy }
	/** Opens a touch route of the host's broker for an eval cell's runtime; `null`: the host cannot track. */
	| { id: number; op: "touch.open"; step: string; privacy: FileChangePrivacy }
	/** What the cell behind `route` changed so far; the route stays open. */
	| { id: number; op: "touch.flush"; route: string }
	/** What the cell behind `route` changed since the last flush; revokes the route. */
	| { id: number; op: "touch.close"; route: string }
	/** Opens `path` for reading in the container and answers with what it opened. */
	| { id: number; op: "file.identify"; path: string }
	| { id: number; op: "dir.list"; options: ListWorkspaceOptions }
	/** `stream`: the parent passed `onMatches`; batches arrive as `search.matches` events. */
	| { id: number; op: "search.grep"; options: HostGrepOptions; fs: HostRunFs | null; stream: boolean }
	| { id: number; op: "search.glob"; options: HostGlobOptions; fs: HostRunFs | null }
	| { id: number; op: "ast.grep"; options: HostAstGrepOptions; fs: HostRunFs | null }
	| { id: number; op: "ast.edit"; options: HostAstEditOptions; fs: HostRunFs | null }
	| { id: number; op: "sqlite.read"; target: ResolvedSqliteReadPath }
	| { id: number; op: "sqlite.write"; write: HostSqliteWrite }
	/** Aborts the in-flight request `target` (its native call gets an aborted signal). */
	| { op: "call.abort"; target: number };

/** Result payload of each request op. */
export interface HostResults {
	"shell.create": null;
	"shell.fork": null;
	"shell.adopt": boolean;
	"shell.run": Omit<ShellRunResult, "jobs"> & { jobs: HostJobInfo[] };
	"shell.abort": null;
	"shell.jobs": number;
	"shell.jobScan": PipeStreamInfo[] | null;
	"shell.jobLines": PipeStreamLines | null;
	"shell.dispose": null;
	"pty.start": { pid: number };
	"pty.kill": null;
	"file.mutate": ShellFileChange[] | null;
	"touch.open": { sock: string; id: string } | null;
	"touch.flush": ShellFileChange[];
	"touch.close": ShellFileChange[];
	"file.identify": HostFileIdentity;
	"dir.list": ListWorkspaceResult;
	"search.grep": GrepResult;
	"search.glob": GlobResult;
	"ast.grep": AstFindResult;
	/** An applied rewrite's `changes` is empty (reported by `fileChanges`); a dry run keeps them. */
	"ast.edit": AstReplaceResult;
	"sqlite.read": AgentToolResult<ReadToolDetails>;
	/** The write tool's result line. */
	"sqlite.write": string;
}

/** Log record forwarded from the host's logger; `timestamp` is epoch milliseconds. */
type HostLogRecord = Omit<LogEvent, "timestamp"> & { timestamp: number };

export type HostEvent =
	| { ev: "ready"; version: number }
	| { id: number; ok: true; result: HostResults[keyof HostResults] }
	/** `code`: the errno name (`EACCES`, `ENOENT`, …) of a failed filesystem call, when there was one. */
	| { id: number; ok: false; error: string; code?: string }
	/** Output of the run started by request `id`. */
	| { ev: "shell.chunk"; id: number; data: string }
	/** Changed `RunTrace` snapshot (JSON text) of the run started by request `id`. */
	| { ev: "shell.trace"; id: number; snapshot: string }
	/** Changed live pids of the run started by request `id`. */
	| { ev: "shell.pids"; id: number; pids: number[] }
	/**
	 * A file the run started by request `id` in `shell` changed; also after its reply, from programs it
	 * left running.
	 */
	| { ev: "fs.change"; shell: number; id: number; change: ShellFileChange }
	/** An access escalation of the run started by request `id` in `shell`. */
	| { ev: "fs.access"; shell: number; id: number; access: ShellAccess }
	/** URL-path filesystem operation of the run, search or `ast.edit` started by request `id`; answered by `fs.reply`. */
	| { ev: "fs.request"; id: number; req: number; request: ShellFsRequest }
	/** Session tool command the run started by request `id` invoked; answered by `cmd.reply`. */
	| { ev: "cmd.request"; id: number; req: number; request: ShellCommandRequest }
	/** A batch of matches the streaming `search.grep` request `id` found. */
	| { ev: "search.matches"; id: number; matches: GrepMatch[] }
	| { ev: "pty.data"; pty: number; data: string }
	| { ev: "pty.exit"; pty: number; result: PtyRunResult; error?: string }
	| { ev: "log"; record: HostLogRecord }
	/** A tracked unit of `shell` settled, or a watched stream of one grew. */
	| { ev: "shell.job"; shell: number; event: HostJobEvent }
	/** The externals `shell` holds changed. */
	| { ev: "shell.held"; shell: number; held: HeldProcess[] };

interface EncodedBytes {
	$b: string;
}
interface EncodedBigint {
	$n: string;
}

function isEncodedBytes(value: object): value is EncodedBytes {
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === "$b" && typeof (value as EncodedBytes).$b === "string";
}

function isEncodedBigint(value: object): value is EncodedBigint {
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === "$n" && typeof (value as EncodedBigint).$n === "string";
}

function replacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
	// `Buffer#toJSON` runs before the replacer sees `value`; the holder still has the original.
	const raw = this[key];
	if (raw instanceof Uint8Array) {
		return { $b: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("base64") };
	}
	if (typeof value === "bigint") return { $n: value.toString() };
	return value;
}

function reviver(_key: string, value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	if (isEncodedBytes(value)) return Buffer.from(value.$b, "base64");
	if (isEncodedBigint(value)) return BigInt(value.$n);
	return value;
}

/** One protocol line, newline included. */
export function encodeHostMessage(message: HostRequest | HostEvent): string {
	return `${JSON.stringify(message, replacer)}\n`;
}

/** Parses one protocol line (without its newline). Bytes decode to `Buffer`, encoded integers to `bigint`. */
export function decodeHostMessage<T extends HostRequest | HostEvent>(line: string): T {
	return JSON.parse(line, reviver) as T;
}

/** Longest protocol line accepted; a peer exceeding it is broken (or hostile) and is dropped. */
export const MAX_HOST_LINE_BYTES = 64 * 1024 * 1024;

/**
 * The protocol lines of `stream`, decoded. Errors on any line longer than {@link MAX_HOST_LINE_BYTES},
 * terminated or not, so a peer cannot make the reader buffer without bound.
 */
export async function* readHostLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	try {
		for await (const bytes of readLines(stream, undefined, { maxLineBytes: MAX_HOST_LINE_BYTES })) {
			if (bytes.length > 0) yield decoder.decode(bytes);
		}
	} catch (error) {
		if (!(error instanceof LineTooLongError)) throw error;
		throw new Error(`Sandbox host protocol line exceeds ${MAX_HOST_LINE_BYTES} bytes`, { cause: error });
	}
}
