import { expect, it } from "bun:test";
import { IsoBackendKind } from "@oh-my-pi/pi-natives";
import { needsNativeTeardown } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";

// The sidecar set decides which retained workspaces `omp worktree clear`
// routes through native `isoStop` instead of plain recursive `rm`.
it("routes mounts and subvolumes through native teardown, nothing else", () => {
	for (const kind of [IsoBackendKind.Overlayfs, IsoBackendKind.Projfs, IsoBackendKind.Btrfs]) {
		expect(needsNativeTeardown(kind)).toBe(true);
	}
	for (const kind of [
		IsoBackendKind.Apfs,
		// ZFS clones need dataset-aware teardown too, but isoStop locates the dataset by its recorded
		// mountpoint property, which no longer matches after the retain rename.
		IsoBackendKind.Zfs,
		IsoBackendKind.LinuxReflink,
		IsoBackendKind.WindowsBlockClone,
		IsoBackendKind.Rcopy,
		// Non-backend values.
		undefined,
		null,
		"overlayfs",
		1.5,
		-1,
		999,
	]) {
		expect(needsNativeTeardown(kind)).toBe(false);
	}
});
