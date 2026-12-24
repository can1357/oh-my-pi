/** Expand Windows 8.3 components without resolving symlinks or junctions. Load the addon only on Windows. */
export declare function expandWindowsLongPath(path: string): string;

/** The temp-dir path the POSIX alias `/tmp/x` names on Windows, as the shell resolves it; `null` otherwise. Load the addon only for a single-slash path on Windows. */
export declare function msysTmpAlias(path: string): string | null;

/** Get the existing Windows 8.3 spelling. Load the addon only on Windows; preserve paths on other platforms. */
export declare function getWindowsShortPath(path: string): string;
