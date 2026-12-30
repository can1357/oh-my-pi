/**
 * Worker-thread entry for the `codemode` sandbox. Importing the pi-codemode worker starts one
 * QuickJS VM from `workerData`; the CLI host dispatches here for `__omp_worker_codemode` so the
 * compiled binary and npm bundle embed this module instead of resolving it from disk.
 */
import "@earendil-works/pi-codemode/worker";
