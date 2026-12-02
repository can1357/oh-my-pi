import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, $whichAll, WhichCachePolicy } from "../src/which";
import { saveEnv } from "./helpers/Uutils2";

const tempDirs: string[] = [];

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-which-"));
	tempDirs.push(dir);
	return dir;
}

function executable(dir: string, name: string) {
	const file = path.join(dir, name);
	fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
	return file;
}

beforeEach(() => {
	restoreEnv = saveEnv("PATH");
});
let restoreEnv: () => void;
afterEach(() => {
	vi.restoreAllMocks();
	restoreEnv();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("uses the current process PATH for each cached lookup", () => {
	const command = `omp-which-${process.pid}`;
	for (const dir of [tempDir(), tempDir()]) {
		const file = executable(dir, command);
		process.env.PATH = dir;
		expect($which(command)).toBe(file);
	}
});

it("returns null for relative-only PATH when absolute paths are required", () => {
	process.env.PATH = [".", "./bin", ""].join(path.delimiter);
	expect($which("some-command", { requireAbsolutePaths: true })).toBeNull();
});

it.skipIf(process.platform === "win32")(
	"finds absolute PATH hits in order while ignoring relative entries and duplicate results",
	() => {
		const command = `omp-which-all-${process.pid}`;
		const shim = tempDir();
		const real = tempDir();
		const first = executable(shim, command);
		const second = executable(real, command);
		const PATH = [".", shim, tempDir(), real, shim].join(path.delimiter);
		expect($whichAll(command, { PATH })).toEqual([first, second]);
		expect($which(command, { PATH, requireAbsolutePaths: true, cache: WhichCachePolicy.Bypass })).toBe(first);
	},
);

it("keeps cache entries distinct when cwd/PATH share a concatenation", () => {
	const first = `/tmp/which-first-${process.pid}`;
	const second = `/tmp/which-second-${process.pid}`;
	vi.spyOn(Bun, "which").mockImplementation((_command: string, options?: Bun.WhichOptions) =>
		options?.cwd === "ab" && options?.PATH === "c" ? first : second,
	);
	expect($which("cmd", { cwd: "ab", PATH: "c" })).toBe(first);
	expect($which("cmd", { cwd: "a", PATH: "bc" })).toBe(second);
});
