import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	createTerminalLauncher,
	type TerminalLaunchRequest,
	type TerminalLaunchResult,
} from "../src/subprocess/terminal-launch";

const tmuxPath = Bun.which("tmux");
const idle = [process.execPath, "-e", "process.stdin.resume()"];
const captureScript =
	"import * as fs from 'node:fs';\nconst destination = process.argv[2];\nconst temporary = destination + '.' + process.pid + '.tmp';\nawait Bun.write(temporary, JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd() }));\nawait fs.promises.rename(temporary, destination);\n";

async function runTmux(socket: string, cwd: string, args: readonly string[]) {
	const proc = Bun.spawn([tmuxPath ?? "tmux", "-S", socket, ...args], {
		cwd,
		env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

interface TmuxServer {
	root: string;
	seed: string;
	/** Pane ID of the seed session. */
	pane: string;
	/** Run tmux against the private server; throws on failure and returns trimmed stdout. */
	tmux(...args: string[]): Promise<string>;
	launch(request: TerminalLaunchRequest): Promise<TerminalLaunchResult>;
	/** Argv prefix that records the remaining argv and the process cwd. */
	captureCommand: string[];
	/** Run `start` and return what the {@link captureCommand} process recorded. */
	capture(start: () => Promise<TerminalLaunchResult>): Promise<{ result: TerminalLaunchResult; record: unknown }>;
}

/** Run `body` against a private tmux server (own socket, no user config) seeded with one idle session. */
async function withTmuxServer(prefix: string, body: (server: TmuxServer) => Promise<void>): Promise<void> {
	// Canonical path: the pane reports its realpath cwd (macOS tmpdir sits behind /var -> /private/var).
	const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
	const socket = path.join(root, "private.sock");
	const capturePath = path.join(root, "capture.mjs");
	const recordPath = path.join(root, "captured.json");
	const seed = `${prefix}seed-${process.pid}`;
	const tmux = async (...args: string[]) => {
		const result = await runTmux(socket, root, args);
		if (result.exitCode !== 0) throw new Error(`tmux ${args[0]} failed (exit ${result.exitCode}): ${result.stderr}`);
		return result.stdout.trim();
	};
	const launch = createTerminalLauncher({
		environment: () => ({}),
		runCli: async (argv, cwd) => runTmux(socket, cwd, argv.slice(1)),
	});
	const capture = async (start: () => Promise<TerminalLaunchResult>) => {
		const captured = Promise.withResolvers<void>();
		const watcher = fs.watch(root, (_event, filename) => {
			if (filename?.toString() === path.basename(recordPath)) captured.resolve();
		});
		watcher.once("error", captured.reject);
		try {
			const result = await start();
			await captured.promise;
			return { result, record: JSON.parse(await Bun.file(recordPath).text()) as unknown };
		} finally {
			watcher.close();
		}
	};
	try {
		await Bun.write(capturePath, captureScript);
		await tmux("-f", "/dev/null", "new-session", "-d", "-s", seed, ...idle);
		const pane = await tmux("display-message", "-p", "-t", seed, "#{pane_id}");
		await body({
			root,
			seed,
			pane,
			tmux,
			launch,
			captureCommand: [process.execPath, capturePath, recordPath],
			capture,
		});
	} finally {
		await runTmux(socket, root, ["kill-server"]).catch(() => undefined);
		await fsp.rm(root, { recursive: true, force: true });
	}
}

it.skipIf(!tmuxPath)("preserves literal semicolons in tmux operands and direct command argv", async () => {
	await withTmuxServer("omp-tmux-injection-", async ({ root, seed, pane, tmux, launch, captureCommand, capture }) => {
		const targetSession = `tmux-injection-target-${process.pid};`;
		const cwd = path.join(root, "working;");
		const args = ["argument;", "backslash\\;", "left\\;middle\\\\right"];
		await fsp.mkdir(cwd);
		await tmux("new-session", "-d", "-s", targetSession.replace(/;/gu, "\\$&"), ...idle);

		const { result, record } = await capture(() =>
			launch({ multiplexer: "tmux", placement: "pane", target: pane, cwd, command: [...captureCommand, ...args] }),
		);
		expect(result).toMatchObject({ multiplexer: "tmux", placement: "pane" });
		expect(record).toEqual({ argv: args, cwd });

		const window = await launch({
			multiplexer: "tmux",
			placement: "window",
			target: targetSession,
			cwd,
			command: idle,
		});
		expect(window).toMatchObject({ multiplexer: "tmux", placement: "window" });
		if (!window.id) throw new Error("tmux new-window returned no ID");
		expect(await tmux("display-message", "-p", "-t", window.id, "#{session_name}")).toBe(targetSession);
		// A `;` parsed as a tmux command separator could have run kill-server or similar; the server must survive.
		await tmux("has-session", "-t", seed);
	});
});

it.skipIf(!tmuxPath)("opens a literal # cwd and runs shell mode without the tmux default-shell", async () => {
	await withTmuxServer("omp-tmux-format-", async ({ root, pane, tmux, launch, captureCommand, capture }) => {
		// Unescaped, tmux runs #(…) as a job and expands #S, opening the pane in $HOME instead.
		const cwd = path.join(root, "d#(touch pwned)x#S##y");
		const argument = "it's $(literal) text";
		await fsp.mkdir(cwd);
		// Stands in for fish/nu: a single-argument command handed to default-shell never runs.
		// `false` lives in /usr/bin on macOS and tmux rejects a default-shell that does not exist.
		const falseShell = Bun.which("false");
		if (!falseShell) throw new Error("`false` is not on PATH");
		await tmux("set-option", "-g", "default-shell", falseShell);

		const { record } = await capture(() =>
			launch({
				multiplexer: "tmux",
				placement: "pane",
				target: pane,
				cwd,
				execution: "shell",
				command: [...captureCommand, argument],
			}),
		);
		expect(record).toEqual({ argv: [argument], cwd });
		expect(fs.existsSync(path.join(root, "pwned"))).toBe(false);
		expect(fs.existsSync(path.join(cwd, "pwned"))).toBe(false);
	});
});
