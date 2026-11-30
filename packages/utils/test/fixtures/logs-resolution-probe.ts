/**
 * Prints the production `getLogsDir()` resolution as JSON. The filename
 * deliberately avoids `*.test.*`/`*.spec.*` so the child is NOT a Bun test
 * runtime (see `isBunTestRuntime`); callers scrub `BUN_ENV`/`NODE_ENV`/
 * `PI_TEST_RUNTIME` and point `HOME` at a temp dir for hermetic runs.
 */
import { getLogsDir } from "../../src/dirs";

process.stdout.write(JSON.stringify({ logsDir: getLogsDir() }));
