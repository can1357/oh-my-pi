import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { classifyMultiplexer, insideMultiplexer } from "@oh-my-pi/pi-tui/driver/mux/detect";
import {
	createDefaultTerminalLaunchRequest,
	createTerminalLauncher,
	detectTerminalLaunchMultiplexer,
	getTerminalLaunchPlacement,
	type TerminalLaunchCliResult,
	TerminalLaunchError,
	type TerminalLaunchRequest,
} from "../src/subprocess/terminal-launch";
import { processCli } from "../src/subprocess/terminal-launch/shared";

interface CliCall {
	argv: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}
type CliResponse = string | TerminalLaunchCliResult;

/** Launcher whose CLI calls are recorded and answered in order; a string response is stdout with exit 0. */
function harness(env: NodeJS.ProcessEnv, responses: CliResponse[] = [], platform: NodeJS.Platform = "darwin") {
	const calls: CliCall[] = [];
	const launch = createTerminalLauncher({
		environment: () => env,
		platform,
		runCli: async (argv, cwd, cliEnv) => {
			calls.push({ argv: [...argv], cwd, env: cliEnv });
			const response = responses.shift();
			if (response === undefined) throw new Error("unexpected CLI call");
			return typeof response === "string" ? { stdout: response, exitCode: 0 } : response;
		},
	});
	return { calls, launch };
}

/** Space-separated argv words (only for words without spaces). */
const words = (text: string): string[] => text.split(" ");
const after = (argv: string[], flag: string): string => argv[argv.indexOf(flag) + 1]!;
const posixHost = process.platform !== "win32";
const sh = (script: string, cwd = process.cwd()) => processCli(["/bin/sh", "-c", script], cwd);

async function launchFailure(promise: Promise<unknown>): Promise<Error> {
	const error = await promise.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(TerminalLaunchError);
	return error as Error;
}

const TMUX = { TMUX: "/tmp/tmux.sock,1,0", TMUX_PANE: "%2" };
const CMUX = { CMUX_WORKSPACE_ID: "workspace:1", CMUX_SURFACE_ID: "surface:1" };
const HERDR = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" };
const HERDR_DESKTOP = { HC_TERMINAL_ID: "t3", HC_TERMINAL_SOCKET: "/tmp/hc.sock" };
const herdrLabels = (labels: Record<string, string>) => JSON.stringify({ address: "t3", labels });
const ZELLIJ = { ZELLIJ: "0" };
const LEAF = "12345678-1234-1234-1234-123456789abc";
const ORCA = { ORCA_PANE_KEY: `tab-11:${LEAF}`, ORCA_WORKTREE_ID: "worktree-1" };
const WINC_TERMINAL = { WINC_TERMINAL: "\\\\.\\pipe\\winc-terminal-1" };
const WINC = { ...WINC_TERMINAL, WINC_CLI: "/opt/winc/winc.exe" };

const tmux = { multiplexer: "tmux", placement: "pane", command: ["omp"], cwd: "/repo" } as const;
const zellij = { ...tmux, multiplexer: "zellij" } as const;
const herdr = { ...tmux, multiplexer: "herdr" } as const;
const cmux = { ...tmux, multiplexer: "cmux", shellGrammar: "posix" } as const;
const orca = { ...cmux, multiplexer: "orca" } as const;
const orcaPane = { ...orca, target: "term-target" } as const;
const orcaTab = { ...orca, placement: "window", target: "id:worktree-1" } as const;
const winc = { ...tmux, multiplexer: "winc" } as const;

const orcaTerminal = (handle: string, worktreeId = "worktree-1", tabId = "tab-11") => ({
	handle,
	worktreeId,
	tabId,
	leafId: LEAF,
});
const orcaList = (terminals: object[], totalCount = terminals.length) =>
	JSON.stringify({ ok: true, result: { terminals, totalCount, truncated: totalCount > terminals.length } });
const orcaHandle = (kind: "split" | "terminal", handle: string, extra?: object) =>
	JSON.stringify({ ok: true, result: { [kind]: { handle, ...extra } } });

type Accepts<Request> = [Request & { command: readonly string[]; cwd: string }] extends [TerminalLaunchRequest]
	? true
	: false;
