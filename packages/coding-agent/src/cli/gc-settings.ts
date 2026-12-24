/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

export const cfgGcBlobs = register({ id: "gc.blobs", type: "boolean", default: true });

export const cfgGcArchive = register({ id: "gc.archive", type: "boolean", default: true });

export const cfgGcWal = register({ id: "gc.wal", type: "boolean", default: true });

export const cfgGcColdArchiveAfterDays = register({ id: "gc.coldArchiveAfterDays", type: "number", default: 30 });

export const cfgGcRetainNewestGlobal = register({ id: "gc.retainNewestGlobal", type: "number", default: 20 });

export const cfgGcRetainNewestPerCwd = register({ id: "gc.retainNewestPerCwd", type: "number", default: 10 });

// Opt-in: unlike the other phases it deletes user-visible files (debug reports,
// collab replicas), so an unqualified `omp gc --apply` leaves them alone.
export const cfgGcStale = register({ id: "gc.stale", type: "boolean", default: false });

export const cfgGcStaleRetainNewest = register({ id: "gc.staleRetainNewest", type: "number", default: 20 });

export const cfgGcStaleRetainDays = register({ id: "gc.staleRetainDays", type: "number", default: 30 });

// Opt-in: rewrites cold session files in place through the filesystem's
// transparent compression (APFS, NTFS), so it needs an explicit request.
export const cfgGcCompress = register({ id: "gc.compress", type: "boolean", default: false });

export const cfgGcCompressAfterDays = register({ id: "gc.compressAfterDays", type: "number", default: 7 });

// Opt-in: rewrites idle transcripts without the provider replay data a resumed
// turn would replay natively (signatures, encrypted reasoning, cached responses).
export const cfgGcStrip = register({ id: "gc.strip", type: "boolean", default: false });

export const cfgGcStripAfterDays = register({ id: "gc.stripAfterDays", type: "number", default: 30 });

// Opt-in: replaces old tool output in finished subagents' transcripts with a marker, for good. Deletes no file.
// Never touches transcripts with entries from before omp 19.8.14.
export const cfgGcSubagentOutput = register({ id: "gc.subagentOutput", type: "boolean", default: false });

export const cfgGcSubagentOutputAfterDays = register({
	id: "gc.subagentOutputAfterDays",
	type: "number",
	default: 90,
});

// Opt-in: an interactive launch starts a detached `omp gc --compress --apply`
// at most once a day, so idle sessions get compressed without anyone asking.
export const cfgGcAutoCompress = register({ id: "gc.autoCompress", type: "boolean", default: false });
