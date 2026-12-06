/**
 * Internal URLs in commands that leave the bash tool's own shell: the rewrite a client terminal's
 * command gets, checked against a fixed backing, and the shell processes a named service and a pty
 * command run as, through `BashTool` with a real `local://` root.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClients from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { hostCommandUrls, type UrlBacking } from "@oh-my-pi/pi-coding-agent/tools/bash-host-urls";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ProcSpec, UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import { SHELL_PROCESS_SELECTOR } from "@oh-my-pi/pi-utils";
import { extensionTheme } from "../../src/ui/extensions/render-output";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

import { resultText, toolSession } from "../helpers/Ucodingagen5";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** `local://<path>` is `/host/<path>`; `local://nope/…` is refused; nothing else is backed. */
const backing: UrlBacking = async url => {
	if (url.startsWith("local://nope")) throw new Error("ENOENT");
	return url.startsWith("local://") ? `/host/${url.slice("local://".length)}` : undefined;
};

const host = (command: string, shell?: string) => hostCommandUrls(command, backing, shell);

describe("hostCommandUrls", () => {
	it("names the file behind a URL argument, bare or attached to an option", async () => {
		expect(
			await host(
				"node local://run.mjs --env-file=local://a.env -olocal://out.json -F body=@local://b.md --data-binary @local://c.json",
			),
		).toBe(
			"node /host/run.mjs --env-file=/host/a.env -o/host/out.json -F body=@/host/b.md --data-binary @/host/c.json",
		);
	});

	it("resolves quoted words, redirections, assignments and command substitutions", async () => {
		expect(await host(`gh pr edit --body-file "local://b.md"`)).toBe("gh pr edit --body-file /host/b.md");
		expect(await host("python3 - <local://in.py 2>>local://err.log > local://out.txt")).toBe(
			"python3 - </host/in.py 2>>/host/err.log > /host/out.txt",
		);
		expect(await host("ENV_FILE=local://a.env uv run python local://smoke.py")).toBe(
			"ENV_FILE=/host/a.env uv run python /host/smoke.py",
		);
		expect(await host(`node "$(realpath local://ui.cjs)" -p "$(cat local://prompt.txt)" $(cat local://x)`)).toBe(
			`node "$(realpath /host/ui.cjs)" -p "$(cat /host/prompt.txt)" $(cat /host/x)`,
		);
	});

	it("quotes a path the shell would otherwise split, keeping a pattern live", async () => {
		const spaced: UrlBacking = async url => `/Users/a b/${url.slice("local://".length)}`;
		expect(await hostCommandUrls(`cat --from="local://it's.txt"`, spaced)).toBe(
			`cat '--from=/Users/a b/it'\\''s.txt'`,
		);
		expect(await hostCommandUrls("wc -l local://logs/*.txt 'local://logs/*.txt'", spaced)).toBe(
			"wc -l '/Users/a b/logs/'*.txt '/Users/a b/logs/*.txt'",
		);
		expect(await hostCommandUrls("type local://a.txt", spaced, "C:\\Windows\\System32\\cmd.exe")).toBe(
			'type "/Users/a b/a.txt"',
		);
	});

	it("leaves omp's own URLs, message text, and what nothing backs as written", async () => {
		for (const command of [
			"omp read 'skill://tdd:1-14' local://x.md",
			"sudo /usr/local/bin/omp read local://x.md",
			"curl https://example.com/a.txt -H 'Referer: https://example.com/?next=local://x'",
			"log.sh 'local://handover.md is ready for review'",
			"bm read memory://notes/startup local://nope/missing.md",
			"rg -n 'local://' src; echo 'skill:// external command'",
			`echo "$dir/local://x" 'see $(cat local://x)'`,
		]) {
			expect(await host(command)).toBe(command);
		}
		// The next command after `omp` is no longer its own.
		expect(await host("omp read local://x.md && cat local://x.md | omp -p local://y")).toBe(
			"omp read local://x.md && cat /host/x.md | omp -p local://y",
		);
	});

	it("treats a here-document body as input, not command text", async () => {
		const command = [
			"python3 - local://args.json <<'PY' && cat local://after.txt",
			'open("local://inside.txt")',
			"PY",
			"node local://tail.mjs <<-EOF",
			"\tlocal://body",
			"\tEOF",
			"cat local://done.txt",
		].join("\n");
		expect(await host(command)).toBe(
			[
				"python3 - /host/args.json <<'PY' && cat /host/after.txt",
				'open("local://inside.txt")',
				"PY",
				"node /host/tail.mjs <<-EOF",
				"\tlocal://body",
				"\tEOF",
				"cat /host/done.txt",
			].join("\n"),
		);
	});

	it("passes the host shell dialect when lexing URLs (dash has no ANSI-C quoting)", async () => {
		expect(await host("echo $'a\\'; wc -l local://input", "/bin/dash")).toBe("echo $'a\\'; wc -l /host/input");
		expect(await host("echo $'a\\'; wc -l local://input", "/bin/bash")).toBe("echo $'a\\'; wc -l local://input");
		// Dialect must also apply to heredoc opener detection so dash preserves stdin payloads.
		expect(await host("echo $'a\\'; cat <<EOF\nlocal://input\nEOF", "/bin/dash")).toBe(
			"echo $'a\\'; cat <<EOF\nlocal://input\nEOF",
		);
	});
});