const acceptedRequestShapes: [
	Accepts<{ multiplexer: "cmux"; placement: "pane"; shellGrammar: "posix"; focus: false }>,
	Accepts<{ multiplexer: "herdr"; placement: "pane" }>,
	Accepts<{ multiplexer: "herdr"; placement: "window" }>,
	Accepts<{
		multiplexer: "orca";
		placement: "window";
		target: "path:/w";
		name: string;
		focus: true;
		shellGrammar: "posix";
	}>,
	Accepts<{
		multiplexer: "winc";
		placement: "pane";
		name: string;
		focus: false;
		execution: "direct";
	}>,
	Accepts<{
		multiplexer: "winc";
		placement: "window";
		name: string;
		focus: true;
		execution: "direct";
	}>,
] = [true, true, true, true, true, true];
const rejectedRequestShapes: [
	Accepts<{ multiplexer: "zellij"; placement: "window"; target: string }>,
	Accepts<{ multiplexer: "zellij"; placement: "pane"; floating: true; direction: "right" }>,
	Accepts<{ multiplexer: "screen"; placement: "pane" }>,
	Accepts<{ multiplexer: "wmux"; placement: "window" }>,
	Accepts<{ multiplexer: "cmux"; placement: "window" }>,
	Accepts<{ multiplexer: "cmux"; placement: "pane" }>,
	Accepts<{ multiplexer: "orca"; placement: "pane"; shellGrammar: "posix"; focus: true }>,
	Accepts<{ multiplexer: "orca"; placement: "pane" }>,
	Accepts<{ multiplexer: "orca"; placement: "pane"; shellGrammar: "posix"; direction: "left" }>,
	Accepts<{ multiplexer: "winc"; placement: "pane"; target: string }>,
	Accepts<{ multiplexer: "winc"; placement: "window"; target: string }>,
	Accepts<{ multiplexer: "winc"; placement: "pane"; shellGrammar: "posix" }>,
	Accepts<{ multiplexer: "winc"; placement: "pane"; direction: "right" }>,
	Accepts<{ multiplexer: "winc"; placement: "window"; label: string }>,
	Accepts<{ multiplexer: "winc"; placement: "window"; execution: "shell" }>,
] = [false, false, false, false, false, false, false, false, false, false, false, false, false, false, false];
void [acceptedRequestShapes, rejectedRequestShapes];

describe("generic terminal launch construction", () => {
	it("reports missing and unsupported launch providers with the supported set", () => {
		const missing = getTerminalLaunchPlacement(null, "pane");
		if (!("error" in missing)) throw new Error("missing multiplexer unexpectedly resolved");
		expect(missing.error).toContain("No terminal multiplexer was detected");
		for (const provider of ["Herdr", "tmux", "Zellij", "CMUX", "Orca", "Winc"])
			expect(missing.error).toContain(provider);

		for (const multiplexer of ["screen", "wmux"] as const) {
			const unsupported = getTerminalLaunchPlacement(multiplexer, "pane");
			if (!("error" in unsupported)) throw new Error(`${multiplexer} unexpectedly supports launches`);
			expect(unsupported.error).toContain(multiplexer);
			expect(unsupported.error).toContain("does not support terminal launches");
		}
	});

	it("detects Winc as an outer terminal only when its launch-capable CLI is present", () => {
		expect(classifyMultiplexer(WINC)).toBeNull();
		expect(insideMultiplexer(WINC)).toBe(false);
		expect(detectTerminalLaunchMultiplexer(WINC)).toBe("winc");
		expect(detectTerminalLaunchMultiplexer(WINC_TERMINAL)).toBeNull();
		expect(detectTerminalLaunchMultiplexer({ ...WINC_TERMINAL, TMUX: "s" })).toBe("tmux");
		expect(detectTerminalLaunchMultiplexer({ ...WINC, ...HERDR_DESKTOP })).toBe("herdr");
	});

	it("rejects unconfirmed shell grammar and leaves optional provider defaults unset", () => {
		const unconfirmed = createDefaultTerminalLaunchRequest("cmux", "pane", ["omp", "--resume"], "/repo");
		if (!("error" in unconfirmed)) throw new Error("shell-input request unexpectedly omitted its grammar error");
		expect(unconfirmed.error).toContain('requires shellGrammar: "posix"');

		const confirmed = createDefaultTerminalLaunchRequest("cmux", "pane", ["omp", "--resume"], "/repo", "posix");
		if ("error" in confirmed) throw new Error(confirmed.error);
		for (const option of ["target", "focus", "direction", "execution"]) {
			expect(Object.hasOwn(confirmed.request, option)).toBe(false);
		}
	});
});

type RejectionRow = [error: string, env: NodeJS.ProcessEnv, request: object, platform?: NodeJS.Platform];
const controlRows = ["\u0003", "\u007f", "\u0085"].flatMap((control): RejectionRow[] => [
	["terminal control bytes", CMUX, { ...cmux, placement: "window", command: ["printf", "%s", `a${control} touch b`] }],
	["terminal control bytes", {}, { ...orcaPane, command: ["printf", `%s${control}`] }],
	["terminal control bytes", {}, { ...orcaTab, cwd: `/repo${control}` }],
]);
type OutputRow = [error: string, env: NodeJS.ProcessEnv, request: TerminalLaunchRequest, response: CliResponse];
const cmuxTransportOnly = { CMUX_REMOTE_TRANSPORT: "ssh", CMUX_SOCKET_PATH: "/tmp/cmux.sock" };

