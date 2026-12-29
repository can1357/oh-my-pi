/**
 * Unified compaction interface and public entrypoint.
 *
 * Every compaction method (`remote`, `snapcompact`, `handoff`, `soft`,
 * `spotlight`, `shake`, `smolscan`) is declared in `./compaction/registry`,
 * including whether it requires the active model's warm prompt-cache prefix
 * (`requiresWarmPrefix`).
 *
 * Idle compaction uses that distinction:
 * - Warm-prefix methods (`remote`, `handoff`, `soft`) run on the idle timer
 *   just before prompt-cache expiry.
 * - Prefix-free methods (`spotlight`, `shake`, `smolscan`, `snapcompact`)
 *   defer to cold resumption when the user returns with a cold cache and a
 *   followup query.
 */

export * from "./compaction/handoff";
export * from "./compaction/idle-gate";
export * from "./compaction/prepare";
export * from "./compaction/registry";
export * from "./compaction/remote";
export * from "./compaction/shake";
export * from "./compaction/smolscan";
export * from "./compaction/spotlight";
export * from "./compaction/types";
