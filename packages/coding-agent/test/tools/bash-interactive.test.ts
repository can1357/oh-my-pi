import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runInteractiveBashPty } from "@oh-my-pi/pi-coding-agent/tools/bash-interactive";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { PtyConsoleModel } from "../../src/ui/overlays/panels/pty-console";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createRoot, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import { minimizedConsoles } from "@oh-my-pi/pi-coding-agent/tools/minimized-consoles";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { extensionTheme } from "../../src/ui/extensions/render-output";
import { keyEvent } from "../helpers/input-harness";

type InteractiveUi = Pick<NonNullable<AgentToolContext["ui"]>, "custom">;

/**
 * A UI whose `custom()` builds the console view against a 100×30 host, hands
 * the view to `onView`, and resolves with the value the console reports
 * through `done`. Nothing is rendered to a real terminal.
 */
function headlessUi(onView?: (view: UiNode) => void): InteractiveUi {
	const custom: InteractiveUi["custom"] = async <T>(factory: ExtensionCustomFactory<T>): Promise<T> => {
		const { promise, resolve } = Promise.withResolvers<T>();
		const host: ExtensionUiHost = {
			requestRender() {},
			size: () => ({ columns: 100, rows: 30 }),
			suspend: run => run(),
		};
		ensureTheme();
		const view = await createRoot(() =>
			factory(host, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), resolve),
		);
		if (view && typeof view === "object" && "kind" in view) onView?.(view);
		return promise;
	};
	return { custom };
}

const ptyUnavailable = process.platform === "win32" || Bun.env.PI_NO_PTY === "1" || !fs.existsSync("/bin/bash");

describe("runInteractiveBashPty", () => {
	let tempDir: TempDir;

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-bash-pty-env-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		setNativeRenderingForTest(false);
		resetSettingsForTest();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	/** Run the env probe on a real PTY as a program started from the session exports `env`. */
	async function probe(env: Record<string, string>): Promise<string> {
		const command = `printf 'probe=%s term=%s ci=%s no_color=%s git_editor=%s gpg_tty=%s tty=%s\\n' "\${OMP_PTY_PROBE-unset}" "$TERM" "\${CI-unset}" "\${NO_COLOR-unset}" "\${GIT_EDITOR-unset}" "\${GPG_TTY-unset}" "$([ -t 0 ] && echo yes)"`;
		const result = await runInteractiveBashPty(headlessUi(), {
			command,
			application: "/bin/bash",
			args: ["-c", command],
			cwd: tempDir.path(),
			timeoutMs: 15_000,
			env: { PATH: Bun.env.PATH ?? "", HOME: tempDir.path(), ...env },
		});
		expect(result.exitCode).toBe(0);
		return result.output;
	}

	it.skipIf(ptyUnavailable)(
		"starts the program on a terminal from the session's exports, without the guards of unattended commands",
		async () => {
			// What the launch environment itself gives the program for the guarded names.
			const launch = await probe({ OMP_PTY_PROBE: "from-session" });

			// What the session shell exports while it runs a command nobody can answer.
			const output = await probe({
				OMP_PTY_PROBE: "from-session",
				TERM: "dumb",
				CI: "true",
				NO_COLOR: "1",
				GIT_EDITOR: "true",
				GPG_TTY: "not a tty",
			});

			expect(output).toContain("probe=from-session term=xterm-256color");
			expect(output).toContain("tty=yes");
			// The guards never reach the program: it sees the launch values, whatever they are.
			expect(output).toBe(launch);
		},
	);

	it.skipIf(ptyUnavailable)("keeps a value the session set itself where a guard would be", async () => {
		const output = await probe({
			TERM: "session-term",
			CI: "session-ci",
			NO_COLOR: "session-no-color",
			GIT_EDITOR: "session-git-editor",
			GPG_TTY: "session-gpg-tty",
		});

		expect(output).toContain(
			"term=session-term ci=session-ci no_color=session-no-color git_editor=session-git-editor gpg_tty=session-gpg-tty",
		);
	});
	it.skipIf(ptyUnavailable)("forwards keys typed into the console to the program", async () => {
		const started = Promise.withResolvers<void>();
		let view: UiNode | undefined;
		const command = `read -r line; printf 'got=%s\\n' "$line"`;
		const running = runInteractiveBashPty(
			headlessUi(node => {
				view = node;
			}),
			{
				command,
				application: "/bin/bash",
				args: ["-c", command],
				cwd: tempDir.path(),
				timeoutMs: 15_000,
				env: { PATH: Bun.env.PATH ?? "", HOME: tempDir.path() },
				onStart: () => started.resolve(),
			},
		);
		await started.promise;
		if (!view) throw new Error("expected the console view");
		for (const key of ["h", "i", "enter"]) expect(view.handlers.onKey?.(keyEvent(key))).toBe(true);

		const result = await running;
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("got=hi");
	});

	/** A console running `command`, once the program printed `ready`. */
	async function openConsole(command: string) {
		const views: UiNode[] = [];
		const ready = Promise.withResolvers<void>();
		const append = PtyConsoleModel.prototype.append;
		vi.spyOn(PtyConsoleModel.prototype, "append").mockImplementation(function (this: PtyConsoleModel, chunk) {
			append.call(this, chunk);
			if (chunk.includes("ready")) ready.resolve();
		});
		let pid = 0;
		const running = runInteractiveBashPty(
			headlessUi(node => {
				views.push(node);
			}),
			{
				command,
				application: "/bin/bash",
				args: ["-c", command],
				cwd: tempDir.path(),
				timeoutMs: 15_000,
				env: { PATH: Bun.env.PATH ?? "", HOME: tempDir.path() },
				onStart: started => {
					pid = started;
				},
			},
		);
		await ready.promise;
		const consoleOf = (view: UiNode): UiNode => (view.kind === "overlay" ? view.children()[0]! : view);
		return {
			running,
			views,
			alive: () => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			},
			key: (id: string) => consoleOf(views.at(-1)!).handlers.onKey?.(keyEvent(id)),
			act: (act: string) =>
				consoleOf(views.at(-1)!).handlers.onAction?.(act, { type: "action", key: "", act, mods: [] }),
		};
	}

	/** Reads one raw key, prints its byte, then waits for a line. */
	const READ_KEY = `stty -echo; printf 'ready\\n'; IFS= read -rsn1 key; printf 'key=%d\\n' "'$key"; read -r line; printf 'line=%s\\n' "$line"`;

	it.skipIf(ptyUnavailable)("sends Escape to the program, which keeps running", async () => {
		const console = await openConsole(READ_KEY);
		console.key("escape");
		for (const key of ["o", "k", "enter"]) console.key(key);
		const result = await console.running;
		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(result.output).toContain("key=27");
		expect(result.output).toContain("line=ok");
	});

	it.skipIf(ptyUnavailable)("keeps the program running behind its job line when the x minimizes it", async () => {
		setNativeRenderingForTest(true);
		const console = await openConsole(READ_KEY);
		console.act("minimize");
		expect(console.alive()).toBe(true);
		const [line] = minimizedConsoles();
		expect(line?.command).toBe(READ_KEY);

		line!.show();
		await Promise.resolve();
		await Promise.resolve();
		expect(minimizedConsoles()).toEqual([]);
		expect(console.views).toHaveLength(2);
		for (const key of ["x", "o", "k", "enter"]) console.key(key);
		const result = await console.running;
		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(result.output).toContain("line=ok");
	});

	it.skipIf(ptyUnavailable)("asks before a job line's Force kill ends the program", async () => {
		setNativeRenderingForTest(true);
		const console = await openConsole(READ_KEY);
		console.act("minimize");
		minimizedConsoles()[0]!.kill();
		await Promise.resolve();
		await Promise.resolve();
		expect(console.views).toHaveLength(2);
		expect(console.alive()).toBe(true);
		console.act("kill-confirm");
		expect(await console.running).toMatchObject({ cancelled: true });
	});

	it.skipIf(ptyUnavailable)("closes with the program that exits while the question is open", async () => {
		const console = await openConsole(`printf 'ready\\n'; sleep 0.3; exit 3`);
		console.key("f12");
		expect(await console.running).toMatchObject({ exitCode: 3, cancelled: false });
		// The late answer finds no question and no program.
		console.act("kill-confirm");
		console.key("enter");
		expect(minimizedConsoles()).toEqual([]);
	});
});

