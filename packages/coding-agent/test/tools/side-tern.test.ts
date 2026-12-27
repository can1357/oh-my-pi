import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { approvalCacheKeyForPath, approvalDirectoryKey } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { parseSideTernCommand, sideTernApprovalTargets } from "@oh-my-pi/pi-coding-agent/tools/side-tern";

describe("side-turn tern commands", () => {
	it("passes commands that look or add a block through as argv", () => {
		expect(parseSideTernCommand("tern ls --json", true)).toEqual(["ls", "--json"]);
		expect(parseSideTernCommand("tern capture work/3 --scrollback", true)).toEqual([
			"capture",
			"work/3",
			"--scrollback",
		]);
		expect(parseSideTernCommand('tern split 12 right --cwd "/a b"', true)).toEqual([
			"split",
			"12",
			"right",
			"--cwd",
			"/a b",
		]);
		expect(parseSideTernCommand("tern new tab", true)).toEqual(["new", "tab"]);
		expect(parseSideTernCommand("tern open --split down src/a.ts:4 b.ts", true)).toEqual([
			"open",
			"--split",
			"down",
			"src/a.ts:4",
			"b.ts",
		]);
		expect(parseSideTernCommand("tern docs search split pane", true)).toEqual(["docs", "search", "split", "pane"]);
	});

	it.each([
		["another program", "rm -rf build"],
		["a program path", "/tmp/tern ls"],
		["typing into a block", "tern run 1 make"],
		["sending keys", "tern send 1 q"],
		["closing a block", "tern close 1"],
		["killing a session", "tern kill work"],
		["moving a block", "tern move 1 right"],
		["launching a program in a split", "tern split 1 right -- rm -rf build"],
		["launching a program in a tab", "tern new tab -- make"],
		["a separator posing as a flag value", "tern split 1 right --cwd -- make"],
		["a quoted separator", "tern split 1 right '--' make"],
		["a command as an extra word", "tern split 1 right make"],
		["a chained command", "tern ls && rm x"],
		["a chained command on a new line", "tern ls\nrm x"],
		["waiting on the opened block", "tern open --wait a.ts"],
		["an attached flag value", "tern split 1 right --cwd=/tmp"],
		["an empty flag value", 'tern split 1 right --cwd ""'],
		["opening a manual pane", "tern docs --pane"],
		["opening a URL", "tern open file:///etc/hosts"],
		["no command", "tern"],
	])("refuses %s", (_name, command) => {
		expect(() => parseSideTernCommand(command, true)).toThrow();
	});

	it("keeps the backslashes of Windows paths, quoted or not", () => {
		expect(parseSideTernCommand("tern open C:\\proj\\a.ts:4", true)).toEqual(["open", "C:\\proj\\a.ts:4"]);
		expect(parseSideTernCommand('tern split 1 right --cwd "C:\\my proj"', true).at(-1)).toBe("C:\\my proj");
	});

	it("reports the files and folders a command reaches, so folder restrictions cover them", () => {
		const cwd = path.resolve("work");
		const file = approvalCacheKeyForPath(path.join(cwd, "secret", "a.ts"));
		expect(sideTernApprovalTargets("tern open --split right secret/a.ts:4:2", cwd)).toEqual([file]);
		expect(sideTernApprovalTargets("tern new tab --cwd secret", cwd)).toEqual([
			approvalDirectoryKey(path.join(cwd, "secret")),
		]);
		expect(sideTernApprovalTargets("tern capture secret", cwd)).toEqual([]);
	});

	it("without actions still looks, but opens nothing", () => {
		expect(parseSideTernCommand("tern ls", false)).toEqual(["ls"]);
		for (const command of ["tern split 1 right", "tern new tab", "tern new session x", "tern open a.ts"]) {
			expect(() => parseSideTernCommand(command, false)).toThrow();
		}
	});
});
