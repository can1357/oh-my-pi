import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

const BUN_TEST_ENTRY_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** True when the process is an explicitly marked test child or Bun is running a test entrypoint. */
export function isBunTestRuntime(): boolean {
	if (Bun.env.PI_TEST_RUNTIME === "1") return true;
	const hasTestEnvironment = Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
	return hasTestEnvironment && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}

/**
 * The key under which the runner's main thread hands its id ({@link BUN_TEST_RUNNER_ID}) to worker
 * threads: `node:worker_threads` environment data, of which every worker this thread starts
 * afterwards gets a copy, whether a Bun `Worker` or a `node:worker_threads` one, and so do the
 * workers that worker starts. A child process does not: the runner does not run it.
 */
const BUN_TEST_RUNNER_ID_KEY = "omp.bunTestRunnerId";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * This process's id, a version 4 UUID, when Bun's test runner runs it, as Bun itself reports it: its
 * test hooks accept a registration only inside the runner, and `afterAll()` throws ("Cannot use
 * afterAll() outside of the test runner") anywhere else, such as a child a test spawns with
 * `PI_TEST_RUNTIME=1`. `isBunTestRuntime()` cannot tell: `bun test` runs a file named on its command
 * line whatever the name, and keeps a `NODE_ENV` the caller set. `Bun.jest` is the hook API
 * `bun:test` exports, reached through the global so a bundler need not resolve `bun:test`. The hook
 * does nothing. Read when this module loads, so a test body that outlives its test still sees the
 * answer. That load can run inside a `test.concurrent` body, where the runner refuses the hook with
 * its own error ("It cannot be called inside a concurrent test"): that refusal answers yes too.
 *
 * A worker thread of the runner's process (subagents and services run in workers) loads this module
 * afresh, and the runner refuses it the hook with an error of its own ("Cannot use afterAll() in a
 * Worker"). It takes the id the main thread chose ({@link BUN_TEST_RUNNER_ID_KEY}). A worker started
 * before any thread of its process loaded this module takes that refusal for a yes, with an id of
 * its own; on Linux the plugin state directory does not depend on the id (see
 * `testPluginStateInstance` in dirs.ts), so it still shares that directory with the main thread.
 * Undefined when the runner does not run this process.
 */
const BUN_TEST_RUNNER_ID = ((): string | undefined => {
	if (!isMainThread) {
		const shared: unknown = getEnvironmentData(BUN_TEST_RUNNER_ID_KEY);
		if (typeof shared === "string" && UUID_V4.test(shared)) return shared;
	}
	try {
		const jest: unknown = Reflect.get(Bun, "jest");
		if (typeof jest !== "function") return undefined;
		const hooks: unknown = jest(Bun.main);
		if (!hooks || typeof hooks !== "object" || !("afterAll" in hooks) || typeof hooks.afterAll !== "function") {
			return undefined;
		}
		hooks.afterAll(() => {});
	} catch (error) {
		if (!(error instanceof Error) || !/inside a concurrent test|in a Worker/.test(error.message)) return undefined;
	}
	const id = crypto.randomUUID();
	setEnvironmentData(BUN_TEST_RUNNER_ID_KEY, id);
	return id;
})();

/**
 * @internal True in a process Bun's test runner runs test files in, in each of its threads (see
 * {@link BUN_TEST_RUNNER_ID}).
 */
export function isBunTestRunner(): boolean {
	return BUN_TEST_RUNNER_ID !== undefined;
}

/**
 * @internal The id of a process Bun's test runner runs test files in, a version 4 UUID that its
 * main thread and its worker threads share; undefined outside the runner.
 */
export function bunTestRunnerId(): string | undefined {
	return BUN_TEST_RUNNER_ID;
}
