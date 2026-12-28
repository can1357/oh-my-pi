/**
 * Preloaded by `bun test` (bunfig.toml here and at the repository root), in each test file's global under
 * `--isolate`. `PI_CONFIG_FILES` names config overlays, which outrank the settings a test writes, so a
 * developer's overlay would decide what tests read. A test that exercises overlays sets the variable itself.
 */
import { resetSamplingProfilerForTest } from "@oh-my-pi/pi-tui/diag/loop-sampler";

delete process.env.PI_CONFIG_FILES;
delete Bun.env.PI_CONFIG_FILES;
resetSamplingProfilerForTest();
