import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import { Settings } from "../config/settings";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import { cfgPtyNotify } from "../modes/settings";
import { type ArtifactAllocator, OutputSink, type OutputSummary } from "./streaming-output";
import { StreamNewlineNormalizer } from "../utils/stream-newlines";
import { holdBlockedStatus } from "../utils/run-status";
import { TerminalGraphicsDecoder } from "../utils/terminal-graphics";
import { appendImageLinks } from "../utils/image-temp";
import { resolveOutputMaxColumns, resolveOutputSinkArtifactMaxBytes, resolveOutputSinkHeadBytes } from "./output-meta";
import { createRoot, effect, nativeRendering, untrack } from "@oh-my-pi/pi-tui";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { CONSOLE_SHEET, PtyConsole, PtyConsoleModel } from "../ui/overlays/panels/pty-console";
import { sheetView } from "../ui/overlays/sheet";

export interface BashInteractiveResult extends OutputSummary {
	exitCode: number | undefined;
	cancelled: boolean;
	timedOut: boolean;
	/** Terminal graphics extracted from raw PTY output before transcript sanitization. */
	images?: ImageContent[];
}

/**
 * The environment of a command with a user at its terminal: the session shell's exports minus every
 * unattended-command guard (`CI`, `NO_COLOR`, dumb `TERM`, pagers off, …) still at its guard value, so
 * the command inherits omp's own value instead. A value the session set itself stays.
 */
export function terminalEnv(exports: Record<string, string>): Record<string, string> {
	const env = { ...exports };
	const guards = buildNonInteractiveEnv();
	for (const name in guards) {
		if (env[name] === guards[name]) delete env[name];
	}
	// procmgr's spawn env marks the session's stdin as no terminal.
	if (env.GPG_TTY === "not a tty") delete env.GPG_TTY;
	env.TERM ??= "xterm-256color";
	return env;
}

const INPUT_POLL_MS = 250;
/** Checks in a row a program must wait before it counts: a TUI turns echo off briefly to query the terminal. */
const INPUT_WAIT_POLLS = 2;
/** Where the OS cannot tell a line prompt from a busy program (macOS): silence this long with the cursor after text. */
const PROMPT_QUIET_MS = 2000;
/** Keys sent this recently mean the user is at the console: a new wait sends no notification. */
const USER_PRESENT_MS = 10_000;

/**
 * Shows the run as blocked on the user (title `!`, OSC 7501 `blocked`) while the console's program waits on
 * keys; each new wait also notifies unless `pty.notify` is off or the user typed within {@link USER_PRESENT_MS}.
 */
function watchInputWait(command: string, settings: Settings, session: PtySession, screen: PtyConsoleModel) {
	let lastOutput = Date.now();
	let lastInput = 0;
	let streak = 0;
	let release: (() => void) | undefined;
	const unblock = (): void => {
		release?.();
		release = undefined;
	};
	const waits = (): boolean =>
		session.awaitsInput() ?? (Date.now() - lastOutput >= PROMPT_QUIET_MS && screen.cursorAfterText());
	const timer = setInterval(() => {
		if (!waits()) {
			streak = 0;
			unblock();
			return;
		}
		streak += 1;
		if (release || streak < INPUT_WAIT_POLLS) return;
		release = holdBlockedStatus({ state: "blocked", kind: "question", msg: `Console: ${command}` });
		if (Date.now() - lastInput < USER_PRESENT_MS || cfgPtyNotify.get(settings) === "off") return;
		notifyTerminal({
			title: "omp",
			body: "Console waiting for input",
			type: "console",
			urgency: "normal",
			actions: "focus",
		});
	}, INPUT_POLL_MS);
	return {
		output: () => (lastOutput = Date.now()),
		input: () => (lastInput = Date.now()),
		stop: () => {
			clearInterval(timer);
			unblock();
		},
	};
}

/**
 * A terminal the card drives, whose shell outlives the call: the session's
 * privileged-command terminal (`bash-auth-terminal.ts`).
 */
export interface InteractivePtyRun {
	/** The terminal; the card writes its stdin, resizes it, and reads its output. */
	readonly session: PtySession;
	/** Run one command on the terminal and resolve when it settled. */
	start(onChunk: (chunk: string) => void): Promise<PtyRunResult>;
	/** Kill what the terminal runs. */
	kill(): void;
}

interface TerminalCardOptions {
	command: string;
	session: PtySession;
	kill: () => void;
	/** Starts the run; the card has already sized the terminal for its grid. */
	start: (onChunk: (chunk: string) => void, onStart: (pid: number) => void) => Promise<PtyRunResult>;
	timeoutMs?: number;
	signal?: AbortSignal;
	allocateArtifact?: ArtifactAllocator;
	sanitizeOutput?: (text: string) => string;
	onStart?: (pid: number) => void;
}

