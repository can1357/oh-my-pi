import * as fs from "node:fs/promises";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { getV8EvalBinaryFilename } from "../native/v8-eval.js";
import {
	containsLegacyVersionSentinel,
	containsVersionStamp,
	VERSION_STAMP_MAGIC,
} from "../native/version-sentinel.js";

const defaultNativeDir = path.join(import.meta.dir, "../native");

/**
 * zstd level for embedded addons. Each addon is its own frame with no
 * container header or timestamp, so identical addon bytes always embed
 * identically and consecutive binaries differ only where the addon did.
 */
export const EMBEDDED_ADDON_ZSTD_LEVEL = 19;

/** Platform/architecture pair whose addon a standalone binary embeds. */
export interface NativeEmbedTarget {
	readonly platform: string;
	readonly arch: string;
}

/** Inputs for {@link embeddedAddonFiles}. */
export interface EmbedOptions extends NativeEmbedTarget {
	/** Directory holding the built `pi_natives.*.node` addons; defaults to this package's `native/`. */
	readonly nativeDir?: string;
	/** Release the embedded addon must be stamped with; defaults to this package's version. */
	readonly version?: string;
}

/**
 * Build the in-memory `Bun.build({ files })` overrides that embed one target's
 * addon into a standalone binary: its `<addon>.node.zst` zstd frame and a
 * replacement for the checked-in null `native/embedded-addon.js` manifest that
 * points at it. Output is a pure function of the addon bytes (no timestamps, no
 * container), which keeps release-to-release binary patches small.
 *
 * Nothing is written to disk. Bun.build shares the runtime's directory cache
 * and never re-reads it on a miss, so a process that imported omp-natives before
 * writing the frame cannot resolve it; in-memory files bypass that lookup.
 *
 * @throws when the target's addon is missing, or when it lacks the
 * `@oh-my-pi/pi-natives@<version>` version stamp and legacy sentinel.
 */
export async function embeddedAddonFiles({
	platform,
	arch,
	nativeDir = defaultNativeDir,
	version = packageJson.version,
}: EmbedOptions): Promise<Record<string, string | Uint8Array>> {
	const platformTag = `${platform}-${arch}`;
	const filename = `pi_natives.${platformTag}.node`;

	// Override keys must equal the bundler's symlink-resolved module paths.
	const dir = await fs.realpath(nativeDir);
	const addonPath = path.join(dir, filename);
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(addonPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		throw new Error(`No native addon found for ${platformTag}: expected ${addonPath}`);
	}
	// Pre-stamp addons (npm releases and main builds before the stamp slot)
	// identify their release by the legacy export, which the loader accepts.
	if (!containsVersionStamp(bytes, version) && !containsLegacyVersionSentinel(bytes, version)) {
		throw new Error(
			`Native addon ${addonPath} does not carry the @oh-my-pi/pi-natives@${version} version stamp ` +
				`\`${VERSION_STAMP_MAGIC}${version}\`. Rebuild it (installs stamp automatically), run ` +
				`\`bun scripts/stamp-native-version.ts ${addonPath}\`, or fetch @oh-my-pi/pi-natives-${platformTag}@${version} before embedding.`,
		);
	}

	// Compress the addon and optional v8-eval binary concurrently on Bun's thread pool.
	const v8EvalFilename = getV8EvalBinaryFilename(platform, arch);
	let v8EvalBytes: Buffer | null = null;
	try {
		v8EvalBytes = await fs.readFile(path.join(dir, v8EvalFilename));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const [frame, v8EvalFrame] = await Promise.all([
		Bun.zstdCompress(bytes, { level: EMBEDDED_ADDON_ZSTD_LEVEL }),
		v8EvalBytes ? Bun.zstdCompress(v8EvalBytes, { level: EMBEDDED_ADDON_ZSTD_LEVEL }) : Promise.resolve(null),
	]);
	const hash = Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0");
	const imports = [`import zstdPath from ${JSON.stringify(`./${filename}.zst`)} with { type: "file" };`];
	let v8EvalField = "";
	if (v8EvalBytes) {
		imports.push(`import v8EvalZstdPath from ${JSON.stringify(`./${v8EvalFilename}.zst`)} with { type: "file" };`);
		const v8EvalHash = Bun.hash.xxHash64(v8EvalBytes).toString(16).padStart(16, "0");
		const v8EvalSha256 = new Bun.CryptoHasher("sha256").update(v8EvalBytes).digest("hex");
		v8EvalField = `\n\tv8EvalBinary: { filename: ${JSON.stringify(v8EvalFilename)}, size: ${v8EvalBytes.length}, hash: ${JSON.stringify(v8EvalHash)}, sha256: ${JSON.stringify(v8EvalSha256)}, zstdPath: v8EvalZstdPath },`;
	}
	const manifest = `${imports.join("\n")}

export const embeddedAddon = {
	platformTag: ${JSON.stringify(platformTag)},
	version: ${JSON.stringify(version)},
	file: { filename: ${JSON.stringify(filename)}, size: ${bytes.length}, hash: ${JSON.stringify(hash)}, zstdPath },${v8EvalField}
};
`;

	const overrides: Record<string, string | Uint8Array> = {
		[path.join(dir, `${filename}.zst`)]: frame,
		[path.join(dir, "embedded-addon.js")]: manifest,
	};
	if (v8EvalFrame) {
		overrides[path.join(dir, `${v8EvalFilename}.zst`)] = v8EvalFrame;
	}
	return overrides;
}