describe("terminal launch dispatcher", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each<RejectionRow>([
		["cannot safely run a single executable", TMUX, { ...tmux, command: ["command=value"] }],
		["session ID or name", TMUX, { ...tmux, placement: "window", target: "%7" }],
		["session ID or name", TMUX, { ...tmux, placement: "window", target: "@4" }],
		["active TMUX session", { TERM: "tmux-256color" }, tmux],
		["target pane ID or TMUX_PANE", { TMUX: TMUX.TMUX }, tmux],
		["screen", {}, { ...tmux, multiplexer: "screen" }],
		["wmux", {}, { ...tmux, multiplexer: "wmux" }],
		["must be an absolute path", TMUX, { ...tmux, cwd: "sub" }],
		["CMUX context or explicit target ID", cmuxTransportOnly, cmux],
		["does not accept a target", ZELLIJ, { ...zellij, placement: "window", target: "8" }],
		["floating panes do not support a split direction", ZELLIJ, { ...zellij, floating: true, direction: "right" }],
		["not supported on Windows", HERDR, herdr, "win32"],
		["Herdr desktop terminal", {}, herdr],
		["direction, focus, and tab labels", HERDR_DESKTOP, { ...herdr, direction: "down" }],
		["direction, focus, and tab labels", HERDR_DESKTOP, { ...herdr, placement: "window", label: "agent" }],
		["this machine's terminals and spaces only", HERDR_DESKTOP, { ...herdr, target: "vps/t7" }],
		['requires shellGrammar: "posix"', CMUX, { ...tmux, multiplexer: "cmux" }],
		['requires shellGrammar: "posix"', CMUX, { ...tmux, multiplexer: "cmux", placement: "window" }],
		["terminal control bytes", CMUX, { ...cmux, cwd: "/repo\u0003" }],
		["ORCA_PANE_KEY", { ORCA_WORKTREE_ID: "worktree-1" }, orca],
		["requires an active Winc terminal", {}, winc],
		["does not accept a target", WINC, { ...winc, target: "valid-pane" }],
		["does not use a shell-grammar assertion", WINC, { ...winc, shellGrammar: "posix" }],
		["requested direction is not supported", WINC, { ...winc, direction: "down" }],
		["does not support label", WINC, { ...winc, placement: "window", label: "x" }],
		["env prefix has no program", WINC, { ...winc, command: ["env"] }],
		["env prefix has an invalid -u variable name", WINC, { ...winc, command: ["env", "-u", "BAD=NAME", "omp"] }],
		["env prefix has an invalid variable assignment", WINC, { ...winc, command: ["env", "1BAD=1", "omp"] }],
		["env prefix has an unsupported option", WINC, { ...winc, command: ["env", "-i", "omp"] }],
		...controlRows,
	])("rejects (%s) before invoking a CLI", async (error, env, request, platform) => {
		const { calls, launch } = harness(env, [], platform);
		expect((await launchFailure(launch(request as TerminalLaunchRequest))).message).toContain(error);
		expect(calls).toEqual([]);
	});

	it("rejects unrecognized multiplexers with TypeError", async () => {
		const { calls, launch } = harness(TMUX);
		await expect(
			launch({ ...tmux, multiplexer: "kitty" } as unknown as TerminalLaunchRequest),
		).rejects.toBeInstanceOf(TypeError);
		expect(calls).toEqual([]);
	});

	it.each<OutputRow>([
		["exit 23", TMUX, tmux, { stdout: "SECRET_OUTPUT", exitCode: 23 }],
		["invalid ID", TMUX, tmux, "not-a-pane-id"],
		// Herdr writes its launch script under the real temp dir first; a Windows temp path is never shell-neutral.
		...(posixHost ? [["invalid JSON", HERDR, herdr, "not-json"] satisfies OutputRow] : []),
		["invalid ID", ZELLIJ, zellij, "terminal_not-a-number"],
		["invalid JSON", CMUX, { ...cmux, placement: "window" }, "OK workspace-2\n"],
		["exit 23", {}, orcaPane, { stdout: "SECRET_OUTPUT", exitCode: 23 }],
		["unsuccessful response", {}, orcaTab, '{"ok":false,"error":{"message":"SECRET_ERROR"}}'],
		["no terminal handle", {}, orcaPane, '{"ok":true,"id":"rpc-id-only"}'],
		["could not resolve ORCA_PANE_KEY", ORCA, orca, orcaList([orcaTerminal("term-wrong", "worktree-2")])],
		["multiple terminal handles", ORCA, orca, orcaList([orcaTerminal("term-1"), orcaTerminal("term-2")])],
		["exit 23", WINC, winc, { stdout: "SECRET_OUTPUT", exitCode: 23 }],
	])("rejects backend output (%s) without leaking command data", async (error, env, request, response) => {
		const { calls, launch } = harness(env, [response]);
		const secretRequest = { ...request, command: ["omp", "SECRET_ARGUMENT"] };
		const { message } = await launchFailure(launch(secretRequest));
		expect(message).toContain(error);
		expect(message).not.toContain("SECRET");
		expect(message).not.toContain("omp");
		expect(calls).toHaveLength(1);
	});

	it("runs tmux panes with direct argv, explicit target, cwd, focus, and pane ID", async () => {
		const { calls, launch } = harness(TMUX, ["%19\n"]);
		const command = ["printf", "%s", "first line\nsecond line"];
		const cwd = "/workspace/project";
		const result = await launch({
			...tmux,
			command,
			cwd,
			target: "%7",
			focus: false,
			direction: "right",
			execution: "direct",
		});
		expect(calls).toEqual([
			{ argv: [...words(`tmux split-window -h -d -c ${cwd} -t %7 -P -F #{pane_id} --`), ...command], cwd },
		]);
		expect(result).toEqual({ multiplexer: "tmux", placement: "pane", id: "%19" });
	});

	it("shell-quotes tmux argv without interpreting argument text", async () => {
		const { calls, launch } = harness(TMUX, ["@5\n"]);
		const command = ["echo", "a'b; $(touch marker)"];
		const result = await launch({ ...tmux, placement: "window", command, target: "$0", execution: "shell" });
		expect(calls[0]!.argv).toEqual([
			...words("tmux new-window -c /repo -t $0 -P -F #{window_id} -- /bin/sh -c"),
			"'echo' 'a'\\''b; $(touch marker)'",
		]);
		expect(result).toEqual({ multiplexer: "tmux", placement: "window", id: "@5" });
	});

	it("creates a tmux window in the current session without using TMUX_PANE as a target", async () => {
		const { calls, launch } = harness(TMUX, ["@6\n"]);
		const result = await launch({ ...tmux, placement: "window", command: ["omp", "--resume"] });
		expect(calls[0]!.argv).toEqual(words("tmux new-window -c /repo -P -F #{window_id} -- omp --resume"));
		expect(result).toEqual({ multiplexer: "tmux", placement: "window", id: "@6" });
	});

	it("passes # in the tmux start directory literally instead of as a format", async () => {
		const { calls, launch } = harness(TMUX, ["%24\n"]);
		const cwd = "/work/#S/#(touch pwned)/##{pane_id}";
		await launch({ ...tmux, command: ["omp", "--resume"], cwd });
		expect(after(calls[0]!.argv, "-c")).toBe("/work/##S/##(touch pwned)/####{pane_id}");
		expect(calls[0]!.cwd).toBe(cwd);
	});

	it("directly launches one-element tmux commands without parsing executable text", async () => {
		const { calls, launch } = harness(TMUX, ["%20\n", "%21\n"]);
		const executables = ["/tmp/a path/evil; $(touch marker)", "-evil; $(touch marker)"];
		for (const executable of executables) await launch({ ...tmux, command: [executable] });
		expect(calls.map(call => call.argv.slice(call.argv.indexOf("--") + 1))).toEqual(
			executables.map(executable => ["/usr/bin/env", "--", executable]),
		);
	});

	it("allows tmux pane and session targets when TMUX is absent", async () => {
		const { calls, launch } = harness({}, ["%21\n", "@8\n"]);
		expect((await launch({ ...tmux, target: "%7" })).id).toBe("%21");
		expect((await launch({ ...tmux, placement: "window", target: "session:review" })).id).toBe("@8");
		expect(calls[0]!.argv).toContain("%7");
		expect(calls[1]!.argv).toContain("session:review");
	});

	it("targets an explicit CMUX surface without inheriting the ambient workspace", async () => {
		const ambient = {
			...cmuxTransportOnly,
			CMUX_WORKSPACE_ID: "workspace:ambient",
			CMUX_SURFACE_ID: "surface:ambient",
		};
		const { calls, launch } = harness(ambient, ['{"pane_id":"pane-9"}']);
		const command = ["printf", "%s", "explicit CMUX command"];
		const result = await launch({ ...cmux, command, cwd: process.cwd(), target: "surface:9", direction: "down" });

		const { argv, cwd, env } = calls[0]!;
		expect(argv.slice(0, argv.indexOf("--command") + 1)).toEqual(
			words("cmux --json new-split down --surface surface:9 --command"),
		);
		expect(cwd).toBe(process.cwd());
		// CMUX new-split restores CMUX_WORKSPACE_ID from its environment even with --surface.
		expect(env?.CMUX_WORKSPACE_ID).toBeUndefined();
		expect(env?.CMUX_SURFACE_ID).toBe("surface:ambient");
		if (posixHost)
			expect(await sh(after(argv, "--command"))).toEqual({ exitCode: 0, stdout: "explicit CMUX command" });
		expect(result).toEqual({ multiplexer: "cmux", placement: "pane", id: "pane-9" });
	});

	it("preserves Unicode argv and pane cwd through ASCII-only CMUX shell input", async () => {
		// Canonical path: the child reports its realpath cwd (macOS tmpdir sits behind /var -> /private/var).
		const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cmux-unicode-")));
		try {
			const cwd = path.join(tempRoot, "cwd-Ω-雪");
			const recorder = path.join(tempRoot, "recorder.js");
			await fs.mkdir(cwd);
			await Bun.write(
				recorder,
				'process.stdout.write(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");\n',
			);
			const args = ["Ω 雪", "", "  spaced  ", "it's 'quoted'", "; printf injected", "$(printf injected) * $HOME"];
			const { calls, launch } = harness(CMUX, ['{"pane_id":"pane-2"}', '{"workspace_id":"workspace-2"}']);
			const request = {
				...cmux,
				command: [process.execPath, recorder, ...args],
				cwd,
				execution: "shell-input",
			} as const;
			await launch(request);
			await launch({ ...request, placement: "window" });
			const [panePayload, windowPayload] = calls.map(call => after(call.argv, "--command"));
			expect(panePayload).toMatch(/^[\x00-\x7f]*$/u);
			expect(panePayload).toContain("'; printf injected'");
			expect(windowPayload).toMatch(/^[\x00-\x7f]*$/u);
			expect(calls[0]!.cwd).toBe(cwd);
			expect(after(calls[1]!.argv, "--cwd")).toBe(cwd);
			if (posixHost) {
				const paneResult = await sh(`${panePayload}; pwd`);
				expect(paneResult.exitCode).toBe(0);
				const [recordedChild, shellCwd] = paneResult.stdout.trimEnd().split("\n");
				expect(JSON.parse(recordedChild!)).toEqual({ cwd, argv: args });
				expect(shellCwd).toBe(cwd);
				const windowResult = await sh(windowPayload!, cwd);
				expect(windowResult.exitCode).toBe(0);
				expect(JSON.parse(windowResult.stdout)).toEqual({ cwd, argv: args });
			}
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("targets an explicit CMUX window without pre-focusing and tolerates a missing workspace ID", async () => {
		const { calls, launch } = harness(CMUX, ['{"workspace_id":"workspace-2"}', '{"name":"task"}']);
		const window = { ...cmux, placement: "window" } as const;
		const command = ["echo", "hello ' world"];
		const result = await launch({ ...window, command, target: "window:4", name: "task", focus: false });
		expect(calls[0]!.argv).toEqual([
			...words("cmux --json workspace create --window window:4 --name task --cwd /repo --command"),
			"'echo' 'hello '\\'' world'",
			...words("--focus false"),
		]);
		expect(result).toEqual({ multiplexer: "cmux", placement: "window", id: "workspace-2" });
		expect((await launch(window)).id).toBeUndefined();
	});

	it("runs a Zellij pane directly, targets its tab, and reuses the probed version", async () => {
		const { calls, launch } = harness({ ...ZELLIJ, ZELLIJ_PANE_ID: "3" }, [
			"zellij 0.45.1\n",
			'[{"tab_id":8}]',
			"12\n",
			"13\n",
		]);
		const command = ["bun", "run", "dev"];
		const cwd = "/workspace";
		const result = await launch({
			...zellij,
			command,
			cwd,
			target: "8",
			direction: "down",
			name: "server",
			focus: false,
			execution: "direct",
		});
		expect(calls).toEqual(
			[
				"zellij --version",
				"zellij action list-tabs --json",
				"zellij action new-pane --direction down --tab-id 8 --name server --cwd /workspace --no-focus -- bun run dev",
			].map(line => ({ argv: words(line), cwd })),
		);
		expect(result).toEqual({ multiplexer: "zellij", placement: "pane", id: "terminal_12" });

		await launch({ ...zellij, cwd, focus: false });
		expect(calls.slice(3).map(call => call.argv.slice(0, 3))).toEqual([words("zellij action new-pane")]);
	});

	it.each<[version: string, requirement: string, request: object]>([
		[
			"0.44.3",
			"new-tab --no-focus requires Zellij 0.45.0 or newer",
			{ ...zellij, placement: "window", focus: false },
		],
		["0.44.0", "new-pane --tab-id requires Zellij 0.44.1 or newer", { ...zellij, target: "8" }],
		["0.43.1", "new-tab -- <command> requires Zellij 0.44.0 or newer", { ...zellij, placement: "window" }],
	])("names the minimum version when Zellij %s cannot accept the flags", async (version, requirement, request) => {
		const { calls, launch } = harness(ZELLIJ, [`zellij ${version}\n`]);
		await expect(launch(request as TerminalLaunchRequest)).rejects.toThrow(`${requirement} (found ${version})`);
		expect(calls.map(call => call.argv)).toEqual([words("zellij --version")]);
	});

	it("reports a Zellij launch without an ID when an older CLI prints none", async () => {
		const { calls, launch } = harness(ZELLIJ, [""]);
		expect(await launch(zellij)).toEqual({ multiplexer: "zellij", placement: "pane" });
		expect(calls).toHaveLength(1);
	});

	it("creates a Zellij tab directly and returns its tab ID", async () => {
		const { calls, launch } = harness(ZELLIJ, ["zellij 0.45.0\n", "7\n"]);
		const result = await launch({
			...zellij,
			placement: "window",
			command: ["bun", "run", "dev"],
			name: "review",
			focus: false,
			execution: "direct",
		});
		expect(calls[1]).toEqual({
			argv: words("zellij action new-tab --name review --cwd /repo --no-focus -- bun run dev"),
			cwd: "/repo",
		});
		expect(result).toEqual({ multiplexer: "zellij", placement: "window", id: "7" });
	});

	// Herdr is POSIX-only and the launch script lives under the real temp dir, whose
	// Windows path (drive letter, backslashes) is not a shell-neutral word.
	it.skipIf(!posixHost)("types only /bin/sh and a shell-neutral script path into a new Herdr pane", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-argv-"));
		try {
			const recorder = path.join(tempRoot, "recorder.js");
			await Bun.write(recorder, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
			const args = ["Ω 雪", "", "it's 'quoted'", "; printf injected", "$(printf injected) * $HOME", "line\nbreak"];
			const { calls, launch } = harness(HERDR, ['{"result":{"pane":{"pane_id":"w1:p2"}}}', ""]);
			const cwd = "/repo with space";
			const command = [process.execPath, recorder, ...args];
			const result = await launch({ ...herdr, command, cwd, direction: "down", focus: false });

			expect(result).toEqual({ multiplexer: "herdr", placement: "pane", id: "w1:p2" });
			expect(calls[0]).toEqual({
				argv: [...words("herdr pane split w1:p1 --direction down --cwd"), cwd, "--no-focus"],
				cwd,
			});
			const typed = calls[1]!.argv[4]!;
			expect(calls[1]!.argv).toEqual([...words("herdr pane run w1:p2"), typed]);
			expect(typed).toMatch(/^\/bin\/sh \/[A-Za-z0-9_./-]+$/);
			const executed = await sh(typed, tempRoot);
			expect(executed.exitCode).toBe(0);
			expect(JSON.parse(executed.stdout)).toEqual(args);
			expect(await Bun.file(typed.slice("/bin/sh ".length)).exists()).toBe(false);
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	it.skipIf(!posixHost)("closes a new Herdr tab and removes its launch script when pane run fails", async () => {
		const { calls, launch } = harness({ HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1" }, [
			'{"result":{"tab":{"tab_id":"w1:t2"},"root_pane":{"pane_id":"w1:p3"}}}',
			{ stdout: "", exitCode: 1 },
			"",
		]);
		const request = { ...herdr, placement: "window", target: "w1", label: "agent", focus: true } as const;
		await expect(launch(request)).rejects.toThrow("pane run failed");
		expect(calls[0]!.argv).toEqual(words("herdr tab create --workspace w1 --cwd /repo --label agent --focus"));
		expect(calls[1]!.argv.slice(0, 4)).toEqual(words("herdr pane run w1:p3"));
		expect(calls[2]!.argv).toEqual(words("herdr pane close w1:p3"));
		await expect(fs.stat(path.dirname(calls[1]!.argv[4]!.slice("/bin/sh ".length)))).rejects.toThrow("ENOENT");
	});

	it.skipIf(!posixHost)("creates no Herdr surface when the launch script cannot be prepared", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "herdr tmp "));
		vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
		try {
			const { calls, launch } = harness(HERDR);
			await expect(launch(herdr)).rejects.toThrow("temporary directory path");
			expect(calls).toEqual([]);
			expect(await fs.readdir(tempRoot)).toEqual([]);
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	// The launch script lives under the real temp dir, whose Windows path is not a shell-neutral word.
	it.skipIf(!posixHost)(
		"joins this terminal's Herdr desktop tab and types the launch line into its shell",
		async () => {
			const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-core-argv-"));
			try {
				const recorder = path.join(tempRoot, "recorder.js");
				await Bun.write(recorder, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
				const args = ["Ω 雪", "", "it's 'quoted'", "$(printf injected) * $HOME", "line\nbreak"];
				const { calls, launch } = harness(HERDR_DESKTOP, [
					herdrLabels({ "herdr.space": "s1", "herdr.tab": "tab2", other: "x" }),
					'{"address":"t9","state":"running"}',
					"{}",
				]);
				const result = await launch({ ...herdr, command: [process.execPath, recorder, ...args] });

				expect(result).toEqual({ multiplexer: "herdr", placement: "pane", id: "t9" });
				expect(calls).toHaveLength(3);
				expect(calls[0]!.argv).toEqual(words("hc get --json -- t3"));
				expect(calls[1]!.argv).toEqual(
					words("hc run --bg --json --no-parent --cwd /repo --label herdr.space=s1 --label herdr.tab=tab2"),
				);
				const typed = calls[2]!.argv[5]!;
				expect(calls[2]!.argv).toEqual([...words("hc send --json -- t9"), typed]);
				expect(typed).toMatch(/^\/bin\/sh \/[A-Za-z0-9_./-]+$/);
				const executed = await sh(typed, tempRoot);
				expect(executed.exitCode).toBe(0);
				expect(JSON.parse(executed.stdout)).toEqual(args);
			} finally {
				await fs.rm(tempRoot, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(!posixHost)("opens a Herdr desktop tab in a target space and cleans up when send fails", async () => {
		const { calls, launch } = harness(HERDR_DESKTOP, ['{"address":"t9"}', { stdout: "", exitCode: 1 }, "{}"]);
		await expect(launch({ ...herdr, placement: "window", target: "s7" })).rejects.toThrow("hc send failed");
		// An explicit space needs no label lookup, and a tab carries no herdr.tab label.
		expect(calls[0]!.argv).toEqual(words("hc run --bg --json --no-parent --cwd /repo --label herdr.space=s7"));
		await expect(fs.stat(path.dirname(calls[1]!.argv[5]!.slice("/bin/sh ".length)))).rejects.toThrow("ENOENT");
		// Ending the new shell closes its tab in the app.
		expect(calls[2]!.argv).toEqual(words("hc kill --json -- t9"));
	});

	it.each([
		["pane", { "herdr.space": "s1" }, "terminal shown in a Herdr tab"],
		["window", {}, "space ID or a terminal shown in one"],
	] as const)("starts nothing when this terminal is not shown in Herdr (%s)", async (placement, labels, error) => {
		const { calls, launch } = harness(HERDR_DESKTOP, [herdrLabels(labels)]);
		await expect(launch({ ...herdr, placement })).rejects.toThrow(error);
		expect(calls.map(call => call.argv.slice(0, 2))).toEqual([["hc", "get"]]);
	});

	it("resolves an Orca pane by worktree-scoped pane identity and preserves shell argument boundaries", async () => {
		const argument = "quoted ' text; printf injected; $(printf nested) *";
		const { calls, launch } = harness(ORCA, [
			orcaList([orcaTerminal("term-other", "worktree-2"), orcaTerminal("term-current")]),
			orcaHandle("split", "term-split"),
		]);
		const result = await launch({ ...orca, command: ["printf", "%s", argument], cwd: "/tmp", direction: "down" });

		const shellCommand = `cd '/tmp' && 'printf' '%s' 'quoted '\\'' text; printf injected; $(printf nested) *'`;
		expect(calls).toEqual([
			{ argv: words("orca terminal list --worktree=id:worktree-1 --json"), cwd: "/tmp" },
			{
				argv: [
					...words("orca terminal split --terminal=term-current --direction=vertical"),
					`--command=${shellCommand}`,
					"--json",
				],
				cwd: "/tmp",
			},
		]);
		expect(result).toEqual({ multiplexer: "orca", placement: "pane", id: "term-split" });
		if (posixHost) expect(await sh(shellCommand)).toEqual({ exitCode: 0, stdout: argument });
	});

	it("resolves the calling Orca pane beyond the default terminal-list limit", async () => {
		const other = orcaTerminal("term-other", "worktree-1", "tab-10");
		const { calls, launch } = harness(ORCA, [
			orcaList([other], 2),
			orcaList([other, orcaTerminal("term-current")]),
			orcaHandle("split", "term-new"),
		]);
		expect((await launch(orca)).id).toBe("term-new");
		expect(calls[1]!.argv).toEqual(words("orca terminal list --worktree=id:worktree-1 --limit=2 --json"));
		expect(calls[2]!.argv.slice(0, 4)).toEqual(words("orca terminal split --terminal=term-current"));
	});

	it.each([
		["right", "horizontal"],
		["down", "vertical"],
	] as const)("honors explicit Orca pane handles and maps %s to %s", async (direction, expected) => {
		const { calls, launch } = harness({}, [orcaHandle("split", "term-split")]);
		await launch({ ...orca, command: ["echo", "safe"], target: "term-explicit", direction });
		expect(calls.map(call => call.argv)).toEqual([
			[
				...words(`orca terminal split --terminal=term-explicit --direction=${expected}`),
				"--command=cd '/repo' && 'echo' 'safe'",
				"--json",
			],
		]);
	});

	it("creates Orca terminals in the requested worktree with supported title and focus options", async () => {
		const { calls, launch } = harness({ ORCA_WORKTREE_ID: "worktree-from-runtime" }, [
			orcaHandle("terminal", "term-created"),
			orcaHandle("terminal", "term-created-2"),
		]);
		const window = { ...orca, placement: "window" } as const;
		const explicit = await launch({
			...window,
			command: ["printf", "%s", "literal; $(printf no)"],
			cwd: "/repo's path",
			target: "path:/other/worktree",
			name: "--agent's tests",
			focus: true,
		});
		const implicit = await launch({ ...window, focus: false });

		expect(calls.map(call => call.argv)).toEqual([
			[
				...words("orca terminal create --worktree=path:/other/worktree"),
				"--title=--agent's tests",
				"--focus",
				"--command=cd '/repo'\\''s path' && 'printf' '%s' 'literal; $(printf no)'",
				"--json",
			],
			[
				...words("orca terminal create --worktree=id:worktree-from-runtime"),
				"--command=cd '/repo' && 'omp'",
				"--json",
			],
		]);
		expect(explicit).toEqual({ multiplexer: "orca", placement: "window", id: "term-created" });
		expect(implicit).toEqual({ multiplexer: "orca", placement: "window", id: "term-created-2" });
	});

	it.each<[name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, cli: string]>([
		["ORCA_CLI_COMMAND override", "linux", { ORCA_CLI_COMMAND: " orca-wsl " }, "orca-wsl"],
		["dev checkout", "darwin", { ORCA_DEV_REPO_ROOT: "/src/orca" }, "orca-dev"],
		["Linux outside Orca", "linux", {}, "orca-ide"],
		["Linux inside an Orca terminal", "linux", ORCA, "orca"],
		["macOS", "darwin", {}, "orca"],
	])("resolves the Orca CLI for %s", async (_name, platform, env, cli) => {
		const { calls, launch } = harness(env, [orcaHandle("terminal", "term-created")], platform);
		await launch(orcaTab);
		expect(calls[0]!.argv[0]).toBe(cli);
	});

	it("reports Orca's background-terminal fallback instead of a visible tab", async () => {
		const { launch } = harness({ ORCA_WORKTREE_ID: "worktree-1" }, [
			orcaHandle("terminal", "term-bg", { surface: "background", warning: "UI not attached" }),
			orcaHandle("terminal", "term-visible", { surface: "visible" }),
		]);
		const window = { ...orca, placement: "window" } as const;
		const background = await launch(window);
		expect(background.id).toBe("term-bg");
		expect(background.warning).toContain("background terminal");
		expect(await launch(window)).toEqual({ multiplexer: "orca", placement: "window", id: "term-visible" });
	});

	it("creates Winc tabs with structured environment options and the WINC_CLI override", async () => {
		const command = [
			"env",
			"-u",
			"OMP_PROFILE",
			"-u",
			"PI_PROFILE",
			"PI_CODING_AGENT_DIR=/user/agent",
			"OMP_PROFILE=work",
			"/usr/bin/omp",
			"--fork",
			"/tmp/session file.jsonl",
		];
		const { calls, launch } = harness({ ...WINC_TERMINAL, WINC_CLI: " /opt/winc/winc.exe " }, [""], "win32");
		const result = await launch({
			...winc,
			placement: "window",
			command,
			cwd: "/repo path",
			name: "omp fork",
			focus: true,
		});
		expect(calls).toEqual([
			{
				argv: [
					"/opt/winc/winc.exe",
					"--terminal-new",
					"--cwd",
					"/repo path",
					"--name",
					"omp fork",
					"--unset",
					"OMP_PROFILE",
					"--unset",
					"PI_PROFILE",
					"--set",
					"PI_CODING_AGENT_DIR=/user/agent",
					"--set",
					"OMP_PROFILE=work",
					"--",
					"/usr/bin/omp",
					"--fork",
					"/tmp/session file.jsonl",
				],
				cwd: "/repo path",
			},
		]);
		expect(result).toEqual({ multiplexer: "winc", placement: "window" });
	});

	it("splits Winc panes directly and falls back to the winc CLI on PATH for explicit requests", async () => {
		const { calls, launch } = harness(WINC_TERMINAL, ["", ""], "linux");
		const pane = await launch({
			...winc,
			command: ["omp", "--fork", "session.jsonl"],
			cwd: "/repo",
			name: "omp fork",
			focus: false,
		});
		const window = await launch({
			...winc,
			placement: "window",
			command: ["env", "A=1=x", "B=", "/usr/bin/omp", "arg"],
			cwd: "/repo",
		});
		expect(calls).toEqual([
			{
				argv: [
					"winc",
					"--terminal-split",
					"--cwd",
					"/repo",
					"--name",
					"omp fork",
					"--no-focus",
					"--",
					"omp",
					"--fork",
					"session.jsonl",
				],
				cwd: "/repo",
			},
			{
				argv: [
					"winc",
					"--terminal-new",
					"--cwd",
					"/repo",
					"--set",
					"A=1=x",
					"--set",
					"B=",
					"--",
					"/usr/bin/omp",
					"arg",
				],
				cwd: "/repo",
			},
		]);
		expect(pane).toEqual({ multiplexer: "winc", placement: "pane" });
		expect(window).toEqual({ multiplexer: "winc", placement: "window" });
	});
});
