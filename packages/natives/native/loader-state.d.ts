export interface EmbeddedAddonFile {
	/** Basename of the extracted `.node` file. */
	filename: string;
	/** Decompressed addon size in bytes. */
	size: number;
	/** Build-time xxHash64 (hex) of the decompressed addon; names its extraction directory (`embedded-<hash>/`). */
	hash: string;
	/** Optional build-time SHA-256 (hex) of the decompressed payload. */
	sha256?: string;
	/** Embedded zstd frame holding the addon bytes. */
	zstdPath: string;
}

export interface EmbeddedAddon {
	platformTag: string;
	version: string;
	/** The one addon this binary embeds. */
	file: EmbeddedAddonFile;
	v8EvalBinary?: EmbeddedAddonFile;
}

export interface DetectCompiledBinaryInput {
	embeddedAddon: EmbeddedAddon | null | undefined;
	env: Record<string, string | undefined>;
	importMetaUrl: string | null | undefined;
}

export const SUPPORTED_PLATFORMS: readonly string[];
export function detectCompiledBinary(input: DetectCompiledBinaryInput): boolean;
/** Whether the current Linux process links against musl (read from `/proc/self/exe` PT_INTERP). */
export function isLinuxMusl(): boolean;


export interface ShouldStageNodeModulesAddonInput {
	platform: NodeJS.Platform | string;
	isCompiledBinary: boolean;
	nativeDir: string;
}

export function shouldStageNodeModulesAddon(input: ShouldStageNodeModulesAddonInput): boolean;
export function stageFileToVersionedDir(sourcePath: string, versionedDir: string, filename: string): string | null;

export interface ResolveLoaderCandidatesInput {
	/** `pi_natives.<platform>-<arch>.node`. */
	addonFilename: string;
	isCompiledBinary: boolean;
	stageFromNodeModules?: boolean;
	nativeDir: string;
	leafPackageDir?: string | null;
	execDir: string;
	versionedDir: string;
	userDataDir: string;
}

export function resolveLoaderCandidates(input: ResolveLoaderCandidatesInput): string[];

export interface InitLoaderContextOverrides {
	nativeDir?: string;
	platform?: NodeJS.Platform | string;
	isCompiledBinary?: boolean;
	leafPackageDir?: string | null;
}

export interface NativeLoaderContext {
	platformTag: string;
	packageVersion: string;
	nativeDir: string;
	leafPackageDir: string | null;
	versionedDir: string;
	isCompiledBinary: boolean;
	stageFromNodeModules: boolean;
	addonFilename: string;
	candidates: string[];
	isWorkspaceLoad: boolean;
	nativesDir: string;
}

export function initLoaderContext(overrides?: InitLoaderContextOverrides): NativeLoaderContext;

export interface NativeCacheHolders {
	/** PIDs mapping (Linux) or holding open (macOS) a file under the directory. */
	holders: number[];
	/** False when the macOS `lsof` probe failed or warned; processes Linux refuses to show are not counted. */
	complete: boolean;
}

/** Ask the kernel which processes hold files under `dir`; always empty and complete on Windows. */
export function nativeCacheHolders(dir: string): NativeCacheHolders;

/** Whether a cache directory may still be in use; cleanup keeps it when true. Defaults to the kernel probe. */
export type NativeCacheInUse = (dir: string) => boolean;

export interface CleanupStaleNativeVersionsInput {
	nativesDir: string;
	currentVersion: string;
	inUse?: NativeCacheInUse;
}

/** Reclaims idle older releases' cache directories; returns the directories removed. */
export function cleanupStaleNativeVersions(input: CleanupStaleNativeVersionsInput): string[];

export function prepareNativeVersionDir(versionedDir: string): void;

export interface ExtractEmbeddedAddonInput {
	file: EmbeddedAddonFile;
	targetDir: string;
}