/** Run `application` with `args` on a pseudo-terminal the user drives through an overlay showing `command`. */
export async function runInteractiveBashPty(
	ui: Pick<NonNullable<AgentToolContext["ui"]>, "custom">,
	options: {
		command: string;
		application: string;
		args: string[];
		cwd: string;
		timeoutMs?: number;
		signal?: AbortSignal;
		/** The session shell's exports the program starts from. */
		env: Record<string, string>;
		allocateArtifact?: ArtifactAllocator;
		sanitizeOutput?: (text: string) => string;
		/** Called with the program's pid once the terminal spawned it. */
		onStart?: (pid: number) => void;
	},
): Promise<BashInteractiveResult> {
	const session = new PtySession();
	return runTerminalCard(ui, {
		command: options.command,
		session,
		kill: () => {
			try {
				session.kill();
			} catch {
				// ignore
			}
		},
		start: (onChunk, onStart) =>
			session.startArgv(
				{
					application: options.application,
					args: options.args,
					cwd: options.cwd,
					timeoutMs: options.timeoutMs,
					env: terminalEnv(options.env),
					signal: options.signal,
					cols: 120,
					rows: 40,
				},
				(err, chunk) => {
					if (!err && chunk) onChunk(chunk);
				},
				(err, pid) => {
					if (!err) onStart(pid);
				},
			),
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		allocateArtifact: options.allocateArtifact,
		sanitizeOutput: options.sanitizeOutput,
		onStart: options.onStart,
	});
}

/**
 * Run one privileged command on the session's auth terminal, which outlives the
 * call so the auth command's own password cache applies across calls.
 */
export async function runAuthTerminalBashPty(
	ui: Pick<NonNullable<AgentToolContext["ui"]>, "custom">,
	options: {
		command: string;
		run: InteractivePtyRun;
		timeoutMs?: number;
		signal?: AbortSignal;
		allocateArtifact?: ArtifactAllocator;
		sanitizeOutput?: (text: string) => string;
	},
): Promise<BashInteractiveResult> {
	return runTerminalCard(ui, {
		command: options.command,
		session: options.run.session,
		kill: () => options.run.kill(),
		// The shell is already running: its tty size follows the card from the resize below.
		start: onChunk => options.run.start(onChunk),
		timeoutMs: options.timeoutMs,
		signal: options.signal,
		allocateArtifact: options.allocateArtifact,
		sanitizeOutput: options.sanitizeOutput,
	});
}

async function runTerminalCard(
	ui: Pick<NonNullable<AgentToolContext["ui"]>, "custom">,
	options: TerminalCardOptions,
): Promise<BashInteractiveResult> {
	const settings = await Settings.init();
	const graphics = new TerminalGraphicsDecoder();
	const newlines = new StreamNewlineNormalizer();
	const sink = new OutputSink({
		allocateArtifact: options.allocateArtifact,
		sanitizeOutput: options.sanitizeOutput,
		headBytes: resolveOutputSinkHeadBytes(settings),
		artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
		maxColumns: resolveOutputMaxColumns(settings),
	});
	let teardown: (() => void) | undefined;
	try {
		return await ui.custom<BashInteractiveResult>(
			(host, _theme, _keybindings, done) => {
				const session = options.session;
				const size = untrack(() => host.size());
				const grid = PtyConsoleModel.gridFor(size.columns, size.rows);
				const model = new PtyConsoleModel(options.command, grid, {
					onInput: data => {
						inputWatch.input();
						try {
							session.write(data);
						} catch {
							// ignore writes after command exits
						}
					},
					onKill: options.kill,
					onResize: (cols, rows) => session.resize(cols, rows),
				});
				const stopFitting = createRoot(dispose => {
					effect(() => {
						const next = host.size();
						untrack(() => model.fit(next.columns, next.rows));
					});
					return dispose;
				});
				const inputWatch = watchInputWait(options.command, settings, session, model);
				teardown = () => {
					inputWatch.stop();
					stopFitting();
					model.dispose();
				};
				let finished = false;
				const finalize = ({ exitCode, cancelled, timedOut }: PtyRunResult): void => {
					if (finished) return;
					finished = true;
					inputWatch.stop();
					model.complete({ exitCode, cancelled, timedOut });
					void (async () => {
						await model.flush();
						const tail = graphics.finish();
						if (tail) sink.push(tail);
						const [summary, images] = await Promise.all([sink.dump(), graphics.images()]);
						const output = await appendImageLinks(summary.output, images);
						done({
							exitCode,
							cancelled,
							timedOut,
							...summary,
							output,
							...(images.length > 0 ? { images } : {}),
						});
					})();
				};
				// A shell started before this card keeps running: give it the card's size before its next command.
				try {
					session.resize(grid.cols, grid.rows);
				} catch {
					// A terminal whose child already exited refuses the resize.
				}
				void options
					.start(
						chunk => {
							if (finished) return;
							inputWatch.output();
							model.append(chunk);
							const clean = graphics.push(chunk);
							if (clean) sink.push(newlines.push(clean));
						},
						pid => options.onStart?.(pid),
					)
					.then(finalize)
					.catch(error => {
						sink.push(`PTY error: ${error instanceof Error ? error.message : String(error)}\n`);
						finalize({ exitCode: undefined, cancelled: false, timedOut: false });
					});
				return sheetView(nativeRendering(), CONSOLE_SHEET, PtyConsole({ model }));
			},
			{ overlay: true },
		);
	} finally {
		teardown?.();
		await sink.dispose();
	}
}
