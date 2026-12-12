// Always null on disk. Windows compiled-binary builds replace this module in memory with a lazy `$bunfs`
// file path (scripts/embed-js-eval-worker.ts) so the JS eval subprocess can run under `BUN_BE_BUN=1`.

/** Path to the zstd-compressed standalone JS eval worker embedded in Windows compiled binaries; null otherwise. */
export const embeddedJsEvalWorkerZstPath: string | null = null;

/** Content hash of the embedded standalone JS eval worker; null otherwise. */
export const embeddedJsEvalWorkerHash: string | null = null;
