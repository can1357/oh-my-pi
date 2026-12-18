import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type PtyArgvStartOptions, type PtyRunResult, PtySession } from "@oh-my-pi/pi-natives";
import { Settings } from "../config/settings";
import { buildNonInteractiveEnv } from "../exec/non-interactive-env";
import { cfgPtyNotify } from "../modes/settings";
import { containedProcessEnv } from "../sandbox/env";
import { SandboxRuntime } from "../sandbox/runtime";
import { SandboxedPtySession } from "../sandbox/shell-client";
import type { SandboxResultMeta } from "../sandbox/types";
import { type ArtifactAllocator, OutputSink, type OutputSummary } from "./streaming-output";
import { StreamNewlineNormalizer } from "../utils/stream-newlines";
import { holdBlockedStatus } from "../utils/run-status";
import { TerminalGraphicsDecoder } from "../utils/terminal-graphics";
import { appendImageLinks } from "../utils/image-temp";
import { resolveOutputMaxColumns, resolveOutputSinkArtifactMaxBytes, resolveOutputSinkHeadBytes } from "./output-meta";
import { createRoot, effect, nativeRendering, untrack } from "@oh-my-pi/pi-tui";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { type ConsoleLine, minimizedConsoles } from "../ui/dock/jobs";
import { CONSOLE_SHEET, PtyConsole, PtyConsoleModel } from "../ui/overlays/panels/pty-console";
import { consoleStateLabel } from "../ui/styles/panels/pty-console";
import { sheetView } from "../ui/overlays/sheet";

export interface BashInteractiveResult extends OutputSummary {
	exitCode: number | undefined;
	cancelled: boolean;
	timedOut: boolean;
	/** Terminal graphics extracted from raw PTY output before transcript sanitization. */
	images?: ImageContent[];
	/** Set when the command ran inside the OS sandbox. */
	sandbox?: SandboxResultMeta;
}

/** The `PtySession` surface this runner drives: native, or relayed from a sandbox host. */
interface InteractivePty {
	startArgv(
		options: PtyArgvStartOptions,
		onChunk?: (error: Error | null, chunk: string) => void,
		onStart?: (error: Error | null, pid: number) => void,
	): Promise<PtyRunResult>;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
	/** Whether the program waits on terminal input; `null` when that cannot be inspected. */
	awaitsInput(): boolean | null;
}

/**
 * The environment of a command with a user at its terminal: the session shell's exports minus every
 * unattended-command guard (`CI`, `NO_COLOR`, dumb `TERM`, pagers off, …) still at its guard value, so
 * the command inherits omp's own value instead. A value the session set itself stays.
 */
function terminalEnv(exports: Record<string, string>): Record<string, string> {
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
/** Consoles started in this process, numbering their job lines. */
let consoleCount = 0;

/**
 * Shows the run as blocked on the user (title `!`, OSC 7501 `blocked`) while the console's program waits on
 * keys; each new wait also notifies unless `pty.notify` is off or the user typed within {@link USER_PRESENT_MS}.
 */
function watchInputWait(command: string, settings: Settings, session: InteractivePty, screen: PtyConsoleModel) {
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
		/** The agent session's workspace; the command runs in the OS sandbox when it applies there. */
		sandboxWorkspace?: string;
		/** Host directories a contained run may also write (the session's `local://` root). */
		sandboxExtraWrite?: readonly string[];
	},
): Promise<BashInteractiveResult> {
	const settings = await Settings.init();
	// Throws when the sandbox is required but unavailable: never a silent uncontained PTY.
	const workspace = options.sandboxWorkspace;
	const sandbox = workspace === undefined ? undefined : await SandboxRuntime.forScope(workspace, "bash");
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
	/** The console's sheet while it shows: the first one (from `onHandle`), or one shown again from its job line. */
	let sheet: { close(): void } | undefined;
	// The PTY's dedicated host gets its own proxy port; this call owns the refusals on it.
	const egressScope = sandbox ? `pty:${crypto.randomUUID()}` : undefined;
	const egressCall = egressScope ? sandbox?.beginEgressCall([egressScope]) : undefined;
	try {
		return await ui.custom<BashInteractiveResult>(
			(host, _theme, _keybindings, done) => {
				const session: InteractivePty = sandbox
					? new SandboxedPtySession(sandbox, {
							cwd: workspace!,
							extraWrite: options.sandboxExtraWrite,
							egressScope,
						})
					: new PtySession();
				const blockedSince = Date.now();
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
					onKill: () => {
						try {
							session.kill();
						} catch {
							// ignore
						}
					},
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
				let finished = false;
				// Tern minimizes the sheet: the program runs on behind a line among the turn's job lines,
				// which shows it again (as a sheet of its own) or force-kills the program.
				const native = nativeRendering();
				const line: ConsoleLine = {
					id: `console-${++consoleCount}`,
					command: options.command,
					state: () => consoleStateLabel(model.state(), model.exitCode()),
					start: Date.now(),
					show: () => show(),
					kill: () => model.kill(),
				};
				const consoleSheet = () =>
					sheetView(native, CONSOLE_SHEET, PtyConsole({ model, onMinimize: native ? minimize : undefined }));
				const minimize = (): void => {
					if (finished || untrack(minimizedConsoles).includes(line)) return;
					sheet?.close();
					sheet = undefined;
					minimizedConsoles.update(list => [...list, line]);
				};
				const show = (): void => {
					if (finished || !untrack(minimizedConsoles).includes(line)) return;
					minimizedConsoles.update(list => list.filter(entry => entry !== line));
					void ui.custom<void>(
						(_host, _theme, _keybindings, close) => {
							sheet = { close: () => close(undefined) };
							return consoleSheet();
						},
						{ overlay: true },
					);
				};
				teardown = () => {
					inputWatch.stop();
					stopFitting();
					model.dispose();
					minimizedConsoles.update(list => list.filter(entry => entry !== line));
					sheet?.close();
				};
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
							sandbox: sandbox?.resultMeta({
								blockedSince,
								call: egressCall,
								output: exitCode !== 0 ? summary.output : undefined,
								exitCode,
							}),
						});
					})();
				};
				void session
					.startArgv(
						{
							application: options.application,
							args: options.args,
							cwd: options.cwd,
							timeoutMs: options.timeoutMs,
							// Contained: the container's temp dir and (allowlist) proxy apply over the terminal env.
							env: sandbox ? containedProcessEnv(sandbox, terminalEnv(options.env)) : terminalEnv(options.env),
							signal: options.signal,
							cols: grid.cols,
							rows: grid.rows,
						},
						(err, chunk) => {
							if (finished || err || !chunk) return;
							inputWatch.output();
							model.append(chunk);
							const clean = graphics.push(chunk);
							if (clean) sink.push(newlines.push(clean));
						},
						(err, pid) => {
							if (!err) options.onStart?.(pid);
						},
					)
					.then(finalize)
					.catch(error => {
						sink.push(`PTY error: ${error instanceof Error ? error.message : String(error)}\n`);
						finalize({ exitCode: undefined, cancelled: false, timedOut: false });
					});
				return consoleSheet();
			},
			{
				overlay: true,
				onHandle: handle => {
					sheet = handle;
				},
			},
		);
	} finally {
		egressCall?.end();
		teardown?.();
		await sink.dispose();
	}
}
