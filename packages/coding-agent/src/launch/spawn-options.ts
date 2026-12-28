/** Platform-specific options for detached daemon service children. */
export interface DaemonSpawnOptions {
	detached: boolean;
	windowsHide?: boolean;
}

/**
 * Keep launch processes headless without discarding an inheritable Windows console. A `window` process (a GUI app the
 * user interacts with) is never started hidden: `windowsHide` would also hide its first desktop window.
 */
export function resolveDaemonSpawnOptions(opts: {
	platform: NodeJS.Platform;
	hostHasInheritableConsole: boolean;
	window?: boolean;
}): DaemonSpawnOptions {
	if (opts.platform !== "win32") return { detached: true };
	return {
		detached: false,
		windowsHide: !opts.hostHasInheritableConsole && !opts.window,
	};
}
