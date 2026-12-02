export function getV8EvalBinaryFilename(platform?: string, arch?: string): string;

/** Whether the current Linux process links against musl (read from `/proc/self/exe` PT_INTERP). */
export function isLinuxMusl(): boolean;

/** Cheap check for whether omp_v8_eval is available without decompressing embedded payloads. */
export function hasV8EvalBinary(): boolean;

/** Resolve the shipped or local omp_v8_eval binary path, or null when unavailable on this target. */
export function resolveV8EvalBinary(): string | null;
