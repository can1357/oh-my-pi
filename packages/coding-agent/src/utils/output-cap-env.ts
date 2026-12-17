import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";

/** Carries `tools.outputMaxColumns` to each command omp runs; `executeBash` sets it per command. */
export const OUTPUT_MAX_COLUMNS_ENV = "OMP_OUTPUT_MAX_COLUMNS";

/**
 * Drop a value this process inherited: in an omp started by another omp it is the outer omp's
 * line cut, and every child spawned from this process's env (git hooks, MCP and LSP servers,
 * eval kernels) would read it. Call at startup, before anything spawns.
 */
export function dropInheritedOutputCap(): void {
	if (process.env[OUTPUT_MAX_COLUMNS_ENV] !== undefined) unsetEnv([OUTPUT_MAX_COLUMNS_ENV]);
}
