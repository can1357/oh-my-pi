/**
 * Preloaded by `bun test` (bunfig.toml here and at the repository root). `PI_CONFIG_FILES` names config
 * overlays, which outrank the settings a test writes, so a developer's overlay would decide what tests
 * read. A test that exercises overlays sets the variable itself.
 */
delete process.env.PI_CONFIG_FILES;
delete Bun.env.PI_CONFIG_FILES;

// Marks this process the test runner as the CI runner does (`buildChildEnv` in scripts/ci-test-ts.ts): Bun keeps a
// caller's NODE_ENV, so a direct `NODE_ENV=development bun test` would not count. Children that copy this environment
// inherit the marker, as the processes `RpcClient.start` spawns do; a test whose child must run outside the test
// runtime clears it there.
process.env.PI_TEST_RUNTIME ??= "1";
