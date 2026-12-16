/**
 * Managed Lean 4 toolchain for proof checks: one pinned official release per
 * host platform, downloaded on first use, verified against a pinned SHA-256,
 * reduced to what core Lean needs, and installed by atomic rename under an
 * install lock so concurrent first uses never see a partial toolchain.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getLeanToolchainDir, withFileLock } from "@oh-my-pi/pi-utils";
import { type ByteSource, fileByteSource, openArchive } from "@oh-my-pi/pi-utils/ar";
import { withDownload } from "./downloads/activity";
import { downloadFile } from "./downloads/file";

export const LEAN_VERSION = "4.37.0";

/** Official `leanprover/lean4` release assets (`.tar.zst`) and their SHA-256, keyed by `platform-arch`. */
const LEAN_ASSETS: Record<string, { asset: string; sha256: string }> = {
	"linux-x64": { asset: "linux", sha256: "7b808df6098591a7f3ce1d473e7a6d55043683fc9fb35242db744ce871f25a43" },
	"linux-arm64": {
		asset: "linux_aarch64",
		sha256: "fa099aaa5180a3fe5ee9765eacab0db88f4c7c510b39fe01d03095643fef0483",
	},
	"darwin-x64": { asset: "darwin", sha256: "2d127193f96664b160b56e6f90e94c054e3835f068161a3c38eeb055f8802c20" },
	"darwin-arm64": {
		asset: "darwin_aarch64",
		sha256: "c2873ef9f2c3432ce57ae33a5a177cc5bb3a1e7d566c154ba3af5b85f0c68676",
	},
};

export interface LeanToolchainRelease {
	/** Archive top-level directory and install directory name. */
	name: string;
	url: string;
	sha256: string;
}

/** The pinned release for a host, or undefined where no sandboxed local run is supported. */
export function leanToolchainRelease(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): LeanToolchainRelease | undefined {
	const entry = LEAN_ASSETS[`${platform}-${arch}`];
	if (!entry) return undefined;
	const name = `lean-${LEAN_VERSION}-${entry.asset}`;
	return {
		name,
		sha256: entry.sha256,
		url: `https://github.com/leanprover/lean4/releases/download/v${LEAN_VERSION}/${name}.tar.zst`,
	};
}

const READY_MARKER = ".omp-ready";
const INSTALL_LOCK_OPTIONS = { retries: 3600, retryDelayMs: 1000 };
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
// The release unpacks to about 3.5 GB; its largest member, the shared Lean library, is under 300 MB.
const ARCHIVE_LIMITS = { maxMemberSize: 1024 ** 3, maxStreamSize: 16 * 1024 ** 3 };
// Core Lean needs only the frontend, its shared libraries and the `Init` prelude. Std, Lean, Lake,
// sources and the native compiler toolchain are left out, which keeps the cache near 650 MB.
const KEEP =
	/^(?:bin\/lean|lib\/lean\/lib(?!Lake)[^/]+\.(?:so|dylib)|lib\/lean\/Init(?:\/.+)?\.olean(?:\.private|\.server)?)$/;

async function verifyChecksum(file: string, expected: string, signal: AbortSignal | undefined): Promise<void> {
	const hasher = new Bun.CryptoHasher("sha256");
	for await (const chunk of Bun.file(file).stream()) {
		signal?.throwIfAborted();
		hasher.update(chunk);
	}
	signal?.throwIfAborted();
	const actual = hasher.digest("hex");
	if (actual !== expected.toLowerCase()) {
		throw new Error(`Lean toolchain download checksum mismatch: expected ${expected}, got ${actual}.`);
	}
}

/** A byte source that fails its next read once `signal` aborts, so indexing and decompression stop promptly. */
function abortableSource(source: ByteSource, signal: AbortSignal | undefined): ByteSource {
	if (!signal) return source;
	return {
		size: source.size,
		read(start, end) {
			signal.throwIfAborted();
			return source.read(start, end);
		},
	};
}

