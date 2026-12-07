import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { loadHooks } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { ExtensionExitError, withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("extension/hook loader process.exit guard (#3680)", () => {
	let project: TempDir;

	beforeEach(() => {
		project = TempDir.createSync("@omp-exit-guard-");
	});

	afterEach(() => {
		project?.removeSync();
	});

	const writeModule = (relativePath: string, source: string): string => {
		const filePath = project.join(relativePath);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, source);
		return filePath;
	};

	const runProbe = async (probe: string, preload: string[] = []) => {
		const preloadArgs = preload.flatMap(file => ["--preload", file]);
		const proc = Bun.spawn([process.execPath, ...preloadArgs, "-e", probe], {
			cwd: path.resolve(import.meta.dir, "../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		// Real process signals cannot use fake timers; this only bounds a wedged child.
		// 2 s SIGKILLed healthy children (exit 137) on loaded CI runners.
		const watchdog = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}, 20_000);
		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			return { exitCode, stdout, stderr };
		} finally {
			clearTimeout(watchdog);
		}
	};

	const runGuardedShutdownProbe = (trigger: "sigint" | "fatal") => {
		const action =
			trigger === "sigint"
				? 'process.kill(process.pid, "SIGINT");'
				: 'void Promise.reject(new Error("probe fatal"));';
		return runProbe(`
import { postmortem } from "@oh-my-pi/pi-utils";
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
postmortem.installProcessHandlers();

postmortem.register("probe-cleanup", reason => {
	process.stdout.write(\`cleanup:\${reason}\\n\`);
});
void withHostGuard(async () => {
	process.stdout.write("guard-active\\n");
	${action}
	// Keep the real child event loop alive so the platform can deliver SIGINT.
	await Bun.sleep(10_000);
});
`);
	};

	it("converts extension and hook exits into load errors without blocking siblings", async () => {
		const paths = (kind: string, fixtures: [string, string][]) =>
			fixtures.map(([name, source]) => writeModule(`${kind}-${name}.ts`, source));
		const extensions = paths("extension", [
			["top", "process.exit(0)"],
			["factory", "export default pi => process.exit(31)"],
			["native", "export default pi => process.reallyExit(33)"],
			["good", "export default pi => pi.registerCommand('ok', { handler: async () => {} });"],
		]);
		const hooks = paths("hook", [
			["top", "process.exit(42)"],
			["factory", "export default pi => process.exit(32)"],
		]);
		const originalExit = process.exit;
		const originalReallyExit = process.reallyExit;
		const extensionResult = await loadExtensions(extensions, project.path());
		const hookResult = await loadHooks(hooks, project.path());

		expect(process.exit).toBe(originalExit);
		expect(process.reallyExit).toBe(originalReallyExit);
		expect(extensionResult.extensions.map(extension => path.basename(extension.path))).toEqual(["extension-good.ts"]);
		expect(hookResult.hooks).toEqual([]);
		const errors = [...extensionResult.errors, ...hookResult.errors].map(({ path, error }) => [
			path,
			error.match(/process\.(?:exit|reallyExit)\(\d+\)/)?.[0],
		]);
		expect(errors).toEqual([
			[extensions[0], "process.exit(0)"],
			[extensions[1], "process.exit(31)"],
			[extensions[2], "process.reallyExit(33)"],
			[hooks[0], "process.exit(42)"],
			[hooks[1], "process.exit(32)"],
		]);
	});

	it("restores process.exit after plain throws and intercepted exits", async () => {
		const originalExit = process.exit;
		await expect(
			withHostGuard(async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(process.exit).toBe(originalExit);
		await expect(withHostGuard(async () => process.exit(7))).rejects.toBeInstanceOf(ExtensionExitError);
		expect(process.exit).toBe(originalExit);
	});

	it("keeps postmortem.quit behind the extension exit guard", async () => {
		const { exitCode, stdout, stderr } = await runProbe(`
import { postmortem } from "@oh-my-pi/pi-utils";
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";

try {
	await withHostGuard(() => postmortem.quit(37));
} catch (err) {
	process.stdout.write(\`\${err instanceof Error ? err.name : "UnknownError"}:\${String(err)}\\n\`);
}
`);

		expect(exitCode).toBe(0);
		expect(stdout).toContain("ExtensionExitError:ExtensionExitError: Module called process.exit(37)");
		expect(stderr).toBe("");
	});

	it("exits cleanly on Ctrl+D while deferred extension loading guards process.exit", async () => {
		const { exitCode, stdout, stderr } = await runProbe(`
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

const dir = TempDir.createSync("@omp-deferred-quit-");
await Settings.init({ inMemory: true, cwd: dir.path() });
initTheme();
const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
const registry = new ModelRegistry(auth);
const model = registry.find("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("expected bundled model");
const session = new AgentSession({
	agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
	sessionManager: SessionManager.inMemory(dir.path()),
	settings: Settings.isolated(),
	modelRegistry: registry,
});
const mode = new InteractiveMode(session, "test");
postmortem.register("probe-cleanup", () => {
	auth.close();
	dir.removeSync();
	process.stdout.write("cleanup:manual\\n");
});
void withHostGuard(async () => {
	mode.handleCtrlD();
	// A real child needs a live event-loop handle until shutdown reaches guarded quit.
	await Bun.sleep(10_000);
});
`);

		expect(exitCode).toBe(0);
		expect(stdout).toContain("cleanup:manual\n");
		expect(stderr).not.toContain("[Unhandled Rejection]");
		expect(stderr).not.toContain("ExtensionExitError");
	});

	// Windows cannot deliver a catchable SIGINT via process.kill: libuv terminates the process outright.
	it.skipIf(process.platform === "win32")(
		"lets host SIGINT exit once while a guarded callback remains pending",
		async () => {
			const { exitCode, stdout, stderr } = await runGuardedShutdownProbe("sigint");

			expect(exitCode).toBe(130);
			expect(stdout).toBe("guard-active\ncleanup:sigint\n");
			expect(stderr).not.toContain("[Unhandled Rejection]");
			expect(stderr).not.toContain("ExtensionExitError");
		},
	);

	it("lets fatal cleanup exit once while a guarded callback remains pending", async () => {
		const { exitCode, stdout, stderr } = await runGuardedShutdownProbe("fatal");

		expect(exitCode).toBe(1);
		expect(stdout).toBe("guard-active\ncleanup:unhandled_rejection\n");
		expect(stderr.match(/\[Unhandled Rejection\]/g)).toHaveLength(1);
		expect(stderr).toContain("Error: probe fatal");
		expect(stderr).not.toContain("ExtensionExitError");
	});

	// Windows has no SIGHUP delivery: process.kill(pid, "SIGHUP") fails with ENOSYS.
	it.skipIf(process.platform === "win32")(
		"exits cleanly on host SIGHUP when postmortem initialized inside a guard window (#7393)",
		async () => {
			// Mirror the shipped bundle: install handlers while the preload guards
			// process.reallyExit, then restore it before the SIGHUP exit path resolves
			// the native primitive.
			const preload = writeModule(
				"guard-init-preload.ts",
				"globalThis.__ompNativeReallyExit = process.reallyExit;\n" +
					'process.reallyExit = (() => { throw new Error("guarded during init"); });\n',
			);
			const { exitCode, stdout, stderr } = await runProbe(
				`
import { postmortem } from "@oh-my-pi/pi-utils";
postmortem.installProcessHandlers();
postmortem.register("probe", reason => process.stdout.write(\`cleanup:\${reason}\\n\`));
process.reallyExit = globalThis.__ompNativeReallyExit;
process.stdout.write("armed\\n");
process.kill(process.pid, "SIGHUP");
// Keep the real child event loop alive so the platform can deliver SIGHUP;
// real signal delivery cannot be driven by fake timers.
await Bun.sleep(10_000);
`,
				[preload],
			);

			expect(exitCode).toBe(129);
			expect(stdout).toBe("armed\ncleanup:sighup\n");
			expect(stderr).not.toContain("ExtensionExitError");
			expect(stderr).not.toContain("Unhandled Rejection");
		},
	);

	it("only the outermost guard restores process.exit when guards nest", async () => {
		const originalExit = process.exit;

		await withHostGuard(async () => {
			const outer = process.exit;
			expect(outer).not.toBe(originalExit);

			await withHostGuard(async () => {
				expect(process.exit).toBe(outer);
			});

			expect(process.exit).toBe(outer);
		});

		expect(process.exit).toBe(originalExit);
	});

	it("skips restoring stdin listeners when activeTerminalDriver() changes during withHostGuard", async () => {
		const { exitCode, stdout, stderr } = await runProbe(`
import { withHostGuard } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
import { activeTerminalDriver, claimTerminal, releaseTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { ProcessTerminalInput } from "@oh-my-pi/pi-tui/driver/process/terminal-input";

const fakeDriver = { stop: () => Promise.resolve() };

// (a) null -> fakeDriver: driver listener survives on stdin while extension listener is removed.
const driverListenerA = () => {};
const extListenerA = () => {};
await withHostGuard(async () => {
	claimTerminal(fakeDriver, async () => {}, { data: driverListenerA });
	process.stdin.on("data", driverListenerA);
	process.stdin.on("data", extListenerA);
});
if (activeTerminalDriver() !== fakeDriver) throw new Error("expected fakeDriver to remain active");
if (!process.stdin.rawListeners("data").includes(driverListenerA)) {
	throw new Error("expected driverListenerA to survive null -> fakeDriver");
}
if (process.stdin.rawListeners("data").includes(extListenerA)) {
	throw new Error("expected extListenerA to be removed on null -> fakeDriver");
}
process.stdin.removeListener("data", driverListenerA);

// (b) fakeDriver -> null: active driver stops inside withHostGuard, removing its own
// driverListener and pausing stdin, while a module adds extListener and calls resume().
const driverListener = () => {};
const extListener = () => {};
process.stdin.on("data", driverListener);
process.stdin.resume();
await withHostGuard(async () => {
	releaseTerminal(fakeDriver);
	process.stdin.removeListener("data", driverListener);
	process.stdin.pause();
	process.stdin.on("data", extListener);
	process.stdin.resume();
});
if (activeTerminalDriver() !== null) throw new Error("expected activeTerminalDriver() to be null");
if (process.stdin.rawListeners("data").includes(extListener)) {
	throw new Error("expected extListener to be removed");
}
if (process.stdin.rawListeners("data").includes(driverListener)) {
	throw new Error("expected driverListener not to be re-added");
}
if (!process.stdin.isPaused()) {
	throw new Error("expected stdin.isPaused() to be true");
}

// (c) null -> fakeDriver -> null: innerListener added during withHostGuard is stripped.
const innerListener = () => {};
await withHostGuard(async () => {
	claimTerminal(fakeDriver, async () => {});
	releaseTerminal(fakeDriver);
	process.stdin.on("data", innerListener);
});
if (process.stdin.rawListeners("data").includes(innerListener)) {
	throw new Error("expected innerListener to be stripped on null -> fakeDriver -> null");
}

// (d) ProcessTerminalInput.stdinListeners() is non-empty before start() and preserved across withHostGuard.
const input = new ProcessTerminalInput(
	{ write: () => {} },
	{
		stdin: process.stdin,
		stdout: { columns: 80, rows: 24, on: () => {}, off: () => {} },
		probeTimeoutMs: 5,
	},
);
const listeners = input.stdinListeners();
if (!listeners.data || !listeners.end || !listeners.close || !listeners.error) {
	throw new Error("expected ProcessTerminalInput.stdinListeners() to return { data, end, close, error } before start()");
}
const extListenerD = () => {};
try {
	await withHostGuard(async () => {
		claimTerminal(fakeDriver, async () => {}, listeners);
		await input.start();
		process.stdin.on("data", extListenerD);
	});
	if (!process.stdin.rawListeners("data").includes(listeners.data)) {
		throw new Error("expected ProcessTerminalInput data listener to survive withHostGuard");
	}
	if (process.stdin.rawListeners("data").includes(extListenerD)) {
		throw new Error("expected extListenerD to be removed after withHostGuard");
	}
} finally {
	input.stop();
	releaseTerminal(fakeDriver);
}
process.stdout.write("ok\\n");
`);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		expect(stdout).toContain("ok");
	});
});
