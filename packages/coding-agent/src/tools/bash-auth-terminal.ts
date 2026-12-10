/**
 * One privileged-command terminal per agent session.
 *
 * `doas` and `sudo` cache the password they were given, and both key the cache
 * on the process that asked: OpenDoas names its timestamp file after the
 * asking process's parent — `/proc/<ppid>/stat`'s tty and start time — its
 * session id and the uid (`/run/doas/<ppid>-<sid>-<tty>-<starttime>-<uid>`,
 * `timestamp.c`). A terminal allocated per call has a new parent, session and
 * pty every time, so that cache can never hit and every privileged command
 * asks for the password again.
 *
 * This module keeps one `sh` on one pty for the whole agent session and runs
 * each privileged command as a child of it, so the parent, session and tty are
 * the same on every call and the auth command's own cache applies.
 */

import { type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import { lexShellCommand } from "./shell-tokenize";

/** Command words whose password the terminal exists for. */
const AUTH_COMMANDS: ReadonlySet<string> = new Set(["doas", "sudo"]);

/** Options that already name where the answer comes from, so no prompt is possible. */
const NON_PROMPT_OPTIONS: ReadonlySet<string> = new Set([
	"-n",
	"--non-interactive",
	"-A",
	"--askpass",
	"-S",
	"--stdin",
]);

/**
 * A word a POSIX shell re-reads identically when single-quoted: letters,
 * digits and the punctuation command lines use, with no quote, escape,
 * expansion, glob or operator character.
 */
const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/u;

/**
 * The argv of a command whose whole line is one privileged command, or
 * undefined when the line needs a shell of its own.
 *
 * The line runs through the session's auth terminal, where a POSIX `sh` parses
 * it rather than the tool's dialect, so only plain words and whitespace are
 * accepted: a redirection, substitution, glob, quote, comment, assignment,
 * pipeline or second command keeps the per-call terminal, where the tool's own
 * shell parses it exactly.
 */
export function persistableAuthArgv(command: string): string[] | undefined {
	const words: string[] = [];
	for (const token of lexShellCommand(command)) {
		if (token.kind === "separator") {
			if (token.raw.trim() !== "") return undefined;
			continue;
		}
		if (token.raw !== token.value || !PLAIN_WORD.test(token.value)) return undefined;
		words.push(token.value);
	}
	if (words.length === 0) return undefined;
	const name = words[0].slice(words[0].lastIndexOf("/") + 1);
	if (!AUTH_COMMANDS.has(name)) return undefined;
	for (const word of words.slice(1)) {
		if (!word.startsWith("-") || word === "-") break;
		if (NON_PROMPT_OPTIONS.has(word)) return undefined;
	}
	return words;
}

/** Record separator: the sentinel frame marker, and a byte command output does not carry. */
const RS = "\u001e";

/** Echo off, so the terminal shows only what the command prints; one command line per tty line. */
const LOOP = [
	"stty -echo -icanon 2>/dev/null",
	'while IFS= read -r omp_auth_line; do eval "$omp_auth_line"; done',
].join("\n");

const quote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * Split `text` at the first complete `marker`. When it has not arrived,
 * `found` is false and `text`/`keep` hold what can be emitted and the trailer
 * that may be a marker prefix for the next chunk.
 */
function splitMarker(text: string, marker: string): { found: boolean; text: string; keep: string } {
	const at = text.indexOf(marker);
	if (at !== -1) return { found: true, text: text.slice(0, at), keep: text.slice(at) };
	const max = Math.min(marker.length - 1, text.length);
	for (let n = max; n > 0; n--) {
		if (marker.startsWith(text.slice(-n))) return { found: false, text: text.slice(0, -n), keep: text.slice(-n) };
	}
	return { found: false, text, keep: "" };
}

export interface AuthTerminalStartOptions {
	/** Directory the shell starts in; each run enters its own. */
	cwd: string;
	env: Record<string, string>;
	cols: number;
	rows: number;
	/** Shell that runs the loop; `/bin/sh` unless the host's differs. */
	shell?: string;
}

export interface AuthTerminalRunOptions {
	argv: readonly string[];
	cwd: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** One command run on the session's auth terminal. */
export interface AuthTerminalRun {
	/** The terminal every run of the session shares; the card drives its stdin and size. */
	readonly session: PtySession;
	/** Write the command line and resolve when it settled. */
	start(onChunk: (chunk: string) => void): Promise<PtyRunResult>;
	/** Drop the terminal: this run settles cancelled and the next call starts a fresh shell. */
	kill(): void;
}

interface ActiveRun {
	nonce: string;
	line: string;
	onChunk: (chunk: string) => void;
	buffer: string;
	started: boolean;
	cancelled: boolean;
	settle: (result: PtyRunResult) => void;
}

export class AuthTerminal {
	readonly #options: () => AuthTerminalStartOptions;
	#session: PtySession | undefined;
	#active: ActiveRun | undefined;
	/** Settles when the last run began settles: one shell runs one command at a time. */
	#queue: Promise<unknown> = Promise.resolve();
	#serial = 0;

	constructor(options: () => AuthTerminalStartOptions) {
		this.#options = options;
	}

	/** Whether a run is in flight; the tool keeps those calls exclusive. */
	get busy(): boolean {
		return this.#active !== undefined;
	}

	/** Run one privileged command as a child of the session's shell. */
	begin(options: AuthTerminalRunOptions): AuthTerminalRun {
		const session = this.#ensure();
		const nonce = `${(++this.#serial).toString(36)}${Date.now().toString(36)}`;
		// `eval`d by the loop, so every word is quoted and no shell of its own parses it.
		const line = [
			`cd -- ${quote(options.cwd)}`,
			`printf '\\036S${nonce}\\036'`,
			options.argv.map(quote).join(" "),
			`printf '\\036E${nonce}%s\\036' "$?"`,
		].join("; ");
		let settle!: (result: PtyRunResult) => void;
		const settled = new Promise<PtyRunResult>(resolve => {
			settle = resolve;
		});
		const run: ActiveRun = {
			nonce,
			line,
			onChunk: () => {},
			buffer: "",
			started: false,
			cancelled: false,
			settle,
		};
		let timer: NodeJS.Timeout | undefined;
		let onAbort: (() => void) | undefined;
		const finish = (result: PtyRunResult): void => {
			if (this.#active === run) this.#active = undefined;
			if (timer !== undefined) clearTimeout(timer);
			if (onAbort !== undefined && options.signal !== undefined)
				options.signal.removeEventListener("abort", onAbort);
			settle(result);
		};
		return {
			session,
			start: onChunk => {
				run.onChunk = onChunk;
				// One shell runs one command at a time: a call that arrives while another
				// runs waits its turn instead of interleaving its output with it.
				const started = this.#queue.then(() => {
					if (run.cancelled) return settled;
					this.#active = run;
					if (options.signal?.aborted) {
						finish({ exitCode: undefined, cancelled: true, timedOut: false });
						return settled;
					}
					if (options.signal !== undefined) {
						onAbort = () => {
							this.#drop();
							finish({ exitCode: undefined, cancelled: true, timedOut: false });
						};
						options.signal.addEventListener("abort", onAbort, { once: true });
					}
					if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
						timer = setTimeout(() => {
							this.#drop();
							finish({ exitCode: undefined, cancelled: true, timedOut: true });
						}, options.timeoutMs);
					}
					session.write(`${line}\n`);
					return settled;
				});
				this.#queue = started.then(
					() => undefined,
					() => undefined,
				);
				return started;
			},
			kill: () => {
				run.cancelled = true;
				this.#drop();
				finish({ exitCode: undefined, cancelled: true, timedOut: false });
			},
		};
	}

	/** Kill the shell and forget it; the next run starts a new one. */
	dispose(): void {
		this.#drop();
		if (this.#active !== undefined) {
			const run = this.#active;
			this.#active = undefined;
			run.settle({ exitCode: undefined, cancelled: true, timedOut: false });
		}
	}

	#drop(): void {
		const session = this.#session;
		this.#session = undefined;
		if (session === undefined) return;
		try {
			session.kill();
		} catch {
			// A session whose child already exited refuses the kill; nothing is left to stop.
		}
	}

	#ensure(): PtySession {
		const running = this.#session;
		if (running !== undefined) return running;
		const options = this.#options();
		const session = new PtySession();
		this.#session = session;
		void session
			.start(
				{
					command: LOOP,
					...(options.shell !== undefined ? { shell: options.shell } : {}),
					cwd: options.cwd,
					env: options.env,
					cols: options.cols,
					rows: options.rows,
				},
				(error, chunk) => {
					if (!error && chunk) this.#feed(chunk);
				},
				undefined,
			)
			.then(
				() => this.#gone(session),
				() => this.#gone(session),
			);
		return session;
	}

	/** The shell exited: this terminal cannot run anything more. */
	#gone(session: PtySession): void {
		if (this.#session === session) this.#session = undefined;
		const run = this.#active;
		if (run === undefined) return;
		this.#active = undefined;
		run.settle({ exitCode: undefined, cancelled: true, timedOut: false });
	}

	#feed(chunk: string): void {
		const run = this.#active;
		if (run === undefined) return;
		run.buffer += chunk;
		if (!run.started) {
			const start = `${RS}S${run.nonce}${RS}`;
			const split = splitMarker(run.buffer, start);
			if (!split.found) {
				run.buffer = split.keep;
				return;
			}
			run.buffer = split.keep.slice(start.length);
			run.started = true;
		}
		// The status sits between the nonce and the closing RS: `\x1eE<nonce><status>\x1e`.
		const end = `${RS}E${run.nonce}`;
		const split = splitMarker(run.buffer, end);
		if (split.text) run.onChunk(split.text);
		if (!split.found) {
			run.buffer = split.keep;
			return;
		}
		const status = split.keep.slice(end.length).split(RS)[0] ?? "";
		this.#active = undefined;
		run.settle({
			exitCode: /^-?\d+$/u.test(status.trim()) ? Number.parseInt(status.trim(), 10) : undefined,
			cancelled: false,
			timedOut: false,
		});
	}
}

const terminals = new Map<string, AuthTerminal>();

/** The agent session's privileged terminal, started on first use. */
export function authTerminalFor(key: string, options: () => AuthTerminalStartOptions): AuthTerminal {
	const existing = terminals.get(key);
	if (existing !== undefined) return existing;
	const terminal = new AuthTerminal(options);
	terminals.set(key, terminal);
	return terminal;
}

/** Forget an agent session's terminal, for a session that is gone. */
export function disposeAuthTerminal(key: string): void {
	terminals.get(key)?.dispose();
	terminals.delete(key);
}