type InteractiveUi = Pick<NonNullable<AgentToolContext["ui"]>, "custom">;

/** A UI whose `custom()` runs the pty console's factory on a headless 100×30 host and resolves with its result. */
function headlessUi(): InteractiveUi {
	const custom: InteractiveUi["custom"] = async (factory, _options) => {
		const { promise, resolve } = Promise.withResolvers<never>();
		await factory(
			{ requestRender() {}, size: () => ({ columns: 100, rows: 30 }), suspend: run => run() },
			extensionTheme(currentTheme()),
			KeybindingsManager.inMemory(),
			value => resolve(value as never),
		);
		return promise;
	};
	return { custom };
}

const ptyUnavailable = process.platform === "win32" || Bun.env.PI_NO_PTY === "1" || !fs.existsSync("/bin/bash");

describe("bash internal URLs outside the embedded shell", () => {
	let tempDir: string;
	let localRoot: string;
	let session: ToolSession;
	/** Prints its arguments, then `$BODY` when set, one per line. */
	let argvScript: string;

	beforeEach(async () => {
		tempDir = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "bash-host-urls-")));
		const localProtocolOptions = { getArtifactsDir: () => tempDir, getSessionId: () => "bash-host-urls" };
		localRoot = resolveLocalRoot(localProtocolOptions);
		await fs.promises.mkdir(localRoot, { recursive: true });
		await fs.promises.writeFile(path.join(localRoot, "data.txt"), "payload-from-local\n");
		argvScript = path.join(tempDir, "argv.js");
		await fs.promises.writeFile(
			argvScript,
			"console.log(process.argv.slice(2).concat(process.env.BODY ?? []).join('\\n'));\n",
		);
		session = toolSession(tempDir, {
			skills: [],
			getSessionId: () => "bash-host-urls",
			getAgentId: () => "Main",
			queueLaunchCompletion: () => Promise.resolve(),
			queueServiceNotify: () => {},
			localProtocolOptions,
			settings: Settings.isolated({
				"async.enabled": false,
				"bash.autoBackground.enabled": false,
				"bashInterceptor.enabled": false,
			}),
			getClientBridge: () => undefined,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.promises.rm(tempDir, { recursive: true, force: true });
	});

	it("starts a named service as a shell process that gets its command as written", async () => {
		const daemon: UnitSnapshot = {
			id: "web-1",
			kind: "proc",
			scope: { kind: "project", dir: tempDir },
			key: "web",
			label: "web",
			generation: "web-gen-1",
			state: "running",
			pids: [1],
			createdAt: 1,
			startedAt: 1,
			restartCount: 0,
			outputBytes: 0,
			owner: "bash-host-urls",
			leases: 1,
			policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
			supervised: true,
		};
		let started: ProcSpec | undefined;
		const client = {
			onCompletion: () => () => {},
			onNotify: () => () => {},
			onReconnect: () => () => {},
			close() {},
			async request(operation: { op: string; proc?: ProcSpec }) {
				if (operation.op === "open") {
					started = operation.proc;
					return { unit: daemon, lease: "lease-1", created: true };
				}
				if (operation.op === "logs") return { text: "", terminalOutput: "", cursor: 0, unit: daemon };
				throw new Error(`Unexpected daemon op ${operation.op}`);
			},
		} as unknown as DaemonClient;
		vi.spyOn(daemonClients, "daemonClient").mockResolvedValue(client);

		const command = `SEED=local://data.txt uv run python local://serve.py --prompt "$(cat local://data.txt)" < local://data.txt; omp read local://data.txt:1-2`;
		await new BashTool(session).execute("start-web", { command, name: "web" });
		const args = started?.args ?? [];
		expect(args.at(-1)).toBe(command);
		expect(args.at(-2)).toBe("--");
		expect(args).toContain(SHELL_PROCESS_SELECTOR);
		// What backs them is in the script the process sources, not on its command line.
		expect(args[args.indexOf(SHELL_PROCESS_SELECTOR) + 1]).toBe("--source");
		expect(await fs.promises.readFile(args[args.indexOf(SHELL_PROCESS_SELECTOR) + 2], "utf-8")).toContain(
			`urlmap 'local://' '${localRoot}'`,
		);
	});

	function ptyTool() {
		vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
			shell: "/bin/bash",
			args: ["-c"],
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir, TERM: "dumb" },
			prefix: undefined,
		});
		return new BashTool({ ...session, hasUI: true });
	}

	function pty(tool: BashTool, command: string) {
		return tool.execute("pty", { command, pty: true, timeout: 30 }, undefined, undefined, {
			hasUI: true,
			ui: headlessUi(),
		} as unknown as AgentToolContext);
	}

	it.skipIf(ptyUnavailable)("runs a pty command on the files its URLs alias", async () => {
		const result = await pty(
			ptyTool(),
			`/bin/cat local://data.txt && '${process.execPath}' '${argvScript}' local://data.txt > local://pty-out.txt`,
		);
		expect(resultText(result)).toContain("payload-from-local");
		expect(await Bun.file(path.join(localRoot, "pty-out.txt")).text()).toBe(`${path.join(localRoot, "data.txt")}\n`);
	});

	it.skipIf(ptyUnavailable)(
		"runs bundled jq on a local URL using the session's saved functions and exports",
		async () => {
			const tool = ptyTool();
			const empty = path.join(tempDir, "empty");
			await fs.promises.mkdir(empty);
			await Bun.write(path.join(localRoot, "data.json"), '{"a":[40,2]}\n');
			await tool.execute("define", { command: 'label() { echo "sum=$1 $SEEDED"; }; export SEEDED=seeded' });
			const result = await pty(
				tool,
				`PATH='${empty}'; label "$(jq '.a | add' local://data.json)" > local://sum.txt; [ -t 1 ] && echo on-a-terminal`,
			);
			expect(resultText(result)).toContain("on-a-terminal");
			expect(await Bun.file(path.join(localRoot, "sum.txt")).text()).toBe("sum=42 seeded\n");
		},
		60_000,
	);

	it("hands an eval sh() external the files its URL arguments alias", async () => {
		const result = await runEvalShell(
			{
				command: `BODY=local://data.txt '${process.execPath}' '${argvScript}' --body-file=local://data.txt`,
			},
			{ session },
		);

		const data = path.join(localRoot, "data.txt");
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(`--body-file=${data}\n${data}\n`);
	});
});
