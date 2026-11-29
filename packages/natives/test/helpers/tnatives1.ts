import { afterEach } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";

export interface SpawnTextOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	/** SIGKILL the child after this long: a hung native call never reaches a JS timeout. */
	killAfterMs?: number;
}

export interface Exited {
	stdout: string;
	stderr: string;
	exitCode: number | null;
}

/** Runs `cmd` to exit and collects its output. */
export async function spawnText(cmd: string[], { killAfterMs, ...options }: SpawnTextOptions = {}): Promise<Exited> {
	const child = Bun.spawn(cmd, { ...options, stdout: "pipe", stderr: "pipe" });
	const timer = killAfterMs ? setTimeout(() => child.kill("SIGKILL"), killAfterMs) : undefined;
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, exitCode };
	} finally {
		clearTimeout(timer);
	}
}

/** Runs `script` in a fresh Bun process (`--eval`). */
export function evalScript(script: string, options?: SpawnTextOptions): Promise<Exited> {
	return spawnText([process.execPath, "--eval", script], options);
}

/** Returns a factory of temp directories that are removed after each test. */
export function useTempDirs(): (prefix?: string) => string {
	const dirs: TempDir[] = [];
	afterEach(() => Promise.all(dirs.splice(0).map(dir => dir.remove())));
	return (prefix = "pi-natives-") => {
		const dir = TempDir.createSync(`@${prefix}`);
		dirs.push(dir);
		return dir.path();
	};
}

/** The error `operation` rejects with, or `undefined` when it fulfills. */
export function failureOf(operation: Promise<unknown>): Promise<unknown> {
	return operation.then(
		() => undefined,
		(error: unknown) => error,
	);
}

/** The error `fn` throws; fails when it returns. */
export function thrown(fn: () => unknown): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}
