const BUN_TEST_ENTRY_PATTERN = /[._](?:test|spec)\.[cm]?[jt]sx?$/;

/** True when the process is an explicitly marked test child or Bun is running a test entrypoint. */
export function isBunTestRuntime(): boolean {
	if (Bun.env.PI_TEST_RUNTIME === "1") return true;
	const hasTestEnvironment = Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
	return hasTestEnvironment && BUN_TEST_ENTRY_PATTERN.test(Bun.main);
}

/**
 * Whether Bun's test runner runs this process, as Bun itself reports it: its test hooks accept a
 * registration only inside the runner, and `afterAll()` throws ("Cannot use afterAll() outside of
 * the test runner") anywhere else, such as a child a test spawns with `PI_TEST_RUNTIME=1`.
 * `isBunTestRuntime()` cannot tell: `bun test` runs a file named on its command line whatever the
 * name, and keeps a `NODE_ENV` the caller set. `Bun.jest` is the hook API `bun:test` exports,
 * reached through the global so a bundler need not resolve `bun:test`. The hook does nothing.
 * Read when this module loads, so a test body that outlives its test still sees the answer. That
 * load can run inside a `test.concurrent` body, where the runner refuses the hook with its own
 * error ("It cannot be called inside a concurrent test"): that refusal answers yes too.
 */
const BUN_TEST_RUNNER = ((): boolean => {
	try {
		const jest: unknown = Reflect.get(Bun, "jest");
		if (typeof jest !== "function") return false;
		const hooks: unknown = jest(Bun.main);
		if (!hooks || typeof hooks !== "object" || !("afterAll" in hooks) || typeof hooks.afterAll !== "function") {
			return false;
		}
		hooks.afterAll(() => {});
		return true;
	} catch (error) {
		return error instanceof Error && error.message.includes("inside a concurrent test");
	}
})();

/** @internal True in a process Bun's test runner runs test files in (see {@link BUN_TEST_RUNNER}). */
export function isBunTestRunner(): boolean {
	return BUN_TEST_RUNNER;
}
