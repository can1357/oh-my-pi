import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { traceCommands } from "@oh-my-pi/pi-coding-agent/tools/shell-commands";
import { persistedShellTrace } from "@oh-my-pi/pi-coding-agent/tools/shell-viz";

describe("traceCommands", () => {
	let dir: string;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shell-commands-"));
		fs.writeFileSync(path.join(dir, "a.txt"), "one foo\ntwo foo\nthree foo\n");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir });
	});

	afterEach(() => {
		resetSettingsForTest();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("breaks a persisted run into the programs it started, in order, without the shell's builtins", async () => {
		const script = [
			`cd ${dir} && rg -n foo a.txt | head -2`,
			"FOO=1 2>/dev/null ls >/dev/null",
			'for f in a.txt a.txt; do wc -l "$f"; done',
			"echo between",
			"timeout 5 cat a.txt >/dev/null",
			'"cat" a.txt >/dev/null',
			"/bin/echo absolute",
			"nosuchcmd",
		].join("; ");
		const result = await executeBash(script, { cwd: dir, timeout: 10_000, onTrace: () => {} });
		// The Tape reads a finished call's result, whose trace no longer holds the values the run expanded.
		const trace = persistedShellTrace(result.trace!)!;
		const start = 1_000_000;
		const commands = traceCommands(trace, start);

		expect(commands.map(({ name, label, state, runs }) => ({ name, label, state, runs }))).toEqual([
			{ name: "rg", label: "rg -n foo a.txt", state: "ok", runs: undefined },
			{ name: "head", label: "head -2", state: "ok", runs: undefined },
			// The command word follows its assignment and leading redirection.
			{ name: "ls", label: "FOO=1 2>/dev/null ls >/dev/null", state: "ok", runs: undefined },
			{ name: "wc", label: 'wc -l "$f"', state: "ok", runs: 2 },
			// `timeout` stands for the command it ran.
			{ name: "timeout", label: "timeout 5 cat a.txt >/dev/null", state: "ok", runs: undefined },
			// A quoted command word names no program.
			{ name: undefined, label: '"cat" a.txt >/dev/null', state: "ok", runs: undefined },
			{ name: "echo", label: "/bin/echo absolute", state: "ok", runs: undefined },
			{ name: "nosuchcmd", label: "nosuchcmd", state: "err", runs: undefined },
		]);
		const end = start + trace.t_ns / 1e6;
		for (const [i, command] of commands.entries()) {
			expect(command.t0).toBeGreaterThanOrEqual(i ? commands[i - 1]!.t0 : start);
			expect(command.t1!).toBeGreaterThanOrEqual(command.t0);
			expect(command.t1!).toBeLessThanOrEqual(Math.ceil(end));
		}
	});
});
