/**
 * The `bun test` preload of the repository root and of each package whose tests load `@oh-my-pi/pi-utils`
 * (`[test] preload` in each `bunfig.toml`). It marks the run as a test run before any test file loads:
 * `PI_TEST_RUNTIME=1`, the marker `scripts/ci-test-ts.ts` gives every test command, which children
 * started with `process.env` inherit.
 *
 * `bun test` sets `NODE_ENV=test` only when `NODE_ENV` is not already set, in the environment or in a
 * `.env` file. A run that keeps `NODE_ENV=production` is then no test run by `isBunTestRuntime()`'s
 * other signal, so without the marker it would read the developer's own dotenv files
 * (`packages/utils/src/env.ts`) and leave its children unmarked.
 */
Bun.env.PI_TEST_RUNTIME = "1";