describe("the console's Force kill question", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function openModel() {
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const input: string[] = [];
		const kill = vi.fn();
		const model = new PtyConsoleModel(
			"vim",
			{ cols: 40, rows: 10 },
			{
				onInput: data => void input.push(data),
				onKill: kill,
				onResize: () => {},
			},
		);
		const press = (...keys: string[]) => {
			for (const key of keys) model.key(keyEvent(key));
		};
		return { model, input, kill, press, pause: () => void (now += 1_000) };
	}

	it("ends the program once after yes", () => {
		const { model, input, kill, press, pause } = openModel();
		press("f12");
		expect(kill).not.toHaveBeenCalled();
		pause();
		press("right", "enter", "enter");
		expect(kill).toHaveBeenCalledTimes(1);
		// Only the Enter after the answer went to the program.
		expect(input).toEqual(["\r"]);
		model.dispose();
	});

	it.each([["escape"], ["enter"]])("returns to the program with nothing sent when %s declines", answer => {
		const { model, input, kill, press, pause } = openModel();
		press("f12");
		pause();
		press(answer);
		expect(kill).not.toHaveBeenCalled();
		model.key({ ...keyEvent(answer), kind: "repeat" });
		expect(input).toEqual([]);
		press("i");
		expect(input).toEqual(["i"]);
		model.dispose();
	});

	it("is not answered by keys still being typed for the program", () => {
		const { model, input, kill, press, pause } = openModel();
		press("f12", "right", "enter", "y", "enter");
		model.paste("y\n");
		expect(kill).not.toHaveBeenCalled();
		pause();
		// The pause alone changed nothing: Enter still keeps the program running.
		press("enter");
		expect(kill).not.toHaveBeenCalled();
		expect(input).toEqual([]);
		model.dispose();
	});

	it("closes when the program exits", () => {
		const { model, kill, press, pause } = openModel();
		press("f12");
		model.complete({ exitCode: 0, cancelled: false, timedOut: false });
		expect(model.killQuestion()).toBeUndefined();
		pause();
		press("right", "enter");
		expect(kill).not.toHaveBeenCalled();
		model.dispose();
	});
});
