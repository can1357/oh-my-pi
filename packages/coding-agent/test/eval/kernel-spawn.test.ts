import { expect, it } from "bun:test";
import { consoleAttached, shouldDetachKernel, shouldHideKernelWindow } from "../../src/eval/py/spawn-options";

it("shouldDetachKernel starts POSIX kernels in a new session and leaves Windows to windowsHide", () => {
	expect(shouldDetachKernel("darwin")).toBe(true);
	expect(shouldDetachKernel("linux")).toBe(true);
	expect(shouldDetachKernel("win32")).toBe(false);
});

/**
 * On Windows, `windowsHide: true` maps to `CREATE_NO_WINDOW`, which detaches the kernel from any inherited
 * console — breaking `LoadLibraryExW` for NumPy/pandas native extensions and SIGINT delivery (#1960).
 * So the kernel hides only when the host has no console at all (service/daemon), and never off-Windows.
 */
it.each([
	["win32", true, false],
	["win32", false, true],
	["linux", true, false],
	["linux", false, false],
	["darwin", true, false],
	["darwin", false, false],
] as const)("shouldHideKernelWindow(%s, console=%p) is %p", (platform, hostHasInheritableConsole, hide) => {
	expect(shouldHideKernelWindow({ platform, hostHasInheritableConsole })).toBe(hide);
});

it.each([
	["a ConPTY TTY when GetConsoleWindow returns null", { nativeConsole: false, tty: [true, true, true] }, true],
	["the native console for fully redirected stdio", { nativeConsole: true, tty: [false, false, false] }, true],
	["`omp -p '...' > out.txt` (stdout-only redirect)", { tty: [true, false, true] }, true],
	["no native-console or TTY evidence", { nativeConsole: false, tty: [false, false, false] }, false],
] as const)(
	"consoleAttached: %s → %p",
	(_label, { tty: [stdinIsTTY, stdoutIsTTY, stderrIsTTY], ...rest }, attached) => {
		expect(consoleAttached({ ...rest, stdinIsTTY, stdoutIsTTY, stderrIsTTY })).toBe(attached);
	},
);