/**
 * Decompress the manifest addon to its `embedded-<hash>/<filename>` path unless that build is already there; returns the path written, or null when nothing was written.
 * Creates and touches `targetDir` and the `embedded-<hash>` directory first; failing that (read-only or foreign-owned directory) throws only if the addon is missing.
 */
export function extractEmbeddedAddon(input: ExtractEmbeddedAddonInput): string | null;

/** Where `extractEmbeddedAddon` puts `file`: `<targetDir>/embedded-<hash>/<filename>`. */
export function embeddedAddonPath(targetDir: string, file: EmbeddedAddonFile): string;

export function verifyOptionalSha256(source: Buffer | Uint8Array | string, expectedSha256?: string): boolean;

export interface PruneStaleEmbeddedAddonsInput {
	targetDir: string;
	/** Hash of the running binary's addon, whose directory is kept. */
	keepHash?: string;
	/** Hashes of embedded payloads whose directories are kept. */
	keepHashes?: readonly string[];
	inUse?: NativeCacheInUse;
}

/** Reclaims idle sibling builds' `embedded-<hash>` directories; returns the directories removed. */
export function pruneStaleEmbeddedAddons(input: PruneStaleEmbeddedAddonsInput): string[];

export interface ResolveRuntimeCandidatesInput {
	candidates: string[];
	versionedDir: string;
	/** True when the binary embeds an addon for this platform and version. */
	hasEmbedded: boolean;
	/** This build's extracted hash-path candidate, probed first. */
	embedded: string | null;
	staged: string | null;
}

/** `loadNative`'s probe order; drops the shared `versionedDir/<filename>` paths when `hasEmbedded`. */
export function resolveRuntimeCandidates(input: ResolveRuntimeCandidatesInput): string[];

export interface ValidateLoadedBindingsContext {
	isWorkspaceLoad: boolean;
	packageVersion: string;
}

export function validateLoadedBindings(
	ctx: ValidateLoadedBindingsContext,
	bindings: Record<string, unknown>,
	candidate: string,
): void;

/** Identity of the addon `loadNative()` returned, for missing-export diagnostics. */
export interface NativeAddonStatus {
	/** Absolute path of the loaded `.node`. */
	path: string;
	/** Release the loaded addon reports (post-link stamp or legacy sentinel), or `null` when unidentified. */
	version: string | null;
	/** `package.json#version` of the loader that loaded it. */
	packageVersion: string;
	/** True when the addon carries a different release than this package. */
	stale: boolean;
}

/** The addon behind this process's exports; `null` before a successful load. */
export function nativeAddonStatus(): NativeAddonStatus | null;

/**
 * Stub for an export the addon does not provide: `undefined` on a current
 * addon, a throwing function on a stale one.
 */
export function missingNativeExport(
	symbolName: string,
	addon?: NativeAddonStatus | null,
): (() => never) | undefined;

/**
 * Stub for a class the addon does not provide: `undefined` on a current addon,
 * a class whose constructor throws on a stale one.
 */
export function missingNativeClass(
	symbolName: string,
	addon?: NativeAddonStatus | null,
): (new (...args: unknown[]) => never) | undefined;

/** Actionable text for {@link missingNativeExport}. */
export function missingNativeExportMessage(symbolName: string, addon?: NativeAddonStatus | null): string;

/**
 * Open one `.node` addon with `process.dlopen` and return its exports, as
 * `require` does; unlike Bun's `require`, it loads from a path that holds `?`.
 */
export function openNativeAddon(candidate: string): Record<string, unknown>;

export function loadNative(): Record<string, unknown>;
export function getNativesDir(): string;
export function resolveLeafPackageDir(platformTag: string, filename: string): string | null;
export function isWorkspaceCheckoutDir(input: {
	isCompiledBinary: boolean;
	platformTag: string;
	nativeDir: string;
	platform?: NodeJS.Platform | string;
}): boolean;
export function hasMatchingEmbeddedAddon(ctx: {
	isCompiledBinary: boolean;
	platformTag: string;
	packageVersion: string;
}): boolean;