async function extractToolchain(
	archive: string,
	name: string,
	dest: string,
	signal: AbortSignal | undefined,
): Promise<void> {
	try {
		const reader = await openArchive(
			{ source: abortableSource(fileByteSource(archive), signal), format: "tar.zst", path: archive },
			{ limits: ARCHIVE_LIMITS },
		);
		const prefix = `${name}/`;
		// Index order is archive order, so members stream out in a single forward pass.
		for (const entry of reader.indexEntries()) {
			signal?.throwIfAborted();
			if (entry.isDirectory || !entry.path.startsWith(prefix)) continue;
			const relative = entry.path.slice(prefix.length);
			if (!KEEP.test(relative)) continue;
			if (entry.storage?.type !== "member") throw new Error(`Lean toolchain archive links ${relative}`);
			const output = path.join(dest, relative);
			await Bun.write(output, (await reader.readFile(entry.path)).bytes);
			await fs.chmod(output, relative === "bin/lean" ? 0o555 : 0o444);
		}
	} catch (error) {
		// The archive reader rewraps source errors; surface the cancellation itself.
		signal?.throwIfAborted();
		throw error;
	}
	for (const required of ["bin/lean", "lib/lean/Init.olean"]) {
		if (!(await Bun.file(path.join(dest, required)).exists())) {
			throw new Error(`Lean toolchain archive has no ${required}.`);
		}
	}
}

export interface EnsureLeanToolchainOptions {
	/** Cache root; defaults to omp's Lean cache directory. */
	root?: string;
	/** Release to install; defaults to the pinned release for this host. */
	release?: LeanToolchainRelease;
	signal?: AbortSignal;
}

/** Path of a ready toolchain (`bin/lean`, `lib/lean`), installing the pinned release on first use. */
export async function ensureLeanToolchain(options: EnsureLeanToolchainOptions = {}): Promise<string> {
	const release = options.release ?? leanToolchainRelease();
	if (!release) {
		throw new Error(
			`Lean proof check unavailable: no pinned Lean ${LEAN_VERSION} build for ${process.platform}/${process.arch}.`,
		);
	}
	const root = options.root ?? getLeanToolchainDir();
	const installDir = path.join(root, release.name);
	const ready = path.join(installDir, READY_MARKER);
	if (await Bun.file(ready).exists()) return installDir;
	await fs.mkdir(root, { recursive: true });
	return withFileLock(
		path.join(root, "install"),
		async () => {
			if (await Bun.file(ready).exists()) return installDir;
			const work = await fs.mkdtemp(path.join(root, ".install-"));
			try {
				const archive = path.join(work, `${release.name}.tar.zst`);
				const staged = path.join(work, release.name);
				await withDownload(`Lean ${LEAN_VERSION}`, async tracker => {
					await downloadFile(release.url, archive, {
						signal: options.signal,
						timeoutMs: DOWNLOAD_TIMEOUT_MS,
						onProgress: (loaded, total) => tracker.update({ loaded, total }),
					});
					tracker.update({ detail: "verifying checksum" });
					await verifyChecksum(archive, release.sha256, options.signal);
					tracker.update({ detail: "extracting" });
					await extractToolchain(archive, release.name, staged, options.signal);
				});
				// A cancelled install publishes nothing: the staged tree is dropped with `work`.
				options.signal?.throwIfAborted();
				// The marker lands before the rename, so the install directory appears complete or not at all.
				await Bun.write(path.join(staged, READY_MARKER), `${release.sha256}\n`);
				options.signal?.throwIfAborted();
				await fs.rm(installDir, { recursive: true, force: true });
				await fs.rename(staged, installDir);
				return installDir;
			} finally {
				await fs.rm(work, { recursive: true, force: true });
			}
		},
		{ ...INSTALL_LOCK_OPTIONS, signal: options.signal },
	);
}
