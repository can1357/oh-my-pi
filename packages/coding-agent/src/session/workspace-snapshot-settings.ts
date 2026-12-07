import { register } from "../config/registry";

/** Files larger than this are left out of per-turn workspace snapshots unless configured otherwise. */
export const DEFAULT_SNAPSHOT_MAX_FILE_BYTES = 1024 * 1024;

export const cfgRewindFileSnapshots = register({
	id: "rewind.fileSnapshots",
	type: "boolean",
	default: false,
	ui: {
		tab: "context",
		group: "General",
		label: "Per-Turn File Snapshots",
		description:
			"Snapshot workspace files asynchronously before each turn so /rewind and /undo can restore disk edits.",
	},
});

export const cfgRewindSnapshotMaxFileBytes = register({
	id: "rewind.snapshotMaxFileBytes",
	type: "number",
	default: DEFAULT_SNAPSHOT_MAX_FILE_BYTES,
	ui: {
		tab: "context",
		group: "General",
		label: "Snapshot Max File Size",
		description: "Skip snapshotting files larger than this size (bytes).",
		options: [
			{ value: String(256 * 1024), label: "256 KiB" },
			{ value: String(512 * 1024), label: "512 KiB" },
			{ value: String(1024 * 1024), label: "1 MiB" },
			{ value: String(4 * 1024 * 1024), label: "4 MiB" },
			{ value: String(16 * 1024 * 1024), label: "16 MiB" },
		],
	},
});
