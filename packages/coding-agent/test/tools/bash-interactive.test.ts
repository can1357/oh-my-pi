import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runInteractiveBashPty } from "@oh-my-pi/pi-coding-agent/tools/bash-interactive";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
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
		let output = "";
		let awaited: { text: string; resolve: () => void } | undefined;
		/** Resolves once the program printed `text`. */
		const printed = (text: string): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			if (output.includes(text)) resolve();
			else awaited = { text, resolve };
			return promise;
		};
		const append = PtyConsoleModel.prototype.append;
		vi.spyOn(PtyConsoleModel.prototype, "append").mockImplementation(function (this: PtyConsoleModel, chunk) {
			append.call(this, chunk);
			output += chunk;
			if (awaited && output.includes(awaited.text)) awaited.resolve();
		});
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
			},
		);
		await printed("ready");
		const consoleOf = (view: UiNode): UiNode => (view.kind === "overlay" ? view.children()[0]! : view);
		return {
			running,
			views,
			printed,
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

	it.skipIf(ptyUnavailable)("leaves the program running when a job line's Force kill is declined", async () => {
		setNativeRenderingForTest(true);
		const console = await openConsole(READ_KEY);
		console.act("minimize");
		minimizedConsoles()[0]!.kill();
		await Promise.resolve();
		await Promise.resolve();
		expect(console.views).toHaveLength(2);
		console.act("kill-cancel");
		for (const key of ["a", "o", "k", "enter"]) console.key(key);
		const result = await console.running;
		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(result.output).toContain("line=ok");
	});

	it.skipIf(ptyUnavailable)("ends the program only when Force kill is confirmed", async () => {
		setNativeRenderingForTest(true);
		const console = await openConsole(READ_KEY);
		console.act("kill");
		console.act("kill-cancel");
		// The program still answers a key: asking alone did not end it.
		console.key("a");
		await Promise.race([console.printed("key=97"), console.running]);
		console.act("kill");
		console.act("kill-confirm");
		const result = await console.running;
		expect(result.output).toContain("key=97");
		expect(result.cancelled).toBe(true);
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
		const pause = (ms = 1_000) => void (now += ms);
		return { model, input, kill, press, pause };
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

	it.each(["escape", "enter"])("returns to the program with nothing sent when a held %s declines", answer => {
		const { model, input, kill, press, pause } = openModel();
		press("f12");
		pause();
		press(answer);
		pause(600);
		for (let held = 0; held < 60; held++) {
			model.key(keyEvent(answer, { kind: "repeat" }));
			pause(33);
		}
		expect(kill).not.toHaveBeenCalled();
		expect(model.killQuestion()).toBeUndefined();
		expect(input).toEqual([]);
		// Letting go of another key does not end the hold; letting go of this one does.
		model.key(keyEvent("left", { kind: "release" }));
		model.key(keyEvent(answer, { kind: "repeat" }));
		expect(input).toEqual([]);
		model.key(keyEvent(answer, { kind: "release" }));
		press(answer);
		expect(input).toEqual([answer === "enter" ? "\r" : "\x1b"]);
		model.dispose();
	});

	// Most terminals report every key as a press: auto-repeats too, and no releases.
	describe("on a terminal without key releases", () => {
		it.each([
			["escape", "\x1b"],
			["enter", "\r"],
		])("sends a second %s after the answer to the program", (answer, bytes) => {
			for (const wait of [0, 150, 400, 900]) {
				const { model, input, kill, press, pause } = openModel();
				press("f12");
				pause();
				press(answer);
				pause(wait);
				press(answer);
				expect(input).toEqual([bytes]);
				pause(200);
				press(answer);
				expect(input).toEqual([bytes, bytes]);
				expect(kill).not.toHaveBeenCalled();
				model.dispose();
			}
		});

		it.each([
			["escape", ["\x1b"]],
			["enter", ["\r"]],
			// One more Ctrl+C could end the program.
			["ctrl+c", []],
		])("sends no stream of keys to the program while %s is held", (answer, sent) => {
			const { model, input, kill, press, pause } = openModel();
			press("f12");
			pause();
			press(answer);
			pause(600);
			for (let held = 0; held < 60; held++) {
				press(answer);
				pause(33);
			}
			expect(kill).not.toHaveBeenCalled();
			expect(model.killQuestion()).toBeUndefined();
			expect(input).toEqual(sent);
			model.dispose();
		});

		it("sends Ctrl+C to the program again after a pause once it closed the question", () => {
			const { model, input, press, pause } = openModel();
			press("f12");
			pause();
			press("ctrl+c");
			pause(400);
			press("ctrl+c");
			// The slowest usual repeat rate is two a second.
			pause(500);
			press("ctrl+c");
			expect(input).toEqual([]);
			pause(700);
			press("ctrl+c");
			expect(input).toEqual(["\x03"]);
			model.dispose();
		});

		describe.each(["escape", "ctrl+c", "enter"] as const)("with Force kill on %s, which also answers", key => {
			beforeEach(() => {
				setKeybindings(KeybindingsManager.inMemory({ "app.console.kill": key }));
			});

			afterEach(() => {
				setKeybindings(KeybindingsManager.inMemory());
			});

			/** Hold `key`, already pressed once, through its repeat delay and 60 repeats. */
			function hold(
				console: { model: PtyConsoleModel; press(id: string): void; pause(ms: number): void },
				question: "keep" | undefined,
			) {
				console.pause(600);
				for (let held = 0; held < 60; held++) {
					console.press(key);
					expect(console.model.killQuestion()).toBe(question);
					console.pause(33);
				}
			}

			it("keeps the question open while the key that opened it is held", () => {
				const console = openModel();
				const { model, input, kill, press, pause } = console;
				press(key);
				hold(console, "keep");
				// Pressed again after letting go, it answers.
				pause(700);
				press(key);
				expect(model.killQuestion()).toBeUndefined();
				expect(kill).not.toHaveBeenCalled();
				expect(input).toEqual([]);
				model.dispose();
			});

			it("keeps the question closed while the key that declined it is held", () => {
				const console = openModel();
				const { model, input, kill, press, pause } = console;
				model.askKill();
				pause();
				press(key);
				expect(model.killQuestion()).toBeUndefined();
				hold(console, undefined);
				// Pressed again after letting go, it asks again.
				pause(700);
				press(key);
				expect(model.killQuestion()).toBe("keep");
				expect(kill).not.toHaveBeenCalled();
				expect(input).toEqual([]);
				model.dispose();
			});
		});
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
